// @vitest-environment jsdom
import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { computeBlobSha256, IncrementalSha256 } from './checksum.js';
import { RollingSpeedTracker } from './speedTracker.js';
import {
  addChunkToRanges,
  computeMissingRanges,
  countChunksInRanges,
} from '../storage/transferStorage.js';
import { TransferEngine, type TransferTransport } from './TransferEngine.js';

describe('IncrementalSha256 & computeBlobSha256', () => {
  it('matches Node crypto SHA-256 across multi-chunk streams', async () => {
    const data = crypto.randomBytes(300_000);
    const expected = crypto.createHash('sha256').update(data).digest('hex');

    const inc = new IncrementalSha256();
    inc.update(data.subarray(0, 100_000));
    inc.update(data.subarray(100_000, 250_000));
    inc.update(data.subarray(250_000));
    expect(inc.digestHex()).toBe(expected);

    const blob = new Blob([data]);
    const fromBlob = await computeBlobSha256(blob, 65_536);
    expect(fromBlob).toBe(expected);
  });
});

describe('Range interval tracking for resumable transfers', () => {
  it('merges adjacent and overlapping chunks and computes missing ranges', () => {
    let ranges: [number, number][] = [];
    ranges = addChunkToRanges(ranges, 0);
    ranges = addChunkToRanges(ranges, 1);
    ranges = addChunkToRanges(ranges, 3);
    ranges = addChunkToRanges(ranges, 2);
    expect(ranges).toEqual([[0, 3]]);

    ranges = addChunkToRanges(ranges, 6);
    ranges = addChunkToRanges(ranges, 7);
    expect(ranges).toEqual([
      [0, 3],
      [6, 7],
    ]);
    expect(countChunksInRanges(ranges)).toBe(6);
    expect(computeMissingRanges(ranges, 10)).toEqual([
      [4, 5],
      [8, 9],
    ]);
  });
});

describe('RollingSpeedTracker', () => {
  it('calculates rolling speed and ETA cleanly', () => {
    const tracker = new RollingSpeedTracker(2000);
    tracker.record(500_000, 1000);
    tracker.record(500_000, 2000);
    const bps = tracker.getBytesPerSecond(2000);
    expect(bps).toBeGreaterThan(400_000);
    const eta = tracker.getEtaSeconds(1_000_000, 2000);
    expect(eta).toBeGreaterThan(0);
  });
});

describe('TransferEngine end-to-end (paired engines over virtual channel)', () => {
  function createPairedEngines() {
    let connected = true;
    let senderRef: TransferEngine;
    let receiverRef: TransferEngine;

    const senderTransport: TransferTransport = {
      isReady: () => connected,
      getMaxMessageSize: () => 256 * 1024,
      getDataBufferedAmount: () => 0,
      sendControl: (txt) => {
        if (!connected) return false;
        queueMicrotask(() => receiverRef.handleControlMessage(txt));
        return true;
      },
      sendBinary: (frame) => {
        if (!connected) return false;
        const copy = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer;
        queueMicrotask(() => receiverRef.handleBinaryMessage(copy));
        return true;
      },
    };

    const receiverTransport: TransferTransport = {
      isReady: () => connected,
      getMaxMessageSize: () => 256 * 1024,
      getDataBufferedAmount: () => 0,
      sendControl: (txt) => {
        if (!connected) return false;
        queueMicrotask(() => senderRef.handleControlMessage(txt));
        return true;
      },
      sendBinary: (frame) => {
        if (!connected) return false;
        const copy = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer;
        queueMicrotask(() => senderRef.handleBinaryMessage(copy));
        return true;
      },
    };

    senderRef = new TransferEngine(
      () => ({
        sessionId: 'sess-1',
        localPeerId: 'peer-a',
        localName: 'Laptop',
        remotePeerId: 'peer-b',
        remoteName: 'Phone',
      }),
      senderTransport,
      () => {},
    );

    receiverRef = new TransferEngine(
      () => ({
        sessionId: 'sess-1',
        localPeerId: 'peer-b',
        localName: 'Phone',
        remotePeerId: 'peer-a',
        remoteName: 'Laptop',
      }),
      receiverTransport,
      () => {},
    );

    return {
      sender: senderRef,
      receiver: receiverRef,
      setConnected: (val: boolean) => {
        connected = val;
      },
    };
  }

  it('transfers multiple files with approval, SHA-256 verification, and rejection', async () => {
    const { sender, receiver } = createPairedEngines();
    sender.configure({ chunkSize: 32 * 1024, maxConcurrentTransfers: 2 });

    const payload1 = crypto.randomBytes(100_000);
    const payload2 = crypto.randomBytes(45_000);
    const expectedSha1 = crypto.createHash('sha256').update(payload1).digest('hex');

    const file1 = new File([payload1], 'report.bin', { type: 'application/octet-stream' });
    const file2 = new File([payload2], 'skip-me.txt', { type: 'text/plain' });

    const offerId = sender.offerFiles([file1, file2]);
    expect(offerId).toBeTruthy();

    await vi.waitFor(() => {
      expect(receiver.getSnapshot().pendingOffers.length).toBe(1);
    });

    const offer = receiver.getSnapshot().pendingOffers[0]!;
    const acceptId = offer.files.find((f) => f.name === 'report.bin')!.transferId;
    const rejectId = offer.files.find((f) => f.name === 'skip-me.txt')!.transferId;

    await receiver.respondToOffer(offer.offerId, [acceptId], [rejectId], {
      autoDownload: false,
    });

    await vi.waitFor(
      () => {
        const recSnap = receiver.getSnapshot();
        const sendSnap = sender.getSnapshot();
        const recItem = recSnap.transfers.find((t) => t.transferId === acceptId);
        const rejItem = sendSnap.transfers.find((t) => t.transferId === rejectId);
        expect(recItem?.status).toBe('completed');
        expect(recItem?.verifiedSha256).toBe(expectedSha1);
        expect(rejItem?.status).toBe('rejected');
      },
      { timeout: 5000 },
    );

    await sender.cleanupAll();
    await receiver.cleanupAll();
  });

  it('resumes an interrupted transfer from missing chunk ranges when OPFS is available and verifies SHA-256', async () => {
    // Provide a minimal in-memory OPFS implementation in jsdom to exercise OpfsFileSink + resume protocol.
    const opfsFiles = new Map<string, Uint8Array>();
    const makeFileHandle = (name: string) => ({
      createWritable: async () => {
        let buf = opfsFiles.get(name) ?? new Uint8Array(0);
        return {
          write: async (arg: { type: 'write'; position: number; data: Uint8Array }) => {
            const needed = arg.position + arg.data.byteLength;
            if (needed > buf.byteLength) {
              const grown = new Uint8Array(needed);
              grown.set(buf);
              buf = grown;
            }
            buf.set(arg.data, arg.position);
          },
          close: async () => {
            opfsFiles.set(name, buf);
          },
        };
      },
      getFile: async () => new File([(opfsFiles.get(name) ?? new Uint8Array(0)) as BlobPart], name),
    });

    const origStorage = navigator.storage;
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => ({
            getFileHandle: async (n: string) => makeFileHandle(n),
            removeEntry: async (n: string) => {
              opfsFiles.delete(n);
            },
          }),
        }),
        estimate: async () => ({ quota: 1024 * 1024 * 1024, usage: 0 }),
      },
    });

    try {
      const { sender, receiver, setConnected } = createPairedEngines();
      sender.configure({ chunkSize: 16 * 1024, maxConcurrentTransfers: 1 });

      const payload = crypto.randomBytes(160_000); // 10 chunks of 16 KiB
      const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
      const file = new File([payload], 'resumable.bin', { type: 'application/octet-stream' });

      sender.offerFiles([file]);
      await vi.waitFor(() => expect(receiver.getSnapshot().pendingOffers.length).toBe(1));
      const offer = receiver.getSnapshot().pendingOffers[0]!;
      const tid = offer.files[0]!.transferId;

      // Drop connection after 5 binary frames (FILE_START + 4 chunks).
      let deliveredFrames = 0;
      const origHandleBinary = receiver.handleBinaryMessage.bind(receiver);
      receiver.handleBinaryMessage = (buf: ArrayBuffer) => {
        origHandleBinary(buf);
        deliveredFrames += 1;
        if (deliveredFrames === 5) {
          setConnected(false);
          sender.handleTransportDisconnected();
          receiver.handleTransportDisconnected();
        }
      };

      await receiver.respondToOffer(offer.offerId, [tid], [], { autoDownload: false });

      await vi.waitFor(() => {
        expect(receiver.getSnapshot().transfers.find((t) => t.transferId === tid)?.status).toBe(
          'interrupted',
        );
      });

      // Restore normal delivery and reconnect.
      receiver.handleBinaryMessage = origHandleBinary;
      setConnected(true);
      await receiver.handleTransportReconnected();

      await vi.waitFor(
        () => {
          const recItem = receiver.getSnapshot().transfers.find((t) => t.transferId === tid);
          expect(recItem?.status).toBe('completed');
          expect(recItem?.verifiedSha256).toBe(expectedSha);
        },
        { timeout: 5000 },
      );

      await sender.cleanupAll();
      await receiver.cleanupAll();
    } finally {
      Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: origStorage,
      });
    }
  });
});
