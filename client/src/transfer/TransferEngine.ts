import {
  BINARY_FRAME_HEADER_SIZE,
  BinaryFrameType,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_MAX_CONCURRENT_TRANSFERS,
  decodeBinaryFrame,
  encodeBinaryFrame,
  sanitizeFilename,
  validateTransferControlMessage,
  type FileOfferItem,
  type TransferControlMessage,
  type TransferDirection,
  type TransferStatus,
} from '@localdrop/shared';
import {
  addChunkToRanges,
  computeMissingRanges,
  countChunksInRanges,
  createIncomingFileSink,
  deleteTransferMeta,
  isChunkCompleted,
  saveTransferMeta,
  triggerBrowserDownload,
  type IncomingFileSink,
  type StorageKind,
} from '../storage/transferStorage.js';
import { computeBlobSha256, IncrementalSha256, readBlobAsArrayBuffer } from './checksum.js';
import { RollingSpeedTracker } from './speedTracker.js';

export interface TransferTransport {
  isReady(): boolean;
  getMaxMessageSize(): number;
  getDataBufferedAmount(): number;
  sendControl(jsonText: string): boolean;
  sendBinary(frame: Uint8Array): boolean;
}

export interface TransferRecordView {
  transferId: string;
  offerId: string;
  direction: TransferDirection;
  peerId: string;
  peerName: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  bytesTransferred: number;
  confirmedBytes: number;
  progressPercent: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  status: TransferStatus;
  storageKind?: StorageKind;
  resumable: boolean;
  verifiedSha256?: string;
  errorMessage?: string;
  warningMessage?: string;
  canDownloadAgain: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PendingOffer {
  offerId: string;
  senderPeerId: string;
  senderName: string;
  files: FileOfferItem[];
  totalSize: number;
  receivedAt: number;
}

export interface BenchmarkResult {
  chunkSize: number;
  bytesSent: number;
  durationMs: number;
  throughputBytesPerSec: number;
}

export interface TransferEngineSnapshot {
  transfers: TransferRecordView[];
  pendingOffers: PendingOffer[];
  aggregateSpeedBytesPerSec: number;
  activeCount: number;
  maxConcurrentTransfers: number;
  chunkSize: number;
}

interface OutgoingState {
  record: TransferRecordView;
  file: File;
  hasher: IncrementalSha256 | null;
  wasResumed: boolean;
  /** Inclusive chunk ranges remaining to send. */
  pendingRanges: [number, number][];
  currentRangeIndex: number;
  nextChunkInRange: number;
  startedSent: boolean;
  speed: RollingSpeedTracker;
}

interface IncomingState {
  record: TransferRecordView;
  sink: IncomingFileSink;
  completedRanges: [number, number][];
  hasher: IncrementalSha256 | null;
  sequentialCursor: number;
  chunksSinceMetaPersist: number;
  chunksSinceProgressAck: number;
  lastProgressAckAt: number;
  completedBlob: Blob | null;
  autoDownload: boolean;
  speed: RollingSpeedTracker;
  sessionId: string;
  pendingComplete?: { sha256: string; totalBytes: number };
}

const HIGH_WATER_MARK_BYTES = 2 * 1024 * 1024; // 2 MiB SCTP buffer ceiling

export class TransferEngine {
  private readonly outgoing = new Map<string, OutgoingState>();
  private readonly incoming = new Map<string, IncomingState>();
  private readonly pendingOffers = new Map<string, PendingOffer>();
  private readonly aggregateSpeed = new RollingSpeedTracker(2500);

  private maxConcurrentTransfers = DEFAULT_MAX_CONCURRENT_TRANSFERS;
  private preferredChunkSize = DEFAULT_CHUNK_SIZE;
  private pumpScheduled = false;
  private pumpRunning = false;
  private pumpWaitTimer: number | null = null;
  private uiTickTimer: number | null = null;
  private lastUiNotify = 0;

  private benchmarkBytesCounted = 0;
  private benchmarkResolver: ((bytes: number) => void) | null = null;

  constructor(
    private readonly getSessionInfo: () => {
      sessionId: string;
      localPeerId: string;
      localName: string;
      remotePeerId: string;
      remoteName: string;
    },
    private readonly transport: TransferTransport,
    private readonly onUpdate: (snapshot: TransferEngineSnapshot) => void,
    private readonly onPingRtt?: (rttMs: number) => void,
  ) {
    this.uiTickTimer = window.setInterval(() => {
      const hasActive =
        Array.from(this.outgoing.values()).some((s) => s.record.status === 'transferring') ||
        Array.from(this.incoming.values()).some((s) => s.record.status === 'transferring');
      if (hasActive) {
        this.emitUpdate(true);
      }
    }, 350);
  }

  configure(options: { maxConcurrentTransfers?: number; chunkSize?: number }): void {
    if (
      typeof options.maxConcurrentTransfers === 'number' &&
      options.maxConcurrentTransfers >= 1 &&
      options.maxConcurrentTransfers <= 6
    ) {
      this.maxConcurrentTransfers = options.maxConcurrentTransfers;
      this.schedulePump();
    }
    if (typeof options.chunkSize === 'number' && options.chunkSize >= 16_384) {
      this.preferredChunkSize = options.chunkSize;
    }
    this.emitUpdate(true);
  }

  getSnapshot(): TransferEngineSnapshot {
    const records: TransferRecordView[] = [
      ...Array.from(this.outgoing.values()).map((s) => this.materializeView(s.record, s.speed)),
      ...Array.from(this.incoming.values()).map((s) => this.materializeView(s.record, s.speed)),
    ].sort((a, b) => b.createdAt - a.createdAt);

    const activeCount = records.filter((r) => r.status === 'transferring').length;
    return {
      transfers: records,
      pendingOffers: Array.from(this.pendingOffers.values()),
      aggregateSpeedBytesPerSec: activeCount > 0 ? this.aggregateSpeed.getBytesPerSecond() : 0,
      activeCount,
      maxConcurrentTransfers: this.maxConcurrentTransfers,
      chunkSize: this.preferredChunkSize,
    };
  }

  private materializeView(
    rec: TransferRecordView,
    speed: RollingSpeedTracker,
  ): TransferRecordView {
    const isMoving = rec.status === 'transferring';
    const bps = isMoving ? speed.getBytesPerSecond() : 0;
    const remaining = Math.max(0, rec.fileSize - rec.bytesTransferred);
    const eta = isMoving ? speed.getEtaSeconds(remaining) : null;
    const pct =
      rec.fileSize === 0
        ? rec.status === 'completed'
          ? 100
          : 0
        : Math.min(100, Math.round((rec.bytesTransferred / rec.fileSize) * 1000) / 10);
    return {
      ...rec,
      progressPercent: pct,
      speedBytesPerSec: bps,
      etaSeconds: eta,
    };
  }

  private emitUpdate(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastUiNotify < 120) return;
    this.lastUiNotify = now;
    this.onUpdate(this.getSnapshot());
  }

  private sendControl(msg: TransferControlMessage): boolean {
    return this.transport.sendControl(JSON.stringify(msg));
  }

  /**
   * Sends FILE_START and FILE_COMPLETE over the ordered binary DataChannel
   * so they stay strictly serialized behind all FILE_CHUNK frames of that stream.
   */
  private sendOrderedDataControl(transferId: string, msg: TransferControlMessage): boolean {
    const jsonBytes = new TextEncoder().encode(JSON.stringify(msg));
    const frame = encodeBinaryFrame(BinaryFrameType.CONTROL_JSON, transferId, 0, jsonBytes);
    return this.transport.sendBinary(frame);
  }

  // -------------------------------------------------------------------------
  // Sending Files
  // -------------------------------------------------------------------------

  offerFiles(files: File[]): string | null {
    if (!this.transport.isReady()) {
      return null;
    }
    if (files.length === 0) return null;

    const { localPeerId, localName, remotePeerId, remoteName } = this.getSessionInfo();
    const maxFramePayload = Math.max(
      16_384,
      this.transport.getMaxMessageSize() - BINARY_FRAME_HEADER_SIZE,
    );
    const effectiveChunkSize = Math.min(this.preferredChunkSize, maxFramePayload);
    const offerId = crypto.randomUUID();
    const now = Date.now();

    const offerItems: FileOfferItem[] = [];
    for (const file of files) {
      const transferId = crypto.randomUUID();
      const totalChunks = file.size === 0 ? 0 : Math.ceil(file.size / effectiveChunkSize);
      const safeName = sanitizeFilename(file.name);

      offerItems.push({
        transferId,
        name: safeName,
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
        chunkSize: effectiveChunkSize,
        totalChunks,
      });

      const record: TransferRecordView = {
        transferId,
        offerId,
        direction: 'send',
        peerId: remotePeerId,
        peerName: remoteName,
        fileName: safeName,
        fileSize: file.size,
        mimeType: file.type || 'application/octet-stream',
        chunkSize: effectiveChunkSize,
        totalChunks,
        bytesTransferred: 0,
        confirmedBytes: 0,
        progressPercent: 0,
        speedBytesPerSec: 0,
        etaSeconds: null,
        status: 'offered',
        resumable: true,
        canDownloadAgain: false,
        createdAt: now,
        updatedAt: now,
      };

      this.outgoing.set(transferId, {
        record,
        file,
        hasher: new IncrementalSha256(),
        wasResumed: false,
        pendingRanges: totalChunks > 0 ? [[0, totalChunks - 1]] : [],
        currentRangeIndex: 0,
        nextChunkInRange: 0,
        startedSent: false,
        speed: new RollingSpeedTracker(2500),
      });
    }

    this.sendControl({
      type: 'FILE_OFFER',
      offerId,
      senderPeerId: localPeerId,
      senderName: localName,
      files: offerItems,
      ts: now,
    });

    this.emitUpdate(true);
    return offerId;
  }

  // -------------------------------------------------------------------------
  // Responding to Incoming Offers
  // -------------------------------------------------------------------------

  async respondToOffer(
    offerId: string,
    acceptedTransferIds: string[],
    rejectedTransferIds: string[],
    options?: {
      autoDownload?: boolean;
      customHandles?: Map<string, FileSystemFileHandle>;
    },
  ): Promise<void> {
    const offer = this.pendingOffers.get(offerId);
    if (!offer) return;
    this.pendingOffers.delete(offerId);

    const { sessionId, localPeerId } = this.getSessionInfo();
    const acceptedSet = new Set(acceptedTransferIds);
    const rejectedSet = new Set(rejectedTransferIds);

    const actuallyAccepted: string[] = [];
    const actuallyRejected: string[] = [];

    for (const fileMeta of offer.files) {
      if (rejectedSet.has(fileMeta.transferId) || !acceptedSet.has(fileMeta.transferId)) {
        actuallyRejected.push(fileMeta.transferId);
        continue;
      }

      try {
        const { sink, warning } = await createIncomingFileSink({
          transferId: fileMeta.transferId,
          fileSize: fileMeta.size,
          totalChunks: fileMeta.totalChunks,
          mimeType: fileMeta.mimeType,
          customHandle: options?.customHandles?.get(fileMeta.transferId) ?? null,
        });

        const now = Date.now();
        const record: TransferRecordView = {
          transferId: fileMeta.transferId,
          offerId: offer.offerId,
          direction: 'receive',
          peerId: offer.senderPeerId,
          peerName: offer.senderName,
          fileName: fileMeta.name,
          fileSize: fileMeta.size,
          mimeType: fileMeta.mimeType,
          chunkSize: fileMeta.chunkSize,
          totalChunks: fileMeta.totalChunks,
          bytesTransferred: 0,
          confirmedBytes: 0,
          progressPercent: 0,
          speedBytesPerSec: 0,
          etaSeconds: null,
          status: 'queued',
          storageKind: sink.storageKind,
          resumable: sink.resumable,
          warningMessage: warning,
          canDownloadAgain: false,
          createdAt: now,
          updatedAt: now,
        };

        this.incoming.set(fileMeta.transferId, {
          record,
          sink,
          completedRanges: [],
          hasher: new IncrementalSha256(),
          sequentialCursor: 0,
          chunksSinceMetaPersist: 0,
          chunksSinceProgressAck: 0,
          lastProgressAckAt: now,
          completedBlob: null,
          autoDownload: options?.autoDownload ?? sink.storageKind !== 'fsa',
          speed: new RollingSpeedTracker(2500),
          sessionId,
        });

        if (sink.resumable) {
          await saveTransferMeta({
            transferId: fileMeta.transferId,
            sessionId,
            direction: 'receive',
            fileName: fileMeta.name,
            fileSize: fileMeta.size,
            mimeType: fileMeta.mimeType,
            chunkSize: fileMeta.chunkSize,
            totalChunks: fileMeta.totalChunks,
            completedRanges: [],
            receivedBytes: 0,
            storageKind: sink.storageKind,
            resumable: true,
            status: 'queued',
            updatedAt: now,
          });
        }

        actuallyAccepted.push(fileMeta.transferId);
      } catch (err) {
        actuallyRejected.push(fileMeta.transferId);
        const now = Date.now();
        // Record the storage failure locally so the receiver sees why it failed.
        this.incoming.set(fileMeta.transferId, {
          record: {
            transferId: fileMeta.transferId,
            offerId: offer.offerId,
            direction: 'receive',
            peerId: offer.senderPeerId,
            peerName: offer.senderName,
            fileName: fileMeta.name,
            fileSize: fileMeta.size,
            mimeType: fileMeta.mimeType,
            chunkSize: fileMeta.chunkSize,
            totalChunks: fileMeta.totalChunks,
            bytesTransferred: 0,
            confirmedBytes: 0,
            progressPercent: 0,
            speedBytesPerSec: 0,
            etaSeconds: null,
            status: 'failed',
            resumable: false,
            errorMessage: err instanceof Error ? err.message : 'Storage allocation failed.',
            canDownloadAgain: false,
            createdAt: now,
            updatedAt: now,
          },
          sink: {
            storageKind: 'memory',
            resumable: false,
            writeChunk: async () => {},
            flush: async () => {},
            getReadableFile: async () => new Blob(),
            hasPartialData: async () => false,
            cleanup: async () => {},
          },
          completedRanges: [],
          hasher: null,
          sequentialCursor: 0,
          chunksSinceMetaPersist: 0,
          chunksSinceProgressAck: 0,
          lastProgressAckAt: now,
          completedBlob: null,
          autoDownload: false,
          speed: new RollingSpeedTracker(2500),
          sessionId,
        });
      }
    }

    if (actuallyAccepted.length > 0) {
      this.sendControl({
        type: 'FILE_ACCEPT',
        offerId,
        transferIds: actuallyAccepted,
        receiverPeerId: localPeerId,
      });
    }
    if (actuallyRejected.length > 0) {
      this.sendControl({
        type: 'FILE_REJECT',
        offerId,
        transferIds: actuallyRejected,
        receiverPeerId: localPeerId,
        reason: 'Declined or insufficient storage on receiver.',
      });
    }

    this.emitUpdate(true);
  }

  // -------------------------------------------------------------------------
  // Incoming Control & Binary Handling
  // -------------------------------------------------------------------------

  handleControlMessage(jsonText: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(jsonText);
    } catch {
      return;
    }

    const validated = validateTransferControlMessage(raw);
    if (!validated.ok) return;
    const msg = validated.value;

    switch (msg.type) {
      case 'FILE_OFFER': {
        const totalSize = msg.files.reduce((acc, f) => acc + f.size, 0);
        this.pendingOffers.set(msg.offerId, {
          offerId: msg.offerId,
          senderPeerId: msg.senderPeerId,
          senderName: msg.senderName,
          files: msg.files,
          totalSize,
          receivedAt: Date.now(),
        });
        this.emitUpdate(true);
        break;
      }

      case 'FILE_ACCEPT': {
        for (const tid of msg.transferIds) {
          const out = this.outgoing.get(tid);
          if (out && out.record.status === 'offered') {
            out.record.status = 'queued';
            out.record.updatedAt = Date.now();
          }
        }
        this.schedulePump();
        this.emitUpdate(true);
        break;
      }

      case 'FILE_REJECT': {
        for (const tid of msg.transferIds) {
          const out = this.outgoing.get(tid);
          if (out && (out.record.status === 'offered' || out.record.status === 'queued')) {
            out.record.status = 'rejected';
            out.record.errorMessage = msg.reason || 'Declined by receiver';
            out.record.updatedAt = Date.now();
          }
        }
        this.emitUpdate(true);
        break;
      }

      case 'FILE_START': {
        const inc = this.incoming.get(msg.transferId);
        if (!inc) return;
        if (inc.record.status === 'queued' || inc.record.status === 'interrupted') {
          inc.record.status = 'transferring';
          inc.record.updatedAt = Date.now();
          this.emitUpdate(true);
        }
        break;
      }

      case 'FILE_PROGRESS':
      case 'FILE_ACK': {
        const out = this.outgoing.get(msg.transferId);
        if (!out) return;
        const confirmed = msg.type === 'FILE_PROGRESS' ? msg.bytesConfirmed : msg.receivedBytes;
        out.record.confirmedBytes = Math.max(out.record.confirmedBytes, confirmed);
        out.record.updatedAt = Date.now();
        this.emitUpdate();
        break;
      }

      case 'FILE_COMPLETE': {
        void this.handleIncomingComplete(msg.transferId, msg.sha256, msg.totalBytes);
        break;
      }

      case 'FILE_CANCEL': {
        const out = this.outgoing.get(msg.transferId);
        if (out) {
          out.record.status = 'cancelled';
          out.record.errorMessage = msg.reason || 'Cancelled by receiver';
          out.record.updatedAt = Date.now();
          this.schedulePump();
        }
        const inc = this.incoming.get(msg.transferId);
        if (inc) {
          inc.record.status = 'cancelled';
          inc.record.errorMessage = msg.reason || 'Cancelled by sender';
          inc.record.updatedAt = Date.now();
          void inc.sink.cleanup();
        }
        this.emitUpdate(true);
        break;
      }

      case 'FILE_ERROR': {
        const out = this.outgoing.get(msg.transferId);
        if (out && out.record.status !== 'completed') {
          out.record.status = 'failed';
          out.record.errorMessage = msg.message;
          out.record.updatedAt = Date.now();
          this.schedulePump();
        }
        const inc = this.incoming.get(msg.transferId);
        if (inc && inc.record.status !== 'completed') {
          inc.record.status = 'failed';
          inc.record.errorMessage = msg.message;
          inc.record.updatedAt = Date.now();
        }
        this.emitUpdate(true);
        break;
      }

      case 'FILE_RESUME_REQUEST': {
        this.handleResumeRequest(msg);
        break;
      }

      case 'FILE_RESUME_RESPONSE': {
        this.handleResumeResponse(msg);
        break;
      }

      case 'SESSION_PING': {
        this.sendControl({ type: 'SESSION_PONG', ts: msg.ts });
        break;
      }

      case 'SESSION_PONG': {
        const rtt = Math.max(0, Date.now() - msg.ts);
        this.onPingRtt?.(rtt);
        break;
      }
    }
  }

  handleBinaryMessage(buffer: ArrayBuffer): void {
    let decoded;
    try {
      decoded = decodeBinaryFrame(buffer);
    } catch {
      return;
    }

    if (decoded.frameType === BinaryFrameType.BENCHMARK_CHUNK) {
      this.benchmarkBytesCounted += decoded.payload.byteLength;
      if (this.benchmarkResolver) {
        this.benchmarkResolver(this.benchmarkBytesCounted);
      }
      return;
    }

    if (decoded.frameType === BinaryFrameType.CONTROL_JSON) {
      const jsonText = new TextDecoder().decode(decoded.payload);
      this.handleControlMessage(jsonText);
      return;
    }

    const inc = this.incoming.get(decoded.transferId);
    if (!inc) return;
    if (
      inc.record.status === 'cancelled' ||
      inc.record.status === 'failed' ||
      inc.record.status === 'completed'
    ) {
      return;
    }

    const { chunkIndex, payload } = decoded;
    if (chunkIndex >= inc.record.totalChunks) return;

    const expectedLen =
      chunkIndex === inc.record.totalChunks - 1
        ? inc.record.fileSize - chunkIndex * inc.record.chunkSize
        : inc.record.chunkSize;

    if (payload.byteLength !== expectedLen) {
      inc.record.status = 'failed';
      inc.record.errorMessage = `Corrupted chunk ${chunkIndex}: unexpected byte length.`;
      this.sendControl({
        type: 'FILE_ERROR',
        transferId: inc.record.transferId,
        code: 'CHUNK_SIZE_MISMATCH',
        message: inc.record.errorMessage,
      });
      this.emitUpdate(true);
      return;
    }

    if (inc.record.status === 'queued' || inc.record.status === 'interrupted') {
      inc.record.status = 'transferring';
    }

    const alreadyHave = isChunkCompleted(inc.completedRanges, chunkIndex);
    const offset = chunkIndex * inc.record.chunkSize;

    // Update incremental SHA-256 only if chunks arrive sequentially from chunk 0 without resume gap.
    if (!alreadyHave && inc.hasher && chunkIndex === inc.sequentialCursor) {
      inc.hasher.update(payload);
      inc.sequentialCursor += 1;
    } else if (!alreadyHave && chunkIndex !== inc.sequentialCursor) {
      // Out-of-order / resumed chunk: fallback to streaming verification over stored file on completion.
      inc.hasher = null;
    }

    if (!alreadyHave) {
      inc.completedRanges = addChunkToRanges(inc.completedRanges, chunkIndex);
      inc.record.bytesTransferred = Math.min(
        inc.record.fileSize,
        inc.record.bytesTransferred + payload.byteLength,
      );
      inc.record.updatedAt = Date.now();
      inc.speed.record(payload.byteLength);
      this.aggregateSpeed.record(payload.byteLength);
    }

    void inc.sink.writeChunk(chunkIndex, offset, payload).catch((err) => {
      inc.record.status = 'failed';
      inc.record.errorMessage =
        err instanceof Error ? `Storage write failed: ${err.message}` : 'Storage write failed.';
      this.sendControl({
        type: 'FILE_ERROR',
        transferId: inc.record.transferId,
        code: 'STORAGE_WRITE_ERROR',
        message: inc.record.errorMessage,
      });
      this.emitUpdate(true);
    });

    inc.chunksSinceMetaPersist += 1;
    if (inc.sink.resumable && inc.chunksSinceMetaPersist >= 16) {
      inc.chunksSinceMetaPersist = 0;
      void saveTransferMeta({
        transferId: inc.record.transferId,
        sessionId: inc.sessionId,
        direction: 'receive',
        fileName: inc.record.fileName,
        fileSize: inc.record.fileSize,
        mimeType: inc.record.mimeType,
        chunkSize: inc.record.chunkSize,
        totalChunks: inc.record.totalChunks,
        completedRanges: inc.completedRanges,
        receivedBytes: inc.record.bytesTransferred,
        storageKind: inc.sink.storageKind,
        resumable: true,
        status: inc.record.status,
        updatedAt: inc.record.updatedAt,
      });
    }

    inc.chunksSinceProgressAck += 1;
    const now = Date.now();
    if (inc.chunksSinceProgressAck >= 8 || now - inc.lastProgressAckAt >= 250) {
      inc.chunksSinceProgressAck = 0;
      inc.lastProgressAckAt = now;
      this.sendControl({
        type: 'FILE_PROGRESS',
        transferId: inc.record.transferId,
        bytesConfirmed: inc.record.bytesTransferred,
        chunksConfirmed: countChunksInRanges(inc.completedRanges),
      });
    }

    this.emitUpdate();

    if (
      inc.pendingComplete &&
      computeMissingRanges(inc.completedRanges, inc.record.totalChunks).length === 0
    ) {
      const pending = inc.pendingComplete;
      inc.pendingComplete = undefined;
      void this.handleIncomingComplete(
        inc.record.transferId,
        pending.sha256,
        pending.totalBytes,
      );
    }
  }

  private async handleIncomingComplete(
    transferId: string,
    expectedSha256: string,
    expectedBytes: number,
  ): Promise<void> {
    const inc = this.incoming.get(transferId);
    if (!inc || inc.record.status === 'cancelled' || inc.record.status === 'failed') return;

    const missingBefore = computeMissingRanges(inc.completedRanges, inc.record.totalChunks);
    if (missingBefore.length > 0 && inc.record.status !== 'verifying') {
      // Wait for trailing chunks if FILE_COMPLETE arrived via out-of-band control channel.
      inc.pendingComplete = { sha256: expectedSha256, totalBytes: expectedBytes };
      return;
    }

    inc.record.status = 'verifying';
    inc.record.updatedAt = Date.now();
    this.emitUpdate(true);

    try {
      await inc.sink.flush();

      const missing = computeMissingRanges(inc.completedRanges, inc.record.totalChunks);
      if (missing.length > 0) {
        inc.record.status = 'failed';
        inc.record.errorMessage = `Missing ${missing.length} chunk range(s); file incomplete.`;
        this.sendControl({
          type: 'FILE_ERROR',
          transferId,
          code: 'INCOMPLETE_FILE',
          message: inc.record.errorMessage,
        });
        this.emitUpdate(true);
        return;
      }

      const blob = await inc.sink.getReadableFile();
      if (blob.size !== expectedBytes) {
        inc.record.status = 'failed';
        inc.record.errorMessage = `Size mismatch after reconstruction (expected ${expectedBytes} B, got ${blob.size} B).`;
        this.sendControl({
          type: 'FILE_ERROR',
          transferId,
          code: 'SIZE_MISMATCH',
          message: inc.record.errorMessage,
        });
        this.emitUpdate(true);
        return;
      }

      const actualSha256 = inc.hasher
        ? inc.hasher.digestHex()
        : await computeBlobSha256(blob);

      if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
        inc.record.status = 'failed';
        inc.record.errorMessage =
          'SHA-256 integrity verification failed! The transferred file may be corrupted.';
        this.sendControl({
          type: 'FILE_ERROR',
          transferId,
          code: 'CHECKSUM_MISMATCH',
          message: inc.record.errorMessage,
        });
        await inc.sink.cleanup();
        this.emitUpdate(true);
        return;
      }

      inc.completedBlob = blob;
      inc.record.status = 'completed';
      inc.record.verifiedSha256 = actualSha256;
      inc.record.bytesTransferred = inc.record.fileSize;
      inc.record.canDownloadAgain = inc.sink.storageKind !== 'fsa';
      inc.record.updatedAt = Date.now();

      this.sendControl({
        type: 'FILE_PROGRESS',
        transferId,
        bytesConfirmed: inc.record.fileSize,
        chunksConfirmed: inc.record.totalChunks,
      });

      // Remove temporary resume metadata now that transfer is verified complete.
      await deleteTransferMeta(transferId);

      if (inc.autoDownload && inc.sink.storageKind !== 'fsa') {
        triggerBrowserDownload(blob, inc.record.fileName);
      }

      this.emitUpdate(true);
    } catch (err) {
      inc.record.status = 'failed';
      inc.record.errorMessage =
        err instanceof Error ? err.message : 'Failed to verify and finalize received file.';
      this.emitUpdate(true);
    }
  }

  // -------------------------------------------------------------------------
  // Outgoing Scheduler & Backpressure Loop
  // -------------------------------------------------------------------------

  notifyBufferedAmountLow(): void {
    if (this.pumpWaitTimer !== null) {
      window.clearTimeout(this.pumpWaitTimer);
      this.pumpWaitTimer = null;
    }
    this.schedulePump();
  }

  private schedulePump(): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      void this.runPump();
    });
  }

  private promoteQueuedOutgoing(): void {
    let activeCount = 0;
    for (const out of this.outgoing.values()) {
      if (out.record.status === 'transferring') activeCount += 1;
    }
    if (activeCount >= this.maxConcurrentTransfers) return;

    for (const out of this.outgoing.values()) {
      if (activeCount >= this.maxConcurrentTransfers) break;
      if (out.record.status === 'queued') {
        out.record.status = 'transferring';
        out.record.updatedAt = Date.now();
        activeCount += 1;
      }
    }
  }

  private async runPump(): Promise<void> {
    if (this.pumpRunning) return;
    this.pumpRunning = true;

    try {
      while (this.transport.isReady()) {
        this.promoteQueuedOutgoing();

        const activeJobs = Array.from(this.outgoing.values()).filter(
          (s) => s.record.status === 'transferring',
        );
        if (activeJobs.length === 0) {
          break;
        }

        if (this.transport.getDataBufferedAmount() >= HIGH_WATER_MARK_BYTES) {
          if (this.pumpWaitTimer === null) {
            this.pumpWaitTimer = window.setTimeout(() => {
              this.pumpWaitTimer = null;
              this.schedulePump();
            }, 150);
          }
          break;
        }

        let sentAnyInRound = false;
        for (const job of activeJobs) {
          if (!this.transport.isReady()) break;
          if (job.record.status !== 'transferring') continue;
          if (this.transport.getDataBufferedAmount() >= HIGH_WATER_MARK_BYTES) break;

          await this.sendNextChunk(job);
          sentAnyInRound = true;
        }

        if (!sentAnyInRound) {
          break;
        }
      }
    } finally {
      this.pumpRunning = false;
    }
  }

  private async sendNextChunk(job: OutgoingState): Promise<void> {
    if (!job.startedSent) {
      job.startedSent = true;
      this.sendOrderedDataControl(job.record.transferId, {
        type: 'FILE_START',
        transferId: job.record.transferId,
        senderPeerId: this.getSessionInfo().localPeerId,
        chunkSize: job.record.chunkSize,
        totalChunks: job.record.totalChunks,
        size: job.record.fileSize,
      });
    }

    // Handle 0-byte empty file or fully drained ranges.
    if (job.currentRangeIndex >= job.pendingRanges.length) {
      await this.finalizeOutgoingJob(job);
      return;
    }

    const currentRange = job.pendingRanges[job.currentRangeIndex]!;
    if (job.nextChunkInRange < currentRange[0]) {
      job.nextChunkInRange = currentRange[0];
    }

    const chunkIndex = job.nextChunkInRange;
    const startByte = chunkIndex * job.record.chunkSize;
    const endByte = Math.min(startByte + job.record.chunkSize, job.record.fileSize);
    const sliceBuf = await readBlobAsArrayBuffer(job.file.slice(startByte, endByte));

    // Check status again after async File.slice read in case user paused/cancelled/disconnected.
    if (job.record.status !== 'transferring' || !this.transport.isReady()) {
      return;
    }

    const payloadBytes = new Uint8Array(sliceBuf);
    if (!job.wasResumed && job.hasher) {
      job.hasher.update(payloadBytes);
    }

    const frame = encodeBinaryFrame(
      BinaryFrameType.FILE_CHUNK,
      job.record.transferId,
      chunkIndex,
      payloadBytes,
    );

    const ok = this.transport.sendBinary(frame);
    if (!ok) {
      return;
    }

    job.record.bytesTransferred = Math.min(
      job.record.fileSize,
      job.record.bytesTransferred + payloadBytes.byteLength,
    );
    job.record.updatedAt = Date.now();
    job.speed.record(payloadBytes.byteLength);
    this.aggregateSpeed.record(payloadBytes.byteLength);

    if (chunkIndex < currentRange[1]) {
      job.nextChunkInRange += 1;
    } else {
      job.currentRangeIndex += 1;
      const nextRange = job.pendingRanges[job.currentRangeIndex];
      job.nextChunkInRange = nextRange ? nextRange[0] : 0;
    }

    if (job.currentRangeIndex >= job.pendingRanges.length) {
      await this.finalizeOutgoingJob(job);
    }

    this.emitUpdate();
  }

  private async finalizeOutgoingJob(job: OutgoingState): Promise<void> {
    job.record.status = 'verifying';
    job.record.updatedAt = Date.now();
    this.emitUpdate(true);

    const sha256Hex =
      !job.wasResumed && job.hasher
        ? job.hasher.digestHex()
        : await computeBlobSha256(job.file);

    if (job.record.status !== 'verifying') return;

    job.record.verifiedSha256 = sha256Hex;
    job.record.status = 'completed';
    job.record.bytesTransferred = job.record.fileSize;
    job.record.updatedAt = Date.now();

    this.sendOrderedDataControl(job.record.transferId, {
      type: 'FILE_COMPLETE',
      transferId: job.record.transferId,
      sha256: sha256Hex,
      totalBytes: job.record.fileSize,
      totalChunks: job.record.totalChunks,
    });

    this.emitUpdate(true);
    this.schedulePump();
  }

  // -------------------------------------------------------------------------
  // Pause, Cancel, Re-Download, Disconnect & Resume
  // -------------------------------------------------------------------------

  pauseTransfer(transferId: string): void {
    const out = this.outgoing.get(transferId);
    if (out && (out.record.status === 'transferring' || out.record.status === 'queued')) {
      out.record.status = 'paused';
      out.record.updatedAt = Date.now();
      out.speed.reset();
      this.emitUpdate(true);
      this.schedulePump();
    }
  }

  resumePausedTransfer(transferId: string): void {
    const out = this.outgoing.get(transferId);
    if (out && out.record.status === 'paused') {
      out.record.status = 'queued';
      out.record.updatedAt = Date.now();
      this.emitUpdate(true);
      this.schedulePump();
    }
  }

  cancelTransfer(transferId: string): void {
    const { localPeerId } = this.getSessionInfo();
    const out = this.outgoing.get(transferId);
    if (out && out.record.status !== 'completed' && out.record.status !== 'cancelled') {
      out.record.status = 'cancelled';
      out.record.errorMessage = 'Cancelled by sender';
      out.record.updatedAt = Date.now();
      this.sendControl({
        type: 'FILE_CANCEL',
        transferId,
        byPeerId: localPeerId,
        reason: 'Cancelled by sender',
      });
      this.emitUpdate(true);
      this.schedulePump();
      return;
    }

    const inc = this.incoming.get(transferId);
    if (inc && inc.record.status !== 'completed' && inc.record.status !== 'cancelled') {
      inc.record.status = 'cancelled';
      inc.record.errorMessage = 'Cancelled by receiver';
      inc.record.updatedAt = Date.now();
      this.sendControl({
        type: 'FILE_CANCEL',
        transferId,
        byPeerId: localPeerId,
        reason: 'Cancelled by receiver',
      });
      void inc.sink.cleanup();
      this.emitUpdate(true);
    }
  }

  downloadCompletedFile(transferId: string): boolean {
    const inc = this.incoming.get(transferId);
    if (!inc || !inc.completedBlob) return false;
    triggerBrowserDownload(inc.completedBlob, inc.record.fileName);
    return true;
  }

  handleTransportDisconnected(): void {
    if (this.pumpWaitTimer !== null) {
      window.clearTimeout(this.pumpWaitTimer);
      this.pumpWaitTimer = null;
    }
    this.aggregateSpeed.reset();

    for (const out of this.outgoing.values()) {
      if (
        out.record.status === 'transferring' ||
        out.record.status === 'queued' ||
        out.record.status === 'paused'
      ) {
        out.record.status = 'interrupted';
        out.record.updatedAt = Date.now();
        out.speed.reset();
      }
    }

    for (const inc of this.incoming.values()) {
      if (inc.record.status === 'transferring' || inc.record.status === 'queued') {
        inc.record.status = 'interrupted';
        inc.record.updatedAt = Date.now();
        inc.speed.reset();
        void inc.sink.flush();
        if (inc.sink.resumable) {
          void saveTransferMeta({
            transferId: inc.record.transferId,
            sessionId: inc.sessionId,
            direction: 'receive',
            fileName: inc.record.fileName,
            fileSize: inc.record.fileSize,
            mimeType: inc.record.mimeType,
            chunkSize: inc.record.chunkSize,
            totalChunks: inc.record.totalChunks,
            completedRanges: inc.completedRanges,
            receivedBytes: inc.record.bytesTransferred,
            storageKind: inc.sink.storageKind,
            resumable: true,
            status: 'interrupted',
            updatedAt: inc.record.updatedAt,
          });
        }
      }
    }

    this.emitUpdate(true);
  }

  async handleTransportReconnected(): Promise<void> {
    const { localPeerId } = this.getSessionInfo();
    for (const inc of this.incoming.values()) {
      if (inc.record.status !== 'interrupted') continue;

      const hasData = inc.sink.resumable && (await inc.sink.hasPartialData());
      if (!hasData && inc.record.bytesTransferred > 0) {
        inc.record.resumable = false;
        inc.record.status = 'failed';
        inc.record.errorMessage =
          'Partial file data was lost during disconnection. This transfer must be restarted.';
        continue;
      }

      this.sendControl({
        type: 'FILE_RESUME_REQUEST',
        transferId: inc.record.transferId,
        peerId: localPeerId,
        fileName: inc.record.fileName,
        fileSize: inc.record.fileSize,
        chunkSize: inc.record.chunkSize,
        totalChunks: inc.record.totalChunks,
        completedRanges: inc.completedRanges,
      });
    }
    this.emitUpdate(true);
  }

  private handleResumeRequest(
    msg: Extract<TransferControlMessage, { type: 'FILE_RESUME_REQUEST' }>,
  ): void {
    const out = this.outgoing.get(msg.transferId);
    if (!out) {
      this.sendControl({
        type: 'FILE_RESUME_RESPONSE',
        transferId: msg.transferId,
        canResume: false,
        missingRanges: [],
        reason: 'Sender no longer has the original file handle.',
      });
      return;
    }

    if (
      out.file.size !== msg.fileSize ||
      out.record.chunkSize !== msg.chunkSize ||
      out.record.totalChunks !== msg.totalChunks
    ) {
      this.sendControl({
        type: 'FILE_RESUME_RESPONSE',
        transferId: msg.transferId,
        canResume: false,
        missingRanges: [],
        reason: 'File metadata mismatch during resume negotiation.',
      });
      return;
    }

    const missingRanges = computeMissingRanges(msg.completedRanges, out.record.totalChunks);
    const completedChunks = countChunksInRanges(msg.completedRanges);

    out.wasResumed = true;
    out.hasher = null; // Will compute exact SHA-256 across full file on completion.
    out.pendingRanges = missingRanges;
    out.currentRangeIndex = 0;
    out.nextChunkInRange = missingRanges[0] ? missingRanges[0][0] : 0;
    out.startedSent = false;
    out.record.bytesTransferred = Math.min(
      out.record.fileSize,
      completedChunks * out.record.chunkSize,
    );
    out.record.confirmedBytes = out.record.bytesTransferred;
    out.record.status = 'queued';
    out.record.updatedAt = Date.now();

    this.sendControl({
      type: 'FILE_RESUME_RESPONSE',
      transferId: msg.transferId,
      canResume: true,
      missingRanges,
    });

    this.schedulePump();
    this.emitUpdate(true);
  }

  private handleResumeResponse(
    msg: Extract<TransferControlMessage, { type: 'FILE_RESUME_RESPONSE' }>,
  ): void {
    const inc = this.incoming.get(msg.transferId);
    if (!inc) return;

    if (!msg.canResume) {
      inc.record.status = 'failed';
      inc.record.resumable = false;
      inc.record.errorMessage =
        msg.reason || 'Transfer cannot be resumed and must be restarted.';
      void inc.sink.cleanup();
      this.emitUpdate(true);
      return;
    }

    inc.record.status = 'transferring';
    inc.record.updatedAt = Date.now();
    this.emitUpdate(true);
  }

  sendPing(): void {
    this.sendControl({ type: 'SESSION_PING', ts: Date.now() });
  }

  async runThroughputBenchmark(
    sizes: number[] = [64 * 1024, 128 * 1024, 240 * 1024],
    bytesPerTrial = 1024 * 1024,
  ): Promise<BenchmarkResult[]> {
    if (!this.transport.isReady()) {
      throw new Error('Peer connection must be active to benchmark chunk sizes.');
    }
    const maxPayload = Math.max(
      16_384,
      this.transport.getMaxMessageSize() - BINARY_FRAME_HEADER_SIZE,
    );
    const results: BenchmarkResult[] = [];
    const benchId = crypto.randomUUID();

    for (const rawSize of sizes) {
      const chunkSize = Math.min(rawSize, maxPayload);
      const payload = new Uint8Array(chunkSize);
      const chunks = Math.max(4, Math.ceil(bytesPerTrial / chunkSize));
      const start = performance.now();

      for (let i = 0; i < chunks; i += 1) {
        while (this.transport.getDataBufferedAmount() >= HIGH_WATER_MARK_BYTES) {
          await new Promise((r) => setTimeout(r, 15));
        }
        const frame = encodeBinaryFrame(BinaryFrameType.BENCHMARK_CHUNK, benchId, i, payload);
        this.transport.sendBinary(frame);
      }

      // Wait for local SCTP buffer to drain so measurement reflects wire delivery.
      while (this.transport.getDataBufferedAmount() > 0) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const durationMs = Math.max(1, performance.now() - start);
      const bytesSent = chunks * chunkSize;
      results.push({
        chunkSize,
        bytesSent,
        durationMs: Math.round(durationMs),
        throughputBytesPerSec: (bytesSent * 1000) / durationMs,
      });
    }

    return results;
  }

  async cleanupAll(): Promise<void> {
    if (this.uiTickTimer !== null) {
      window.clearInterval(this.uiTickTimer);
      this.uiTickTimer = null;
    }
    if (this.pumpWaitTimer !== null) {
      window.clearTimeout(this.pumpWaitTimer);
      this.pumpWaitTimer = null;
    }
    for (const inc of this.incoming.values()) {
      await inc.sink.cleanup();
    }
    this.outgoing.clear();
    this.incoming.clear();
    this.pendingOffers.clear();
    this.emitUpdate(true);
  }
}
