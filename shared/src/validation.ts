import {
  MAX_OFFER_FILES,
  type DeviceType,
  type SignallingClientMessage,
  type TransferControlMessage,
} from './types.js';
import {
  isValidSha256Hex,
  isValidUuid,
  sanitizeDeviceName,
  sanitizeFilename,
  validateFileOfferItem,
} from './sanitize.js';

const VALID_DEVICE_TYPES = new Set<DeviceType>([
  'android-phone',
  'android-tablet',
  'windows-pc',
  'mac',
  'linux-pc',
  'ios-device',
  'unknown',
]);

export function normalizeDeviceType(raw: unknown): DeviceType {
  if (typeof raw === 'string' && VALID_DEVICE_TYPES.has(raw as DeviceType)) {
    return raw as DeviceType;
  }
  return 'unknown';
}

export function normalizeManualCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length < 4 || cleaned.length > 12) return null;
  return cleaned;
}

export function validateSignallingClientMessage(
  raw: unknown,
): { ok: true; value: SignallingClientMessage } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Message must be a JSON object.' };
  }
  const msg = raw as Record<string, unknown>;
  switch (msg.type) {
    case 'CREATE_SESSION': {
      const maxPeers =
        typeof msg.maxPeers === 'number' &&
        Number.isInteger(msg.maxPeers) &&
        msg.maxPeers >= 2 &&
        msg.maxPeers <= 8
          ? msg.maxPeers
          : 2;
      return {
        ok: true,
        value: {
          type: 'CREATE_SESSION',
          deviceName: sanitizeDeviceName(msg.deviceName, 'Host Device'),
          deviceType: normalizeDeviceType(msg.deviceType),
          maxPeers,
        },
      };
    }

    case 'LOOKUP_SESSION': {
      const sessionId =
        typeof msg.sessionId === 'string' ? msg.sessionId.trim().slice(0, 64) : undefined;
      const manualCode = normalizeManualCode(msg.manualCode) ?? undefined;
      const joinToken =
        typeof msg.joinToken === 'string' ? msg.joinToken.trim().slice(0, 128) : undefined;
      if (!sessionId && !manualCode) {
        return { ok: false, error: 'sessionId or manualCode is required.' };
      }
      return {
        ok: true,
        value: { type: 'LOOKUP_SESSION', sessionId, manualCode, joinToken },
      };
    }

    case 'JOIN_SESSION': {
      const sessionId =
        typeof msg.sessionId === 'string' ? msg.sessionId.trim().slice(0, 64) : undefined;
      const manualCode = normalizeManualCode(msg.manualCode) ?? undefined;
      const joinToken =
        typeof msg.joinToken === 'string' ? msg.joinToken.trim().slice(0, 128) : undefined;
      const reconnectPeerId =
        typeof msg.reconnectPeerId === 'string'
          ? msg.reconnectPeerId.trim().slice(0, 64)
          : undefined;
      if (!sessionId && !manualCode) {
        return { ok: false, error: 'sessionId or manualCode is required.' };
      }
      return {
        ok: true,
        value: {
          type: 'JOIN_SESSION',
          sessionId,
          manualCode,
          joinToken,
          deviceName: sanitizeDeviceName(msg.deviceName, 'Guest Device'),
          deviceType: normalizeDeviceType(msg.deviceType),
          reconnectPeerId,
        },
      };
    }

    case 'SIGNAL_OFFER':
    case 'SIGNAL_ANSWER': {
      if (typeof msg.targetPeerId !== 'string' || !msg.targetPeerId.trim()) {
        return { ok: false, error: 'targetPeerId is required.' };
      }
      if (!msg.sdp || typeof msg.sdp !== 'object') {
        return { ok: false, error: 'sdp object is required.' };
      }
      const sdpObj = msg.sdp as Record<string, unknown>;
      const expectedType = msg.type === 'SIGNAL_OFFER' ? 'offer' : 'answer';
      if (sdpObj.type !== expectedType || typeof sdpObj.sdp !== 'string' || sdpObj.sdp.length > 256_000) {
        return { ok: false, error: `Invalid ${expectedType} SDP payload.` };
      }
      return {
        ok: true,
        value: {
          type: msg.type,
          targetPeerId: msg.targetPeerId.trim(),
          sdp: { type: expectedType, sdp: sdpObj.sdp },
        },
      };
    }

    case 'SIGNAL_ICE': {
      if (typeof msg.targetPeerId !== 'string' || !msg.targetPeerId.trim()) {
        return { ok: false, error: 'targetPeerId is required.' };
      }
      if (!msg.candidate || typeof msg.candidate !== 'object') {
        return { ok: false, error: 'candidate object is required.' };
      }
      const cand = msg.candidate as Record<string, unknown>;
      if (typeof cand.candidate !== 'string' || cand.candidate.length > 4096) {
        return { ok: false, error: 'Invalid ICE candidate string.' };
      }
      return {
        ok: true,
        value: {
          type: 'SIGNAL_ICE',
          targetPeerId: msg.targetPeerId.trim(),
          candidate: {
            candidate: cand.candidate,
            sdpMid: typeof cand.sdpMid === 'string' || cand.sdpMid === null ? cand.sdpMid : undefined,
            sdpMLineIndex:
              typeof cand.sdpMLineIndex === 'number' || cand.sdpMLineIndex === null
                ? cand.sdpMLineIndex
                : undefined,
            usernameFragment:
              typeof cand.usernameFragment === 'string' || cand.usernameFragment === null
                ? cand.usernameFragment
                : undefined,
          },
        },
      };
    }

    case 'LEAVE_SESSION':
      return { ok: true, value: { type: 'LEAVE_SESSION' } };

    case 'PING':
      return {
        ok: true,
        value: { type: 'PING', ts: typeof msg.ts === 'number' ? msg.ts : Date.now() },
      };

    default:
      return { ok: false, error: 'Unsupported signalling message type.' };
  }
}

function validateRanges(raw: unknown, maxChunk: number): [number, number][] | null {
  if (!Array.isArray(raw) || raw.length > 100_000) return null;
  const out: [number, number][] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length !== 2) return null;
    const start = item[0];
    const end = item[1];
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end >= maxChunk
    ) {
      return null;
    }
    out.push([start, end]);
  }
  return out;
}

export function validateTransferControlMessage(
  raw: unknown,
): { ok: true; value: TransferControlMessage } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Control message must be an object.' };
  }
  const msg = raw as Record<string, unknown>;

  switch (msg.type) {
    case 'FILE_OFFER': {
      if (!isValidUuid(msg.offerId)) return { ok: false, error: 'Invalid offerId.' };
      if (typeof msg.senderPeerId !== 'string' || !msg.senderPeerId) {
        return { ok: false, error: 'Invalid senderPeerId.' };
      }
      if (!Array.isArray(msg.files) || msg.files.length === 0 || msg.files.length > MAX_OFFER_FILES) {
        return { ok: false, error: 'Invalid files list in FILE_OFFER.' };
      }
      const files = [];
      for (const f of msg.files) {
        const res = validateFileOfferItem(f);
        if (!res.ok) return res;
        files.push(res.value);
      }
      return {
        ok: true,
        value: {
          type: 'FILE_OFFER',
          offerId: msg.offerId.toLowerCase(),
          senderPeerId: msg.senderPeerId.slice(0, 64),
          senderName: sanitizeDeviceName(msg.senderName, 'Peer'),
          files,
          ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
        },
      };
    }

    case 'FILE_ACCEPT':
    case 'FILE_REJECT': {
      if (!isValidUuid(msg.offerId)) return { ok: false, error: 'Invalid offerId.' };
      if (typeof msg.receiverPeerId !== 'string' || !msg.receiverPeerId) {
        return { ok: false, error: 'Invalid receiverPeerId.' };
      }
      if (!Array.isArray(msg.transferIds) || msg.transferIds.length > MAX_OFFER_FILES) {
        return { ok: false, error: 'Invalid transferIds.' };
      }
      const ids: string[] = [];
      for (const id of msg.transferIds) {
        if (!isValidUuid(id)) return { ok: false, error: 'Invalid transferId in list.' };
        ids.push(id.toLowerCase());
      }
      if (msg.type === 'FILE_ACCEPT') {
        return {
          ok: true,
          value: {
            type: 'FILE_ACCEPT',
            offerId: msg.offerId.toLowerCase(),
            transferIds: ids,
            receiverPeerId: msg.receiverPeerId.slice(0, 64),
          },
        };
      }
      return {
        ok: true,
        value: {
          type: 'FILE_REJECT',
          offerId: msg.offerId.toLowerCase(),
          transferIds: ids,
          receiverPeerId: msg.receiverPeerId.slice(0, 64),
          reason: typeof msg.reason === 'string' ? msg.reason.slice(0, 128) : undefined,
        },
      };
    }

    case 'FILE_START': {
      if (!isValidUuid(msg.transferId)) return { ok: false, error: 'Invalid transferId.' };
      if (typeof msg.senderPeerId !== 'string') return { ok: false, error: 'Invalid senderPeerId.' };
      if (
        typeof msg.chunkSize !== 'number' ||
        !Number.isInteger(msg.chunkSize) ||
        msg.chunkSize < 4096 ||
        msg.chunkSize > 1024 * 1024
      ) {
        return { ok: false, error: 'Invalid chunkSize.' };
      }
      if (typeof msg.totalChunks !== 'number' || !Number.isInteger(msg.totalChunks) || msg.totalChunks < 0) {
        return { ok: false, error: 'Invalid totalChunks.' };
      }
      if (typeof msg.size !== 'number' || !Number.isInteger(msg.size) || msg.size < 0) {
        return { ok: false, error: 'Invalid size.' };
      }
      return {
        ok: true,
        value: {
          type: 'FILE_START',
          transferId: msg.transferId.toLowerCase(),
          senderPeerId: msg.senderPeerId.slice(0, 64),
          chunkSize: msg.chunkSize,
          totalChunks: msg.totalChunks,
          size: msg.size,
        },
      };
    }

    case 'FILE_ACK': {
      if (!isValidUuid(msg.transferId)) return { ok: false, error: 'Invalid transferId.' };
      if (typeof msg.chunkIndex !== 'number' || !Number.isInteger(msg.chunkIndex) || msg.chunkIndex < 0) {
        return { ok: false, error: 'Invalid chunkIndex.' };
      }
      if (typeof msg.receivedBytes !== 'number' || !Number.isInteger(msg.receivedBytes) || msg.receivedBytes < 0) {
        return { ok: false, error: 'Invalid receivedBytes.' };
      }
      return {
        ok: true,
        value: {
          type: 'FILE_ACK',
          transferId: msg.transferId.toLowerCase(),
          chunkIndex: msg.chunkIndex,
          receivedBytes: msg.receivedBytes,
        },
      };
    }

    case 'FILE_PROGRESS': {
      if (!isValidUuid(msg.transferId)) return { ok: false, error: 'Invalid transferId.' };
      if (
        typeof msg.bytesConfirmed !== 'number' ||
        !Number.isInteger(msg.bytesConfirmed) ||
        msg.bytesConfirmed < 0
      ) {
        return { ok: false, error: 'Invalid bytesConfirmed.' };
      }
      if (
        typeof msg.chunksConfirmed !== 'number' ||
        !Number.isInteger(msg.chunksConfirmed) ||
        msg.chunksConfirmed < 0
      ) {
        return { ok: false, error: 'Invalid chunksConfirmed.' };
      }
      return {
        ok: true,
        value: {
          type: 'FILE_PROGRESS',
          transferId: msg.transferId.toLowerCase(),
          bytesConfirmed: msg.bytesConfirmed,
          chunksConfirmed: msg.chunksConfirmed,
        },
      };
    }

    case 'FILE_COMPLETE': {
      if (!isValidUuid(msg.transferId)) return { ok: false, error: 'Invalid transferId.' };
      if (!isValidSha256Hex(msg.sha256)) return { ok: false, error: 'Invalid SHA-256 digest.' };
      if (typeof msg.totalBytes !== 'number' || !Number.isInteger(msg.totalBytes) || msg.totalBytes < 0) {
        return { ok: false, error: 'Invalid totalBytes.' };
      }
      if (typeof msg.totalChunks !== 'number' || !Number.isInteger(msg.totalChunks) || msg.totalChunks < 0) {
        return { ok: false, error: 'Invalid totalChunks.' };
      }
      return {
        ok: true,
        value: {
          type: 'FILE_COMPLETE',
          transferId: msg.transferId.toLowerCase(),
          sha256: msg.sha256.toLowerCase(),
          totalBytes: msg.totalBytes,
          totalChunks: msg.totalChunks,
        },
      };
    }

    case 'FILE_ERROR': {
      if (!isValidUuid(msg.transferId)) return { ok: false, error: 'Invalid transferId.' };
      return {
        ok: true,
        value: {
          type: 'FILE_ERROR',
          transferId: msg.transferId.toLowerCase(),
          code: typeof msg.code === 'string' ? msg.code.slice(0, 64) : 'UNKNOWN',
          message: typeof msg.message === 'string' ? msg.message.slice(0, 256) : 'Transfer error.',
        },
      };
    }

    case 'FILE_CANCEL': {
      if (!isValidUuid(msg.transferId)) return { ok: false, error: 'Invalid transferId.' };
      return {
        ok: true,
        value: {
          type: 'FILE_CANCEL',
          transferId: msg.transferId.toLowerCase(),
          byPeerId: typeof msg.byPeerId === 'string' ? msg.byPeerId.slice(0, 64) : '',
          reason: typeof msg.reason === 'string' ? msg.reason.slice(0, 128) : undefined,
        },
      };
    }

    case 'FILE_RESUME_REQUEST': {
      if (!isValidUuid(msg.transferId)) return { ok: false, error: 'Invalid transferId.' };
      if (typeof msg.peerId !== 'string' || !msg.peerId) {
        return { ok: false, error: 'Invalid peerId.' };
      }
      if (
        typeof msg.fileSize !== 'number' ||
        !Number.isInteger(msg.fileSize) ||
        msg.fileSize < 0 ||
        typeof msg.chunkSize !== 'number' ||
        !Number.isInteger(msg.chunkSize) ||
        msg.chunkSize < 4096 ||
        typeof msg.totalChunks !== 'number' ||
        !Number.isInteger(msg.totalChunks) ||
        msg.totalChunks < 0
      ) {
        return { ok: false, error: 'Invalid resume metadata.' };
      }
      const ranges = validateRanges(msg.completedRanges, msg.totalChunks);
      if (!ranges) return { ok: false, error: 'Invalid completedRanges.' };
      return {
        ok: true,
        value: {
          type: 'FILE_RESUME_REQUEST',
          transferId: msg.transferId.toLowerCase(),
          peerId: msg.peerId.slice(0, 64),
          fileName: sanitizeFilename(typeof msg.fileName === 'string' ? msg.fileName : 'file'),
          fileSize: msg.fileSize,
          chunkSize: msg.chunkSize,
          totalChunks: msg.totalChunks,
          completedRanges: ranges,
        },
      };
    }

    case 'FILE_RESUME_RESPONSE': {
      if (!isValidUuid(msg.transferId)) return { ok: false, error: 'Invalid transferId.' };
      if (typeof msg.canResume !== 'boolean') {
        return { ok: false, error: 'Invalid canResume flag.' };
      }
      if (!Array.isArray(msg.missingRanges)) {
        return { ok: false, error: 'Invalid missingRanges.' };
      }
      const missing: [number, number][] = [];
      for (const item of msg.missingRanges) {
        if (
          !Array.isArray(item) ||
          item.length !== 2 ||
          typeof item[0] !== 'number' ||
          typeof item[1] !== 'number' ||
          !Number.isInteger(item[0]) ||
          !Number.isInteger(item[1]) ||
          item[0] < 0 ||
          item[1] < item[0]
        ) {
          return { ok: false, error: 'Invalid range in missingRanges.' };
        }
        missing.push([item[0], item[1]]);
      }
      return {
        ok: true,
        value: {
          type: 'FILE_RESUME_RESPONSE',
          transferId: msg.transferId.toLowerCase(),
          canResume: msg.canResume,
          missingRanges: missing,
          reason: typeof msg.reason === 'string' ? msg.reason.slice(0, 128) : undefined,
        },
      };
    }

    case 'SESSION_PING':
    case 'SESSION_PONG':
      return {
        ok: true,
        value: {
          type: msg.type,
          ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
        },
      };

    default:
      return { ok: false, error: 'Unsupported transfer control message type.' };
  }
}
