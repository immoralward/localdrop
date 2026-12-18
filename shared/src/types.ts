export type DeviceType =
  | 'android-phone'
  | 'android-tablet'
  | 'windows-pc'
  | 'mac'
  | 'linux-pc'
  | 'ios-device'
  | 'unknown';

export type PeerRole = 'initiator' | 'joiner';

export interface PeerInfo {
  peerId: string;
  deviceName: string;
  deviceType: DeviceType;
  role: PeerRole;
  joinedAt: number;
}

export type ConnectionPhase =
  | 'idle'
  | 'creating_session'
  | 'waiting_for_device'
  | 'joining_session'
  | 'negotiating'
  | 'establishing_direct'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed';

export type CandidateKind = 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown';

export interface DirectConnectionInfo {
  isDirect: boolean;
  isRelayed: boolean;
  localCandidateType: CandidateKind;
  remoteCandidateType: CandidateKind;
  protocol: string;
  localAddress?: string;
  remoteAddress?: string;
  verifiedAt: number;
}

// ---------------------------------------------------------------------------
// Signalling Protocol (WebSocket)
// ---------------------------------------------------------------------------

export interface SessionDescriptionPayload {
  type: 'offer' | 'answer';
  sdp: string;
}

export interface IceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export type SignallingClientMessage =
  | {
      type: 'CREATE_SESSION';
      deviceName: string;
      deviceType: DeviceType;
      maxPeers?: number;
    }
  | {
      type: 'LOOKUP_SESSION';
      sessionId?: string;
      manualCode?: string;
      joinToken?: string;
    }
  | {
      type: 'JOIN_SESSION';
      sessionId?: string;
      manualCode?: string;
      joinToken?: string;
      deviceName: string;
      deviceType: DeviceType;
      reconnectPeerId?: string;
    }
  | {
      type: 'SIGNAL_OFFER';
      targetPeerId: string;
      sdp: SessionDescriptionPayload;
    }
  | {
      type: 'SIGNAL_ANSWER';
      targetPeerId: string;
      sdp: SessionDescriptionPayload;
    }
  | {
      type: 'SIGNAL_ICE';
      targetPeerId: string;
      candidate: IceCandidatePayload;
    }
  | {
      type: 'LEAVE_SESSION';
    }
  | {
      type: 'PING';
      ts: number;
    };

export type SignallingErrorCode =
  | 'INVALID_MESSAGE'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_FULL'
  | 'SESSION_EXPIRED'
  | 'UNAUTHORIZED'
  | 'RATE_LIMITED'
  | 'PEER_NOT_FOUND'
  | 'INTERNAL_ERROR';

export type SignallingServerMessage =
  | {
      type: 'SESSION_CREATED';
      sessionId: string;
      manualCode: string;
      joinToken: string;
      peerId: string;
      expiresAt: number;
      maxPeers: number;
    }
  | {
      type: 'SESSION_INFO';
      sessionId: string;
      manualCode: string;
      initiatorName: string;
      initiatorType: DeviceType;
      peerCount: number;
      maxPeers: number;
      expiresAt: number;
    }
  | {
      type: 'SESSION_JOINED';
      sessionId: string;
      manualCode: string;
      joinToken: string;
      peerId: string;
      peers: PeerInfo[];
      expiresAt: number;
      maxPeers: number;
    }
  | {
      type: 'PEER_JOINED';
      peer: PeerInfo;
    }
  | {
      type: 'PEER_LEFT';
      peerId: string;
      reason: string;
    }
  | {
      type: 'SIGNAL_OFFER';
      fromPeerId: string;
      sdp: SessionDescriptionPayload;
    }
  | {
      type: 'SIGNAL_ANSWER';
      fromPeerId: string;
      sdp: SessionDescriptionPayload;
    }
  | {
      type: 'SIGNAL_ICE';
      fromPeerId: string;
      candidate: IceCandidatePayload;
    }
  | {
      type: 'SESSION_ERROR';
      code: SignallingErrorCode;
      message: string;
    }
  | {
      type: 'SESSION_EXPIRED';
      sessionId: string;
    }
  | {
      type: 'PONG';
      ts: number;
    };

// ---------------------------------------------------------------------------
// File Transfer Protocol (WebRTC DataChannel)
// ---------------------------------------------------------------------------

export const DEFAULT_CHUNK_SIZE = 128 * 1024; // 128 KiB (fits cleanly under 256 KiB SCTP limit)
export const CHUNK_SIZE_OPTIONS = [64 * 1024, 128 * 1024, 240 * 1024] as const;
export const DEFAULT_MAX_CONCURRENT_TRANSFERS = 3;
export const MAX_FILE_SIZE_BYTES = 64 * 1024 * 1024 * 1024; // 64 GiB protocol sanity cap
export const MAX_OFFER_FILES = 200;

export interface FileOfferItem {
  transferId: string;
  name: string;
  size: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
}

export type TransferDirection = 'send' | 'receive';

export type TransferStatus =
  | 'offered'
  | 'queued'
  | 'transferring'
  | 'paused'
  | 'interrupted'
  | 'verifying'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'failed';

export type TransferControlMessage =
  | {
      type: 'FILE_OFFER';
      offerId: string;
      senderPeerId: string;
      senderName: string;
      files: FileOfferItem[];
      ts: number;
    }
  | {
      type: 'FILE_ACCEPT';
      offerId: string;
      transferIds: string[];
      receiverPeerId: string;
    }
  | {
      type: 'FILE_REJECT';
      offerId: string;
      transferIds: string[];
      receiverPeerId: string;
      reason?: string;
    }
  | {
      type: 'FILE_START';
      transferId: string;
      senderPeerId: string;
      chunkSize: number;
      totalChunks: number;
      size: number;
    }
  | {
      type: 'FILE_ACK';
      transferId: string;
      chunkIndex: number;
      receivedBytes: number;
    }
  | {
      type: 'FILE_PROGRESS';
      transferId: string;
      bytesConfirmed: number;
      chunksConfirmed: number;
    }
  | {
      type: 'FILE_COMPLETE';
      transferId: string;
      sha256: string;
      totalBytes: number;
      totalChunks: number;
    }
  | {
      type: 'FILE_ERROR';
      transferId: string;
      code: string;
      message: string;
    }
  | {
      type: 'FILE_CANCEL';
      transferId: string;
      byPeerId: string;
      reason?: string;
    }
  | {
      type: 'FILE_RESUME_REQUEST';
      transferId: string;
      peerId: string;
      fileName: string;
      fileSize: number;
      chunkSize: number;
      totalChunks: number;
      completedRanges: [number, number][]; // inclusive [startChunk, endChunk]
    }
  | {
      type: 'FILE_RESUME_RESPONSE';
      transferId: string;
      canResume: boolean;
      missingRanges: [number, number][];
      reason?: string;
    }
  | {
      type: 'SESSION_PING';
      ts: number;
    }
  | {
      type: 'SESSION_PONG';
      ts: number;
    };
