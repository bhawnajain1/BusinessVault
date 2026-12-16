/**
 * Logo / signature images must survive backup + restore.
 *
 * Image bytes are never part of the CSV snapshot: they ship as `attachment_upload` jobs and
 * restore has to download them again. This drives the same pieces the app uses (queue backfill,
 * provider upload, snapshot build, rebuildFromDrive) against a local-folder backup.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Blob as NodeBlob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import { BusinessVaultDB } from '../../src/db/database';
import type { Attachment, Business } from '../../src/db/types';
import { buildSnapshotInput } from '../../src/sync/buildSnapshotInput';
import { LocalFolderStorageProvider } from '../../src/storage/LocalFolderStorageProvider';
import { rebuildFromDrive } from '../../src/restore/rebuildFromDrive';
import { enqueueMissingProfileImageUploads } from '../../src/domain/attachmentBackup';

(globalThis as unknown as { Blob: typeof NodeBlob }).Blob = NodeBlob;
process.env.NODE_ENV = 'test';

const BID = 'profile-image-business';
const NOW = '2026-12-16T10:00:00.000Z';

function business(): Business {
  return {
    id: BID, name: 'Image Test Traders', legal_name: 'Image Test Traders', gstin: '27AABCU9603R1ZM', pan: 'AABCU9603R',
    address_line1: '1 Road', address_line2: '', city: 'Mumbai', state: 'Maharashtra', state_code: '27', pincode: '400001',
    country: 'IN', phone: '9000000000', email: 'a@example.test', financial_year_start_month: 4, current_financial_year: '2026-27',
    currency: 'INR', logo_ref: 'logo-1', signature_ref: 'sig-2', show_signature_on_invoice: 1, invoice_prefix: 'INV-', invoice_next_seq: 1,
    default_invoice_terms: '', sales_return_next_seq: 1, drive_folder_id: null, drive_connected_email: null, schema_version: 13,
    created_at: NOW, updated_at: NOW, entity_version: 1,
  };
}

const IMAGES: Array<{ id: string; refType: 'logo' | 'signature'; dir: string; text: string }> = [
  { id: 'logo-1', refType: 'logo', dir: 'logos', text: 'LOGO-BYTES' },
  { id: 'sig-1', refType: 'signature', dir: 'signatures', text: 'OLD-SIGNATURE-BYTES' },
  { id: 'sig-2', refType: 'signature', dir: 'signatures', text: 'CURRENT-SIGNATURE-BYTES' },
];

function attachment(image: (typeof IMAGES)[number], withBlob = true): Attachment {
  return {
    id: image.id, business_id: BID, ref_type: image.refType, ref_id: BID, filename: `${image.id}.png`, mime_type: 'image/png',
    size_bytes: image.text.length, checksum: createHash('sha256').update(image.text).digest('hex'),
    blob: withBlob ? new NodeBlob([image.text], { type: 'image/png' }) as unknown as Blob : null,
    drive_file_id: null, logical_path: `attachments/${image.dir}/${image.id}`, created_at: NOW, updated_at: NOW,
  };
}

async function textOf(blob: Blob | null | undefined): Promise<string | null> {
  return blob ? (blob as unknown as NodeBlob).text() : null;
}

describe('logo and signature backup + restore', () => {
  let root: string;
  let sourceDb: BusinessVaultDB;
  let restoredDb: BusinessVaultDB;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'bv-profile-images-'));
    sourceDb = new BusinessVaultDB(`bv-profile-source-${ulid()}`);
    restoredDb = new BusinessVaultDB(`bv-profile-restored-${ulid()}`);
    await sourceDb.open();
    await restoredDb.open();
    await sourceDb.businesses.add(business());
    await sourceDb.attachments.bulkAdd(IMAGES.map((i) => attachment(i)));
  });

  afterEach(async () => {
    sourceDb.close();
    restoredDb.close();
    await sourceDb.delete().catch(() => undefined);
    await restoredDb.delete().catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true });
  });

  async function backup(opts: { uploadImages: boolean }): Promise<void> {
    const provider = new LocalFolderStorageProvider();
    await provider.connect({ kind: 'local-folder', rootPath: root });
    await provider.initializeBusiness({ businessId: BID, businessName: business().name });
    if (opts.uploadImages) {
      // What the sync worker does for each queued attachment_upload job.
      for (const job of await sourceDb.sync_queue.toArray()) {
        const row = await sourceDb.attachments.get((job.payload as { attachmentId: string }).attachmentId);
        await provider.uploadAttachment({ path: row!.logical_path, blob: row!.blob!, mimeType: row!.mime_type });
      }
    }
    await provider.writeSnapshot(await buildSnapshotInput(sourceDb, BID, business().name, 'ondemand', '2026-12-16T10-00-00.000Z'));
    await provider.disconnect();
  }

  const restore = () =>
    rebuildFromDrive(new LocalFolderStorageProvider(), { db: restoredDb, providerConfig: { kind: 'local-folder', rootPath: root } });

  it('queues each unshipped logo/signature once and brings every image back after a restore', async () => {
    expect(await enqueueMissingProfileImageUploads(sourceDb, BID)).toBe(3);
    expect(await enqueueMissingProfileImageUploads(sourceDb, BID)).toBe(0); // idempotent
    await backup({ uploadImages: true });

    const report = await restore();
    expect(report.diagnostics.ok).toBe(true);
    for (const image of IMAGES) {
      expect(await textOf((await restoredDb.attachments.get(image.id))?.blob)).toBe(image.text);
    }
  });

  it('keeps this browser\'s own copy when restoring over existing data, even if the backup has no images', async () => {
    await backup({ uploadImages: false }); // an old backup made before images were shipped
    // Restore into the SAME database that still holds the bytes.
    const report = await rebuildFromDrive(new LocalFolderStorageProvider(), { db: sourceDb, providerConfig: { kind: 'local-folder', rootPath: root } });
    expect(report.diagnostics.issues.some((i) => i.code === 'ATTACHMENT_FILES_MISSING')).toBe(false);
    expect(await textOf((await sourceDb.attachments.get('sig-2'))?.blob)).toBe('CURRENT-SIGNATURE-BYTES');
  });

  it('still restores, and reports the missing images, when the backup never contained them', async () => {
    await backup({ uploadImages: false });
    const report = await restore();
    const issue = report.diagnostics.issues.find((i) => i.code === 'ATTACHMENT_FILES_MISSING');
    expect(issue?.severity).toBe('warning');
    expect(await restoredDb.businesses.get(BID)).toBeTruthy();
    expect((await restoredDb.attachments.get('logo-1'))?.blob ?? null).toBeNull();
  });
});
