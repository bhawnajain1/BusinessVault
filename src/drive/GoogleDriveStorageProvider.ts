/**
 * GoogleDriveStorageProvider — concrete CustomerStorageProvider backed by
 * Google Drive using scope `drive.file` (per spec §2, §31, §35).
 *
 * Fulfilled sections:
 *  - §2  Google Drive connection / OAuth (drive.file only, refresh tokens
 *        kept behind the token store, never in user-visible files).
 *  - §3  User-visible storage layout.
 *  - §4  Drive folder structure (README.txt, metadata/, current/,
 *        journal/<YYYY>/, invoices/, attachments/{purchases,expenses,products},
 *        reports/, snapshots/{daily,monthly,annual}).
 *  - §11 Resumable uploads (delegated to DriveApiClient.uploadFile).
 *  - §12 Quota efficiency — folder-id cache, no repeat filename searches.
 *  - §19 Atomic snapshots — staging → checksum → verify → move → mark current.
 *  - §20 Drive version detection / cached fileId+version.
 *  - §21 External edit detection + financial-file classification.
 *  - §31 Storage abstraction — this is the seam.
 *
 * The provider is DELIBERATELY the only file allowed to touch Drive. Business
 * services depend on CustomerStorageProvider, not on this class.
 */

import type {
  ChangesPage,
  ConnectionStatus,
  CustomerStorageProvider,
  DiscoveredBusinessOnProvider,
  DownloadAttachmentInput,
  ExternalChange,
  IntegrityIssue,
  IntegrityReport,
  InitializeBusinessInput,
  InitResult,
  ProviderConfig,
  ReadJournalOpts,
  RestoreDescriptor,
  SnapshotData,
  SnapshotHandle,
  SnapshotIndex,
  SnapshotKind,
  SyncEvent,
  UploadAttachmentInput,
  UploadAttachmentResult,
  WriteJournalResult,
  WriteSnapshotInput,
} from '../storage/CustomerStorageProvider';
import { log } from '../lib/log';
import { mapWithConcurrency } from '../lib/concurrency';

// ---------------------------------------------------------------------------
// SCHEMA_VERSION — import fallback: db/schema.ts may not exist at build time
// in every branch; keep a local mirror. Kept in one place so it's obvious.
// ---------------------------------------------------------------------------
const SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// DriveApiClient — the thin surface this provider needs. A real implementation
// lives in ./google/*; tests mock this interface.
// ---------------------------------------------------------------------------

export interface DriveFileRef {
  id: string;
  name: string;
  mimeType: string;
  version?: string;
  modifiedTime?: string;
  md5Checksum?: string;
  size?: number;
  parents?: string[];
  trashed?: boolean;
  createdTime?: string;
}

export interface DriveChange {
  fileId: string;
  removed: boolean;
  file?: DriveFileRef;
  time?: string;
  /** True if a device other than us made the change (best-effort). */
  foreign?: boolean;
}

export interface DriveChangesPage {
  changes: DriveChange[];
  nextPageToken?: string;
  newStartPageToken?: string;
}

export interface DriveUserInfo {
  emailAddress: string;
  displayName?: string;
}

// GIS access tokens are short-lived (~1h) and refreshed silently via
// requestAccessToken({prompt:''}) inside the DriveApiClient itself. There is
// no refresh_token under the browser-only GIS flow.
export interface AccessTokenInfo {
  accessToken: string;
  expiresAt: number;
}

// Thrown when connect() finds no stored token AND silent refresh fails.
// UI catches this to render "Reconnect Google Drive" (Data & Backup, banner).
export class DriveNeedsReconnectError extends Error {
  constructor(message: string = 'Google Drive is not connected — call connectDrive() before provider.connect()') {
    super(message);
    this.name = 'DriveNeedsReconnectError';
  }
}

export interface DriveApiClient {
  // ---- Auth (GIS) ----
  // The DriveApiClient owns silent-refresh internally. `hasValidTokens` returns
  // true if a live token exists (or if silent refresh succeeds). Provider.connect
  // calls this once during boot; every subsequent Drive call retries once on
  // 401 after a silent refresh, then surfaces DriveNeedsReconnectError.
  hasValidTokens(): Promise<boolean>;
  refreshIfNeeded(): Promise<void>;
  getUserInfo(): Promise<DriveUserInfo>;

  // ---- Folders / files ----
  findChildByName(parentId: string, name: string): Promise<DriveFileRef | null>;
  ensureFolder(parentId: string, name: string): Promise<DriveFileRef>;
  /** Root folder for the app. When drive.file scope is used, this is the
   *  hidden per-app folder ("appDataFolder") OR the Drive root — the client
   *  decides based on scope. */
  rootFolderId(): Promise<string>;
  listChildren(parentId: string): Promise<DriveFileRef[]>;

  createFile(input: {
    parentId: string;
    name: string;
    mimeType: string;
    body: Blob;
  }): Promise<DriveFileRef>;
  updateFileContents(fileId: string, body: Blob, mimeType: string): Promise<DriveFileRef>;
  getFileContents(fileId: string): Promise<Blob>;
  getFileMetadata(fileId: string): Promise<DriveFileRef>;
  moveFile(fileId: string, newParentId: string, oldParentId?: string): Promise<DriveFileRef>;
  deleteFile(fileId: string): Promise<void>;
  createPublicReaderLink(fileId: string): Promise<string>;

  // ---- Changes API ----
  getStartPageToken(): Promise<string>;
  listChanges(pageToken: string): Promise<DriveChangesPage>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const FOLDER_PREFIX = 'BusinessVault - ';
/** Max simultaneous Drive downloads during restore/verify (the client retries 429/5xx itself). */
const DRIVE_READ_CONCURRENCY = 6;
/** Max simultaneous uploads/verification downloads when writing a snapshot. */
const DRIVE_WRITE_CONCURRENCY = 6;
/** How long (ms) / how much (bytes) of just-verified file content readSnapshot may reuse. */
const VERIFIED_BLOB_TTL_MS = 2 * 60_000;
const VERIFIED_BLOB_MAX_BYTES = 64 * 1024 * 1024;
const LEGACY_ROOT_FOLDER_NAME = 'BusinessVault';

/** Files under current/ whose external edits must never be auto-imported. */
const FINANCIALLY_DANGEROUS_FILES = new Set<string>([
  'journal_entries.csv',
  'journal_lines.csv',
  'payments.csv',
  'invoices.csv',
  'invoice_items.csv',
  'purchases.csv',
  'purchase_items.csv',
  'accounts.csv',
]);

/** Files under current/ that are metadata-ish and safe to re-import if
 *  schema matches. Anything not listed here and not "dangerous" is flagged
 *  as "potential conflict". */
const SAFE_IMPORTABLE_FILES = new Set<string>([
  'customers.csv',
  'suppliers.csv',
  'items.csv',
  'categories.csv',
  'units.csv',
  'warehouses.csv',
]);

const MIME_FOLDER = 'application/vnd.google-apps.folder';
const MIME_CSV = 'text/csv';
const MIME_JSON = 'application/json';
const MIME_JSONL = 'application/x-ndjson';
const MIME_TEXT = 'text/plain';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function blobToBytes(b: Blob): Promise<Uint8Array> {
  const anyBlob = b as unknown as {
    arrayBuffer?: () => Promise<ArrayBuffer>;
    stream?: () => ReadableStream<Uint8Array>;
  };
  if (typeof anyBlob.arrayBuffer === 'function') {
    return new Uint8Array(await anyBlob.arrayBuffer!());
  }
  // Polyfill path (e.g. jsdom): read via FileReader if available.
  if (typeof FileReader !== 'undefined') {
    return await new Promise<Uint8Array>((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = () => reject(fr.error);
      fr.onload = () => {
        const r = fr.result;
        if (r instanceof ArrayBuffer) resolve(new Uint8Array(r));
        else resolve(new TextEncoder().encode(String(r ?? '')));
      };
      fr.readAsArrayBuffer(b);
    });
  }
  // Last resort: stream
  if (typeof anyBlob.stream === 'function') {
    const chunks: Uint8Array[] = [];
    const reader = anyBlob.stream!().getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }
  throw new Error('Blob cannot be read on this platform');
}

async function sha256Hex(bytes: ArrayBuffer | Uint8Array | Blob): Promise<string> {
  let buf: ArrayBuffer;
  if (bytes instanceof Uint8Array) {
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    buf = copy;
  } else if (bytes instanceof ArrayBuffer) {
    buf = bytes;
  } else {
    const u8 = await blobToBytes(bytes);
    const copy = new ArrayBuffer(u8.byteLength);
    new Uint8Array(copy).set(u8);
    buf = copy;
  }
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const arr = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, '0');
  }
  return out;
}

function textBlob(s: string, mime: string): Blob {
  return new Blob([s], { type: mime });
}

async function blobText(b: Blob): Promise<string> {
  const anyBlob = b as unknown as { text?: () => Promise<string> };
  if (typeof anyBlob.text === 'function') return await anyBlob.text!();
  const bytes = await blobToBytes(b);
  return new TextDecoder().decode(bytes);
}

function nowIso(): string {
  return new Date().toISOString();
}

function ymFromEvent(ts: string): { year: number; month: number } {
  const d = new Date(ts);
  if (isNaN(d.getTime())) {
    // Fall back to now — a malformed timestamp is still a valid event; we
    // don't destroy it, just place it in a bucket deterministically.
    const n = new Date();
    return { year: n.getUTCFullYear(), month: n.getUTCMonth() + 1 };
  }
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

/** Identity of one version of a Drive file; null when Drive gave us nothing to tell versions apart. */
function blobCacheKey(ref: DriveFileRef): string | null {
  const stamp = ref.md5Checksum ?? ref.version ?? ref.modifiedTime;
  return stamp ? `${ref.id}:${stamp}` : null;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function sanitizeSegment(seg: string): string {
  // Drive itself accepts most characters, but keep the visible layout clean.
  return seg.replace(/[\\/]/g, '_').trim();
}

function joinPath(...parts: string[]): string {
  return parts.filter(Boolean).join('/');
}

function classifyExternalChange(
  path: string,
): 'safe' | 'potential-conflict' | 'invalid-schema' | 'financially-dangerous' | 'ignored' {
  // Only files under current/ are user-visible CSV. Everything else is
  // treated as ignored (journal, snapshots, metadata rewrites we caused).
  const parts = path.split('/');
  const idx = parts.indexOf('current');
  if (idx === -1) return 'ignored';
  const name = parts[idx + 1] ?? '';
  if (!name.endsWith('.csv')) return 'invalid-schema';
  if (FINANCIALLY_DANGEROUS_FILES.has(name)) return 'financially-dangerous';
  if (SAFE_IMPORTABLE_FILES.has(name)) return 'safe';
  return 'potential-conflict';
}

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

interface BusinessRoot {
  businessName: string;
  folderPath: string;         // 'BusinessVault - <name>'
  providerFolderId: string;   // Drive folder id for the business
  vaultRootId: string;        // Drive folder id for BusinessVault
}

export interface GoogleDriveStorageProviderOptions {
  driveApi: DriveApiClient;
}

export class GoogleDriveStorageProvider implements CustomerStorageProvider {
  private readonly api: DriveApiClient;
  private config: ProviderConfig | null = null;
  private business: BusinessRoot | null = null;
  private connected = false;
  private account: string | undefined;
  /** Cache of "path relative to business root" → Drive folder id (spec §12). */
  private folderIdCache = new Map<string, string>();
  /** Cache of "path relative to business root" → Drive file ref (spec §12, §20). */
  private fileRefCache = new Map<string, DriveFileRef>();
  /** Content verifyIntegrity just downloaded, so restore's readSnapshot need not fetch it again. */
  private verifiedBlobs = new Map<string, { blob: Blob; at: number }>();
  private journalWriteTail: Promise<void> = Promise.resolve();
  /** Cursor for changes API. */
  private changesToken: string | null = null;

  constructor(opts: GoogleDriveStorageProviderOptions) {
    this.api = opts.driveApi;
  }

  // -------------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------------

  async connect(config: ProviderConfig): Promise<void> {
    if (config.kind !== 'google-drive') {
      throw new Error(`GoogleDriveStorageProvider cannot handle config kind '${config.kind}'`);
    }
    if (config.scope && config.scope !== 'drive.file') {
      throw new Error("GoogleDriveStorageProvider requires the GIS drive.file scope configuration");
    }
    this.config = config;

    const hasTokens = await this.api.hasValidTokens();
    if (!hasTokens) {
      // Under GIS there is no redirect flow. The UI must call
      // connectDrive({businessId, prompt: 'consent'}) BEFORE provider.connect
      // to open the popup and stash tokens. If we reach here without tokens,
      // the caller needs to route to a Reconnect UI.
      throw new DriveNeedsReconnectError();
    }

    await this.api.refreshIfNeeded();
    const user = await this.api.getUserInfo();
    this.account = user.emailAddress;
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.account = undefined;
    this.business = null;
    this.folderIdCache.clear();
    this.fileRefCache.clear();
    this.changesToken = null;
  }

  async connectionStatus(): Promise<ConnectionStatus> {
    if (!this.connected) return { state: 'DISCONNECTED' };
    return {
      state: 'CONNECTED',
      account: this.account,
      folderPath: this.business?.folderPath,
    };
  }

  // -------------------------------------------------------------------------
  // initializeBusiness (spec §4)
  // -------------------------------------------------------------------------

  async initializeBusiness(input: InitializeBusinessInput): Promise<InitResult> {
    if (!this.connected) throw new Error('provider not connected');
    const safeName = sanitizeSegment(input.businessName);
    if (!safeName) throw new Error('businessName is required');

    const root = await this.api.rootFolderId();
    const folderName = `${FOLDER_PREFIX}${safeName}`;
    let bizExisting = await this.api.findChildByName(root, folderName);
    let parentId = root;
    let selectedFolderPath = folderName;

    // Preserve the location of legacy backups when restore re-binds the
    // provider after discovery. New businesses still use the prefixed root
    // folder above.
    if (!bizExisting) {
      const legacyVault = await this.api.findChildByName(root, LEGACY_ROOT_FOLDER_NAME);
      if (legacyVault && legacyVault.mimeType === MIME_FOLDER) {
        const legacyBusiness = await this.api.findChildByName(legacyVault.id, safeName);
        if (legacyBusiness && legacyBusiness.mimeType === MIME_FOLDER) {
          bizExisting = legacyBusiness;
          parentId = legacyVault.id;
          selectedFolderPath = `${LEGACY_ROOT_FOLDER_NAME}/${safeName}`;
        }
      }
    }
    const biz = bizExisting ?? (await this.api.ensureFolder(parentId, folderName));
    const reused = bizExisting !== null;

    this.business = {
      businessName: safeName,
      folderPath: selectedFolderPath,
      providerFolderId: biz.id,
      vaultRootId: root,
    };
    this.folderIdCache.clear();
    this.fileRefCache.clear();
    this.folderIdCache.set('', biz.id);

    // Directory scaffold from §4. ensureFolder is idempotent, so re-running
    // initializeBusiness on an existing folder does not disturb data.
    const topLevelDirs = [
      'metadata',
      'current',
      'journal',
      'invoices',
      'attachments',
      'reports',
      'snapshots',
    ];
    // Resolve independent branches concurrently. Each branch still resolves
    // its own parents in order, so this preserves Drive's dependency and
    // idempotency requirements while avoiding a long serial round trip chain.
    await Promise.all(topLevelDirs.map((d) => this.ensureDir(d)));
    await Promise.all([
      this.ensureDir(`journal/${new Date().getUTCFullYear()}`),
      this.ensureDir('attachments/purchases'),
      this.ensureDir('attachments/expenses'),
      this.ensureDir('attachments/products'),
      this.ensureDir('snapshots/daily'),
      this.ensureDir('snapshots/monthly'),
      this.ensureDir('snapshots/annual'),
    ]);

    // Initial README, manifest, schema — only write if missing (§4 idempotency).
    await Promise.all([
      this.writeFileIfMissing('README.txt', textBlob(this.initialReadme(safeName), MIME_TEXT), MIME_TEXT),
      this.writeFileIfMissing(
        'metadata/schema.json',
        textBlob(JSON.stringify({ schemaVersion: SCHEMA_VERSION }, null, 2), MIME_JSON),
        MIME_JSON,
      ),
      this.writeFileIfMissing(
        'metadata/manifest.json',
        textBlob(
          JSON.stringify(
            {
              schemaVersion: SCHEMA_VERSION,
              businessId: input.businessId,
              businessName: safeName,
              createdAt: nowIso(),
              currentSnapshot: null,
            },
            null,
            2,
          ),
          MIME_JSON,
        ),
        MIME_JSON,
      ),
      this.writeFileIfMissing(
        'metadata/sync-state.json',
        textBlob(JSON.stringify({ schemaVersion: SCHEMA_VERSION, lastSyncedAt: null }, null, 2), MIME_JSON),
        MIME_JSON,
      ),
      this.writeFileIfMissing(
        'metadata/checksums.json',
        textBlob(JSON.stringify({ schemaVersion: SCHEMA_VERSION, files: {} }, null, 2), MIME_JSON),
        MIME_JSON,
      ),
    ]);

    return {
      businessId: input.businessId,
      folderPath: this.business.folderPath,
      providerFolderId: biz.id,
      reused,
      createdAt: nowIso(),
    };
  }

  // Enumerate new BusinessVault - <name>/ folders and legacy
  // BusinessVault/<name>/ folders on Drive. Multiple results are returned so
  // Restore can ask the user which one to use.
  async listBusinesses(): Promise<DiscoveredBusinessOnProvider[]> {
    if (!this.connected) throw new Error('provider not connected');
    const root = await this.api.rootFolderId();
    const rootChildren = await this.api.listChildren(root);
    const candidates: Array<{ ref: DriveFileRef; path: string }> = rootChildren
      .filter((c) => c.mimeType === MIME_FOLDER && c.name.startsWith(FOLDER_PREFIX))
      .map((ref) => ({ ref, path: ref.name }));
    const legacyVault = rootChildren.find(
      (c) => c.mimeType === MIME_FOLDER && c.name === LEGACY_ROOT_FOLDER_NAME,
    );
    if (legacyVault) {
      candidates.push(
        ...(await this.api.listChildren(legacyVault.id))
          .filter((ref) => ref.mimeType === MIME_FOLDER)
          .map((ref) => ({ ref, path: `${LEGACY_ROOT_FOLDER_NAME}/${ref.name}` })),
      );
    }
    const out: DiscoveredBusinessOnProvider[] = [];
    for (const candidate of candidates) {
      const c = candidate.ref;
      // Read <biz>/metadata/manifest.json. Missing / unparseable → skip; a
      // corrupt sibling shouldn't block the user from restoring others.
      const metadataFolder = await this.api.findChildByName(c.id, 'metadata');
      if (!metadataFolder || metadataFolder.mimeType !== MIME_FOLDER) continue;
      const manifestRef = await this.api.findChildByName(metadataFolder.id, 'manifest.json');
      if (!manifestRef || manifestRef.mimeType === MIME_FOLDER) continue;
      let manifest: Record<string, unknown>;
      try {
        const text = await blobText(await this.api.getFileContents(manifestRef.id));
        manifest = JSON.parse(text) as Record<string, unknown>;
      } catch {
        continue;
      }
      // Older manifests written by writeSnapshot (before Fix A above) stored
      // businessId only inside `userManifest`, not at the top level. Fall
      // through nested → top-level → folder-name so those backups still
      // restore against the correct businessId.
      const nested = (manifest.userManifest ?? {}) as {
        businessId?: unknown;
        businessName?: unknown;
      };
      out.push({
        businessId: String(manifest.businessId ?? nested.businessId ?? c.name),
        businessName: String(manifest.businessName ?? nested.businessName ?? c.name),
        folderPath: candidate.path,
        manifest,
      });
    }
    return out;
  }

  private initialReadme(businessName: string): string {
    return [
      `This folder contains BusinessVault data for "${businessName}".`,
      '',
      'Layout:',
      '  metadata/    — schema, manifest, sync state, checksums',
      '  current/    — latest CSV snapshot (portable, not queried)',
      '  journal/    — append-only event log per month (JSONL)',
      '  invoices/   — generated invoice PDFs',
      '  attachments/ — purchase/expense/product attachments',
      '  reports/    — exported reports',
      '  snapshots/  — daily/monthly/annual snapshot archives',
      '',
      'DO NOT edit files in this folder while BusinessVault is running.',
      'External edits to invoices.csv / payments.csv / journal_entries.csv',
      'will NOT be auto-imported — they require manual review.',
      '',
      'To recover your business:  Sign in to BusinessVault → Restore from Drive.',
    ].join('\n');
  }

  // -------------------------------------------------------------------------
  // Journal writes (spec §4, §6, §12)
  // -------------------------------------------------------------------------

  async writeJournalEvents(events: SyncEvent[]): Promise<WriteJournalResult> {
    // Journal updates are read/append/write operations. Serialize them so two
    // concurrent flushes cannot overwrite each other's events on Drive.
    let release!: () => void;
    const previous = this.journalWriteTail;
    this.journalWriteTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await this.writeJournalEventsUnlocked(events);
    } finally {
      release();
    }
  }

  private async writeJournalEventsUnlocked(events: SyncEvent[]): Promise<WriteJournalResult> {
    this.assertBusiness();
    if (events.length === 0) {
      log.debug('drive.provider', 'writeJournalEvents called with 0 events', {});
      return { written: 0, duplicates: [], journalPath: '' };
    }

    // Group events by YYYY-MM. Journal file paths follow §4:
    //   journal/<YYYY>/<YYYY-MM>.events.jsonl
    const byBucket = new Map<string, SyncEvent[]>();
    for (const ev of events) {
      const { year, month } = ymFromEvent(ev.timestamp);
      const key = `${year}-${pad2(month)}`;
      const list = byBucket.get(key) ?? [];
      list.push(ev);
      byBucket.set(key, list);
    }
    log.debug('drive.provider', 'writeJournalEvents grouping', {
      totalEvents: events.length,
      buckets: [...byBucket.keys()],
    });

    let totalWritten = 0;
    const duplicates: string[] = [];
    let lastPath = '';

    for (const [ym, batch] of byBucket) {
      const [yearStr] = ym.split('-');
      const dir = `journal/${yearStr}`;
      const dirId = await this.ensureDir(dir);
      const path = `${dir}/${ym}.events.jsonl`;
      lastPath = path;

      // Read existing content (empty on first write).
      let existing = '';
      let ref = await this.resolveFile(path);
      const seen = new Set<string>();
      if (ref) {
        try {
          const blob = await this.api.getFileContents(ref.id);
          existing = await blobText(blob);
        } catch (err) {
          const nf = this.isDriveNotFound(err);
          if (!nf) throw err;
          // Cached journal file id is dead. Purge and fall through to the
          // "create new" branch below, which uses ensureDir + createFile
          // against the (freshly re-resolved) parent folder.
          this.purgeDeadId(nf.deadId ?? ref.id);
          ref = null;
          existing = '';
        }
        // Populate seen set with existing event_ids for idempotent replay
        // (spec: "Events are idempotent — replay must never double-effect").
        if (existing.length > 0) {
          for (const line of existing.split('\n')) {
            if (!line) continue;
            try {
              const parsed = JSON.parse(line) as { event_id?: string };
              if (parsed.event_id) seen.add(parsed.event_id);
            } catch {
              // ignore malformed lines; do not throw — restore validates.
            }
          }
        }
      }

      const appendLines: string[] = [];
      for (const ev of batch) {
        if (seen.has(ev.event_id)) {
          duplicates.push(ev.event_id);
          continue;
        }
        seen.add(ev.event_id);
        appendLines.push(JSON.stringify(ev));
      }

      if (appendLines.length === 0) {
        log.debug('drive.provider', 'bucket already up to date — skipping', {
          bucket: ym,
          existingFileId: ref?.id,
          dupsInBatch: batch.length,
        });
        continue;
      }

      const needsTrailingNewline = existing.length > 0 && !existing.endsWith('\n');
      const nextContent =
        existing + (needsTrailingNewline ? '\n' : '') + appendLines.join('\n') + '\n';

      const newBlob = textBlob(nextContent, MIME_JSONL);
      if (ref) {
        log.debug('drive.provider', 'appending to existing journal file', {
          bucket: ym,
          fileId: ref.id,
          appendCount: appendLines.length,
          bytes: nextContent.length,
        });
        try {
          const updated = await this.api.updateFileContents(ref.id, newBlob, MIME_JSONL);
          this.fileRefCache.set(path, updated);
          log.info('drive.provider', 'journal file updated', {
            bucket: ym,
            fileId: updated.id,
            version: updated.version,
          });
        } catch (err) {
          const nf = this.isDriveNotFound(err);
          if (nf) this.purgeDeadId(nf.deadId ?? ref.id);
          throw err;
        }
      } else {
        const parentId = await this.ensureDir(dir);
        log.debug('drive.provider', 'creating new journal file', {
          bucket: ym,
          parentId,
          dirId,
          appendCount: appendLines.length,
          bytes: nextContent.length,
        });
        try {
          const created = await this.api.createFile({
            parentId,
            name: `${ym}.events.jsonl`,
            mimeType: MIME_JSONL,
            body: newBlob,
          });
          this.fileRefCache.set(path, created);
          log.info('drive.provider', 'journal file created', {
            bucket: ym,
            fileId: created.id,
            version: created.version,
            parentId,
          });
        } catch (err) {
          const nf = this.isDriveNotFound(err);
          if (nf) this.purgeDeadId(nf.deadId ?? parentId);
          throw err;
        }
      }
      totalWritten += appendLines.length;
    }

    log.info('drive.provider', 'writeJournalEvents complete', {
      totalWritten,
      duplicates: duplicates.length,
      lastPath,
    });
    return { written: totalWritten, duplicates, journalPath: lastPath };
  }

  async readJournalEvents(opts: ReadJournalOpts): Promise<SyncEvent[]> {
    this.assertBusiness();

    const startedAt = Date.now();
    const targets: Array<{ path: string; year: number; month: number; ref?: DriveFileRef }> = [];
    if (opts.year && opts.month) {
      const y = String(opts.year);
      const ym = `${y}-${pad2(opts.month)}`;
      targets.push({ path: `journal/${y}/${ym}.events.jsonl`, year: opts.year, month: opts.month });
    } else {
      // Enumerate every journal/<year>/<ym>.events.jsonl.
      const journalId = await this.resolveFolder('journal');
      if (!journalId) return [];
      const years = await this.api.listChildren(journalId);
      for (const yearFolder of years) {
        if (yearFolder.mimeType !== MIME_FOLDER) continue;
        const yn = Number(yearFolder.name);
        if (!Number.isFinite(yn)) continue;
        const files = await this.api.listChildren(yearFolder.id);
        for (const f of files) {
          const m = /^(\d{4})-(\d{2})\.events\.jsonl$/.exec(f.name);
          if (!m) continue;
          targets.push({
            path: `journal/${yearFolder.name}/${f.name}`,
            year: Number(m[1]),
            month: Number(m[2]),
            ref: f,
          });
        }
      }
      targets.sort((a, b) => a.year - b.year || a.month - b.month);
    }

    // Month files are independent: fetch them in parallel, then parse in month order.
    const texts = await mapWithConcurrency(targets, DRIVE_READ_CONCURRENCY, async (t) => {
      const ref = t.ref ?? (await this.resolveFile(t.path));
      if (!ref) return '';
      return blobText(await this.api.getFileContents(ref.id));
    });
    const out: SyncEvent[] = [];
    for (const text of texts) {
      if (!text) continue;
      for (const line of text.split('\n')) {
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as SyncEvent;
          if (opts.sinceEventId && ev.event_id <= opts.sinceEventId) continue;
          out.push(ev);
        } catch {
          // skip malformed
        }
      }
    }
    log.info('drive.provider', 'readJournalEvents complete', {
      fileCount: targets.length,
      eventCount: out.length,
      concurrency: DRIVE_READ_CONCURRENCY,
      durationMs: Date.now() - startedAt,
    });
    return out;
  }

  // -------------------------------------------------------------------------
  // Snapshots (spec §19 — atomic)
  // -------------------------------------------------------------------------

  async writeSnapshot(input: WriteSnapshotInput): Promise<SnapshotHandle> {
    this.assertBusiness();
    const stamp = input.asOf;
    const stagingDir = `snapshots/${input.kind}/.staging/${stamp}`;
    const finalDir = `snapshots/${input.kind}/${stamp}`;

    log.info('drive.provider', 'writeSnapshot begin', {
      stamp,
      kind: input.kind,
      fileCount: input.files.length,
    });

    // 0. Idempotent clash check — BEFORE we upload anything.
    //    Retry storms in the sync worker used to re-upload every CSV and only
    //    trip the clash guard at step 6 (after ~7 network roundtrips), then
    //    the cleanup path left a stale staging id in cache and the next retry
    //    404'd. On repeat retries of the same asOf we'd alternate clash / 404
    //    forever.
    //    Now: if the final folder already exists AND the manifest points at
    //    it, treat this as a prior successful write from an earlier retry and
    //    return that handle. Only refuse when the on-disk state is
    //    inconsistent (folder present but manifest disagrees).
    const finalParentEarly = await this.ensureDir(`snapshots/${input.kind}`);
    const existing = await this.api.findChildByName(finalParentEarly, stamp);
    if (existing) {
      const manifestBlob = await this.readFileIfExists('metadata/manifest.json');
      let manifestPath: string | null = null;
      let manifestFolderId: string | null = null;
      if (manifestBlob) {
        try {
          const parsed = JSON.parse(await blobText(manifestBlob)) as {
            currentSnapshot?: { path?: string; providerFolderId?: string };
          };
          manifestPath = parsed.currentSnapshot?.path ?? null;
          manifestFolderId = parsed.currentSnapshot?.providerFolderId ?? null;
        } catch {
          // fall through — treat as inconsistent
        }
      }
      const manifestMatches =
        manifestPath === finalDir && manifestFolderId === existing.id;
      log.warn('drive.provider', 'snapshot clash', {
        stamp,
        kind: input.kind,
        clashId: existing.id,
        manifestPath,
        manifestFolderId,
        manifestMatches,
      });
      if (manifestMatches) {
        this.folderIdCache.set(finalDir, existing.id);
        return {
          businessId: this.business!.providerFolderId,
          kind: input.kind,
          path: finalDir,
          providerFolderId: existing.id,
          asOf: input.asOf,
          createdAt: nowIso(),
        };
      }
      throw new Error(`snapshot '${stamp}' already exists — refusing to overwrite`);
    }

    // 1. Read the current manifest + checksums (so we can roll back on failure).
    const startedAt = Date.now();
    const [prevManifestBlob, prevChecksumsBlob] = await Promise.all([
      this.readFileIfExists('metadata/manifest.json'),
      this.readFileIfExists('metadata/checksums.json'),
    ]);

    // 2. Create staging directory. Any failure past this point leaves the
    //    previous snapshot & manifest untouched — we only mutate metadata/
    //    at the very end.
    const stagingId = await this.ensureDir(stagingDir);
    const setupMs = Date.now() - startedAt;
    let phaseStartedAt = Date.now();
    let uploadMs = 0;
    let verifyMs = 0;

    const uploadedFiles: DriveFileRef[] = [];
    const checksums: Record<string, string> = {};
    let manifestMutated = false;
    let checksumsMutated = false;
    try {
      // 3. Upload the CSVs into staging, several at a time. Every file that did
      //    upload is recorded, so a failure part-way can still roll all of them back.
      await mapWithConcurrency(input.files, DRIVE_WRITE_CONCURRENCY, async (f) => {
        const csvHash = f.sha256 || (await sha256Hex(f.content));
        checksums[f.name] = csvHash;
        const ref = await this.api.createFile({
          parentId: stagingId,
          name: f.name,
          mimeType: MIME_CSV,
          body: f.content,
        });
        uploadedFiles.push(ref);
      });

      // 4. Write checksums.json inside staging.
      const checksumsJson = JSON.stringify(
        { schemaVersion: SCHEMA_VERSION, kind: input.kind, asOf: input.asOf, files: checksums },
        null,
        2,
      );
      await this.api.createFile({
        parentId: stagingId,
        name: 'checksums.json',
        mimeType: MIME_JSON,
        body: textBlob(checksumsJson, MIME_JSON),
      });

      uploadMs = Date.now() - phaseStartedAt;
      phaseStartedAt = Date.now();

      // 5. Verify — re-download each staged file, recompute SHA-256.
      await mapWithConcurrency(uploadedFiles, DRIVE_WRITE_CONCURRENCY, async (ref) => {
        const back = await this.api.getFileContents(ref.id);
        const hash = await sha256Hex(back);
        const expected = checksums[ref.name];
        if (hash !== expected) {
          throw new Error(
            `snapshot verify failed for '${ref.name}': expected ${expected} got ${hash}`,
          );
        }
      });
      verifyMs = Date.now() - phaseStartedAt;
      phaseStartedAt = Date.now();

      // 6. Move staging → final. In Drive, "move" = re-parent.
      //    The idempotent clash check at step 0 already guaranteed the final
      //    dir does not exist for this stamp; if another writer raced us
      //    between step 0 and here, moveFile will surface the error.
      const finalParent = finalParentEarly;
      const stagingParent = await this.ensureDir(`snapshots/${input.kind}/.staging`);
      const moved = await this.api.moveFile(stagingId, finalParent, stagingParent);
      // Also rename it from ".staging/<ts>" segment to "<ts>". Since we just
      // moved the folder whose name is `<ts>`, no rename is needed — the leaf
      // segment is preserved. (`stagingDir` ends with `/<ts>`.)

      // Cache the new folder id under its new path.
      const finalId = moved.id;
      this.folderIdCache.set(finalDir, finalId);

      // 7. Rewrite metadata/manifest.json + metadata/checksums.json to point
      //    at this snapshot. Done LAST so a mid-upload failure never leaves
      //    the manifest advertising a partial snapshot.
      // Keep top-level `businessId`/`businessName` populated — listBusinesses
      // reads them directly. Prior versions dropped these when they replaced
      // the whole manifest here, leaving Restore to fall back on the folder
      // name (which for "Real Buiness" is not a ULID, so every domain-table
      // count against selected.businessId returned 0).
      const userManifest = input.manifest as { businessId?: unknown; businessName?: unknown };
      const nextManifest = {
        schemaVersion: SCHEMA_VERSION,
        businessId: String(userManifest.businessId ?? this.business!.businessName),
        businessName: this.business!.businessName,
        currentSnapshot: {
          kind: input.kind,
          asOf: input.asOf,
          path: finalDir,
          providerFolderId: finalId,
          fileCount: input.files.length,
          createdAt: nowIso(),
        },
        userManifest: input.manifest,
      };
      manifestMutated = true;
      await this.writeFileReplace(
        'metadata/manifest.json',
        textBlob(JSON.stringify(nextManifest, null, 2), MIME_JSON),
        MIME_JSON,
      );
      const nextChecksums = {
        schemaVersion: SCHEMA_VERSION,
        currentSnapshot: finalDir,
        files: Object.fromEntries(
          Object.entries(checksums).map(([name, hash]) => [`${finalDir}/${name}`, hash]),
        ),
      };
      checksumsMutated = true;
      await this.writeFileReplace(
        'metadata/checksums.json',
        textBlob(JSON.stringify(nextChecksums, null, 2), MIME_JSON),
        MIME_JSON,
      );

      log.info('drive.provider', 'writeSnapshot complete', {
        stamp,
        kind: input.kind,
        fileCount: input.files.length,
        concurrency: DRIVE_WRITE_CONCURRENCY,
        setupMs,
        uploadMs,
        verifyMs,
        publishMs: Date.now() - phaseStartedAt,
        totalMs: Date.now() - startedAt,
      });
      return {
        businessId: this.business!.providerFolderId, // caller passes their own id typically
        kind: input.kind,
        path: finalDir,
        providerFolderId: finalId,
        asOf: input.asOf,
        createdAt: nowIso(),
      };
    } catch (err) {
      // If the failure is HTTP 404 against a cached folder id (staging dir,
      // finalParent, etc.) then Drive was mutated out from under us. Purge
      // the dead id from every cache so the sync worker's next retry
      // re-resolves via ensureFolder against fresh Drive state.
      const nf = this.isDriveNotFound(err);
      if (nf) this.purgeDeadId(nf.deadId ?? stagingId);
      log.warn('drive.provider', 'writeSnapshot rollback', {
        stamp,
        kind: input.kind,
        uploadedCount: uploadedFiles.length,
        manifestMutated,
        checksumsMutated,
        deadIdPurged: nf?.deadId ?? (nf ? stagingId : null),
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      // Rollback: delete anything we uploaded into staging + drop the staging
      // folder. Previous manifest & checksums remain intact because we never
      // touched them until step 7. Best-effort — if deletes fail we surface
      // the original error.
      try {
        // Best-effort and in parallel: one failed delete must not stop the rest.
        await mapWithConcurrency(uploadedFiles, DRIVE_WRITE_CONCURRENCY, (ref) =>
          this.api.deleteFile(ref.id).catch(() => undefined),
        );
        await this.api.deleteFile(stagingId);
      } catch {
        // swallow — original error wins.
      }
      // The staging folder is gone (or about to be): never let a retry reuse its cached id,
      // whatever the original error was (a dropped connection is not a Drive 404).
      this.purgeDeadId(stagingId);
      // Restore manifest/checksums only if we already mutated them before
      // failing (shouldn't happen — step 7 is last — but paranoia is cheap).
      if (manifestMutated && prevManifestBlob) {
        await this.writeFileReplace('metadata/manifest.json', prevManifestBlob, MIME_JSON).catch(
          () => undefined,
        );
      }
      if (checksumsMutated && prevChecksumsBlob) {
        await this.writeFileReplace('metadata/checksums.json', prevChecksumsBlob, MIME_JSON).catch(
          () => undefined,
        );
      }
      throw err;
    }
  }

  async readSnapshot(handle: SnapshotHandle): Promise<SnapshotData> {
    this.assertBusiness();
    const folderId = handle.providerFolderId || (await this.resolveFolder(handle.path));
    if (!folderId) throw new Error(`snapshot folder not found: ${handle.path}`);
    const children = await this.api.listChildren(folderId);

    const startedAt = Date.now();
    const checksumsRef = children.find((c) => c.mimeType !== MIME_FOLDER && c.name === 'checksums.json');
    const manifestRef = children.find((c) => c.mimeType !== MIME_FOLDER && c.name === 'manifest.json');
    // The two small metadata files first (in parallel): the CSV reads below use the checksums.
    const [checksumsText, manifestText] = await Promise.all([
      checksumsRef ? this.api.getFileContents(checksumsRef.id).then(blobText) : null,
      manifestRef ? this.api.getFileContents(manifestRef.id).then(blobText) : null,
    ]);
    const checksums: Record<string, string> = checksumsText
      ? (JSON.parse(checksumsText) as { files?: Record<string, string> }).files ?? {}
      : {};
    const manifest: Record<string, unknown> = manifestText
      ? (JSON.parse(manifestText) as Record<string, unknown>)
      : {};

    // CSV files are independent: download them with bounded parallelism instead of one by one.
    const csvRefs = children.filter((c) => c.mimeType !== MIME_FOLDER && c.name.endsWith('.csv'));
    let reused = 0;
    const files: SnapshotData['files'] = await mapWithConcurrency(csvRefs, DRIVE_READ_CONCURRENCY, async (c) => {
      const key = blobCacheKey(c);
      const hit = key ? this.verifiedBlobs.get(key) : undefined;
      let blob: Blob;
      if (hit && Date.now() - hit.at <= VERIFIED_BLOB_TTL_MS) {
        blob = hit.blob;
        reused++;
      } else {
        blob = await this.api.getFileContents(c.id);
      }
      const sha = checksums[c.name] || (await sha256Hex(blob));
      const text = await blobText(blob);
      const rowCount = text ? text.split('\n').filter(Boolean).length - 1 : 0;
      return { name: c.name, content: blob, rowCount: Math.max(0, rowCount), sha256: sha };
    });
    this.verifiedBlobs.clear();
    log.info('drive.provider', 'readSnapshot complete', {
      path: handle.path,
      fileCount: files.length,
      reusedFromIntegrityCheck: reused,
      concurrency: DRIVE_READ_CONCURRENCY,
      durationMs: Date.now() - startedAt,
    });

    return { handle, files, manifest, checksums };
  }

  async listSnapshots(opts: { kind: SnapshotKind }): Promise<SnapshotIndex[]> {
    this.assertBusiness();
    const parentId = await this.resolveFolder(`snapshots/${opts.kind}`);
    if (!parentId) return [];
    const children = await this.api.listChildren(parentId);
    const out: SnapshotIndex[] = [];
    for (const c of children) {
      if (c.mimeType !== MIME_FOLDER) continue;
      if (c.name.startsWith('.')) continue; // .staging
      const files = await this.api.listChildren(c.id);
      const csvs = files.filter((f) => f.name.endsWith('.csv'));
      const size = files.reduce((n, f) => n + (f.size ?? 0), 0);
      const hasChecksums = files.some((f) => f.name === 'checksums.json');
      out.push({
        handle: {
          businessId: this.business!.providerFolderId,
          kind: opts.kind,
          path: `snapshots/${opts.kind}/${c.name}`,
          providerFolderId: c.id,
          asOf: c.name,
          createdAt: c.createdTime ?? nowIso(),
        },
        sizeBytes: size,
        fileCount: csvs.length,
        verified: hasChecksums,
      });
    }
    out.sort((a, b) => (a.handle.asOf < b.handle.asOf ? 1 : -1));
    return out;
  }

  // -------------------------------------------------------------------------
  // Attachments (spec §4)
  // -------------------------------------------------------------------------

  async uploadAttachment(input: UploadAttachmentInput): Promise<UploadAttachmentResult> {
    this.assertBusiness();
    if (!input.path.startsWith('attachments/')) {
      throw new Error(`attachment path must be under 'attachments/' — got '${input.path}'`);
    }
    const parts = input.path.split('/');
    if (parts.length < 3) {
      throw new Error(`attachment path must be attachments/<subdir>/<file> — got '${input.path}'`);
    }
    const subdir = parts[1];
    if (!['purchases', 'expenses', 'products', 'gstr2b', 'gst', 'logos', 'signatures'].includes(subdir)) {
      throw new Error(`attachment subdir must be purchases|expenses|products|gstr2b|gst|logos|signatures — got '${subdir}'`);
    }

    // Ensure intermediate folders exist.
    const dirPath = parts.slice(0, -1).join('/');
    const parentId = await this.ensureDir(dirPath);
    const fileName = parts[parts.length - 1];

    // Overwrite semantics: if a file with the same name already exists, we
    // update it (attachments are content-addressable in practice — see
    // upstream service naming).
    const existing = await this.api.findChildByName(parentId, fileName);
    const ref = existing
      ? await this.api.updateFileContents(existing.id, input.blob, input.mimeType)
      : await this.api.createFile({
          parentId,
          name: fileName,
          mimeType: input.mimeType,
          body: input.blob,
        });
    this.fileRefCache.set(input.path, ref);
    return { providerFileId: ref.id };
  }

  async downloadAttachment(input: DownloadAttachmentInput): Promise<Blob> {
    this.assertBusiness();
    const ref = await this.resolveFile(input.path);
    if (!ref) throw new Error(`attachment not found: ${input.path}`);
    return await this.api.getFileContents(ref.id);
  }

  // -------------------------------------------------------------------------
  // Integrity (spec §7, §27)
  // -------------------------------------------------------------------------

  async verifyIntegrity(): Promise<IntegrityReport> {
    this.assertBusiness();
    const checksumsBlob = await this.readFileIfExists('metadata/checksums.json');
    const issues: IntegrityIssue[] = [];
    let checked = 0;

    if (!checksumsBlob) {
      return {
        businessId: this.business!.providerFolderId,
        checkedAt: nowIso(),
        ok: false,
        filesChecked: 0,
        issues: [
          {
            severity: 'error',
            code: 'MISSING_CHECKSUMS',
            path: 'metadata/checksums.json',
            detail: 'checksums.json not found — snapshot may never have been created',
          },
        ],
      };
    }

    const parsed = JSON.parse(await blobText(checksumsBlob)) as {
      files?: Record<string, string>;
    };
    const startedAt = Date.now();
    this.verifiedBlobs.clear();
    let verifiedBytes = 0;
    const entries = Object.entries(parsed.files ?? {});
    checked = entries.length;

    // Resolve every file with one directory listing per folder (instead of one lookup per
    // file), then download and hash with bounded parallelism.
    const dirs = [...new Set(entries.map(([path]) => path.split('/').slice(0, -1).join('/')))];
    const listings = new Map<string, Map<string, DriveFileRef>>();
    await mapWithConcurrency(dirs, DRIVE_READ_CONCURRENCY, async (dir) => {
      const folderId = await this.resolveFolder(dir);
      const byName = new Map<string, DriveFileRef>();
      if (folderId) {
        for (const child of await this.api.listChildren(folderId)) {
          if (child.mimeType !== MIME_FOLDER) byName.set(child.name, child);
        }
      }
      listings.set(dir, byName);
    });

    const perFile = await mapWithConcurrency(entries, DRIVE_READ_CONCURRENCY, async ([path, expected]) => {
      const parts = path.split('/');
      const name = parts.pop() as string;
      const ref = listings.get(parts.join('/'))?.get(name);
      if (!ref) {
        return {
          severity: 'error' as const,
          code: 'MISSING_FILE' as const,
          path,
          detail: 'referenced by checksums.json but not present in Drive',
        };
      }
      this.fileRefCache.set(path, ref);
      const fileStartedAt = Date.now();
      const blob = await this.api.getFileContents(ref.id);
      const actual = await sha256Hex(blob);
      const cacheKey = blobCacheKey(ref);
      if (actual === expected && cacheKey && verifiedBytes + blob.size <= VERIFIED_BLOB_MAX_BYTES) {
        verifiedBytes += blob.size;
        this.verifiedBlobs.set(cacheKey, { blob, at: Date.now() });
      }
      log.debug('drive.provider', 'integrity: file checked', {
        path,
        bytes: blob.size,
        durationMs: Date.now() - fileStartedAt,
      });
      if (actual !== expected) {
        return {
          severity: 'error' as const,
          code: 'HASH_MISMATCH' as const,
          path,
          detail: `expected ${expected} got ${actual}`,
        };
      }
      return null;
    });
    for (const issue of perFile) if (issue) issues.push(issue);
    log.info('drive.provider', 'verifyIntegrity complete', {
      filesChecked: checked,
      directories: dirs.length,
      issueCount: issues.length,
      concurrency: DRIVE_READ_CONCURRENCY,
      durationMs: Date.now() - startedAt,
    });

    return {
      businessId: this.business!.providerFolderId,
      checkedAt: nowIso(),
      ok: issues.length === 0,
      filesChecked: checked,
      issues,
    };
  }

  // -------------------------------------------------------------------------
  // External change detection (spec §21)
  // -------------------------------------------------------------------------

  async getChanges(sinceToken?: string): Promise<ChangesPage> {
    this.assertBusiness();
    const vaultId = this.business!.providerFolderId;

    let token = sinceToken ?? this.changesToken;
    if (!token) {
      token = await this.api.getStartPageToken();
      this.changesToken = token;
      return { changes: [], nextToken: token };
    }

    const page = await this.api.listChanges(token);
    const changes: ExternalChange[] = [];
    for (const ch of page.changes) {
      const f = ch.file;
      // Only surface changes to files under our business folder.
      const relPath = f ? this.pathForFile(f, vaultId) : null;
      if (!relPath) continue;
      const kind: ExternalChange['changeType'] = ch.removed
        ? 'deleted'
        : f?.createdTime && f.createdTime === f.modifiedTime
          ? 'created'
          : 'modified';
      const foreign = ch.foreign ?? true;

      const classification = classifyExternalChange(relPath);
      // Ignored (metadata rewrites we caused, journal appends, etc.) → skip.
      if (classification === 'ignored') continue;

      changes.push({
        path: relPath,
        providerFileId: ch.fileId,
        changeType: kind,
        modifiedAt: f?.modifiedTime ?? ch.time ?? nowIso(),
        foreign,
      });
    }

    const nextToken = page.newStartPageToken ?? page.nextPageToken ?? token;
    this.changesToken = nextToken;
    return { changes, nextToken };
  }

  /** Classify a change per §21. Exposed for callers (UI) to route the review. */
  classifyChange(path: string): ReturnType<typeof classifyExternalChange> {
    return classifyExternalChange(path);
  }

  private pathForFile(f: DriveFileRef, vaultId: string): string | null {
    // Best-effort reverse mapping via cached refs. The Drive Changes API only
    // gives us file+parents; we rely on the cache we populated during writes.
    for (const [path, ref] of this.fileRefCache) {
      if (ref.id === f.id) return path;
    }
    // If it's not in our cache but a parent is our business folder, keep the
    // filename with an "external/" prefix so the caller can decide what to do.
    if (f.parents?.includes(vaultId)) {
      return `external/${f.name}`;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Restore (spec §25, §26)
  // -------------------------------------------------------------------------

  async restoreBusiness(opts?: {
    snapshotHandle?: SnapshotHandle;
  }): Promise<RestoreDescriptor> {
    this.assertBusiness();

    // 1. Pick a base snapshot — either the caller-provided one, or the newest
    //    verified daily snapshot.
    let base = opts?.snapshotHandle;
    if (!base) {
      const daily = await this.listSnapshots({ kind: 'daily' });
      const verified = daily.find((s) => s.verified) ?? daily[0];
      if (verified) base = verified.handle;
    }

    // 2. Determine the checkpoint (asOf) so we know which journal months to
    //    replay. Anything strictly after the snapshot's asOf must be replayed.
    const checkpoint = base?.asOf ?? '0000-00-00';
    const checkpointYear = Number(checkpoint.slice(0, 4)) || 0;
    const checkpointMonth = Number(checkpoint.slice(5, 7)) || 0;

    // 3. Enumerate journal files >= checkpoint month.
    const journalId = await this.resolveFolder('journal');
    const journalFiles: RestoreDescriptor['journalFiles'] = [];
    if (journalId) {
      const years = await this.api.listChildren(journalId);
      for (const y of years) {
        if (y.mimeType !== MIME_FOLDER) continue;
        const yn = Number(y.name);
        if (!Number.isFinite(yn) || yn < checkpointYear) continue;
        const files = await this.api.listChildren(y.id);
        for (const f of files) {
          const m = /^(\d{4})-(\d{2})\.events\.jsonl$/.exec(f.name);
          if (!m) continue;
          const fy = Number(m[1]);
          const fm = Number(m[2]);
          if (fy < checkpointYear) continue;
          if (fy === checkpointYear && fm < checkpointMonth) continue;
          const blob = await this.api.getFileContents(f.id);
          const text = await blobText(blob);
          const eventCount = text ? text.split('\n').filter(Boolean).length : 0;
          const hash = await sha256Hex(blob);
          journalFiles.push({
            path: `journal/${y.name}/${f.name}`,
            year: fy,
            month: fm,
            sha256: hash,
            eventCount,
          });
        }
      }
      journalFiles.sort((a, b) => a.year - b.year || a.month - b.month);
    }

    // Index attachment files recursively; GST imports are grouped by import id.
    const attachmentIndex: RestoreDescriptor['attachmentIndex'] = [];
    const attachmentRootId = await this.resolveFolder('attachments');
    if (attachmentRootId) {
      const walk = async (folderId: string, path: string): Promise<void> => {
        for (const child of await this.api.listChildren(folderId)) {
          const childPath = `${path}/${child.name}`;
          if (child.mimeType === MIME_FOLDER) {
            await walk(child.id, childPath);
          } else {
            this.fileRefCache.set(childPath, child);
            attachmentIndex.push({ path: childPath, providerFileId: child.id });
          }
        }
      };
      await walk(attachmentRootId, 'attachments');
    }

    return {
      businessId: this.business!.providerFolderId,
      baseSnapshot: base,
      journalFiles,
      attachmentIndex,
      generatedAt: nowIso(),
    };
  }

  // -------------------------------------------------------------------------
  // Path resolution + caches (spec §12 quota efficiency)
  // -------------------------------------------------------------------------

  private assertBusiness(): void {
    if (!this.connected) throw new Error('provider not connected');
    if (!this.business) throw new Error('initializeBusiness() must be called first');
  }

  // Drive can be mutated from outside the app (user deletes a folder in the
  // Drive UI, another device moves a file). Our in-memory caches
  // (folderIdCache / fileRefCache) keep pointing at the dead id and every
  // subsequent write returns HTTP 404. Detect that 404, purge the dead id
  // from both caches, and rethrow so the sync worker's normal backoff/retry
  // loop picks up a fresh ensureFolder round on the next attempt.
  private isDriveNotFound(err: unknown): { deadId: string | null } | null {
    if (!(err instanceof Error)) return null;
    const status = (err as Error & { status?: number }).status;
    if (status !== 404) return null;
    // Google's message format: `File not found: <id>.`
    const m = /File not found:\s*([A-Za-z0-9_-]+)/.exec(err.message);
    return { deadId: m ? m[1] : null };
  }

  private purgeDeadId(deadId: string): void {
    let purgedFolders = 0;
    for (const [path, id] of this.folderIdCache) {
      if (id === deadId) {
        this.folderIdCache.delete(path);
        purgedFolders++;
      }
    }
    let purgedFiles = 0;
    for (const [path, ref] of this.fileRefCache) {
      if (ref.id === deadId) {
        this.fileRefCache.delete(path);
        purgedFiles++;
      }
    }
    log.warn('drive.provider', 'invalidated cache entries for dead Drive id', {
      deadId,
      purgedFolders,
      purgedFiles,
    });
  }

  /** Ensure a directory (relative to the business folder) exists; return id. */
  private async ensureDir(relPath: string): Promise<string> {
    if (!this.business) throw new Error('no business');
    if (relPath === '' || relPath === '.') return this.business.providerFolderId;
    const cached = this.folderIdCache.get(relPath);
    if (cached) return cached;

    const segs = relPath.split('/').filter(Boolean);
    let parentId = this.business.providerFolderId;
    let cumulative = '';
    for (const seg of segs) {
      cumulative = cumulative ? `${cumulative}/${seg}` : seg;
      const hit = this.folderIdCache.get(cumulative);
      if (hit) {
        parentId = hit;
        continue;
      }
      const folder = await this.api.ensureFolder(parentId, seg);
      this.folderIdCache.set(cumulative, folder.id);
      parentId = folder.id;
    }
    return parentId;
  }

  private async resolveFolder(relPath: string): Promise<string | null> {
    if (!this.business) return null;
    if (relPath === '') return this.business.providerFolderId;
    const cached = this.folderIdCache.get(relPath);
    if (cached) return cached;
    const segs = relPath.split('/').filter(Boolean);
    let parentId = this.business.providerFolderId;
    let cumulative = '';
    for (const seg of segs) {
      cumulative = cumulative ? `${cumulative}/${seg}` : seg;
      const hit = this.folderIdCache.get(cumulative);
      if (hit) {
        parentId = hit;
        continue;
      }
      const found = await this.api.findChildByName(parentId, seg);
      if (!found || found.mimeType !== MIME_FOLDER) return null;
      this.folderIdCache.set(cumulative, found.id);
      parentId = found.id;
    }
    return parentId;
  }

  private async resolveFile(relPath: string): Promise<DriveFileRef | null> {
    const cached = this.fileRefCache.get(relPath);
    if (cached) return cached;
    const parts = relPath.split('/');
    const fileName = parts.pop() as string;
    const dir = parts.join('/');
    const parentId = await this.resolveFolder(dir);
    if (!parentId) return null;
    const ref = await this.api.findChildByName(parentId, fileName);
    if (!ref || ref.mimeType === MIME_FOLDER) return null;
    this.fileRefCache.set(relPath, ref);
    return ref;
  }

  private async readFileIfExists(relPath: string): Promise<Blob | null> {
    const ref = await this.resolveFile(relPath);
    if (!ref) return null;
    return await this.api.getFileContents(ref.id);
  }

  private async writeFileIfMissing(relPath: string, body: Blob, mimeType: string): Promise<void> {
    const existing = await this.resolveFile(relPath);
    if (existing) return;
    const parts = relPath.split('/');
    const fileName = parts.pop() as string;
    const parentId = await this.ensureDir(parts.join('/'));
    const created = await this.api.createFile({ parentId, name: fileName, mimeType, body });
    this.fileRefCache.set(relPath, created);
  }

  private async writeFileReplace(relPath: string, body: Blob, mimeType: string): Promise<void> {
    const existing = await this.resolveFile(relPath);
    if (existing) {
      const updated = await this.api.updateFileContents(existing.id, body, mimeType);
      this.fileRefCache.set(relPath, updated);
      return;
    }
    const parts = relPath.split('/');
    const fileName = parts.pop() as string;
    const parentId = await this.ensureDir(parts.join('/'));
    const created = await this.api.createFile({ parentId, name: fileName, mimeType, body });
    this.fileRefCache.set(relPath, created);
  }
}

// Exported helper for tests / restore module.
export { classifyExternalChange, joinPath, FINANCIALLY_DANGEROUS_FILES, SAFE_IMPORTABLE_FILES };
