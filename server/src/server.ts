import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  isRelayIceCandidate,
  stripRelayCandidatesFromSdp,
  validateSignallingClientMessage,
  type SignallingServerMessage,
} from '@localdrop/shared';
import type { ServerConfig } from './config.js';
import { RateLimiter } from './rateLimiter.js';
import { SessionManager } from './sessionManager.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(ws: WebSocket, msg: SignallingServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0]?.trim() || 'unknown';
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function serveStaticFile(staticDir: string, reqUrl: string, res: ServerResponse): void {
  const parsedPath = (reqUrl.split('?')[0] ?? '/').replace(/^\/+/, '');
  const resolvedRoot = path.resolve(staticDir);
  let filePath = path.resolve(resolvedRoot, parsedPath || 'index.html');

  // Prevent path traversal outside staticDir.
  if (!filePath.startsWith(resolvedRoot)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback to index.html for client-side routing (?s=...&t=...).
    filePath = path.join(resolvedRoot, 'index.html');
    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(filePath).pipe(res);
}

export interface LocalDropServer {
  httpServer: http.Server | https.Server;
  wss: WebSocketServer;
  sessionManager: SessionManager;
  start(): Promise<{ port: number; protocol: 'http' | 'https' }>;
  close(): Promise<void>;
}

export function createSignallingServer(config: ServerConfig): LocalDropServer {
  const sessionManager = new SessionManager(config.sessionTtlMs, config.maxSessions);
  const messageLimiter = new RateLimiter(config.rateLimitWindowMs, config.rateLimitMaxMessages);
  const lookupLimiter = new RateLimiter(60_000, config.rateLimitMaxLookups);
  const startedAt = Date.now();

  const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    const origin = req.headers.origin;
    if (
      origin &&
      (config.allowedOrigins.includes('*') || config.allowedOrigins.includes(origin))
    ) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }

    if (url === '/health' || url.startsWith('/health?')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          status: 'ok',
          service: 'localdrop-signalling',
          activeSessions: sessionManager.activeSessionCount,
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          fileRelay: false,
        }),
      );
      return;
    }

    if (config.staticDir) {
      serveStaticFile(config.staticDir, url, res);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        service: 'localdrop-signalling',
        message: 'WebSocket signalling endpoint available at /ws',
      }),
    );
  };

  const useTls = Boolean(config.tlsCertPath && config.tlsKeyPath);
  const httpServer = useTls
    ? https.createServer(
        {
          cert: fs.readFileSync(config.tlsCertPath!),
          key: fs.readFileSync(config.tlsKeyPath!),
        },
        requestHandler,
      )
    : http.createServer(requestHandler);

  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
    maxPayload: config.maxPayloadBytes,
  });

  wss.on('connection', (ws, req) => {
    const clientIp = getClientIp(req);
    const origin = req.headers.origin;

    if (
      origin &&
      !config.allowedOrigins.includes('*') &&
      !config.allowedOrigins.includes(origin)
    ) {
      sendJson(ws, {
        type: 'SESSION_ERROR',
        code: 'UNAUTHORIZED',
        message: 'Origin not allowed.',
      });
      ws.close(1008, 'Origin not allowed');
      return;
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        // Signalling server strictly forbids binary data (never relays file bytes).
        sendJson(ws, {
          type: 'SESSION_ERROR',
          code: 'INVALID_MESSAGE',
          message: 'Signalling server accepts JSON control messages only.',
        });
        return;
      }

      if (!messageLimiter.consume(clientIp)) {
        sendJson(ws, {
          type: 'SESSION_ERROR',
          code: 'RATE_LIMITED',
          message: 'Too many signalling messages. Please slow down.',
        });
        return;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(data.toString('utf8'));
      } catch {
        sendJson(ws, {
          type: 'SESSION_ERROR',
          code: 'INVALID_MESSAGE',
          message: 'Malformed JSON payload.',
        });
        return;
      }

      const validated = validateSignallingClientMessage(parsedJson);
      if (!validated.ok) {
        sendJson(ws, {
          type: 'SESSION_ERROR',
          code: 'INVALID_MESSAGE',
          message: validated.error,
        });
        return;
      }

      const msg = validated.value;
      switch (msg.type) {
        case 'PING': {
          sessionManager.touchBySocket(ws);
          sendJson(ws, { type: 'PONG', ts: msg.ts });
          break;
        }

        case 'CREATE_SESSION': {
          const res = sessionManager.createSession(ws, msg.deviceName, msg.deviceType, msg.maxPeers);
          if (!res.ok) {
            sendJson(ws, { type: 'SESSION_ERROR', code: res.code, message: res.message });
            return;
          }
          const { session, peer } = res.value;
          sendJson(ws, {
            type: 'SESSION_CREATED',
            sessionId: session.sessionId,
            manualCode: session.manualCode,
            joinToken: session.joinToken,
            peerId: peer.peerId,
            expiresAt: session.expiresAt,
            maxPeers: session.maxPeers,
          });
          break;
        }

        case 'LOOKUP_SESSION': {
          if (!lookupLimiter.consume(`lookup:${clientIp}`)) {
            sendJson(ws, {
              type: 'SESSION_ERROR',
              code: 'RATE_LIMITED',
              message: 'Too many session lookup attempts. Please wait a minute.',
            });
            return;
          }
          const res = sessionManager.lookupSession({
            sessionId: msg.sessionId,
            manualCode: msg.manualCode,
            joinToken: msg.joinToken,
          });
          if (!res.ok) {
            sendJson(ws, { type: 'SESSION_ERROR', code: res.code, message: res.message });
            return;
          }
          sendJson(ws, { type: 'SESSION_INFO', ...res.value });
          break;
        }

        case 'JOIN_SESSION': {
          if (msg.manualCode && !lookupLimiter.consume(`join:${clientIp}`)) {
            sendJson(ws, {
              type: 'SESSION_ERROR',
              code: 'RATE_LIMITED',
              message: 'Too many join attempts. Please wait a minute.',
            });
            return;
          }
          const res = sessionManager.joinSession(ws, {
            sessionId: msg.sessionId,
            manualCode: msg.manualCode,
            joinToken: msg.joinToken,
            deviceName: msg.deviceName,
            deviceType: msg.deviceType,
            reconnectPeerId: msg.reconnectPeerId,
          });
          if (!res.ok) {
            sendJson(ws, { type: 'SESSION_ERROR', code: res.code, message: res.message });
            return;
          }

          const { session, peer, otherPeers, allPeers } = res.value;
          sendJson(ws, {
            type: 'SESSION_JOINED',
            sessionId: session.sessionId,
            manualCode: session.manualCode,
            joinToken: session.joinToken,
            peerId: peer.peerId,
            peers: allPeers,
            expiresAt: session.expiresAt,
            maxPeers: session.maxPeers,
          });

          for (const other of otherPeers) {
            if (other.socket) {
              sendJson(other.socket, {
                type: 'PEER_JOINED',
                peer,
              });
            }
          }
          break;
        }

        case 'SIGNAL_OFFER':
        case 'SIGNAL_ANSWER': {
          const target = sessionManager.getTargetPeerSocket(ws, msg.targetPeerId);
          if (!target.ok) {
            sendJson(ws, { type: 'SESSION_ERROR', code: target.code, message: target.message });
            return;
          }
          const sanitizedSdp = stripRelayCandidatesFromSdp(msg.sdp.sdp);
          sendJson(target.value.targetSocket, {
            type: msg.type,
            fromPeerId: target.value.fromPeerId,
            sdp: { type: msg.sdp.type, sdp: sanitizedSdp.sdp },
          });
          break;
        }

        case 'SIGNAL_ICE': {
          // Enforce direct-only WebRTC policy: never forward relay ICE candidates.
          if (isRelayIceCandidate(msg.candidate.candidate)) {
            return;
          }
          const target = sessionManager.getTargetPeerSocket(ws, msg.targetPeerId);
          if (!target.ok) {
            sendJson(ws, { type: 'SESSION_ERROR', code: target.code, message: target.message });
            return;
          }
          sendJson(target.value.targetSocket, {
            type: 'SIGNAL_ICE',
            fromPeerId: target.value.fromPeerId,
            candidate: msg.candidate,
          });
          break;
        }

        case 'LEAVE_SESSION': {
          const left = sessionManager.leaveSession(ws);
          if (left) {
            for (const otherSocket of left.remainingSockets) {
              sendJson(otherSocket, {
                type: 'PEER_LEFT',
                peerId: left.peerId,
                reason: 'left_session',
              });
            }
          }
          break;
        }
      }
    });

    ws.on('close', () => {
      const left = sessionManager.handleSocketDisconnect(ws, 'signalling_disconnected');
      if (left) {
        for (const otherSocket of left.remainingSockets) {
          sendJson(otherSocket, {
            type: 'PEER_LEFT',
            peerId: left.peerId,
            reason: left.reason,
          });
        }
      }
    });
  });

  const cleanupTimer = setInterval(() => {
    sessionManager.sweepExpired();
    messageLimiter.prune();
    lookupLimiter.prune();
  }, config.cleanupIntervalMs);
  cleanupTimer.unref();

  return {
    httpServer,
    wss,
    sessionManager,
    start() {
      return new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(config.port, config.host, () => {
          httpServer.off('error', reject);
          const addr = httpServer.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
          resolve({ port: boundPort, protocol: useTls ? 'https' : 'http' });
        });
      });
    },
    async close() {
      clearInterval(cleanupTimer);
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
