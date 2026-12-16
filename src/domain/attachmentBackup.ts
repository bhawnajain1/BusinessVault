import { ulid } from 'ulid';
import type { BusinessVaultDB } from '../db/database';
import type { Attachment } from '../db/types';
import type { CustomerStorageProvider } from '../storage/CustomerStorageProvider';
import { mapWithConcurrency } from '../lib/concurrency';
import { log } from '../lib/log';

/** Image assets users upload in Settings. They live only in IndexedDB until shipped to the backup folder. */
const PROFILE_IMAGE_REF_TYPES = new Set(['logo', 'signature']);

/**
 * Queues an `attachment_upload` job for every logo/signature image that holds local bytes
 * but has not been shipped yet. Idempotent: skips images that already have a pending/running
 * upload job. Returns how many jobs were added.
 */
export async function enqueueMissingProfileImageUploads(
  db: BusinessVaultDB,
  businessId: string,
): Promise<number> {
  const rows = await db.attachments.where('business_id').equals(businessId).toArray();
  const unshipped = rows.filter((a) => PROFILE_IMAGE_REF_TYPES.has(a.ref_type) && a.blob && !a.drive_file_id);
  if (unshipped.length === 0) return 0;
  const jobs = await db.sync_queue.where('business_id').equals(businessId).toArray();
  const queued = new Set(
    jobs
      .filter((j) => j.kind === 'attachment_upload' && (j.status === 'pending' || j.status === 'running'))
      .map((j) => (j.payload as { attachmentId?: string } | null)?.attachmentId),
  );
  const now = new Date().toISOString();
  let added = 0;
  for (const attachment of unshipped) {
    if (queued.has(attachment.id)) continue;
    await db.sync_queue.add({
      id: ulid(),
      business_id: businessId,
      kind: 'attachment_upload',
      payload: { attachmentId: attachment.id },
      status: 'pending',
      attempts: 0,
      max_attempts: 12,
      next_attempt_at: now,
      last_error: null,
      created_at: now,
      updated_at: now,
    });
    added++;
  }
  if (added > 0) {
    log.info('attachment.backup', 'queued unshipped logo/signature uploads', { businessId, added });
  }
  return added;
}

export interface AttachmentHydrationResult {
  restored: number;
  keptLocal: number;
  missing: Array<{ id: string; refType: string; logicalPath: string; reason: string }>;
}

async function sha256HexOfBlob(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Backup CSVs carry attachment metadata only (never the image bytes). After a restore, give every
 * attachment row without bytes its image back: first from a copy this browser already held (same id
 * and checksum), otherwise by downloading `logical_path` from the backup folder and verifying
 * size and checksum. A file that cannot be recovered is reported, never fatal.
 */
export async function hydrateAttachmentBlobs(args: {
  db: BusinessVaultDB;
  businessId: string;
  provider: CustomerStorageProvider;
  localBlobs: ReadonlyMap<string, Pick<Attachment, 'blob' | 'checksum'>>;
}): Promise<AttachmentHydrationResult> {
  const { db, businessId, provider, localBlobs } = args;
  const rows = await db.attachments.where('business_id').equals(businessId).toArray();
  const result: AttachmentHydrationResult = { restored: 0, keptLocal: 0, missing: [] };
  const needBytes = rows.filter((a) => !a.blob && a.logical_path);
  await mapWithConcurrency(needBytes, 4, async (attachment) => {
    const local = localBlobs.get(attachment.id);
    if (local?.blob && (!attachment.checksum || local.checksum === attachment.checksum)) {
      await db.attachments.put({ ...attachment, blob: local.blob });
      result.keptLocal++;
      return;
    }
    try {
      const blob = await provider.downloadAttachment({ path: attachment.logical_path });
      if (attachment.size_bytes && blob.size !== attachment.size_bytes) {
        throw new Error(`size mismatch: expected ${attachment.size_bytes}, got ${blob.size}`);
      }
      if (attachment.checksum && (await sha256HexOfBlob(blob)) !== attachment.checksum) {
        throw new Error('checksum mismatch');
      }
      await db.attachments.put({ ...attachment, blob });
      result.restored++;
    } catch (err) {
      result.missing.push({
        id: attachment.id,
        refType: attachment.ref_type,
        logicalPath: attachment.logical_path,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  });
  log.info('attachment.backup', 'attachment bytes recovered after restore', {
    businessId,
    restored: result.restored,
    keptLocal: result.keptLocal,
    missing: result.missing.length,
  });
  return result;
}
