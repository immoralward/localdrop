import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { SignallingServerMessage } from '@localdrop/shared';
import { createSignallingServer, type LocalDropServer } from './server.js';
import { loadConfig } from './config.js';

function connectWs(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextMessage(ws: WebSocket): Promise<SignallingServerMessage> {
  return new Promise((resolve) => {
    ws.once('message', (data) => {
      resolve(JSON.parse(data.toString('utf8')) as SignallingServerMessage);
    });
  });
}

describe('LocalDrop signalling server', () => {
  let server: LocalDropServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('creates a session, lets a peer look up & join, exchanges signals, and strips relay ICE', async () => {
    server = createSignallingServer({
      ...loadConfig({}),
      port: 0,
      host: '127.0.0.1',
    });
    const { port } = await server.start();

    const alice = await connectWs(port);
    const aliceMsgP = nextMessage(alice);
    alice.send(
      JSON.stringify({
        type: 'CREATE_SESSION',
        deviceName: 'Windows Laptop',
        deviceType: 'windows-pc',
      }),
    );
    const created = await aliceMsgP;
    expect(created.type).toBe('SESSION_CREATED');
    if (created.type !== 'SESSION_CREATED') throw new Error('unexpected');

    const bob = await connectWs(port);
    const infoP = nextMessage(bob);
    bob.send(
      JSON.stringify({
        type: 'LOOKUP_SESSION',
        sessionId: created.sessionId,
        joinToken: created.joinToken,
      }),
    );
    const info = await infoP;
    expect(info.type).toBe('SESSION_INFO');
    if (info.type === 'SESSION_INFO') {
      expect(info.initiatorName).toBe('Windows Laptop');
    }

    const alicePeerJoinedP = nextMessage(alice);
    const bobJoinedP = nextMessage(bob);
    bob.send(
      JSON.stringify({
        type: 'JOIN_SESSION',
        manualCode: created.manualCode,
        deviceName: 'Android Phone',
        deviceType: 'android-phone',
      }),
    );

    const [alicePeerJoined, bobJoined] = await Promise.all([alicePeerJoinedP, bobJoinedP]);
    expect(alicePeerJoined.type).toBe('PEER_JOINED');
    expect(bobJoined.type).toBe('SESSION_JOINED');
    if (bobJoined.type !== 'SESSION_JOINED') throw new Error('unexpected');

    // Relay candidate must be dropped silently and never reach Alice.
    bob.send(
      JSON.stringify({
        type: 'SIGNAL_ICE',
        targetPeerId: created.peerId,
        candidate: {
          candidate: 'candidate:3 1 UDP 16777215 198.51.100.2 3478 typ relay raddr 0.0.0.0 rport 0',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      }),
    );

    // Host candidate must be forwarded.
    const aliceIceP = nextMessage(alice);
    bob.send(
      JSON.stringify({
        type: 'SIGNAL_ICE',
        targetPeerId: created.peerId,
        candidate: {
          candidate: 'candidate:1 1 UDP 2122260223 192.168.1.50 51234 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      }),
    );
    const iceMsg = await aliceIceP;
    expect(iceMsg.type).toBe('SIGNAL_ICE');
    if (iceMsg.type === 'SIGNAL_ICE') {
      expect(iceMsg.candidate.candidate).toContain('typ host');
    }

    alice.close();
    bob.close();
  });

  it('rejects binary payloads and unauthorized sessionId joins', async () => {
    server = createSignallingServer({
      ...loadConfig({}),
      port: 0,
      host: '127.0.0.1',
    });
    const { port } = await server.start();

    const ws1 = await connectWs(port);
    const createdP = nextMessage(ws1);
    ws1.send(JSON.stringify({ type: 'CREATE_SESSION', deviceName: 'Host', deviceType: 'windows-pc' }));
    const created = await createdP;
    if (created.type !== 'SESSION_CREATED') throw new Error('unexpected');

    const ws2 = await connectWs(port);
    const errP = nextMessage(ws2);
    ws2.send(
      JSON.stringify({
        type: 'JOIN_SESSION',
        sessionId: created.sessionId,
        joinToken: 'wrong-token',
        deviceName: 'Attacker',
        deviceType: 'unknown',
      }),
    );
    const errMsg = await errP;
    expect(errMsg.type).toBe('SESSION_ERROR');
    if (errMsg.type === 'SESSION_ERROR') {
      expect(errMsg.code).toBe('UNAUTHORIZED');
    }

    const binErrP = nextMessage(ws2);
    ws2.send(Buffer.from([1, 2, 3, 4]));
    const binErr = await binErrP;
    expect(binErr.type).toBe('SESSION_ERROR');

    ws1.close();
    ws2.close();
  });

  it('expires inactive sessions and notifies connected peers', async () => {
    server = createSignallingServer({
      ...loadConfig({}),
      port: 0,
      host: '127.0.0.1',
      sessionTtlMs: 80,
      cleanupIntervalMs: 30,
    });
    const { port } = await server.start();

    const ws = await connectWs(port);
    const createdP = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'CREATE_SESSION', deviceName: 'Host', deviceType: 'windows-pc' }));
    await createdP;

    const expiredP = nextMessage(ws);
    // Trigger sweep manually after TTL elapses.
    await new Promise((r) => setTimeout(r, 120));
    server.sessionManager.sweepExpired();
    const expiredMsg = await expiredP;
    expect(expiredMsg.type).toBe('SESSION_EXPIRED');

    ws.close();
  });
});
