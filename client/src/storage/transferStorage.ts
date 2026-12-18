import { sanitizeFilename, type TransferDirection, type TransferStatus } from '@localdrop/shared';

export type StorageKind = 'opfs' | 'fsa' | 'idb-chunks' | 'memory';

export interface StorageCapabilities {
  opfs: boolean;
  indexedDb: boolean;
  fileSystemAccess: boolean;
  quotaBytes: number | null;
  usageBytes: number | null;
  availableBytes: number | null;
}

export interface PersistedTransferMeta {
  transferId: string;
  sessionId: string;
  direction: TransferDirection;
  fileName: string;
  fileSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  completedRanges: [number, number][];
  receivedBytes: number;
  storageKind: StorageKind;
  resumable: boolean;
  status: TransferStatus;
  updatedAt: number;
}

const DB_NAME = 'localdrop-db';
const DB_VERSION = 1;
const META_STORE = 'transfers';
const CHUNK_STORE = 'chunks';
const OPFS_PARTIAL_DIR = 'localdrop-partials';

// ---------------------------------------------------------------------------
// Interval Range Helpers (compact O(1) tracking for sequential/resumed chunks)
// ---------------------------------------------------------------------------

export function addChunkToRanges(
  ranges: [number, number][],
  chunkIndex: number,
): [number, number][] {
  if (ranges.length === 0) return [[chunkIndex, chunkIndex]];

  const next: [number, number][] = [];
  let inserted = false;
  let newStart = chunkIndex;
  let newEnd = chunkIndex;

  for (const [start, end] of ranges) {
    if (chunkIndex >= start && chunkIndex <= end) {
      return ranges;
    }
    if (end + 1 < newStart) {
      next.push([start, end]);
    } else if (newEnd + 1 < start) {
      if (!inserted) {
        next.push([newStart, newEnd]);
        inserted = true;
      }
      next.push([start, end]);
    } else {
      newStart = Math.min(newStart, start);
      newEnd = Math.max(newEnd, end);
    }
  }

  if (!inserted) {
    next.push([newStart, newEnd]);
  }
  return next;
}

export function isChunkCompleted(ranges: [number, number][], chunkIndex: number): boolean {
  for (const [start, end] of ranges) {
    if (chunkIndex >= start && chunkIndex <= end) return true;
    if (start > chunkIndex) break;
  }
  return false;
}

export function computeMissingRanges(
  completedRanges: [number, number][],
  totalChunks: number,
): [number, number][] {
  if (totalChunks <= 0) return [];
  const missing: [number, number][] = [];
  let cursor = 0;

  for (const [start, end] of completedRanges) {
    if (start > cursor) {
      missing.push([cursor, Math.min(start - 1, totalChunks - 1)]);
    }
    cursor = Math.max(cursor, end + 1);
  }
  if (cursor < totalChunks) {
    missing.push([cursor, totalChunks - 1]);
  }
  return missing;
}

export function countChunksInRanges(ranges: [number, number][]): number {
  let total = 0;
  for (const [start, end] of ranges) {
    total += end - start + 1;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Storage Capabilities & Quota
// ---------------------------------------------------------------------------

export async function detectStorageCapabilities(): Promise<StorageCapabilities> {
  let opfs = false;
  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
    try {
      const root = await navigator.storage.getDirectory();
      const testDir = await root.getDirectoryHandle(OPFS_PARTIAL_DIR, { create: true });
      opfs = Boolean(testDir);
    } catch {
      opfs = false;
    }
  }

  const indexedDb = typeof indexedDB !== 'undefined';
  const fileSystemAccess =
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function';

  let quotaBytes: number | null = null;
  let usageBytes: number | null = null;
  let availableBytes: number | null = null;

  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate();
      quotaBytes = typeof est.quota === 'number' ? est.quota : null;
      usageBytes = typeof est.usage === 'number' ? est.usage : null;
      if (quotaBytes !== null && usageBytes !== null) {
        availableBytes = Math.max(0, quotaBytes - usageBytes);
      }
    } catch {
      // Ignore estimate failure.
    }
  }

  return {
    opfs,
    indexedDb,
    fileSystemAccess,
    quotaBytes,
    usageBytes,
    availableBytes,
  };
}

// ---------------------------------------------------------------------------
// IndexedDB Metadata & Fallback Chunk Store
// ---------------------------------------------------------------------------

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser context.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'transferId' });
      }
      if (!db.objectStoreNames.contains(CHUNK_STORE)) {
        const chunkStore = db.createObjectStore(CHUNK_STORE, { keyPath: 'key' });
        chunkStore.createIndex('byTransfer', 'transferId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB.'));
  });
}

export async function saveTransferMeta(meta: PersistedTransferMeta): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(META_STORE, 'readwrite');
      tx.objectStore(META_STORE).put(meta);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Non-fatal if IndexedDB is blocked in private browsing.
  }
}

export async function getTransferMeta(
  transferId: string,
): Promise<PersistedTransferMeta | null> {
  try {
    const db = await openDb();
    const result = await new Promise<PersistedTransferMeta | null>((resolve, reject) => {
      const tx = db.transaction(META_STORE, 'readonly');
      const req = tx.objectStore(META_STORE).get(transferId);
      req.onsuccess = () => resolve((req.result as PersistedTransferMeta | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return result;
  } catch {
    return null;
  }
}

export async function deleteTransferMeta(transferId: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([META_STORE, CHUNK_STORE], 'readwrite');
      tx.objectStore(META_STORE).delete(transferId);
      const idx = tx.objectStore(CHUNK_STORE).index('byTransfer');
      const cursorReq = idx.openKeyCursor(IDBKeyRange.only(transferId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          tx.objectStore(CHUNK_STORE).delete(cursor.primaryKey);
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore cleanup error.
  }
}

async function putIdbChunk(
  transferId: string,
  chunkIndex: number,
  bytes: Uint8Array,
): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, 'readwrite');
    tx.objectStore(CHUNK_STORE).put({
      key: `${transferId}:${chunkIndex}`,
      transferId,
      chunkIndex,
      data: bytes.slice().buffer,
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function getIdbChunksAsBlob(
  transferId: string,
  totalChunks: number,
  mimeType: string,
): Promise<Blob> {
  const db = await openDb();
  const parts: BlobPart[] = new Array(totalChunks);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, 'readonly');
    const idx = tx.objectStore(CHUNK_STORE).index('byTransfer');
    const req = idx.openCursor(IDBKeyRange.only(transferId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        const rec = cursor.value as { chunkIndex: number; data: ArrayBuffer };
        parts[rec.chunkIndex] = rec.data;
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return new Blob(parts, { type: mimeType || 'application/octet-stream' });
}

// ---------------------------------------------------------------------------
// Polymorphic Partial & Completed File Sink
// ---------------------------------------------------------------------------

export interface IncomingFileSink {
  readonly storageKind: StorageKind;
  readonly resumable: boolean;
  writeChunk(chunkIndex: number, offset: number, data: Uint8Array): Promise<void>;
  flush(): Promise<void>;
  getReadableFile(): Promise<Blob>;
  hasPartialData(): Promise<boolean>;
  cleanup(): Promise<void>;
}

async function getOpfsPartialDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OPFS_PARTIAL_DIR, { create: true });
}

class OpfsFileSink implements IncomingFileSink {
  readonly storageKind: StorageKind = 'opfs';
  readonly resumable = true;
  private writeQueue: Promise<void> = Promise.resolve();
  private writable: FileSystemWritableFileStream | null = null;

  constructor(
    private readonly transferId: string,
    private readonly fileHandle: FileSystemFileHandle,
    private readonly expectedSize: number,
    private readonly mimeType: string,
  ) {}

  private async ensureWritable(): Promise<FileSystemWritableFileStream> {
    if (!this.writable) {
      this.writable = await this.fileHandle.createWritable({ keepExistingData: true });
    }
    return this.writable;
  }

  writeChunk(_chunkIndex: number, offset: number, data: Uint8Array): Promise<void> {
    const copy = data.slice();
    this.writeQueue = this.writeQueue.then(async () => {
      const w = await this.ensureWritable();
      await w.write({ type: 'write', position: offset, data: copy });
    });
    return this.writeQueue;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
    if (this.writable) {
      await this.writable.close();
      this.writable = null;
    }
  }

  async getReadableFile(): Promise<Blob> {
    await this.flush();
    const file = await this.fileHandle.getFile();
    if (file.size === this.expectedSize) {
      return file.type ? file : new File([file], file.name, { type: this.mimeType });
    }
    return file.slice(0, this.expectedSize, this.mimeType);
  }

  async hasPartialData(): Promise<boolean> {
    try {
      const file = await this.fileHandle.getFile();
      return file.size > 0 || this.expectedSize === 0;
    } catch {
      return false;
    }
  }

  async cleanup(): Promise<void> {
    try {
      await this.flush();
    } catch {
      // Ignore close errors.
    }
    try {
      const dir = await getOpfsPartialDir();
      await dir.removeEntry(this.transferId);
    } catch {
      // Ignore if already deleted.
    }
    await deleteTransferMeta(this.transferId);
  }
}

class FsaFileSink implements IncomingFileSink {
  readonly storageKind: StorageKind = 'fsa';
  readonly resumable = false; // User-picked disk file cannot be safely reopened without re-picking after reload.
  private writeQueue: Promise<void> = Promise.resolve();
  private writable: FileSystemWritableFileStream | null = null;

  constructor(
    private readonly transferId: string,
    private readonly fileHandle: FileSystemFileHandle,
    private readonly expectedSize: number,
  ) {}

  private async ensureWritable(): Promise<FileSystemWritableFileStream> {
    if (!this.writable) {
      this.writable = await this.fileHandle.createWritable({ keepExistingData: true });
    }
    return this.writable;
  }

  writeChunk(_chunkIndex: number, offset: number, data: Uint8Array): Promise<void> {
    const copy = data.slice();
    this.writeQueue = this.writeQueue.then(async () => {
      const w = await this.ensureWritable();
      await w.write({ type: 'write', position: offset, data: copy });
    });
    return this.writeQueue;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
    if (this.writable) {
      await this.writable.close();
      this.writable = null;
    }
  }

  async getReadableFile(): Promise<Blob> {
    await this.flush();
    const file = await this.fileHandle.getFile();
    return file.slice(0, this.expectedSize);
  }

  async hasPartialData(): Promise<boolean> {
    return true;
  }

  async cleanup(): Promise<void> {
    try {
      await this.flush();
    } catch {
      // Ignore.
    }
    await deleteTransferMeta(this.transferId);
  }
}

class IdbChunkSink implements IncomingFileSink {
  readonly storageKind: StorageKind = 'idb-chunks';
  readonly resumable = true;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly transferId: string,
    private readonly totalChunks: number,
    private readonly mimeType: string,
  ) {}

  writeChunk(chunkIndex: number, _offset: number, data: Uint8Array): Promise<void> {
    const copy = data.slice();
    this.writeQueue = this.writeQueue.then(() => putIdbChunk(this.transferId, chunkIndex, copy));
    return this.writeQueue;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  async getReadableFile(): Promise<Blob> {
    await this.flush();
    return getIdbChunksAsBlob(this.transferId, this.totalChunks, this.mimeType);
  }

  async hasPartialData(): Promise<boolean> {
    const meta = await getTransferMeta(this.transferId);
    return Boolean(meta && meta.receivedBytes > 0);
  }

  async cleanup(): Promise<void> {
    await deleteTransferMeta(this.transferId);
  }
}

class MemoryFileSink implements IncomingFileSink {
  readonly storageKind: StorageKind = 'memory';
  readonly resumable = false;
  private readonly chunks: Array<Uint8Array | undefined>;

  constructor(
    private readonly transferId: string,
    totalChunks: number,
    private readonly mimeType: string,
  ) {
    this.chunks = new Array(totalChunks);
  }

  async writeChunk(chunkIndex: number, _offset: number, data: Uint8Array): Promise<void> {
    this.chunks[chunkIndex] = data.slice();
  }

  async flush(): Promise<void> {
    // Nothing to flush in memory.
  }

  async getReadableFile(): Promise<Blob> {
    const parts: BlobPart[] = this.chunks.map(
      (c) => (c ? c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) as ArrayBuffer : new ArrayBuffer(0)),
    );
    return new Blob(parts, { type: this.mimeType || 'application/octet-stream' });
  }

  async hasPartialData(): Promise<boolean> {
    return this.chunks.some(Boolean);
  }

  async cleanup(): Promise<void> {
    this.chunks.length = 0;
    await deleteTransferMeta(this.transferId);
  }
}

export async function createIncomingFileSink(options: {
  transferId: string;
  fileSize: number;
  totalChunks: number;
  mimeType: string;
  customHandle?: FileSystemFileHandle | null;
}): Promise<{ sink: IncomingFileSink; warning?: string }> {
  if (options.customHandle) {
    return {
      sink: new FsaFileSink(options.transferId, options.customHandle, options.fileSize),
    };
  }

  const caps = await detectStorageCapabilities();
  if (caps.availableBytes !== null && options.fileSize > caps.availableBytes) {
    throw new Error(
      `Insufficient browser storage space (${formatBytesSimple(caps.availableBytes)} available, ${formatBytesSimple(options.fileSize)} required). Use "Save directly to disk" or free browser storage.`,
    );
  }

  if (caps.opfs) {
    try {
      const dir = await getOpfsPartialDir();
      const fileHandle = await dir.getFileHandle(options.transferId, { create: true });
      if (typeof fileHandle.createWritable === 'function') {
        return {
          sink: new OpfsFileSink(
            options.transferId,
            fileHandle,
            options.fileSize,
            options.mimeType,
          ),
        };
      }
    } catch {
      // Fall through to IndexedDB or memory.
    }
  }

  if (caps.indexedDb) {
    return {
      sink: new IdbChunkSink(options.transferId, options.totalChunks, options.mimeType),
      warning: 'OPFS unavailable; using IndexedDB chunk storage fallback.',
    };
  }

  return {
    sink: new MemoryFileSink(options.transferId, options.totalChunks, options.mimeType),
    warning:
      'Persistent browser storage is unavailable. File is buffered in memory and cannot be resumed if interrupted.',
  };
}

export async function clearAllPersistedTransfers(): Promise<void> {
  // Remove OPFS partial directory contents.
  if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(OPFS_PARTIAL_DIR, { recursive: true });
    } catch {
      // Directory may not exist.
    }
  }

  // Clear IndexedDB stores.
  try {
    const db = await openDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction([META_STORE, CHUNK_STORE], 'readwrite');
      tx.objectStore(META_STORE).clear();
      tx.objectStore(CHUNK_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    // Ignore.
  }
}

export function triggerBrowserDownload(blob: Blob, rawFileName: string): () => void {
  const safeName = sanitizeFilename(rawFileName);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);

  // Revoke after a safe grace window so mobile Chrome doesn't abort the download stream.
  const timer = window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);

  return () => {
    window.clearTimeout(timer);
    URL.revokeObjectURL(url);
  };
}

export async function pickSaveFileDestination(
  rawFileName: string,
): Promise<FileSystemFileHandle | null> {
  const picker = (
    window as unknown as {
      showSaveFilePicker?: (opts?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
    }
  ).showSaveFilePicker;
  if (typeof picker !== 'function') return null;
  try {
    return await picker({ suggestedName: sanitizeFilename(rawFileName) });
  } catch {
    return null;
  }
}

function formatBytesSimple(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(1)} ${units[idx]}`;
}
