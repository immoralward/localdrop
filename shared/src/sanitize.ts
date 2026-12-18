import {
  MAX_FILE_SIZE_BYTES,
  type CandidateKind,
  type FileOfferItem,
} from './types.js';

const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;

/**
 * Sanitizes an untrusted filename received from a remote peer.
 * Prevents path traversal, removes control/invalid filesystem characters,
 * avoids Windows reserved device names, and preserves safe extensions.
 */
export function sanitizeFilename(rawName: string, maxLength = 200): string {
  if (typeof rawName !== 'string') {
    return 'unnamed-file';
  }

  // Normalize slashes and take only the final path segment.
  const segments = rawName.replace(/\\/g, '/').split('/');
  let base = segments[segments.length - 1] ?? '';

  // Remove ASCII control characters (0x00-0x1F, 0x7F) and Windows-illegal chars.
  // eslint-disable-next-line no-control-regex
  base = base.replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_');

  // Remove traversal patterns and trim leading/trailing spaces and dots.
  base = base.replace(/\.{2,}/g, '.').replace(/^[\s.]+|[\s.]+$/g, '');

  if (!base || base === '.' || base === '..') {
    return 'unnamed-file';
  }

  // Guard against Windows reserved filenames (with or without extension).
  const dotIdx = base.indexOf('.');
  const stem = dotIdx >= 0 ? base.slice(0, dotIdx) : base;
  if (WINDOWS_RESERVED_NAMES.has(stem.toUpperCase())) {
    base = `_${base}`;
  }

  if (base.length > maxLength) {
    const extIdx = base.lastIndexOf('.');
    if (extIdx > 0 && base.length - extIdx <= 16) {
      const ext = base.slice(extIdx);
      base = base.slice(0, maxLength - ext.length) + ext;
    } else {
      base = base.slice(0, maxLength);
    }
  }

  return base || 'unnamed-file';
}

export function sanitizeDeviceName(raw: unknown, fallback = 'Unknown Device'): string {
  if (typeof raw !== 'string') return fallback;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 48);
  return cleaned || fallback;
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_REGEX.test(value);
}

export function validateFileOfferItem(
  raw: unknown,
): { ok: true; value: FileOfferItem } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'File metadata must be an object.' };
  }

  const obj = raw as Record<string, unknown>;
  if (!isValidUuid(obj.transferId)) {
    return { ok: false, error: 'Invalid transferId format.' };
  }
  if (typeof obj.name !== 'string' || obj.name.trim().length === 0) {
    return { ok: false, error: 'Invalid file name.' };
  }
  if (
    typeof obj.size !== 'number' ||
    !Number.isInteger(obj.size) ||
    obj.size < 0 ||
    obj.size > MAX_FILE_SIZE_BYTES
  ) {
    return { ok: false, error: 'Invalid file size.' };
  }
  if (
    typeof obj.chunkSize !== 'number' ||
    !Number.isInteger(obj.chunkSize) ||
    obj.chunkSize < 4096 ||
    obj.chunkSize > 1024 * 1024
  ) {
    return { ok: false, error: 'Invalid chunk size.' };
  }

  const expectedChunks = obj.size === 0 ? 0 : Math.ceil(obj.size / obj.chunkSize);
  if (
    typeof obj.totalChunks !== 'number' ||
    !Number.isInteger(obj.totalChunks) ||
    obj.totalChunks !== expectedChunks
  ) {
    return { ok: false, error: 'Invalid totalChunks for file size and chunkSize.' };
  }

  const mimeType =
    typeof obj.mimeType === 'string'
      ? // eslint-disable-next-line no-control-regex
        obj.mimeType.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 128)
      : 'application/octet-stream';

  return {
    ok: true,
    value: {
      transferId: obj.transferId.toLowerCase(),
      name: sanitizeFilename(obj.name),
      size: obj.size,
      mimeType: mimeType || 'application/octet-stream',
      chunkSize: obj.chunkSize,
      totalChunks: obj.totalChunks,
    },
  };
}

/**
 * Extracts the ICE candidate type ("host", "srflx", "prflx", "relay")
 * from an SDP candidate attribute string.
 */
export function parseIceCandidateType(candidateStr: string): CandidateKind {
  if (typeof candidateStr !== 'string') return 'unknown';
  const match = /\btyp\s+(host|srflx|prflx|relay)\b/i.exec(candidateStr);
  if (!match || !match[1]) return 'unknown';
  return match[1].toLowerCase() as CandidateKind;
}

export function isRelayIceCandidate(candidateStr: string): boolean {
  return parseIceCandidateType(candidateStr) === 'relay';
}

/**
 * Strips any `a=candidate:... typ relay ...` lines from an SDP payload
 * to enforce direct-only WebRTC negotiation with zero TURN relaying.
 */
export function stripRelayCandidatesFromSdp(sdp: string): {
  sdp: string;
  strippedCount: number;
} {
  const lines = sdp.split(/\r?\n/);
  let strippedCount = 0;
  const kept: string[] = [];

  for (const line of lines) {
    if (line.startsWith('a=candidate:') && isRelayIceCandidate(line)) {
      strippedCount += 1;
      continue;
    }
    kept.push(line);
  }

  const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n';
  return {
    sdp: kept.join(lineEnding),
    strippedCount,
  };
}
