import {
  isRelayIceCandidate,
  parseIceCandidateType,
  stripRelayCandidatesFromSdp,
  type CandidateKind,
  type DirectConnectionInfo,
  type IceCandidatePayload,
  type SessionDescriptionPayload,
} from '@localdrop/shared';

export interface WebRTCManagerCallbacks {
  onLocalOffer: (sdp: SessionDescriptionPayload) => void;
  onLocalAnswer: (sdp: SessionDescriptionPayload) => void;
  onLocalIceCandidate: (candidate: IceCandidatePayload) => void;
  onConnectionStateChange: (state: RTCPeerConnectionState) => void;
  onDirectVerified: (info: DirectConnectionInfo) => void;
  onRelayBlocked: (reason: string) => void;
  onChannelsOpen: () => void;
  onChannelsClosed: (reason: string) => void;
  onControlMessage: (jsonText: string) => void;
  onBinaryData: (data: ArrayBuffer) => void;
  onDataBufferedAmountLow: () => void;
}

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export function resolveStunOnlyIceServers(): RTCIceServer[] {
  const raw = import.meta.env.VITE_ICE_SERVERS as string | undefined;
  if (!raw || !raw.trim()) return DEFAULT_STUN_SERVERS;
  try {
    const parsed = JSON.parse(raw) as RTCIceServer[];
    // Strictly reject any TURN URLs even if misconfigured in env.
    const stunOnly = parsed.filter((entry) => {
      const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
      return urls.every((u) => typeof u === 'string' && u.toLowerCase().startsWith('stun:'));
    });
    return stunOnly.length > 0 ? stunOnly : DEFAULT_STUN_SERVERS;
  } catch {
    return DEFAULT_STUN_SERVERS;
  }
}

export const CONTROL_CHANNEL_LABEL = 'localdrop-control';
export const DATA_CHANNEL_LABEL = 'localdrop-data';
export const BUFFERED_AMOUNT_LOW_THRESHOLD = 512 * 1024; // 512 KiB

/**
 * Manages a direct-only RTCPeerConnection with two reliable ordered RTCDataChannels
 * (control + binary data), strict anti-relay enforcement, and candidate-pair stats verification.
 */
export class WebRTCManager {
  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private dataChannel: RTCDataChannel | null = null;
  private makingOffer = false;
  private ignoreOffer = false;
  private pendingRemoteIce: IceCandidatePayload[] = [];
  private statsTimer: number | null = null;
  private lastDirectInfo: DirectConnectionInfo | null = null;
  private channelsNotifiedOpen = false;
  private closed = false;

  constructor(
    private readonly isPolite: boolean,
    private readonly callbacks: WebRTCManagerCallbacks,
  ) {}

  start(initiateOffer: boolean): void {
    this.cleanupPeerConnection();
    this.closed = false;
    this.channelsNotifiedOpen = false;
    this.pendingRemoteIce = [];

    const pc = new RTCPeerConnection({
      iceServers: resolveStunOnlyIceServers(),
      iceTransportPolicy: 'all', // Never 'relay'
      iceCandidatePoolSize: 4,
    });
    this.pc = pc;

    pc.onicecandidate = (evt) => {
      if (!evt.candidate || !evt.candidate.candidate) return;
      if (isRelayIceCandidate(evt.candidate.candidate)) {
        // Never emit relay candidates.
        return;
      }
      this.callbacks.onLocalIceCandidate({
        candidate: evt.candidate.candidate,
        sdpMid: evt.candidate.sdpMid,
        sdpMLineIndex: evt.candidate.sdpMLineIndex,
        usernameFragment: evt.candidate.usernameFragment,
      });
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        void this.verifySelectedCandidatePair();
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      this.callbacks.onConnectionStateChange(state);

      if (state === 'connected') {
        void this.verifySelectedCandidatePair();
        this.startStatsMonitor();
      } else if (state === 'failed' || state === 'closed') {
        this.stopStatsMonitor();
        this.channelsNotifiedOpen = false;
        this.callbacks.onChannelsClosed(`Peer connection ${state}`);
      } else if (state === 'disconnected') {
        this.channelsNotifiedOpen = false;
        this.callbacks.onChannelsClosed('Peer connection disconnected');
      }
    };

    pc.ondatachannel = (evt) => {
      this.attachChannel(evt.channel);
    };

    if (initiateOffer) {
      const ctrl = pc.createDataChannel(CONTROL_CHANNEL_LABEL, { ordered: true });
      const data = pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
      this.attachChannel(ctrl);
      this.attachChannel(data);
      void this.createAndSendOffer();
    }
  }

  private attachChannel(channel: RTCDataChannel): void {
    if (channel.label === CONTROL_CHANNEL_LABEL) {
      this.controlChannel = channel;
      channel.onmessage = (evt) => {
        if (typeof evt.data === 'string') {
          this.callbacks.onControlMessage(evt.data);
        }
      };
    } else if (channel.label === DATA_CHANNEL_LABEL) {
      this.dataChannel = channel;
      channel.binaryType = 'arraybuffer';
      channel.bufferedAmountLowThreshold = BUFFERED_AMOUNT_LOW_THRESHOLD;
      channel.onbufferedamountlow = () => {
        this.callbacks.onDataBufferedAmountLow();
      };
      channel.onmessage = (evt) => {
        if (evt.data instanceof ArrayBuffer) {
          this.callbacks.onBinaryData(evt.data);
        } else if (evt.data instanceof Blob) {
          void evt.data.arrayBuffer().then((buf) => this.callbacks.onBinaryData(buf));
        }
      };
    }

    channel.onopen = () => {
      this.checkBothChannelsOpen();
    };
    channel.onclose = () => {
      if (!this.closed) {
        this.channelsNotifiedOpen = false;
        this.callbacks.onChannelsClosed(`DataChannel "${channel.label}" closed`);
      }
    };
    channel.onerror = () => {
      if (!this.closed) {
        this.channelsNotifiedOpen = false;
        this.callbacks.onChannelsClosed(`DataChannel "${channel.label}" error`);
      }
    };

    this.checkBothChannelsOpen();
  }

  private checkBothChannelsOpen(): void {
    if (
      !this.channelsNotifiedOpen &&
      this.controlChannel?.readyState === 'open' &&
      this.dataChannel?.readyState === 'open'
    ) {
      this.channelsNotifiedOpen = true;
      void this.verifySelectedCandidatePair().then((ok) => {
        if (ok && !this.closed) {
          this.callbacks.onChannelsOpen();
        }
      });
    }
  }

  async createAndSendOffer(iceRestart = false): Promise<void> {
    const pc = this.pc;
    if (!pc || this.closed) return;
    try {
      this.makingOffer = true;
      const offer = await pc.createOffer({ iceRestart });
      const cleaned = stripRelayCandidatesFromSdp(offer.sdp ?? '');
      const localOffer: RTCSessionDescriptionInit = { type: 'offer', sdp: cleaned.sdp };
      await pc.setLocalDescription(localOffer);
      if (pc.localDescription?.sdp) {
        const sanitizedOut = stripRelayCandidatesFromSdp(pc.localDescription.sdp);
        this.callbacks.onLocalOffer({ type: 'offer', sdp: sanitizedOut.sdp });
      }
    } finally {
      this.makingOffer = false;
    }
  }

  async handleRemoteOffer(sdp: SessionDescriptionPayload): Promise<void> {
    const pc = this.pc;
    if (!pc || this.closed) return;

    const offerCollision = this.makingOffer || pc.signalingState !== 'stable';
    this.ignoreOffer = !this.isPolite && offerCollision;
    if (this.ignoreOffer) {
      return;
    }

    const cleaned = stripRelayCandidatesFromSdp(sdp.sdp);
    await pc.setRemoteDescription({ type: 'offer', sdp: cleaned.sdp });
    await this.flushPendingIce();

    const answer = await pc.createAnswer();
    const cleanedAnswer = stripRelayCandidatesFromSdp(answer.sdp ?? '');
    await pc.setLocalDescription({ type: 'answer', sdp: cleanedAnswer.sdp });
    if (pc.localDescription?.sdp) {
      const sanitizedOut = stripRelayCandidatesFromSdp(pc.localDescription.sdp);
      this.callbacks.onLocalAnswer({ type: 'answer', sdp: sanitizedOut.sdp });
    }
  }

  async handleRemoteAnswer(sdp: SessionDescriptionPayload): Promise<void> {
    const pc = this.pc;
    if (!pc || this.closed) return;
    if (pc.signalingState !== 'have-local-offer') {
      return;
    }
    const cleaned = stripRelayCandidatesFromSdp(sdp.sdp);
    await pc.setRemoteDescription({ type: 'answer', sdp: cleaned.sdp });
    await this.flushPendingIce();
  }

  async handleRemoteIceCandidate(candidate: IceCandidatePayload): Promise<void> {
    if (isRelayIceCandidate(candidate.candidate)) {
      return;
    }
    const pc = this.pc;
    if (!pc || this.closed) return;
    if (!pc.remoteDescription) {
      this.pendingRemoteIce.push(candidate);
      return;
    }
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      if (!this.ignoreOffer) {
        // Ignore benign stale ICE candidates during renegotiation.
      }
    }
  }

  private async flushPendingIce(): Promise<void> {
    const pc = this.pc;
    if (!pc || !pc.remoteDescription) return;
    const queued = this.pendingRemoteIce.splice(0);
    for (const cand of queued) {
      if (!isRelayIceCandidate(cand.candidate)) {
        try {
          await pc.addIceCandidate(cand);
        } catch {
          // Ignore stale candidate.
        }
      }
    }
  }

  /**
   * Inspects WebRTC stats to confirm the selected ICE candidate pair is direct
   * (host / srflx / prflx) and NOT relayed. Rejects and closes immediately if relay is detected.
   */
  async verifySelectedCandidatePair(): Promise<boolean> {
    const pc = this.pc;
    if (!pc || this.closed) return false;

    try {
      const stats = await pc.getStats();
      let selectedPair: Record<string, unknown> | null = null;
      const candidates = new Map<string, Record<string, unknown>>();

      stats.forEach((report) => {
        const rec = report as unknown as Record<string, unknown>;
        if (rec.type === 'local-candidate' || rec.type === 'remote-candidate') {
          candidates.set(String(rec.id), rec);
        } else if (rec.type === 'candidate-pair') {
          if (rec.selected === true || (rec.state === 'succeeded' && rec.nominated === true)) {
            selectedPair = rec;
          }
        } else if (rec.type === 'transport' && typeof rec.selectedCandidatePairId === 'string') {
          const pair = stats.get(rec.selectedCandidatePairId) as unknown as
            | Record<string, unknown>
            | undefined;
          if (pair) selectedPair = pair;
        }
      });

      if (!selectedPair) {
        return true; // Stats may not yet report selected pair during early open transition.
      }

      const localCand = candidates.get(String((selectedPair as Record<string, unknown>).localCandidateId));
      const remoteCand = candidates.get(
        String((selectedPair as Record<string, unknown>).remoteCandidateId),
      );

      const localType = normalizeCandidateKind(localCand?.candidateType);
      const remoteType = normalizeCandidateKind(remoteCand?.candidateType);
      const isRelayed = localType === 'relay' || remoteType === 'relay';

      const info: DirectConnectionInfo = {
        isDirect: !isRelayed,
        isRelayed,
        localCandidateType: localType,
        remoteCandidateType: remoteType,
        protocol: String(localCand?.protocol ?? 'udp').toUpperCase(),
        localAddress: formatCandidateAddress(localCand),
        remoteAddress: formatCandidateAddress(remoteCand),
        verifiedAt: Date.now(),
      };

      if (isRelayed) {
        this.lastDirectInfo = info;
        this.close();
        this.callbacks.onRelayBlocked(
          'A relayed (TURN) connection was detected and blocked. LocalDrop requires a direct peer-to-peer connection.',
        );
        return false;
      }

      this.lastDirectInfo = info;
      this.callbacks.onDirectVerified(info);
      return true;
    } catch {
      return true;
    }
  }

  getDirectConnectionInfo(): DirectConnectionInfo | null {
    return this.lastDirectInfo;
  }

  getMaxMessageSize(): number {
    const max = this.pc?.sctp?.maxMessageSize;
    if (typeof max === 'number' && Number.isFinite(max) && max >= 16_384) {
      return max;
    }
    // Conservative SCTP message limit across Chromium builds when unspecified.
    return 256 * 1024;
  }

  getDataBufferedAmount(): number {
    return this.dataChannel?.bufferedAmount ?? 0;
  }

  isReady(): boolean {
    return (
      !this.closed &&
      this.controlChannel?.readyState === 'open' &&
      this.dataChannel?.readyState === 'open'
    );
  }

  sendControl(jsonText: string): boolean {
    if (!this.controlChannel || this.controlChannel.readyState !== 'open') {
      return false;
    }
    this.controlChannel.send(jsonText);
    return true;
  }

  sendBinary(frame: Uint8Array): boolean {
    if (!this.dataChannel || this.dataChannel.readyState !== 'open') {
      return false;
    }
    this.dataChannel.send(frame as unknown as ArrayBufferView<ArrayBuffer>);
    return true;
  }

  private startStatsMonitor(): void {
    this.stopStatsMonitor();
    this.statsTimer = window.setInterval(() => {
      void this.verifySelectedCandidatePair();
    }, 5_000);
  }

  private stopStatsMonitor(): void {
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private cleanupPeerConnection(): void {
    this.stopStatsMonitor();
    if (this.controlChannel) {
      this.controlChannel.onopen = null;
      this.controlChannel.onclose = null;
      this.controlChannel.onmessage = null;
      this.controlChannel.onerror = null;
      try {
        this.controlChannel.close();
      } catch {
        // Ignore.
      }
      this.controlChannel = null;
    }
    if (this.dataChannel) {
      this.dataChannel.onopen = null;
      this.dataChannel.onclose = null;
      this.dataChannel.onmessage = null;
      this.dataChannel.onerror = null;
      this.dataChannel.onbufferedamountlow = null;
      try {
        this.dataChannel.close();
      } catch {
        // Ignore.
      }
      this.dataChannel = null;
    }
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.onconnectionstatechange = null;
      this.pc.ondatachannel = null;
      try {
        this.pc.close();
      } catch {
        // Ignore.
      }
      this.pc = null;
    }
  }

  close(): void {
    this.closed = true;
    this.channelsNotifiedOpen = false;
    this.cleanupPeerConnection();
  }
}

function normalizeCandidateKind(raw: unknown): CandidateKind {
  if (typeof raw !== 'string') return 'unknown';
  const lower = raw.toLowerCase();
  if (lower === 'host' || lower === 'srflx' || lower === 'prflx' || lower === 'relay') {
    return lower;
  }
  return parseIceCandidateType(`typ ${lower}`);
}

function formatCandidateAddress(cand?: Record<string, unknown>): string | undefined {
  if (!cand) return undefined;
  const ip = typeof cand.address === 'string' ? cand.address : typeof cand.ip === 'string' ? cand.ip : undefined;
  const port = typeof cand.port === 'number' ? cand.port : undefined;
  if (!ip) return undefined;
  return port !== undefined ? `${ip}:${port}` : ip;
}
