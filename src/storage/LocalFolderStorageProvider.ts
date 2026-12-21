/**
 * LocalFolderStorageProvider — spec §32 "future providers".
 *
 * Writes the BusinessVault folder layout to a real folder on disk:
 *   - Browser: File System Access API (window.showDirectoryPicker), handle
 *     persisted in IndexedDB under 'local-folder-handle'.
 *   - Node (tests only): node:fs/promises rooted at rootPath from the config,
 *     enabled when window.showDirectoryPicker is undefined and NODE_ENV==='test'.
 *
 * Same folder layout as the Google Drive provider:
 *   BusinessVault - <BusinessName>/
 *     README.txt
 *     metadata/{manifest.json, schema.json, sync-state.json, checksums.json}
 *     current/*.csv
 *     journal/YYYY/YYYY-MM.events.jsonl
 *     invoices/  attachments/  reports/
 *     snapshots/{daily,monthly,annual,ondemand}/<asOf>/
 *     .staging/   (transient, used for atomic snapshot writes)
 */

import type {
  ChangesPage,
  ConnectionStatus,
  CustomerStorageProvider,
  DiscoveredBusinessOnProvider,
  DownloadAttachmentInput,
  ExternalChange,
  InitResult,
  InitializeBusinessInput,
  IntegrityReport,
  IntegrityIssue,
  ProviderConfig,
  ReadJournalOpts,
  RestoreDescriptor,
  SnapshotCsvFile,
  SnapshotData,
  SnapshotHandle,
  SnapshotIndex,
  SnapshotKind,
  SyncEvent,
  UploadAttachmentInput,
  UploadAttachmentResult,
  WriteJournalResult,
  WriteSnapshotInput,
} from './CustomerStorageProvider';
import { canonicalJson, GENESIS_HASH, sha256Hex as sha256Event } from '../journal/event';

// ---------------------------------------------------------------------------
// Tiny FS abstraction — one implementation over FileSystemDirectoryHandle,
// another over node:fs/promises. Both speak "posix-ish" relative paths.
// ---------------------------------------------------------------------------

interface FsBackend {
  readonly kind: 'fsapi' | 'node';
  readonly rootLabel: string; // for logging / folderPath
  readFile(path: string): Promise<Uint8Array>;
  readFileText(path: string): Promise<string>;
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  appendFile(path: string, data: Uint8Array | string): Promise<void>;
  exists(path: string): Promise<boolean>;
  mkdirp(path: string): Promise<void>;
  list(path: string): Promise<Array<{ name: string; kind: 'file' | 'directory' }>>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  stat(path: string): Promise<{ size: number; mtime: string }>;
}

// ------------------------------- Node backend ------------------------------

function makeNodeBackend(rootPath: string): FsBackend {
  // Lazy-require so browser bundles don't pull node built-ins.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fsp = require('node:fs/promises') as typeof import('node:fs/promises');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const nodePath = require('node:path') as typeof import('node:path');

  const abs = (p: string): string => {
    const normalized = validateRelativePath(p);
    const root = nodePath.resolve(rootPath);
    const target = nodePath.resolve(root, normalized || '.');
    if (target !== root && !target.startsWith(`${root}${nodePath.sep}`)) {
      throw new Error(`Path escapes selected backup folder: ${p}`);
    }
    return target;
  };

  return {
    kind: 'node',
    rootLabel: rootPath,

    async readFile(p) {
      const buf = await fsp.readFile(abs(p));
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },
    async readFileText(p) {
      return await fsp.readFile(abs(p), 'utf8');
    },
    async writeFile(p, data) {
      await fsp.mkdir(nodePath.dirname(abs(p)), { recursive: true });
      const payload = typeof data === 'string' ? data : Buffer.from(data);
      await fsp.writeFile(abs(p), payload);
    },
    async appendFile(p, data) {
      await fsp.mkdir(nodePath.dirname(abs(p)), { recursive: true });
      const payload = typeof data === 'string' ? data : Buffer.from(data);
      await fsp.appendFile(abs(p), payload);
    },
    async exists(p) {
      try {
        await fsp.stat(abs(p));
        return true;
      } catch {
        return false;
      }
    },
    async mkdirp(p) {
      await fsp.mkdir(abs(p), { recursive: true });
    },
    async list(p) {
      const entries = await fsp.readdir(abs(p), { withFileTypes: true });
      return entries.map((e) => ({
        name: e.name,
        kind: e.isDirectory() ? ('directory' as const) : ('file' as const),
      }));
    },
    async rename(from, to) {
      await fsp.mkdir(nodePath.dirname(abs(to)), { recursive: true });
      await fsp.rename(abs(from), abs(to));
    },
    async remove(p) {
      await fsp.rm(abs(p), { recursive: true, force: true });
    },
    async stat(p) {
      const s = await fsp.stat(abs(p));
      return { size: s.size, mtime: s.mtime.toISOString() };
    },
  };
}

// ----------------------------- FS Access backend --------------------------

type DirHandle = FileSystemDirectoryHandle;

function makeFsApiBackend(root: DirHandle): FsBackend {
  async function resolveDir(path: string, create: boolean): Promise<DirHandle> {
    const safePath = validateRelativePath(path);
    if (safePath === '') return root;
    // File System Access rejects '.' as a directory name. Directly selected
    // business folders use '.' as their provider-relative root path, so drop
    // dot segments before resolving the remaining path.
    const parts = safePath.split('/');
    if (parts.length === 0) return root;
    let cur: DirHandle = root;
    for (const part of parts) {
      cur = await cur.getDirectoryHandle(part, { create });
    }
    return cur;
  }

  function splitParent(path: string): { dir: string; name: string } {
    const idx = path.lastIndexOf('/');
    if (idx < 0) return { dir: '', name: path };
    return { dir: path.slice(0, idx), name: path.slice(idx + 1) };
  }

  async function getFile(path: string, create: boolean): Promise<FileSystemFileHandle> {
    const { dir, name } = splitParent(path);
    const d = await resolveDir(dir, create);
    return await d.getFileHandle(name, { create });
  }

  return {
    kind: 'fsapi',
    rootLabel: root.name,

    async readFile(p) {
      const fh = await getFile(p, false);
      const f = await fh.getFile();
      return new Uint8Array(await f.arrayBuffer());
    },
    async readFileText(p) {
      const fh = await getFile(p, false);
      const f = await fh.getFile();
      return await f.text();
    },
    async writeFile(p, data) {
      const fh = await getFile(p, true);
      const w = await fh.createWritable({ keepExistingData: false });
      const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(data);
      await w.write(bytes.slice().buffer as ArrayBuffer);
      await w.close();
    },
    async appendFile(p, data) {
      const fh = await getFile(p, true);
      const f = await fh.getFile();
      const size = f.size;
      // keepExistingData:true + seek(size) is the FSA-blessed append.
      const w = await fh.createWritable({ keepExistingData: true });
      await w.seek(size);
      const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(data);
      await w.write(bytes.slice().buffer as ArrayBuffer);
      await w.close();
    },
    async exists(p) {
      try {
        const { dir, name } = splitParent(p);
        const d = await resolveDir(dir, false);
        try {
          await d.getFileHandle(name);
          return true;
        } catch {
          try {
            await d.getDirectoryHandle(name);
            return true;
          } catch {
            return false;
          }
        }
      } catch {
        return false;
      }
    },
    async mkdirp(p) {
      await resolveDir(p, true);
    },
    async list(p) {
      const d = await resolveDir(p, false);
      const out: Array<{ name: string; kind: 'file' | 'directory' }> = [];
      // Iterator API on FileSystemDirectoryHandle.
      const anyD = d as unknown as {
        entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
      };
      for await (const [name, handle] of anyD.entries()) {
        out.push({ name, kind: handle.kind === 'directory' ? 'directory' : 'file' });
      }
      return out;
    },
    async rename(from, to) {
      // FSA has no rename. Detect whether `from` is a file or a directory
      // (writeSnapshot renames whole staging dirs; other callers rename
      // single files) and copy-then-delete accordingly.
      const { dir: fromDir, name: fromName } = splitParent(from);
      const fromParent = await resolveDir(fromDir, false);
      let isDir = false;
      try {
        await fromParent.getDirectoryHandle(fromName);
        isDir = true;
      } catch {
        // Fall through: treat as file.
      }

      if (!isDir) {
        const fh = await getFile(from, false);
        const f = await fh.getFile();
        const bytes = new Uint8Array(await f.arrayBuffer());
        const toFh = await getFile(to, true);
        const w = await toFh.createWritable({ keepExistingData: false });
        await w.write(bytes.slice().buffer as ArrayBuffer);
        await w.close();
        await fromParent.removeEntry(fromName);
        return;
      }

      // Directory rename: copy every entry (recursively) into a freshly
      // created destination, then remove the source. mkdirp both roots so
      // the copy starts against a clean, existing directory on either end.
      async function copyDir(srcPath: string, dstPath: string): Promise<void> {
        await resolveDir(dstPath, true);
        const src = await resolveDir(srcPath, false);
        const anyS = src as unknown as {
          entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
        };
        for await (const [name, handle] of anyS.entries()) {
          const childSrc = srcPath ? `${srcPath}/${name}` : name;
          const childDst = dstPath ? `${dstPath}/${name}` : name;
          if (handle.kind === 'directory') {
            await copyDir(childSrc, childDst);
          } else {
            const fh = handle as FileSystemFileHandle;
            const f = await fh.getFile();
            const bytes = new Uint8Array(await f.arrayBuffer());
            const toFh = await getFile(childDst, true);
            const w = await toFh.createWritable({ keepExistingData: false });
            await w.write(bytes.slice().buffer as ArrayBuffer);
            await w.close();
          }
        }
      }

      await copyDir(from, to);
      await fromParent.removeEntry(fromName, { recursive: true });
    },
    async remove(p) {
      const { dir, name } = splitParent(p);
      const d = await resolveDir(dir, false);
      await d.removeEntry(name, { recursive: true });
    },
    async stat(p) {
      const fh = await getFile(p, false);
      const f = await fh.getFile();
      return { size: f.size, mtime: new Date(f.lastModified).toISOString() };
    },
  };
}

// ---------------------------------------------------------------------------
// Handle persistence (browser only). Test bundles never touch this.
// ---------------------------------------------------------------------------

const HANDLE_DB = 'businessvault-local-folder';
const HANDLE_STORE = 'handles';
const HANDLE_KEY = 'local-folder-handle';

function isBrowserWithFsApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown })
      .showDirectoryPicker === 'function'
  );
}

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(HANDLE_DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(HANDLE_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveHandle(handle: DirHandle): Promise<void> {
  const db = await openHandleDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(HANDLE_STORE, 'readwrite');
    tx.objectStore(HANDLE_STORE).put(handle, HANDLE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function peekSavedHandle(): Promise<DirHandle | null> {
  if (!isBrowserWithFsApi()) return null;
  try {
    return await loadSavedHandle();
  } catch {
    return null;
  }
}

export async function queryHandlePermission(
  handle: DirHandle,
): Promise<PermissionState> {
  const anyH = handle as unknown as {
    queryPermission?: (o: { mode: 'readwrite' }) => Promise<PermissionState>;
  };
  if (!anyH.queryPermission) return 'granted';
  return await anyH.queryPermission({ mode: 'readwrite' });
}

async function loadSavedHandle(): Promise<DirHandle | null> {
  const db = await openHandleDb();
  const h = await new Promise<DirHandle | null>((resolve, reject) => {
    const tx = db.transaction(HANDLE_STORE, 'readonly');
    const req = tx.objectStore(HANDLE_STORE).get(HANDLE_KEY);
    req.onsuccess = () => resolve((req.result as DirHandle | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return h;
}

async function reRequestPermission(handle: DirHandle): Promise<boolean> {
  const anyH = handle as unknown as {
    queryPermission?: (o: { mode: 'readwrite' }) => Promise<PermissionState>;
    requestPermission?: (o: { mode: 'readwrite' }) => Promise<PermissionState>;
  };
  if (!anyH.queryPermission || !anyH.requestPermission) return true;
  const q = await anyH.queryPermission({ mode: 'readwrite' });
  if (q === 'granted') return true;
  const r = await anyH.requestPermission({ mode: 'readwrite' });
  return r === 'granted';
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function safeBusinessSlug(name: string): string {
  // Keep it human-readable but filesystem-safe.
  const slug = name.trim().replace(/[/\\:*?"<>|]/g, '_');
  if (!slug || slug === '.' || slug === '..') {
    throw new Error('Business name cannot resolve to an unsafe backup folder name');
  }
  return slug;
}

function validateRelativePath(path: string): string {
  if (path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw new Error(`Backup path must be relative: ${path}`);
  }
  const parts = path.split('/');
  if (parts.some((part) => part === '..')) {
    throw new Error(`Backup path traversal rejected: ${path}`);
  }
  return parts.filter((part) => part && part !== '.').join('/');
}

function journalPathFor(businessFolder: string, ts: string): {
  year: number;
  month: number;
  path: string;
} {
  const d = new Date(ts);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const mm = month < 10 ? '0' + month : String(month);
  return {
    year,
    month,
    path: `${businessFolder}/journal/${year}/${year}-${mm}.events.jsonl`,
  };
}

async function blobToBytes(blob: Blob): Promise<Uint8Array> {
  // jsdom < 21 lacks Blob.prototype.arrayBuffer / .stream. Fall back to
  // FileReader, then to reading .parts via a Response, then error.
  if (typeof (blob as unknown as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  if (typeof Response !== 'undefined') {
    const ab = await new Response(blob).arrayBuffer();
    return new Uint8Array(ab);
  }
  throw new Error('blobToBytes: no way to read Blob in this environment');
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = (globalThis.crypto as Crypto | undefined)?.subtle;
  if (!subtle) throw new Error('SubtleCrypto unavailable');
  // Copy into a plain ArrayBuffer to satisfy the DOM lib type (TS 5.9 tightened
  // Uint8Array<ArrayBufferLike> vs ArrayBufferView<ArrayBuffer>).
  const abuf = bytes.slice().buffer as ArrayBuffer;
  const buf = await subtle.digest('SHA-256', abuf);
  const view = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    const b = view[i];
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

const README_TEMPLATE = (businessName: string) =>
  `BusinessVault backup folder — ${businessName}

This folder is the customer-owned durable store for BusinessVault.
Layout:
  metadata/     manifest.json, schema.json, sync-state.json, checksums.json
  current/      Latest snapshot CSVs (portable, human-readable)
  journal/      Immutable event log — the source of truth for sync
  invoices/     Generated PDFs
  attachments/  Uploaded documents
  reports/      Exported reports
  snapshots/    Daily / monthly / annual point-in-time snapshots

Do NOT edit files here by hand — the event journal is authoritative and
CSVs will be regenerated on the next sync.
`;

// ---------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------

interface BusinessLocation {
  businessId: string;
  businessName: string;
  folderPath: string; // e.g. 'BusinessVault - Acme Traders'
}

export class LocalFolderStorageProvider implements CustomerStorageProvider {
  private fs: FsBackend | null = null;
  private config: ProviderConfig | null = null;
  private connected = false;
  private business: BusinessLocation | null = null;
  private connectError: string | undefined;
  private injectedHandle: DirHandle | null = null;
  private journalWriteTail: Promise<void> = Promise.resolve();

  /** Pre-seed the folder handle from a click-gesture call, bypassing the
   *  saved-handle silent-reuse path. connect() will use this handle instead
   *  of calling showDirectoryPicker() itself. */
  setDirectoryHandle(handle: DirHandle): void {
    this.injectedHandle = handle;
  }

  async connect(config: ProviderConfig): Promise<void> {
    if (config.kind !== 'local-folder') {
      throw new Error(
        `LocalFolderStorageProvider: expected kind 'local-folder', got '${config.kind}'`,
      );
    }
    this.config = config;

    try {
      if (isBrowserWithFsApi()) {
        let handle: DirHandle | null = this.injectedHandle;
        if (!handle) {
          handle = await loadSavedHandle();
          if (handle) {
            const ok = await reRequestPermission(handle);
            if (!ok) throw new Error('Permission to the saved folder was denied');
          } else {
            const picker = (window as unknown as {
              showDirectoryPicker: (o?: {
                mode?: 'readwrite';
              }) => Promise<DirHandle>;
            }).showDirectoryPicker;
            handle = await picker({ mode: 'readwrite' });
          }
        }
        await saveHandle(handle);
        this.fs = makeFsApiBackend(handle);
      } else if (
        typeof window === 'undefined' ||
        // Vitest sets NODE_ENV to 'test' by default.
        (typeof process !== 'undefined' && process.env?.NODE_ENV === 'test')
      ) {
        // Node fallback for tests / SSR.
        if (!config.rootPath) {
          throw new Error('rootPath is required for local-folder outside the browser');
        }
        this.fs = makeNodeBackend(config.rootPath);
        await this.fs.mkdirp('');
      } else {
        throw new Error('showDirectoryPicker is unavailable in this browser');
      }

      this.connected = true;
      this.connectError = undefined;
    } catch (err) {
      this.connected = false;
      this.connectError = (err as Error).message;
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.fs = null;
    this.connected = false;
    this.business = null;
    this.config = null;
  }

  async connectionStatus(): Promise<ConnectionStatus> {
    if (this.connectError) {
      return { state: 'ERROR', error: this.connectError };
    }
    if (!this.connected || !this.fs) {
      return { state: 'DISCONNECTED' };
    }
    return {
      state: 'CONNECTED',
      account: this.fs.rootLabel,
      folderPath: this.business?.folderPath,
    };
  }

  async initializeBusiness(input: InitializeBusinessInput): Promise<InitResult> {
    const fs = this.requireFs();
    const slug = safeBusinessSlug(input.businessName);
    // New businesses get an independent top-level folder. The rooted and
    // legacy layouts remain readable so existing backups can still restore.
    //   (a) canonical: <root>/BusinessVault - <slug>/…
    //   (b) rooted:    <root>/<slug>/… (user picked that business folder)
    // Reuse whichever already has data; otherwise create (a).
    const canonicalPath = `BusinessVault - ${slug}`;
    const legacyPath = `BusinessVault/${slug}`;
    const rootedPath = slug;
    let folderPath: string;
    // The picker may point directly at the extracted business folder. In that
    // layout metadata/manifest.json is at the provider root.
    if (await fs.exists('metadata/manifest.json')) {
      folderPath = '.';
    } else if (await fs.exists(`${rootedPath}/metadata/manifest.json`)) {
      folderPath = rootedPath;
    } else if (await fs.exists(`${legacyPath}/metadata/manifest.json`)) {
      folderPath = legacyPath;
    } else {
      folderPath = canonicalPath;
    }

    const reused = await fs.exists(folderPath);

    if (reused && (await fs.exists(`${folderPath}/metadata/manifest.json`))) {
      let existingManifest: { businessId?: string };
      try {
        existingManifest = JSON.parse(
          await fs.readFileText(`${folderPath}/metadata/manifest.json`),
        ) as { businessId?: string };
      } catch {
        throw new Error('Existing backup manifest is invalid JSON');
      }
      if (existingManifest.businessId && existingManifest.businessId !== input.businessId) {
        throw new Error('Existing backup folder belongs to a different business');
      }
    }

    // Full folder tree.
    const dirs = [
      folderPath,
      `${folderPath}/metadata`,
      `${folderPath}/current`,
      `${folderPath}/journal`,
      `${folderPath}/invoices`,
      `${folderPath}/attachments`,
      `${folderPath}/reports`,
      `${folderPath}/snapshots`,
      `${folderPath}/snapshots/daily`,
      `${folderPath}/snapshots/monthly`,
      `${folderPath}/snapshots/annual`,
      `${folderPath}/snapshots/ondemand`,
      `${folderPath}/.staging`,
    ];
    for (const d of dirs) await fs.mkdirp(d);

    // README + metadata seeds (don't clobber existing manifest).
    const readmePath = `${folderPath}/README.txt`;
    if (!(await fs.exists(readmePath))) {
      await fs.writeFile(readmePath, README_TEMPLATE(input.businessName));
    }

    const manifestPath = `${folderPath}/metadata/manifest.json`;
    const createdAt = new Date().toISOString();
    if (!(await fs.exists(manifestPath))) {
      const manifest = {
        businessId: input.businessId,
        businessName: input.businessName,
        schemaVersion: 1,
        createdAt,
        provider: 'local-folder',
      };
      await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    }

    const schemaPath = `${folderPath}/metadata/schema.json`;
    if (!(await fs.exists(schemaPath))) {
      await fs.writeFile(
        schemaPath,
        JSON.stringify({ schemaVersion: 1, entities: [] }, null, 2),
      );
    }

    const syncStatePath = `${folderPath}/metadata/sync-state.json`;
    if (!(await fs.exists(syncStatePath))) {
      await fs.writeFile(
        syncStatePath,
        JSON.stringify(
          { lastSyncedEventId: null, lastSyncAt: null, deviceIds: [] },
          null,
          2,
        ),
      );
    }

    const checksumsPath = `${folderPath}/metadata/checksums.json`;
    if (!(await fs.exists(checksumsPath))) {
      await fs.writeFile(checksumsPath, JSON.stringify({}, null, 2));
    }

    this.business = {
      businessId: input.businessId,
      businessName: input.businessName,
      folderPath,
    };

    return {
      businessId: input.businessId,
      folderPath,
      providerFolderId: folderPath, // local-folder has no separate id
      reused,
      createdAt,
    };
  }

  async writeJournalEvents(events: SyncEvent[]): Promise<WriteJournalResult> {
    // Keep read/append/write journal updates atomic from the provider's point
    // of view, even when multiple sync jobs flush concurrently.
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
    const fs = this.requireFs();
    if (events.length === 0) {
      return { written: 0, duplicates: [], journalPath: '' };
    }
    const business = this.requireBusiness(events[0].business_id);

    // Bucket events by YYYY-MM.
    const buckets = new Map<string, { path: string; events: SyncEvent[] }>();
    for (const e of events) {
      if (e.business_id !== business.businessId) {
        throw new Error(
          `writeJournalEvents: mixed business_id (${e.business_id} != ${business.businessId})`,
        );
      }
      const jp = journalPathFor(business.folderPath, e.timestamp);
      const key = jp.path;
      let b = buckets.get(key);
      if (!b) {
        b = { path: key, events: [] };
        buckets.set(key, b);
      }
      b.events.push(e);
    }

    let written = 0;
    const duplicates: string[] = [];
    let lastPath = '';
    for (const { path, events: bucketEvents } of buckets.values()) {
      // Idempotency: read existing event_ids in this file.
      const seen = new Set<string>();
      if (await fs.exists(path)) {
        const existing = await fs.readFileText(path);
        for (const line of existing.split('\n')) {
          if (!line) continue;
          const idx = line.indexOf('"event_id"');
          if (idx < 0) continue;
          try {
            const parsed = JSON.parse(line) as { event_id?: string };
            if (parsed.event_id) seen.add(parsed.event_id);
          } catch {
            // skip malformed
          }
        }
      }

      const toAppend: string[] = [];
      for (const e of bucketEvents) {
        if (seen.has(e.event_id)) {
          duplicates.push(e.event_id);
          continue;
        }
        seen.add(e.event_id);
        toAppend.push(JSON.stringify(e));
      }
      if (toAppend.length > 0) {
        await fs.appendFile(path, toAppend.join('\n') + '\n');
        written += toAppend.length;
      }
      lastPath = path;
    }

    return { written, duplicates, journalPath: lastPath };
  }

  // Append durable log lines to logs/YYYY-MM-DD.jsonl inside the business
  // folder. Used by src/lib/log.ts to mirror the IndexedDB debug_logs table
  // to disk so a user can zip and share their diagnostic bundle. Best-effort:
  // if this throws, the log module swallows and keeps the Dexie copy.
  async appendLogLines(lines: string[]): Promise<void> {
    if (lines.length === 0) return;
    const fs = this.requireFs();
    // The business context is set at initializeBusiness time. If it's not
    // set yet (worker hasn't adopted the provider), silently drop — we're
    // pre-provider, before there's a customer folder to write into.
    if (!this.business) return;
    const today = new Date().toISOString().slice(0, 10);
    const path = `${this.business.folderPath}/logs/${today}.jsonl`;
    await fs.appendFile(path, lines.join('\n') + '\n');
  }

  async readJournalEvents(opts: ReadJournalOpts): Promise<SyncEvent[]> {
    const fs = this.requireFs();
    const business = this.requireBusiness(opts.businessId);

    const files: string[] = [];
    if (opts.year != null && opts.month != null) {
      const mm = opts.month < 10 ? '0' + opts.month : String(opts.month);
      files.push(`${business.folderPath}/journal/${opts.year}/${opts.year}-${mm}.events.jsonl`);
    } else {
      const journalRoot = `${business.folderPath}/journal`;
      if (!(await fs.exists(journalRoot))) return [];
      const years = await fs.list(journalRoot);
      for (const y of years) {
        if (y.kind !== 'directory') continue;
        const months = await fs.list(`${journalRoot}/${y.name}`).catch(() => []);
        for (const m of months) {
          if (m.kind === 'file' && m.name.endsWith('.events.jsonl')) {
            files.push(`${journalRoot}/${y.name}/${m.name}`);
          }
        }
      }
      files.sort();
    }

    const out: SyncEvent[] = [];
    for (const f of files) {
      if (!(await fs.exists(f))) continue;
      const text = await fs.readFileText(f);
      for (const line of text.split('\n')) {
        if (!line) continue;
        try {
          const evt = JSON.parse(line) as SyncEvent;
          if (opts.sinceEventId && evt.event_id <= opts.sinceEventId) continue;
          out.push(evt);
        } catch {
          // skip malformed line — verifyIntegrity will flag it
        }
      }
    }
    return out;
  }

  async writeSnapshot(input: WriteSnapshotInput): Promise<SnapshotHandle> {
    const fs = this.requireFs();
    const business = this.requireBusiness(input.businessId);

    const finalDir = `${business.folderPath}/snapshots/${input.kind}/${input.asOf}`;
    // If the target already has a fully verified snapshot with the same asOf,
    // regenerate in a fresh staging area and swap. NEVER destroy the last good
    // until the new one is verified.
    const stagingId = `${input.kind}-${input.asOf}-${Date.now()}`;
    const stagingDir = `${business.folderPath}/.staging/${stagingId}`;
    await fs.mkdirp(stagingDir);

    // 1. Write CSVs into staging, computing checksums.
    const checksums: Record<string, string> = {};
    let totalRows = 0;
    for (const file of input.files) {
      const bytes = await blobToBytes(file.content);
      const actualHash = await sha256Hex(bytes);
      if (actualHash !== file.sha256) {
        // Reject early: caller's declared hash disagrees with content.
        await fs.remove(stagingDir).catch(() => undefined);
        throw new Error(
          `writeSnapshot: sha256 mismatch for ${file.name} (declared ${file.sha256}, actual ${actualHash})`,
        );
      }
      await fs.writeFile(`${stagingDir}/${file.name}`, bytes);
      checksums[file.name] = actualHash;
      totalRows += file.rowCount;
    }

    // 2. Write checksums.json and manifest.json into staging.
    await fs.writeFile(
      `${stagingDir}/checksums.json`,
      JSON.stringify(checksums, null, 2),
    );
    const createdAt = new Date().toISOString();
    const manifest = {
      ...input.manifest,
      businessId: input.businessId,
      kind: input.kind,
      asOf: input.asOf,
      createdAt,
      totalRows,
      fileCount: input.files.length,
    };
    await fs.writeFile(
      `${stagingDir}/manifest.json`,
      JSON.stringify(manifest, null, 2),
    );

    // 3. Verify staging against declared checksums BEFORE swapping.
    for (const [name, expected] of Object.entries(checksums)) {
      const bytes = await fs.readFile(`${stagingDir}/${name}`);
      const actual = await sha256Hex(bytes);
      if (actual !== expected) {
        await fs.remove(stagingDir).catch(() => undefined);
        throw new Error(`writeSnapshot: post-write hash mismatch for ${name}`);
      }
    }

    // 4. Atomic swap. Rename staging → final. If a previous snapshot exists at
    //    the same asOf, move it aside first so we can restore on failure.
    let backupDir: string | null = null;
    if (await fs.exists(finalDir)) {
      backupDir = `${business.folderPath}/.staging/prev-${stagingId}`;
      await fs.rename(finalDir, backupDir);
    }
    try {
      await fs.rename(stagingDir, finalDir);
    } catch (err) {
      // Roll back.
      if (backupDir) {
        await fs.rename(backupDir, finalDir).catch(() => undefined);
      }
      throw err;
    }
    if (backupDir) {
      await fs.remove(backupDir).catch(() => undefined);
    }

    // 5. Update global checksums.json to include this snapshot's files.
    await this.mergeChecksums(business.folderPath, `snapshots/${input.kind}/${input.asOf}`, checksums);

    return {
      businessId: input.businessId,
      kind: input.kind,
      path: `snapshots/${input.kind}/${input.asOf}`,
      providerFolderId: finalDir,
      asOf: input.asOf,
      createdAt,
    };
  }

  async readSnapshot(handle: SnapshotHandle): Promise<SnapshotData> {
    const fs = this.requireFs();
    const business = this.requireBusiness(handle.businessId);
    const dir = `${business.folderPath}/${handle.path}`;
    if (!(await fs.exists(dir))) {
      throw new Error(`readSnapshot: not found at ${dir}`);
    }

    const manifestPath = (await fs.exists(`${dir}/manifest.json`))
      ? `${dir}/manifest.json`
      : `${business.folderPath}/metadata/manifest.json`;
    const manifest = JSON.parse(await fs.readFileText(manifestPath)) as Record<string, unknown>;
    let checksums: Record<string, string> = {};
    if (await fs.exists(`${dir}/checksums.json`)) {
      checksums = JSON.parse(await fs.readFileText(`${dir}/checksums.json`));
    }

    const entries = await fs.list(dir);
    const files: SnapshotCsvFile[] = [];
    for (const e of entries) {
      if (e.kind !== 'file' || !e.name.endsWith('.csv')) continue;
      const bytes = await fs.readFile(`${dir}/${e.name}`);
      const sha256 = await sha256Hex(bytes);
      const text = new TextDecoder('utf-8').decode(bytes);
      // Row count = lines minus header. Rough — snapshot manifest is truth.
      const rowCount = Math.max(0, text.split('\n').filter((l) => l.length > 0).length - 1);
      files.push({
        name: e.name,
        content: new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'text/csv' }),
        rowCount,
        sha256,
      });
    }

    return { handle, files, manifest, checksums };
  }

  async listSnapshots(opts: { kind: SnapshotKind }): Promise<SnapshotIndex[]> {
    const fs = this.requireFs();
    if (!this.business) return [];
    const dir = `${this.business.folderPath}/snapshots/${opts.kind}`;
    if (!(await fs.exists(dir))) return [];

    const entries = await fs.list(dir);
    const out: SnapshotIndex[] = [];
    for (const e of entries) {
      if (e.kind !== 'directory') continue;
      if (e.name === '.staging') continue;
      const snapDir = `${dir}/${e.name}`;
      const files = await fs.list(snapDir).catch(() => []);
      let sizeBytes = 0;
      let fileCount = 0;
      let verified = false;
      for (const f of files) {
        if (f.kind !== 'file') continue;
        fileCount++;
        const s = await fs.stat(`${snapDir}/${f.name}`);
        sizeBytes += s.size;
      }
      // Google Drive snapshots contain checksums.json and the CSV payloads;
      // their manifest is stored at business metadata/manifest.json rather
      // than duplicated inside every snapshot folder. Match that layout here.
      if (await fs.exists(`${snapDir}/checksums.json`)) {
        try {
          const parsed = JSON.parse(await fs.readFileText(`${snapDir}/checksums.json`)) as
            | { files?: Record<string, string> }
            | Record<string, string>;
          const declared = 'files' in parsed && parsed.files ? parsed.files : parsed;
          verified = Object.keys(declared).every((name) =>
            files.some((file) => file.kind === 'file' && file.name === name),
          );
        } catch {
          verified = false;
        }
      }
      out.push({
        handle: {
          businessId: this.business.businessId,
          kind: opts.kind,
          path: `snapshots/${opts.kind}/${e.name}`,
          providerFolderId: snapDir,
          asOf: e.name,
          createdAt: '',
        },
        sizeBytes,
        fileCount,
        verified,
      });
    }
    out.sort((a, b) => a.handle.asOf.localeCompare(b.handle.asOf));
    return out;
  }

  async uploadAttachment(input: UploadAttachmentInput): Promise<UploadAttachmentResult> {
    const fs = this.requireFs();
    const business = this.requireBusinessOrFail();
    const bytes = await blobToBytes(input.blob);
    const path = `${business.folderPath}/${input.path}`;
    await fs.writeFile(path, bytes);
    return { providerFileId: path };
  }

  async downloadAttachment(input: DownloadAttachmentInput): Promise<Blob> {
    const fs = this.requireFs();
    const business = this.requireBusinessOrFail();
    const path = `${business.folderPath}/${input.path}`;
    const bytes = await fs.readFile(path);
    return new Blob([bytes.slice().buffer as ArrayBuffer]);
  }

  async verifyIntegrity(): Promise<IntegrityReport> {
    const fs = this.requireFs();
    const business = this.requireBusinessOrFail();
    const issues: IntegrityIssue[] = [];
    let filesChecked = 0;

    // Verify each snapshot against its own checksums.json.
    for (const kind of ['daily', 'monthly', 'annual', 'ondemand'] as SnapshotKind[]) {
      const kindDir = `${business.folderPath}/snapshots/${kind}`;
      if (!(await fs.exists(kindDir))) continue;
      const entries = await fs.list(kindDir);
      for (const e of entries) {
        if (e.kind !== 'directory') continue;
        // Atomic snapshot writes use this directory temporarily. It is not a
        // snapshot and must not be subject to snapshot checksum validation.
        if (e.name === '.staging') continue;
        const snapDir = `${kindDir}/${e.name}`;
        const checksumsPath = `${snapDir}/checksums.json`;
        if (!(await fs.exists(checksumsPath))) {
          issues.push({
            severity: 'error',
            code: 'MISSING_CHECKSUMS',
            path: `snapshots/${kind}/${e.name}`,
            detail: 'checksums.json missing',
          });
          continue;
        }
        let declared: Record<string, string>;
        try {
          const parsed = JSON.parse(await fs.readFileText(checksumsPath)) as
            | Record<string, unknown>
            | Record<string, string>;
          // Current snapshots wrap hashes in metadata alongside the files
          // map; older local snapshots used the direct map format.
          const files = (parsed as Record<string, unknown>).files;
          declared = files && typeof files === 'object'
            ? files as Record<string, string>
            : parsed as Record<string, string>;
        } catch (err) {
          issues.push({
            severity: 'error',
            code: 'CORRUPT_CHECKSUMS',
            path: `snapshots/${kind}/${e.name}/checksums.json`,
            detail: (err as Error).message,
          });
          continue;
        }
        for (const [name, expected] of Object.entries(declared)) {
          const filePath = `${snapDir}/${name}`;
          filesChecked++;
          if (!(await fs.exists(filePath))) {
            issues.push({
              severity: 'error',
              code: 'MISSING_FILE',
              path: `snapshots/${kind}/${e.name}/${name}`,
              detail: 'declared in checksums.json but missing on disk',
            });
            continue;
          }
          const bytes = await fs.readFile(filePath);
          const actual = await sha256Hex(bytes);
          if (actual !== expected) {
            issues.push({
              severity: 'error',
              code: 'HASH_MISMATCH',
              path: `snapshots/${kind}/${e.name}/${name}`,
              detail: `expected ${expected}, got ${actual}`,
            });
          }
        }
      }
    }

    // Verify journal files parse line-by-line and preserve the payload/hash chain.
    const journalRoot = `${business.folderPath}/journal`;
    if (await fs.exists(journalRoot)) {
      const allJournalEvents: SyncEvent[] = [];
      const years = await fs.list(journalRoot);
      for (const y of years) {
        if (y.kind !== 'directory') continue;
        const months = await fs.list(`${journalRoot}/${y.name}`).catch(() => []);
        for (const m of months) {
          if (m.kind !== 'file' || !m.name.endsWith('.events.jsonl')) continue;
          filesChecked++;
          const text = await fs.readFileText(`${journalRoot}/${y.name}/${m.name}`);
          let lineNo = 0;
          const seenEventIds = new Set<string>();
          const parsedEvents: SyncEvent[] = [];
          for (const line of text.split('\n')) {
            lineNo++;
            if (!line) continue;
            try {
              const event = JSON.parse(line) as SyncEvent;
              parsedEvents.push(event);
              allJournalEvents.push(event);
              if (seenEventIds.has(event.event_id)) {
                issues.push({ severity: 'error', code: 'DUPLICATE_JOURNAL_EVENT', path: `journal/${y.name}/${m.name}:${lineNo}`, detail: event.event_id });
              }
              seenEventIds.add(event.event_id);
            } catch (err) {
              issues.push({
                severity: 'error',
                code: 'CORRUPT_JOURNAL_LINE',
                path: `journal/${y.name}/${m.name}:${lineNo}`,
                detail: (err as Error).message,
              });
            }
          }
          const hasCryptoHashes = parsedEvents.length > 0 && parsedEvents.every(
            (event) => /^[0-9a-f]{64}$/.test(event.payload_hash),
          );
          if (hasCryptoHashes) {
            for (const event of parsedEvents) {
              const payloadHash = await sha256Event(canonicalJson(event.payload));
              if (event.payload_hash !== payloadHash) {
                issues.push({ severity: 'error', code: 'PAYLOAD_HASH_MISMATCH', path: `journal/${y.name}/${m.name}`, detail: `expected ${payloadHash}, got ${event.payload_hash}` });
              }
            }
          }
        }
      }
      const payloadHashes = new Set(allJournalEvents.map((event) => event.payload_hash));
      // The journal can legitimately begin part-way through the chain: the
      // oldest event may point at a predecessor that was never shipped (it
      // predates the first journal upload). That is a truncated head, not
      // corruption, so only the single oldest event (ULIDs sort by creation
      // time) is allowed to dangle, and only as a warning. Any other missing
      // predecessor is a real break.
      let oldestEventId: string | null = null;
      for (const event of allJournalEvents) {
        if (oldestEventId === null || event.event_id < oldestEventId) oldestEventId = event.event_id;
      }
      for (const event of allJournalEvents) {
        if (
          event.previous_hash !== null &&
          event.previous_hash !== 'genesis' &&
          event.previous_hash !== GENESIS_HASH &&
          !payloadHashes.has(event.previous_hash)
        ) {
          const isHead = event.event_id === oldestEventId;
          issues.push({
            severity: isHead ? 'warn' : 'error',
            code: isHead ? 'JOURNAL_HEAD_PREDATES_JOURNAL' : 'BROKEN_JOURNAL_CHAIN',
            path: `journal/event:${event.event_id}`,
            detail: `previous hash ${event.previous_hash} is not present in the journal`,
          });
        }
      }
    }

    return {
      businessId: business.businessId,
      checkedAt: new Date().toISOString(),
      ok: issues.filter((i) => i.severity === 'error').length === 0,
      filesChecked,
      issues,
    };
  }

  async getChanges(sinceToken?: string): Promise<ChangesPage> {
    // Local folder: we don't watch for external edits (spec §32 stub). Return
    // an empty page and echo the token so callers can be resumable.
    const changes: ExternalChange[] = [];
    return { changes, nextToken: sinceToken ?? '' };
  }

  async restoreBusiness(opts?: {
    snapshotHandle?: SnapshotHandle;
  }): Promise<RestoreDescriptor> {
    const fs = this.requireFs();
    const business = this.requireBusinessOrFail();

    const journalFiles: RestoreDescriptor['journalFiles'] = [];
    const journalRoot = `${business.folderPath}/journal`;
    if (await fs.exists(journalRoot)) {
      const years = await fs.list(journalRoot);
      for (const y of years) {
        if (y.kind !== 'directory') continue;
        const months = await fs.list(`${journalRoot}/${y.name}`).catch(() => []);
        for (const m of months) {
          if (m.kind !== 'file' || !m.name.endsWith('.events.jsonl')) continue;
          const rel = `journal/${y.name}/${m.name}`;
          const bytes = await fs.readFile(`${journalRoot}/${y.name}/${m.name}`);
          const sha256 = await sha256Hex(bytes);
          const text = new TextDecoder('utf-8').decode(bytes);
          const eventCount = text.split('\n').filter((l) => l.length > 0).length;
          const yearNum = parseInt(y.name, 10);
          const monthMatch = /(\d{4})-(\d{2})\.events\.jsonl$/.exec(m.name);
          const monthNum = monthMatch ? parseInt(monthMatch[2], 10) : 0;
          journalFiles.push({ path: rel, year: yearNum, month: monthNum, sha256, eventCount });
        }
      }
      journalFiles.sort((a, b) => a.path.localeCompare(b.path));
    }

    const attachmentIndex: RestoreDescriptor['attachmentIndex'] = [];
    const attRoot = `${business.folderPath}/attachments`;
    if (await fs.exists(attRoot)) {
      const walk = async (absolutePath: string, relativePath: string): Promise<void> => {
        for (const entry of await fs.list(absolutePath)) {
          const absoluteChild = `${absolutePath}/${entry.name}`;
          const relativeChild = `${relativePath}/${entry.name}`;
          if (entry.kind === 'directory') {
            await walk(absoluteChild, relativeChild);
          } else {
            attachmentIndex.push({
              path: relativeChild,
              providerFileId: `${business.folderPath}/${relativeChild}`,
            });
          }
        }
      };
      await walk(attRoot, 'attachments');
    }

    return {
      businessId: business.businessId,
      baseSnapshot: opts?.snapshotHandle,
      journalFiles,
      attachmentIndex,
      generatedAt: new Date().toISOString(),
    };
  }

  // Enumerate new BusinessVault - <name>/ folders plus legacy
  // BusinessVault/<name>/ folders. Also accept a directly selected business
  // folder. Multiple results are intentionally returned for the restore picker.
  async listBusinesses(): Promise<DiscoveredBusinessOnProvider[]> {
    const fs = this.requireFs();
    const candidates: Array<{
      base: string;
      entries: Array<{ name: string; kind: 'file' | 'directory' }>;
    }> = [];
    if (await fs.exists('BusinessVault')) {
      candidates.push({ base: 'BusinessVault', entries: await fs.list('BusinessVault') });
    }
    candidates.push({ base: '', entries: await fs.list('') });

    const out: DiscoveredBusinessOnProvider[] = [];
    const seen = new Set<string>();

    // Also accept selecting the extracted BusinessVault/<business> folder
    // itself, where metadata/manifest.json is directly under the picked root.
    if (await fs.exists('metadata/manifest.json')) {
      try {
        const manifest = JSON.parse(await fs.readFileText('metadata/manifest.json')) as Record<string, unknown>;
        const nested = (manifest.userManifest ?? {}) as {
          businessId?: unknown;
          businessName?: unknown;
        };
        const name = String(manifest.businessName ?? nested.businessName ?? fs.rootLabel);
        out.push({
          businessId: String(manifest.businessId ?? nested.businessId ?? name),
          businessName: name,
          folderPath: '.',
          manifest,
        });
        return out;
      } catch {
        // Continue with the standard parent/BusinessVault layouts below.
      }
    }

    for (const cand of candidates) {
      for (const e of cand.entries) {
        if (e.kind !== 'directory') continue;
        const folderPath = cand.base ? `${cand.base}/${e.name}` : e.name;
        if (seen.has(folderPath)) continue;
        const manifestPath = `${folderPath}/metadata/manifest.json`;
        if (!(await fs.exists(manifestPath))) continue;
        let manifest: Record<string, unknown>;
        try {
          manifest = JSON.parse(await fs.readFileText(manifestPath));
        } catch {
          continue;
        }
        seen.add(folderPath);
        // Same nested-manifest fallback as the Drive provider — writeSnapshot
        // used to drop the top-level businessId when replacing the manifest;
        // fall through to userManifest so those older backups still resolve
        // to the correct ULID.
        const nested = (manifest.userManifest ?? {}) as {
          businessId?: unknown;
          businessName?: unknown;
        };
        out.push({
          businessId: String(manifest.businessId ?? nested.businessId ?? e.name),
          businessName: String(manifest.businessName ?? nested.businessName ?? e.name),
          folderPath,
          manifest,
        });
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Test-only helpers (do not export from the barrel).
  // -------------------------------------------------------------------------

  /** @internal */
  _fsForTests(): FsBackend {
    return this.requireFs();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private requireFs(): FsBackend {
    if (!this.fs) throw new Error('LocalFolderStorageProvider: not connected');
    return this.fs;
  }

  private requireBusiness(businessId: string): BusinessLocation {
    if (!this.business) {
      throw new Error('LocalFolderStorageProvider: initializeBusiness must run first');
    }
    if (this.business.businessId !== businessId) {
      throw new Error(
        `LocalFolderStorageProvider: businessId mismatch (active=${this.business.businessId}, got=${businessId})`,
      );
    }
    return this.business;
  }

  private requireBusinessOrFail(): BusinessLocation {
    if (!this.business) {
      throw new Error('LocalFolderStorageProvider: initializeBusiness must run first');
    }
    return this.business;
  }

  private async mergeChecksums(
    folderPath: string,
    prefix: string,
    additions: Record<string, string>,
  ): Promise<void> {
    const fs = this.requireFs();
    const path = `${folderPath}/metadata/checksums.json`;
    let existing: Record<string, string> = {};
    if (await fs.exists(path)) {
      try {
        existing = JSON.parse(await fs.readFileText(path));
      } catch {
        existing = {};
      }
    }
    for (const [name, hash] of Object.entries(additions)) {
      existing[`${prefix}/${name}`] = hash;
    }
    await fs.writeFile(path, JSON.stringify(existing, null, 2));
  }
}
