import { describe, expect, it } from 'vitest';
import {
  BinaryFrameType,
  decodeBinaryFrame,
  encodeBinaryFrame,
  isRelayIceCandidate,
  parseIceCandidateType,
  sanitizeFilename,
  stripRelayCandidatesFromSdp,
  validateFileOfferItem,
  validateSignallingClientMessage,
  validateTransferControlMessage,
} from './index.js';

describe('sanitizeFilename', () => {
  it('strips path traversal and directory prefixes', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('C:\\Users\\test\\..\\secret.txt')).toBe('secret.txt');
    expect(sanitizeFilename('...')).toBe('unnamed-file');
  });

  it('guards against Windows reserved device names', () => {
    expect(sanitizeFilename('CON.txt')).toBe('_CON.txt');
    expect(sanitizeFilename('nul')).toBe('_nul');
    expect(sanitizeFilename('COM1.log')).toBe('_COM1.log');
  });

  it('replaces control and illegal characters', () => {
    expect(sanitizeFilename('my<file>:"name|?.pdf')).toBe('my_file___name__.pdf');
  });
});

describe('binaryProtocol', () => {
  it('round-trips a binary FILE_CHUNK frame', () => {
    const transferId = '550e8400-e29b-41d4-a716-446655440000';
    const payload = new Uint8Array([10, 20, 30, 40, 255]);
    const encoded = encodeBinaryFrame(BinaryFrameType.FILE_CHUNK, transferId, 42, payload);
    const decoded = decodeBinaryFrame(encoded);

    expect(decoded.frameType).toBe(BinaryFrameType.FILE_CHUNK);
    expect(decoded.transferId).toBe(transferId);
    expect(decoded.chunkIndex).toBe(42);
    expect(Array.from(decoded.payload)).toEqual([10, 20, 30, 40, 255]);
  });

  it('rejects corrupted magic bytes', () => {
    const transferId = '550e8400-e29b-41d4-a716-446655440000';
    const encoded = encodeBinaryFrame(BinaryFrameType.FILE_CHUNK, transferId, 0, new Uint8Array([1]));
    encoded[0] = 0x00;
    expect(() => decodeBinaryFrame(encoded)).toThrow();
  });
});

describe('ICE relay filtering', () => {
  it('detects candidate types accurately', () => {
    expect(
      parseIceCandidateType('candidate:1 1 UDP 2122260223 192.168.1.10 54321 typ host'),
    ).toBe('host');
    expect(
      parseIceCandidateType('candidate:2 1 UDP 1686052607 203.0.113.5 54321 typ srflx raddr 192.168.1.10 rport 54321'),
    ).toBe('srflx');
    expect(
      isRelayIceCandidate('candidate:3 1 UDP 16777215 198.51.100.2 3478 typ relay raddr 203.0.113.5 rport 54321'),
    ).toBe(true);
  });

  it('strips relay candidates from SDP', () => {
    const sdp = [
      'v=0',
      'a=candidate:1 1 UDP 2122260223 192.168.1.10 54321 typ host',
      'a=candidate:2 1 UDP 16777215 198.51.100.2 3478 typ relay raddr 0.0.0.0 rport 0',
      'a=end-of-candidates',
    ].join('\r\n');
    const res = stripRelayCandidatesFromSdp(sdp);
    expect(res.strippedCount).toBe(1);
    expect(res.sdp).not.toContain('typ relay');
    expect(res.sdp).toContain('typ host');
  });
});

describe('protocol validation', () => {
  it('validates file offer metadata and rejects mismatched totalChunks', () => {
    const good = validateFileOfferItem({
      transferId: '550e8400-e29b-41d4-a716-446655440000',
      name: '../hello.bin',
      size: 300_000,
      mimeType: 'application/octet-stream',
      chunkSize: 131_072,
      totalChunks: 3,
    });
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.value.name).toBe('hello.bin');
    }

    const bad = validateFileOfferItem({
      transferId: '550e8400-e29b-41d4-a716-446655440000',
      name: 'hello.bin',
      size: 300_000,
      mimeType: 'application/octet-stream',
      chunkSize: 131_072,
      totalChunks: 99,
    });
    expect(bad.ok).toBe(false);
  });

  it('validates signalling and control messages', () => {
    const sig = validateSignallingClientMessage({
      type: 'CREATE_SESSION',
      deviceName: 'Windows PC',
      deviceType: 'windows-pc',
    });
    expect(sig.ok).toBe(true);

    const ctrl = validateTransferControlMessage({
      type: 'FILE_COMPLETE',
      transferId: '550e8400-e29b-41d4-a716-446655440000',
      sha256: 'a'.repeat(64),
      totalBytes: 1024,
      totalChunks: 1,
    });
    expect(ctrl.ok).toBe(true);
  });
});
