import { isValidUuid } from './sanitize.js';

export const BINARY_FRAME_MAGIC_0 = 0x4c; // 'L'
export const BINARY_FRAME_MAGIC_1 = 0x44; // 'D'
export const BINARY_FRAME_VERSION = 1;
export const BINARY_FRAME_HEADER_SIZE = 28;

export const BinaryFrameType = {
  FILE_CHUNK: 0x01,
  BENCHMARK_CHUNK: 0x02,
  CONTROL_JSON: 0x03,
} as const;

export type BinaryFrameKind = (typeof BinaryFrameType)[keyof typeof BinaryFrameType];

export interface DecodedBinaryFrame {
  frameType: BinaryFrameKind;
  transferId: string;
  chunkIndex: number;
  payload: Uint8Array;
}

export function uuidToBytes(uuid: string): Uint8Array {
  if (!isValidUuid(uuid)) {
    throw new Error(`Invalid UUID: ${uuid}`);
  }
  const hex = uuid.replace(/-/g, '').toLowerCase();
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.length !== 16) {
    throw new Error(`Expected 16 bytes for UUID, got ${bytes.length}`);
  }
  let hex = '';
  for (let i = 0; i < 16; i += 1) {
    const b = bytes[i] ?? 0;
    hex += b.toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Encodes a binary chunk frame with a fixed 28-byte header + raw payload bytes.
 * Header layout (big-endian):
 *  [0..1]   Magic ('LD')
 *  [2]      Version (1)
 *  [3]      FrameType (0x01 = FILE_CHUNK, 0x02 = BENCHMARK_CHUNK)
 *  [4..19]  TransferId UUID (16 bytes)
 *  [20..23] ChunkIndex (uint32)
 *  [24..27] PayloadLength (uint32)
 */
export function encodeBinaryFrame(
  frameType: BinaryFrameKind,
  transferId: string,
  chunkIndex: number,
  payload: Uint8Array,
): Uint8Array {
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error(`Invalid chunkIndex: ${chunkIndex}`);
  }
  const frame = new Uint8Array(BINARY_FRAME_HEADER_SIZE + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);

  frame[0] = BINARY_FRAME_MAGIC_0;
  frame[1] = BINARY_FRAME_MAGIC_1;
  frame[2] = BINARY_FRAME_VERSION;
  frame[3] = frameType;

  const idBytes = uuidToBytes(transferId);
  frame.set(idBytes, 4);

  view.setUint32(20, chunkIndex, false);
  view.setUint32(24, payload.byteLength, false);

  frame.set(payload, BINARY_FRAME_HEADER_SIZE);
  return frame;
}

export function decodeBinaryFrame(raw: ArrayBuffer | Uint8Array): DecodedBinaryFrame {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < BINARY_FRAME_HEADER_SIZE) {
    throw new Error(`Binary frame too short: ${bytes.byteLength} bytes`);
  }
  if (bytes[0] !== BINARY_FRAME_MAGIC_0 || bytes[1] !== BINARY_FRAME_MAGIC_1) {
    throw new Error('Invalid LocalDrop binary frame magic bytes.');
  }
  if (bytes[2] !== BINARY_FRAME_VERSION) {
    throw new Error(`Unsupported binary frame version: ${bytes[2]}`);
  }

  const frameType = bytes[3];
  if (
    frameType !== BinaryFrameType.FILE_CHUNK &&
    frameType !== BinaryFrameType.BENCHMARK_CHUNK &&
    frameType !== BinaryFrameType.CONTROL_JSON
  ) {
    throw new Error(`Unsupported binary frame type: ${frameType}`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const transferId = bytesToUuid(bytes.subarray(4, 20));
  const chunkIndex = view.getUint32(20, false);
  const payloadLength = view.getUint32(24, false);

  if (bytes.byteLength !== BINARY_FRAME_HEADER_SIZE + payloadLength) {
    throw new Error(
      `Frame length mismatch: expected ${BINARY_FRAME_HEADER_SIZE + payloadLength}, got ${bytes.byteLength}`,
    );
  }

  return {
    frameType,
    transferId,
    chunkIndex,
    payload: bytes.subarray(BINARY_FRAME_HEADER_SIZE),
  };
}
