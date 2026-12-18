import type {
  SignallingClientMessage,
  SignallingServerMessage,
} from '@localdrop/shared';

export type SignallingStatus = 'disconnected' | 'connecting' | 'connected';

export interface SignallingClientEvents {
  onStatusChange?: (status: SignallingStatus) => void;
  onMessage?: (message: SignallingServerMessage) => void;
  onError?: (error: string) => void;
}

export function resolveSignallingUrl(): string {
  const configured = import.meta.env.VITE_SIGNALLING_URL as string | undefined;
  if (configured && configured.trim().length > 0) {
    return configured.trim();
  }
  if (typeof window === 'undefined') {
    return 'ws://127.0.0.1:8787/ws';
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

/**
 * Lightweight WebSocket client for WebRTC session pairing & signalling.
 * Can be disconnected intentionally once direct WebRTC DataChannels are established.
 */
export class SignallingClient {
  private ws: WebSocket | null = null;
  private status: SignallingStatus = 'disconnected';
  private heartbeatTimer: number | null = null;
  private manualClose = false;
  private connectPromise: Promise<void> | null = null;

  constructor(
    private readonly url: string = resolveSignallingUrl(),
    private readonly events: SignallingClientEvents = {},
  ) {}

  getStatus(): SignallingStatus {
    return this.status;
  }

  private setStatus(next: SignallingStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.events.onStatusChange?.(next);
  }

  connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.manualClose = false;
    this.setStatus('connecting');

    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.url);
      this.ws = ws;

      const timeoutId = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          ws.close();
          this.setStatus('disconnected');
          reject(new Error('Signalling server connection timed out.'));
        }
      }, 10_000);

      ws.addEventListener('open', () => {
        window.clearTimeout(timeoutId);
        this.setStatus('connected');
        this.startHeartbeat();
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          resolve();
        }
      });

      ws.addEventListener('message', (evt) => {
        if (typeof evt.data !== 'string') return;
        try {
          const parsed = JSON.parse(evt.data) as SignallingServerMessage;
          this.events.onMessage?.(parsed);
        } catch {
          this.events.onError?.('Received malformed message from signalling server.');
        }
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          window.clearTimeout(timeoutId);
          settled = true;
          this.connectPromise = null;
          this.setStatus('disconnected');
          reject(new Error('Could not connect to signalling server.'));
        } else {
          this.events.onError?.('Signalling WebSocket encountered a connection error.');
        }
      });

      ws.addEventListener('close', () => {
        window.clearTimeout(timeoutId);
        this.stopHeartbeat();
        if (this.ws === ws) {
          this.ws = null;
        }
        this.setStatus('disconnected');
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          reject(new Error('Signalling connection closed before handshake completed.'));
        } else if (!this.manualClose) {
          this.events.onError?.('Signalling server connection closed.');
        }
      });
    });

    return this.connectPromise;
  }

  send(message: SignallingClientMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Signalling server is not connected.');
    }
    this.ws.send(JSON.stringify(message));
  }

  disconnect(): void {
    this.manualClose = true;
    this.stopHeartbeat();
    this.connectPromise = null;
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client disconnected');
      } catch {
        // Ignore close errors.
      }
      this.ws = null;
    }
    this.setStatus('disconnected');
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'PING', ts: Date.now() }));
      }
    }, 25_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
