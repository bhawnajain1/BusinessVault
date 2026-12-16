import { db } from '../db';
import { ulid } from 'ulid';
import type { SyncEvent, SyncQueueJob } from '../db/types';
import type {
  CustomerStorageProvider,
  SyncEvent as ProviderSyncEvent,
  WriteSnapshotInput,
  UploadAttachmentInput,
} from '../storage/CustomerStorageProvider';
import {
  computeBackoffMs,
  claimDue,
  enqueue,
  markDone,
  markFailure,
  pendingCount,
  recoverStaleRunningJobs,
} from './syncQueue';
import {
  addPokeListener,
  pokeSyncWorker as pokeSyncWorkerImpl,
  removePokeListener,
} from './pokeChannel';
import { log } from '../lib/log';
import { buildSnapshotInput } from './buildSnapshotInput';
import { enqueueMissingProfileImageUploads } from '../domain/attachmentBackup';

// Spec §28/§29: shape of the header cloud indicator.
export type BackupHealthStatus =
  | 'HEALTHY'
  | 'SYNCING'
  | 'OFFLINE'
  | 'DISCONNECTED'
  | 'ERROR'
  | 'CONFLICT'
  | 'INTEGRITY_FAILURE';

export interface BackupHealth {
  status: BackupHealthStatus;
  pending: number;
  lastEventSyncAt: string | null;
  lastFullSnapshotAt: string | null;
  lastError?: string;
  updatedAt: string;
}

export interface StartWorkerDeps {
  businessId: string;
  provider: CustomerStorageProvider;
  onStateChange: (state: BackupHealth) => void;
  // Injectable knobs — tests set these; production omits them.
  clock?: () => Date;
  rng?: () => number;
  tickIntervalMs?: number;
  offlineTickMs?: number;
  batchWindowMs?: number;
  maxBatchSize?: number;
  isOnline?: () => boolean;
  autoStart?: boolean;
}

async function rebuildSnapshotInput(
  stored: WriteSnapshotInput,
  workerId: string,
  jobId: string,
): Promise<WriteSnapshotInput> {
  try {
    const manifestName = (stored.manifest as { businessName?: unknown } | undefined)?.businessName;
    const businessName =
      typeof manifestName === 'string' && manifestName
        ? manifestName
        : (await db.businesses.get(stored.businessId))?.name ?? '';
    const rebuilt = await buildSnapshotInput(db, stored.businessId, businessName, stored.kind, stored.asOf);
    log.info('sync', 'snapshot retry: rebuilt CSV files from the database', {
      workerId,
      jobId,
      asOf: stored.asOf,
      fileCount: rebuilt.files.length,
    });
    return rebuilt;
  } catch (err) {
    log.warn('sync', 'snapshot retry: rebuild failed, using the queued copy', {
      workerId,
      jobId,
      error: err instanceof Error ? err.message : String(err),
    });
    return stored;
  }
}

export interface StopHandle {
  stop: () => void;
  stopAsync: () => Promise<void>;
  tick: () => Promise<void>;
  flushBatch: () => Promise<void>;
  getHealth: () => BackupHealth;
}

// Task prompt: 'event-batch'|'snapshot'|'attachment'. Internally we already
// have 'journal_flush' | 'snapshot' | 'attachment_upload' in schema. This
// map is intentionally tiny; the worker branches on kind.

interface JournalBatchPayload {
  businessId: string;
  eventIds: string[];
}

interface SnapshotPayload {
  input: WriteSnapshotInput;
}

interface AttachmentPayload {
  input?: UploadAttachmentInput;
  attachmentId?: string;
}

const HEALTH_KV_KEY = 'sync.backupHealth';
let healthWriteTail: Promise<void> = Promise.resolve();
const DEFAULT_TICK_MS = 5_000;
const DEFAULT_OFFLINE_TICK_MS = 30_000;
const DEFAULT_BATCH_WINDOW_MS = 5_000;
const DEFAULT_MAX_BATCH = 200;

// Re-export for callers that already imported pokeSyncWorker from this
// module. Listeners live in ./pokeChannel so database.ts can statically
// import without a cycle.
export const pokeSyncWorker = pokeSyncWorkerImpl;

const iso = (d: Date): string => d.toISOString();

function isOnlineDefault(): boolean {
  if (typeof navigator !== 'undefined' && 'onLine' in navigator) {
    return navigator.onLine;
  }
  return true;
}

async function loadHealth(): Promise<BackupHealth> {
  const row = await db.kv.get(HEALTH_KV_KEY);
  if (row && row.value && typeof row.value === 'object') {
    return row.value as BackupHealth;
  }
  return {
    status: 'HEALTHY',
    pending: 0,
    lastEventSyncAt: null,
    lastFullSnapshotAt: null,
    updatedAt: new Date(0).toISOString(),
  };
}

async function saveHealth(h: BackupHealth): Promise<void> {
  let release!: () => void;
  const previous = healthWriteTail;
  healthWriteTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    const existingRow = await db.kv.get(HEALTH_KV_KEY);
    const existing = existingRow?.value as BackupHealth | undefined;
    const newest = (a: string | null | undefined, b: string | null | undefined): string | null => {
      if (!a) return b ?? null;
      if (!b) return a;
      return a >= b ? a : b;
    };
    const merged: BackupHealth = {
      ...h,
      lastEventSyncAt: newest(existing?.lastEventSyncAt, h.lastEventSyncAt),
      lastFullSnapshotAt: newest(existing?.lastFullSnapshotAt, h.lastFullSnapshotAt),
      updatedAt: newest(existing?.updatedAt, h.updatedAt) ?? h.updatedAt,
    };
    await db.kv.put({ key: HEALTH_KV_KEY, value: merged, updated_at: merged.updatedAt });
  } finally {
    release();
  }
}

export function toProviderEvent(e: SyncEvent): ProviderSyncEvent {
  return {
    event_id: e.event_id,
    business_id: e.business_id,
    device_id: e.device_id,
    entity_type: e.entity_type,
    entity_id: e.entity_id,
    // The DB uses 'created'/'updated'/... — provider uses 'create'/'update'/...
    // Map both worlds.
    operation:
      e.operation === 'created'
        ? 'create'
        : e.operation === 'updated'
          ? 'update'
          : e.operation === 'deleted'
            ? 'delete'
            : e.operation === 'reversed'
              ? 'reverse'
              : 'update',
    entity_version: e.entity_version,
    timestamp: e.timestamp,
    payload:
      typeof e.payload === 'object' && e.payload !== null
        ? (e.payload as Readonly<Record<string, unknown>>)
        : {},
    payload_hash: e.payload_hash,
    previous_hash: e.previous_hash || null,
    sync_status: e.sync_status,
  };
}

// Batch pending sync_events into an 'event-batch' queue job. Caller is
// responsible for calling this periodically (or when > maxBatch pending).
export async function coalescePendingEvents(
  businessId: string,
  maxBatch: number,
  now: Date = new Date(),
): Promise<string | null> {
  const events = await db.sync_events
    .where('[business_id+sync_status]')
    .equals([businessId, 'QUEUED'])
    .limit(maxBatch)
    .toArray();
  if (events.length === 0) return null;
  const eventIds = events.map((e) => e.event_id);
  await db.sync_events
    .where('event_id')
    .anyOf(eventIds)
    .modify({ sync_status: 'SYNCING' });
  const job = await enqueue(
    {
      businessId,
      kind: 'journal_flush',
      payload: { businessId, eventIds } satisfies JournalBatchPayload,
    },
    now,
  );
  return job.id;
}

export function startSyncWorker(deps: StartWorkerDeps): StopHandle {
  const businessId = deps.businessId;
  const workerId = ulid();
  const clock = deps.clock ?? ((): Date => new Date());
  const rng = deps.rng ?? Math.random;
  const tickMs = deps.tickIntervalMs ?? DEFAULT_TICK_MS;
  const offlineMs = deps.offlineTickMs ?? DEFAULT_OFFLINE_TICK_MS;
  const batchWindowMs = deps.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
  const maxBatch = deps.maxBatchSize ?? DEFAULT_MAX_BATCH;
  const isOnline = deps.isOnline ?? isOnlineDefault;

  let stopped = false;
  let generation = 0;
  let activeTick: Promise<void> | null = null;
  let currentTickId = '';
  let profileImagesChecked = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastBatchAt = clock().getTime();
  let currentHealth: BackupHealth = {
    status: 'HEALTHY',
    pending: 0,
    lastEventSyncAt: null,
    lastFullSnapshotAt: null,
    updatedAt: iso(clock()),
  };

  const emit = (patch: Partial<BackupHealth>, callbackGeneration = generation): void => {
    if (stopped || callbackGeneration !== generation) return;
    currentHealth = {
      ...currentHealth,
      ...patch,
      updatedAt: iso(clock()),
    };
    void saveHealth(currentHealth);
    deps.onStateChange(currentHealth);
  };

  // Boot: pick up persisted health so the header renders correctly during
  // the first tick, per §29.
  const bootGeneration = generation;
  void loadHealth().then((h) => {
    if (stopped || bootGeneration !== generation) return;
    currentHealth = h;
    deps.onStateChange(h);
  });

  const flushBatch = async (): Promise<void> => {
    // This worker is permanently scoped to one business.
    while (!stopped) {
      const jobId = await coalescePendingEvents(businessId, maxBatch, clock());
      if (!jobId) break;
    }
    lastBatchAt = clock().getTime();
  };

  const runJob = async (job: SyncQueueJob): Promise<void> => {
    if (job.business_id !== businessId) return;
    const now = clock();
    const t0 = clock().getTime();
    log.info('sync', 'job start', {
      workerId,
      tickId: currentTickId,
      jobId: job.id,
      kind: job.kind,
      businessId: job.business_id,
      attempts: job.attempts,
      maxAttempts: job.max_attempts,
      lastError: job.last_error ?? null,
    });
    try {
      if (job.kind === 'journal_flush') {
        const p = job.payload as JournalBatchPayload;
        const rows = await db.sync_events
          .where('event_id')
          .anyOf(p.eventIds)
          .toArray();
        const providerEvents = rows.map(toProviderEvent);
        log.debug('sync', 'journal_flush shipping', {
          workerId,
          tickId: currentTickId,
          jobId: job.id,
          eventCount: providerEvents.length,
          firstEventId: providerEvents[0]?.event_id,
          firstTimestamp: providerEvents[0]?.timestamp,
        });
        const res = await deps.provider.writeJournalEvents(providerEvents);
        if (res.written + res.duplicates.length !== providerEvents.length) {
          throw new Error(
            `Journal provider acknowledged ${res.written + res.duplicates.length} of ${providerEvents.length} events`,
          );
        }
        // Mark synced. Duplicates are still SYNCED (idempotent replay).
        const nowIso = iso(clock());
        await db.sync_events
          .where('event_id')
          .anyOf(p.eventIds)
          .modify({
            sync_status: 'SYNCED',
            synced_at: nowIso,
            journal_file: res.journalPath,
            last_error: null,
          });
        await markDone(job.id, clock());
        log.info('sync', 'journal_flush done', {
          workerId,
          tickId: currentTickId,
          jobId: job.id,
          written: res.written,
          duplicates: res.duplicates.length,
          journalPath: res.journalPath,
          ms: clock().getTime() - t0,
        });
        emit({
          status: 'HEALTHY',
          pending: await pendingCount(businessId),
          lastEventSyncAt: nowIso,
        });
      } else if (job.kind === 'snapshot') {
        const p = job.payload as SnapshotPayload;
        if (!p || !p.input || typeof p.input.businessId !== 'string') {
          // Malformed payload — was queued by a broken caller. Fail dead so
          // the queue doesn't spin forever burning quota.
          log.warn('sync', 'snapshot job has malformed payload — shelving', {
            jobId: job.id,
          });
          await markFailure({
            id: job.id,
            error: 'snapshot job has malformed payload (missing p.input.businessId)',
            attempts: job.max_attempts,
            nextAttemptAt: clock(),
            now: clock(),
            dead: true,
          });
          return;
        }
        log.info('sync', 'snapshot shipping', {
          workerId,
          tickId: currentTickId,
          jobId: job.id,
          businessId: p.input.businessId,
          asOf: p.input.asOf,
          kind: p.input.kind,
          attempts: job.attempts,
        });
        // The CSV files queued with the job are Blobs persisted in IndexedDB, and a retry may not
        // be able to read them back (browsers can lose or invalidate them; Safari reports
        // "NotFoundError: The object can not be found here."). Rebuilding from the database
        // takes well under a second, so retries never depend on the stored copies.
        const snapshotInput = job.attempts > 0 ? await rebuildSnapshotInput(p.input, workerId, job.id) : p.input;
        const handle = await deps.provider.writeSnapshot(snapshotInput);
        await markDone(job.id, clock());
        log.info('sync', 'snapshot done', {
          workerId,
          tickId: currentTickId,
          jobId: job.id,
          path: handle.path,
          providerFolderId: handle.providerFolderId,
          createdAt: handle.createdAt,
          ms: clock().getTime() - t0,
        });
        emit({
          status: 'HEALTHY',
          pending: await pendingCount(businessId),
          lastFullSnapshotAt: handle.createdAt,
        });
      } else if (job.kind === 'attachment_upload') {
        const p = job.payload as AttachmentPayload;
        log.debug('sync', 'attachment shipping', {
          workerId,
          tickId: currentTickId,
          jobId: job.id,
          attachmentId: p.attachmentId,
        });
        const attachment = p.attachmentId ? await db.attachments.get(p.attachmentId) : undefined;
        if (p.attachmentId && (!attachment || attachment.business_id !== businessId)) {
          throw new Error(`attachment ${p.attachmentId} was not found for this business`);
        }
        const uploadInput = p.input ?? (attachment?.blob
          ? {
              path: attachment.logical_path,
              blob: attachment.blob,
              mimeType: attachment.mime_type,
            }
          : null);
        if (!uploadInput) {
          throw new Error(`attachment ${p.attachmentId ?? ''} has no local file bytes to upload`);
        }
        const res = await deps.provider.uploadAttachment(uploadInput);
        if (p.attachmentId) {
          await db.attachments.update(p.attachmentId, {
            drive_file_id: res.providerFileId,
            updated_at: iso(clock()),
          });
        }
        await markDone(job.id, clock());
        log.info('sync', 'attachment done', {
          workerId,
          tickId: currentTickId,
          jobId: job.id,
          providerFileId: res.providerFileId,
          ms: clock().getTime() - t0,
        });
        emit({ status: 'HEALTHY', pending: await pendingCount(businessId) });
      } else {
        // Unknown kinds get shelved as dead so they don't retry forever.
        await markFailure({
          id: job.id,
          error: `unknown kind: ${job.kind}`,
          attempts: job.max_attempts,
          nextAttemptAt: clock(),
          now: clock(),
          dead: true,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('sync', 'job failed', {
        workerId,
        tickId: currentTickId,
        jobId: job.id,
        kind: job.kind,
        businessId: job.business_id,
        attempts: job.attempts + 1,
        errorName: err instanceof Error ? err.name : typeof err,
        errorMessage: msg,
        errorStack: err instanceof Error ? err.stack : undefined,
        ms: clock().getTime() - t0,
      });
      const attempts = job.attempts + 1;
      const dead = attempts >= job.max_attempts;

      // Distinguish OAuth errors (§30). Under GIS the DriveApiClient handles
      // silent refresh internally; if it throws DriveNeedsReconnectError the
      // token popup must be re-opened by the user via Settings → Data & Backup
      // → Reconnect. The worker never auto-connects (no client secret to use).
      const needsReconnect =
        /needs to be reconnected|DriveNeedsReconnectError|not connected/i.test(msg);
      const oauth = /OAUTH_EXPIRED|invalid_grant|unauthorized/i.test(msg);
      const disconnected =
        needsReconnect || /DISCONNECTED|permission_revoked|revoked/i.test(msg);
      if (needsReconnect) {
        log.warn('sync', 'Drive needs reconnect — pausing this job (user must Reconnect)', {
          jobId: job.id,
        });
      } else if (oauth) {
        log.debug('sync', 'transient oauth failure — retrying via backoff', {
          jobId: job.id,
        });
      }

      if (dead) {
        // §10: never discard; row stays with status='failed' + attempts>=max.
        // Revert affected sync_events to QUEUED so the next successful job
        // picks them up (unless the whole business has been disconnected).
        if (job.kind === 'journal_flush') {
          const p = job.payload as JournalBatchPayload;
          await db.sync_events
            .where('event_id')
            .anyOf(p.eventIds)
            .modify({
              sync_status: 'FAILED',
              last_error: msg,
              sync_attempts: attempts,
            });
        }
        await markFailure({
          id: job.id,
          error: msg,
          attempts,
          nextAttemptAt: clock(),
          now: clock(),
          dead: true,
        });
        emit({
          status: disconnected ? 'DISCONNECTED' : 'ERROR',
          pending: await pendingCount(businessId),
          lastError: msg,
        });
      } else {
        const backoff = computeBackoffMs({ attempts, rng });
        const next = new Date(clock().getTime() + backoff);
        // For journal batches, put the events back so a future job (or the
        // same one) can retry them. We leave them SYNCING because this same
        // job row is still alive and will retry after its next_attempt_at.
        await markFailure({
          id: job.id,
          error: msg,
          attempts,
          nextAttemptAt: next,
          now: clock(),
          dead: false,
        });
        emit({
          status: disconnected ? 'DISCONNECTED' : 'ERROR',
          pending: await pendingCount(businessId),
          lastError: msg,
        });
      }
    }
  };

  const tickOnceImpl = async (): Promise<void> => {
    if (stopped) return;
    if (!isOnline()) {
      emit({
        status: 'OFFLINE',
        pending: await pendingCount(businessId),
      });
      return;
    }

    await recoverStaleRunningJobs(clock(), undefined, businessId);

    // Logos/signatures saved by older versions were never queued for upload. Once per worker,
    // queue any that still hold only local bytes so they reach the backup folder.
    if (!profileImagesChecked) {
      profileImagesChecked = true;
      try {
        await enqueueMissingProfileImageUploads(db, businessId);
      } catch (err) {
        log.warn('sync', 'could not queue unshipped logo/signature uploads', {
          workerId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Promote LOCAL_ONLY → QUEUED. Every domain service (Invoice, Payment,
    // Advance, Purchase, Return, ...) writes new sync_events with
    // sync_status='LOCAL_ONLY' inside a Dexie transaction; no service marks
    // them QUEUED itself so the batching stage below has something to pick
    // up. Without this promotion, freshly-CRUD'd data would live only in
    // IndexedDB — the user-visible symptom is empty `current/` /
    // `journal/` folders under the local backup root despite active work.
    await db.sync_events
      .where('[business_id+sync_status]')
      .equals([businessId, 'LOCAL_ONLY'])
      .modify({ sync_status: 'QUEUED' });

    // Batching: coalesce whenever we've accumulated a full batch or the
    // window has elapsed. §12.
    const now = clock().getTime();
    const anyQueued = await db.sync_events
      .where('[business_id+sync_status]')
      .equals([businessId, 'QUEUED'])
      .limit(1)
      .count();
    if (
      anyQueued > 0 &&
      (now - lastBatchAt >= batchWindowMs ||
        (await db.sync_events
          .where('[business_id+sync_status]')
          .equals([businessId, 'QUEUED'])
          .count()) >= maxBatch)
    ) {
      await flushBatch();
    }

    emit({ status: 'SYNCING', pending: await pendingCount(businessId) });
    const due = await claimDue(businessId, clock(), 25);
    if (due.length === 0) {
      emit({ status: 'HEALTHY', pending: await pendingCount(businessId) });
      return;
    }
    log.debug('sync', 'draining jobs', { workerId, tickId: currentTickId, businessId, count: due.length });
    for (const job of due) {
      if (stopped) return;
      await runJob(job);
    }
  };

  const tickOnce = (): Promise<void> => {
    if (activeTick) return activeTick;
    currentTickId = ulid();
    log.debug('sync', 'tick start', { workerId, tickId: currentTickId, businessId });
    activeTick = tickOnceImpl().finally(() => {
      log.debug('sync', 'tick end', { workerId, tickId: currentTickId, businessId });
      activeTick = null;
    });
    return activeTick;
  };

  const loop = (): void => {
    if (stopped) return;
    void tickOnce().finally(() => {
      if (stopped) return;
      const nextIn = isOnline() ? tickMs : offlineMs;
      timer = setTimeout(loop, nextIn);
    });
  };

  // Poke handler: fires an immediate tick regardless of the scheduled timer.
  // Also collapses the batch window so a fresh event flushes on this tick
  // instead of waiting another 5s.
  const onPoke = (): void => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    lastBatchAt = 0; // force flushBatch condition to be true on next tickOnce
    timer = setTimeout(loop, 0);
  };
  addPokeListener(onPoke);

  if (deps.autoStart !== false) {
    timer = setTimeout(loop, 0);
  }

  return {
    stop: (): void => {
      stopped = true;
      generation += 1;
      removePokeListener(onPoke);
      if (timer) clearTimeout(timer);
      timer = null;
    },
    stopAsync: async (): Promise<void> => {
      stopped = true;
      generation += 1;
      removePokeListener(onPoke);
      if (timer) clearTimeout(timer);
      timer = null;
      await activeTick;
    },
    tick: tickOnce,
    flushBatch,
    getHealth: (): BackupHealth => currentHealth,
  };
}
