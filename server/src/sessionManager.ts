import crypto from 'node:crypto';
import type { WebSocket } from 'ws';
import type {
  DeviceType,
  PeerInfo,
  PeerRole,
  SignallingErrorCode,
  SignallingServerMessage,
} from '@localdrop/shared';

const MANUAL_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MANUAL_CODE_LENGTH = 6;

export interface SessionPeer {
  info: PeerInfo;
  socket: WebSocket | null;
  disconnectedAt: number | null;
}

export interface SessionRecord {
  sessionId: string;
  manualCode: string;
  joinToken: string;
  maxPeers: number;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  peers: Map<string, SessionPeer>;
}

export interface SocketBinding {
  sessionId: string;
  peerId: string;
}

export type ManagerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: SignallingErrorCode; message: string };

/**
 * In-memory temporary session registry.
 * Stores only pairing metadata and peer WebSocket references — never file data.
 */
export class SessionManager {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly codeIndex = new Map<string, string>();
  private readonly socketBindings = new WeakMap<WebSocket, SocketBinding>();

  constructor(
    private readonly sessionTtlMs: number,
    private readonly maxSessions: number,
  ) {}

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  private generateManualCode(): string {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      let code = '';
      for (let i = 0; i < MANUAL_CODE_LENGTH; i += 1) {
        code += MANUAL_CODE_ALPHABET[crypto.randomInt(MANUAL_CODE_ALPHABET.length)];
      }
      if (!this.codeIndex.has(code)) {
        return code;
      }
    }
    throw new Error('Failed to allocate unique manual pairing code.');
  }

  private touch(session: SessionRecord, now = Date.now()): void {
    session.lastActivityAt = now;
    session.expiresAt = now + this.sessionTtlMs;
  }

  createSession(
    socket: WebSocket,
    deviceName: string,
    deviceType: DeviceType,
    maxPeers = 2,
    now = Date.now(),
  ): ManagerResult<{ session: SessionRecord; peer: PeerInfo }> {
    if (this.sessions.size >= this.maxSessions) {
      this.sweepExpired(now);
      if (this.sessions.size >= this.maxSessions) {
        return {
          ok: false,
          code: 'RATE_LIMITED',
          message: 'Server has reached maximum temporary session capacity. Try again shortly.',
        };
      }
    }

    // Detach socket from any prior session cleanly.
    this.handleSocketDisconnect(socket, 'switched_session');

    const sessionId = crypto.randomBytes(16).toString('base64url');
    const joinToken = crypto.randomBytes(18).toString('base64url');
    const manualCode = this.generateManualCode();
    const peerId = crypto.randomUUID();

    const peerInfo: PeerInfo = {
      peerId,
      deviceName,
      deviceType,
      role: 'initiator',
      joinedAt: now,
    };

    const session: SessionRecord = {
      sessionId,
      manualCode,
      joinToken,
      maxPeers,
      createdAt: now,
      lastActivityAt: now,
      expiresAt: now + this.sessionTtlMs,
      peers: new Map([[peerId, { info: peerInfo, socket, disconnectedAt: null }]]),
    };

    this.sessions.set(sessionId, session);
    this.codeIndex.set(manualCode, sessionId);
    this.socketBindings.set(socket, { sessionId, peerId });

    return { ok: true, value: { session, peer: peerInfo } };
  }

  private resolveSession(params: {
    sessionId?: string;
    manualCode?: string;
    joinToken?: string;
  }): ManagerResult<SessionRecord> {
    let session: SessionRecord | undefined;

    if (params.sessionId) {
      session = this.sessions.get(params.sessionId);
      if (!session) {
        return { ok: false, code: 'SESSION_NOT_FOUND', message: 'Session not found or expired.' };
      }
      if (!params.joinToken || !this.timingSafeEquals(params.joinToken, session.joinToken)) {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Invalid or missing session joining credential.',
        };
      }
      return { ok: true, value: session };
    }

    if (params.manualCode) {
      const normalized = params.manualCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const sid = this.codeIndex.get(normalized);
      session = sid ? this.sessions.get(sid) : undefined;
      if (!session) {
        return {
          ok: false,
          code: 'SESSION_NOT_FOUND',
          message: 'No active session matches that joining code.',
        };
      }
      return { ok: true, value: session };
    }

    return { ok: false, code: 'INVALID_MESSAGE', message: 'Session identifier is required.' };
  }

  private timingSafeEquals(a: string, b: string): boolean {
    const aBuf = Buffer.from(a);
    const bBuf = Buffer.from(b);
    if (aBuf.length !== bBuf.length) return false;
    return crypto.timingSafeEqual(aBuf, bBuf);
  }

  lookupSession(
    params: { sessionId?: string; manualCode?: string; joinToken?: string },
    now = Date.now(),
  ): ManagerResult<{
    sessionId: string;
    manualCode: string;
    initiatorName: string;
    initiatorType: DeviceType;
    peerCount: number;
    maxPeers: number;
    expiresAt: number;
  }> {
    const resolved = this.resolveSession(params);
    if (!resolved.ok) return resolved;

    const session = resolved.value;
    if (now >= session.expiresAt) {
      this.expireSession(session.sessionId);
      return { ok: false, code: 'SESSION_EXPIRED', message: 'This sharing session has expired.' };
    }

    const initiator =
      Array.from(session.peers.values()).find((p) => p.info.role === 'initiator')?.info ??
      Array.from(session.peers.values())[0]?.info;

    const activeCount = Array.from(session.peers.values()).filter((p) => p.socket !== null).length;

    return {
      ok: true,
      value: {
        sessionId: session.sessionId,
        manualCode: session.manualCode,
        initiatorName: initiator?.deviceName ?? 'Host Device',
        initiatorType: initiator?.deviceType ?? 'unknown',
        peerCount: activeCount,
        maxPeers: session.maxPeers,
        expiresAt: session.expiresAt,
      },
    };
  }

  joinSession(
    socket: WebSocket,
    params: {
      sessionId?: string;
      manualCode?: string;
      joinToken?: string;
      deviceName: string;
      deviceType: DeviceType;
      reconnectPeerId?: string;
    },
    now = Date.now(),
  ): ManagerResult<{
    session: SessionRecord;
    peer: PeerInfo;
    otherPeers: SessionPeer[];
    allPeers: PeerInfo[];
  }> {
    const resolved = this.resolveSession(params);
    if (!resolved.ok) return resolved;

    const session = resolved.value;
    if (now >= session.expiresAt) {
      this.expireSession(session.sessionId);
      return { ok: false, code: 'SESSION_EXPIRED', message: 'This sharing session has expired.' };
    }

    // Reconnection path: only allowed if caller knows valid joinToken and matches an existing peerId.
    if (params.reconnectPeerId) {
      const existing = session.peers.get(params.reconnectPeerId);
      if (
        existing &&
        params.joinToken &&
        this.timingSafeEquals(params.joinToken, session.joinToken)
      ) {
        if (existing.socket && existing.socket !== socket) {
          this.socketBindings.delete(existing.socket);
        }
        existing.socket = socket;
        existing.disconnectedAt = null;
        existing.info = {
          ...existing.info,
          deviceName: params.deviceName,
          deviceType: params.deviceType,
        };
        this.touch(session, now);
        this.socketBindings.set(socket, {
          sessionId: session.sessionId,
          peerId: existing.info.peerId,
        });

        const otherPeers = Array.from(session.peers.values()).filter(
          (p) => p.info.peerId !== existing.info.peerId && p.socket !== null,
        );
        return {
          ok: true,
          value: {
            session,
            peer: existing.info,
            otherPeers,
            allPeers: Array.from(session.peers.values()).map((p) => p.info),
          },
        };
      }
    }

    // Count peers currently connected or temporarily disconnected with reserved slots.
    const connectedPeers = Array.from(session.peers.values()).filter((p) => p.socket !== null);
    if (connectedPeers.length >= session.maxPeers) {
      return {
        ok: false,
        code: 'SESSION_FULL',
        message: 'This session already has the maximum number of connected devices.',
      };
    }

    // If a disconnected non-initiator slot exists and a new device joins, evict stale disconnected slot.
    if (session.peers.size >= session.maxPeers) {
      for (const [pid, p] of session.peers) {
        if (p.socket === null) {
          session.peers.delete(pid);
          break;
        }
      }
    }

    this.handleSocketDisconnect(socket, 'switched_session');

    const peerId = crypto.randomUUID();
    const role: PeerRole = session.peers.size === 0 ? 'initiator' : 'joiner';
    const peerInfo: PeerInfo = {
      peerId,
      deviceName: params.deviceName,
      deviceType: params.deviceType,
      role,
      joinedAt: now,
    };

    session.peers.set(peerId, { info: peerInfo, socket, disconnectedAt: null });
    this.touch(session, now);
    this.socketBindings.set(socket, { sessionId: session.sessionId, peerId });

    const otherPeers = Array.from(session.peers.values()).filter(
      (p) => p.info.peerId !== peerId && p.socket !== null,
    );

    return {
      ok: true,
      value: {
        session,
        peer: peerInfo,
        otherPeers,
        allPeers: Array.from(session.peers.values()).map((p) => p.info),
      },
    };
  }

  getBinding(socket: WebSocket): SocketBinding | undefined {
    return this.socketBindings.get(socket);
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  touchBySocket(socket: WebSocket, now = Date.now()): void {
    const binding = this.socketBindings.get(socket);
    if (!binding) return;
    const session = this.sessions.get(binding.sessionId);
    if (session) {
      this.touch(session, now);
    }
  }

  getTargetPeerSocket(
    senderSocket: WebSocket,
    targetPeerId: string,
    now = Date.now(),
  ): ManagerResult<{ fromPeerId: string; targetSocket: WebSocket }> {
    const binding = this.socketBindings.get(senderSocket);
    if (!binding) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'You are not currently joined to a session.',
      };
    }
    const session = this.sessions.get(binding.sessionId);
    if (!session) {
      return { ok: false, code: 'SESSION_NOT_FOUND', message: 'Session not found.' };
    }
    if (now >= session.expiresAt) {
      this.expireSession(session.sessionId);
      return { ok: false, code: 'SESSION_EXPIRED', message: 'Session has expired.' };
    }

    const target = session.peers.get(targetPeerId);
    if (!target || !target.socket) {
      return {
        ok: false,
        code: 'PEER_NOT_FOUND',
        message: 'Target peer is not connected to signalling.',
      };
    }

    this.touch(session, now);
    return {
      ok: true,
      value: { fromPeerId: binding.peerId, targetSocket: target.socket },
    };
  }

  leaveSession(socket: WebSocket): {
    sessionId: string;
    peerId: string;
    remainingSockets: WebSocket[];
  } | null {
    const binding = this.socketBindings.get(socket);
    if (!binding) return null;

    this.socketBindings.delete(socket);
    const session = this.sessions.get(binding.sessionId);
    if (!session) return null;

    session.peers.delete(binding.peerId);
    const remainingSockets = Array.from(session.peers.values())
      .map((p) => p.socket)
      .filter((s): s is WebSocket => s !== null);

    // If no active sockets remain, clean up the session immediately.
    if (remainingSockets.length === 0) {
      this.deleteSession(session.sessionId);
    }

    return {
      sessionId: binding.sessionId,
      peerId: binding.peerId,
      remainingSockets,
    };
  }

  handleSocketDisconnect(
    socket: WebSocket,
    reason = 'signalling_disconnected',
  ): {
    sessionId: string;
    peerId: string;
    remainingSockets: WebSocket[];
    reason: string;
  } | null {
    const binding = this.socketBindings.get(socket);
    if (!binding) return null;

    this.socketBindings.delete(socket);
    const session = this.sessions.get(binding.sessionId);
    if (!session) return null;

    const peer = session.peers.get(binding.peerId);
    if (peer && peer.socket === socket) {
      peer.socket = null;
      peer.disconnectedAt = Date.now();
    }

    const remainingSockets = Array.from(session.peers.values())
      .map((p) => p.socket)
      .filter((s): s is WebSocket => s !== null);

    // Note: we keep the session briefly even if sockets drop (up to TTL)
    // so peers can reconnect to signalling to resume an interrupted WebRTC transfer,
    // UNLESS they explicitly sent LEAVE_SESSION.
    return {
      sessionId: binding.sessionId,
      peerId: binding.peerId,
      remainingSockets,
      reason,
    };
  }

  sweepExpired(now = Date.now()): string[] {
    const expiredIds: string[] = [];
    for (const [sessionId, session] of this.sessions) {
      const hasConnectedPeer = Array.from(session.peers.values()).some((p) => p.socket !== null);
      // If all peers have disconnected sockets, shorten orphan lifetime to 2 minutes max.
      const allDisconnected = !hasConnectedPeer;
      const latestDisconnect = Math.max(
        0,
        ...Array.from(session.peers.values()).map((p) => p.disconnectedAt ?? 0),
      );
      const orphanExpired = allDisconnected && latestDisconnect > 0 && now - latestDisconnect > 120_000;

      if (now >= session.expiresAt || orphanExpired) {
        this.expireSession(sessionId);
        expiredIds.push(sessionId);
      }
    }
    return expiredIds;
  }

  private expireSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    const msg: SignallingServerMessage = {
      type: 'SESSION_EXPIRED',
      sessionId,
    };
    const serialized = JSON.stringify(msg);
    for (const peer of session.peers.values()) {
      if (peer.socket && peer.socket.readyState === peer.socket.OPEN) {
        peer.socket.send(serialized);
      }
      if (peer.socket) {
        this.socketBindings.delete(peer.socket);
      }
    }
    this.deleteSession(sessionId);
  }

  private deleteSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.codeIndex.delete(session.manualCode);
    this.sessions.delete(sessionId);
  }
}
