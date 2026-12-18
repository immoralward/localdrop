import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ConnectionPhase,
  DirectConnectionInfo,
  PeerInfo,
  SignallingServerMessage,
} from '@localdrop/shared';
import {
  detectDeviceIdentity,
  saveDeviceDisplayName,
  type DeviceIdentity,
} from '../device/deviceInfo.js';
import { SignallingClient, type SignallingStatus } from '../signalling/SignallingClient.js';
import {
  clearAllPersistedTransfers,
  detectStorageCapabilities,
  type StorageCapabilities,
} from '../storage/transferStorage.js';
import {
  TransferEngine,
  type BenchmarkResult,
  type TransferEngineSnapshot,
} from '../transfer/TransferEngine.js';
import { WebRTCManager } from '../webrtc/WebRTCManager.js';

export type AppScreen = 'home' | 'share' | 'join' | 'session';

export interface LookedUpSession {
  sessionId: string;
  manualCode: string;
  initiatorName: string;
  initiatorType: PeerInfo['deviceType'];
  peerCount: number;
  maxPeers: number;
  expiresAt: number;
  joinToken?: string;
}

export interface SessionCredentials {
  sessionId: string;
  manualCode: string;
  joinToken: string;
  localPeerId: string;
  role: 'initiator' | 'joiner';
  expiresAt: number;
}

export function useLocalDropSession() {
  const [device, setDevice] = useState<DeviceIdentity>(() => detectDeviceIdentity());
  const [screen, setScreen] = useState<AppScreen>('home');
  const [phase, setPhase] = useState<ConnectionPhase>('idle');
  const [signallingStatus, setSignallingStatus] = useState<SignallingStatus>('disconnected');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [sessionCreds, setSessionCreds] = useState<SessionCredentials | null>(null);
  const [remotePeer, setRemotePeer] = useState<PeerInfo | null>(null);
  const [directInfo, setDirectInfo] = useState<DirectConnectionInfo | null>(null);
  const [lookedUpSession, setLookedUpSession] = useState<LookedUpSession | null>(null);
  const [queuedLocalFiles, setQueuedLocalFiles] = useState<File[]>([]);
  const [storageCaps, setStorageCaps] = useState<StorageCapabilities | null>(null);
  const [p2pRttMs, setP2pRttMs] = useState<number | null>(null);
  const [benchmarkResults, setBenchmarkResults] = useState<BenchmarkResult[] | null>(null);
  const [benchmarkRunning, setBenchmarkRunning] = useState(false);

  const [transferSnapshot, setTransferSnapshot] = useState<TransferEngineSnapshot>({
    transfers: [],
    pendingOffers: [],
    aggregateSpeedBytesPerSec: 0,
    activeCount: 0,
    maxConcurrentTransfers: 3,
    chunkSize: 128 * 1024,
  });

  const signallingRef = useRef<SignallingClient | null>(null);
  const webrtcRef = useRef<WebRTCManager | null>(null);
  const engineRef = useRef<TransferEngine | null>(null);
  const credsRef = useRef<SessionCredentials | null>(null);
  const remotePeerRef = useRef<PeerInfo | null>(null);
  const queuedFilesRef = useRef<File[]>([]);
  const phaseRef = useRef<ConnectionPhase>('idle');
  const reconnectTimerRef = useRef<number | null>(null);
  const directTimeoutRef = useRef<number | null>(null);
  const lookupTokenRef = useRef<string | undefined>(undefined);

  credsRef.current = sessionCreds;
  remotePeerRef.current = remotePeer;
  queuedFilesRef.current = queuedLocalFiles;
  phaseRef.current = phase;

  const refreshStorageCaps = useCallback(async () => {
    const caps = await detectStorageCapabilities();
    setStorageCaps(caps);
  }, []);

  useEffect(() => {
    void refreshStorageCaps();
  }, [refreshStorageCaps]);

  const clearTimers = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (directTimeoutRef.current !== null) {
      window.clearTimeout(directTimeoutRef.current);
      directTimeoutRef.current = null;
    }
  }, []);

  const ensureEngine = useCallback(() => {
    if (engineRef.current) return engineRef.current;

    const engine = new TransferEngine(
      () => ({
        sessionId: credsRef.current?.sessionId ?? 'local',
        localPeerId: credsRef.current?.localPeerId ?? 'local-peer',
        localName: device.displayName,
        remotePeerId: remotePeerRef.current?.peerId ?? 'remote-peer',
        remoteName: remotePeerRef.current?.deviceName ?? 'Remote Peer',
      }),
      {
        isReady: () => webrtcRef.current?.isReady() ?? false,
        getMaxMessageSize: () => webrtcRef.current?.getMaxMessageSize() ?? 256 * 1024,
        getDataBufferedAmount: () => webrtcRef.current?.getDataBufferedAmount() ?? 0,
        sendControl: (jsonText) => webrtcRef.current?.sendControl(jsonText) ?? false,
        sendBinary: (frame) => webrtcRef.current?.sendBinary(frame) ?? false,
      },
      (snap) => setTransferSnapshot(snap),
      (rtt) => setP2pRttMs(rtt),
    );
    engineRef.current = engine;
    return engine;
  }, [device.displayName]);

  const attemptWebRtcReconnect = useCallback(async () => {
    const creds = credsRef.current;
    if (!creds || !signallingRef.current) return;

    setPhase('reconnecting');
    setErrorMessage('Direct connection dropped. Attempting to re-negotiate and resume...');

    try {
      await signallingRef.current.connect();
      signallingRef.current.send({
        type: 'JOIN_SESSION',
        sessionId: creds.sessionId,
        joinToken: creds.joinToken,
        deviceName: device.displayName,
        deviceType: device.deviceType,
        reconnectPeerId: creds.localPeerId,
      });
    } catch {
      setPhase('disconnected');
      setErrorMessage(
        'Direct connection was lost and signalling could not reconnect. Check network connectivity.',
      );
    }
  }, [device.displayName, device.deviceType]);

  const startWebRTC = useCallback(
    (localPeerId: string, targetPeer: PeerInfo, isInitiatorSide: boolean) => {
      const engine = ensureEngine();
      webrtcRef.current?.close();
      setDirectInfo(null);

      // Deterministic polite-peer tie-breaker avoids offer glare on reconnection.
      const isPolite = localPeerId < targetPeer.peerId;
      setPhase('negotiating');

      clearTimers();
      directTimeoutRef.current = window.setTimeout(() => {
        if (phaseRef.current !== 'connected') {
          setPhase('failed');
          setErrorMessage(
            'Could not establish a direct peer-to-peer connection within 20 seconds. Your Wi-Fi or mobile hotspot may block peer-to-peer traffic (client isolation or symmetric NAT). LocalDrop never falls back to an internet relay.',
          );
          webrtcRef.current?.close();
        }
      }, 20_000);

      const rtc = new WebRTCManager(isPolite, {
        onLocalOffer: (sdp) => {
          signallingRef.current?.send({
            type: 'SIGNAL_OFFER',
            targetPeerId: targetPeer.peerId,
            sdp,
          });
        },
        onLocalAnswer: (sdp) => {
          signallingRef.current?.send({
            type: 'SIGNAL_ANSWER',
            targetPeerId: targetPeer.peerId,
            sdp,
          });
        },
        onLocalIceCandidate: (candidate) => {
          try {
            signallingRef.current?.send({
              type: 'SIGNAL_ICE',
              targetPeerId: targetPeer.peerId,
              candidate,
            });
          } catch {
            // Signalling may be closed after direct connection succeeds; ignore late trickles.
          }
        },
        onConnectionStateChange: (state) => {
          if (state === 'connecting') {
            setPhase('establishing_direct');
          } else if (state === 'failed') {
            clearTimers();
            engine.handleTransportDisconnected();
            setPhase('failed');
            setErrorMessage(
              'Direct peer-to-peer connection failed. The network may restrict direct device-to-device communication (e.g., AP isolation or strict firewall).',
            );
          } else if (state === 'disconnected') {
            engine.handleTransportDisconnected();
            setPhase('reconnecting');
            if (reconnectTimerRef.current === null) {
              reconnectTimerRef.current = window.setTimeout(() => {
                reconnectTimerRef.current = null;
                void attemptWebRtcReconnect();
              }, 2000);
            }
          }
        },
        onDirectVerified: (info) => {
          setDirectInfo(info);
        },
        onRelayBlocked: (reason) => {
          clearTimers();
          engine.handleTransportDisconnected();
          setPhase('failed');
          setErrorMessage(reason);
        },
        onChannelsOpen: () => {
          clearTimers();
          setErrorMessage(null);
          setPhase('connected');
          setScreen('session');
          engine.sendPing();
          void engine.handleTransportReconnected();

          // If Device A pre-selected files before pairing, offer them automatically once connected.
          if (queuedFilesRef.current.length > 0) {
            const initialFiles = queuedFilesRef.current;
            setQueuedLocalFiles([]);
            engine.offerFiles(initialFiles);
          }
        },
        onChannelsClosed: () => {
          if (phaseRef.current === 'connected') {
            engine.handleTransportDisconnected();
            setPhase('disconnected');
          }
        },
        onControlMessage: (text) => {
          engine.handleControlMessage(text);
        },
        onBinaryData: (buf) => {
          engine.handleBinaryMessage(buf);
        },
        onDataBufferedAmountLow: () => {
          engine.notifyBufferedAmountLow();
        },
      });

      webrtcRef.current = rtc;
      rtc.start(isInitiatorSide);
    },
    [attemptWebRtcReconnect, clearTimers, ensureEngine],
  );

  const ensureSignalling = useCallback(() => {
    if (signallingRef.current) return signallingRef.current;

    const client = new SignallingClient(undefined, {
      onStatusChange: (status) => {
        setSignallingStatus(status);
      },
      onError: (msg) => {
        // Crucial rule: if WebRTC direct connection is already up, signalling drop does NOT interrupt transfers!
        if (phaseRef.current !== 'connected') {
          setErrorMessage(msg);
        }
      },
      onMessage: (msg: SignallingServerMessage) => {
        switch (msg.type) {
          case 'SESSION_CREATED': {
            setSessionCreds({
              sessionId: msg.sessionId,
              manualCode: msg.manualCode,
              joinToken: msg.joinToken,
              localPeerId: msg.peerId,
              role: 'initiator',
              expiresAt: msg.expiresAt,
            });
            setPhase('waiting_for_device');
            setErrorMessage(null);
            break;
          }

          case 'SESSION_INFO': {
            setLookedUpSession({
              sessionId: msg.sessionId,
              manualCode: msg.manualCode,
              initiatorName: msg.initiatorName,
              initiatorType: msg.initiatorType,
              peerCount: msg.peerCount,
              maxPeers: msg.maxPeers,
              expiresAt: msg.expiresAt,
              joinToken: lookupTokenRef.current,
            });
            setErrorMessage(null);
            break;
          }

          case 'SESSION_JOINED': {
            const creds: SessionCredentials = {
              sessionId: msg.sessionId,
              manualCode: msg.manualCode,
              joinToken: msg.joinToken,
              localPeerId: msg.peerId,
              role: credsRef.current?.role ?? 'joiner',
              expiresAt: msg.expiresAt,
            };
            setSessionCreds(creds);
            setErrorMessage(null);

            const other = msg.peers.find((p) => p.peerId !== msg.peerId);
            if (other) {
              setRemotePeer(other);
              // On initial join (joiner), wait for initiator's offer; on reconnect, higher peerId initiates.
              const shouldOffer =
                creds.role === 'initiator' || msg.peerId > other.peerId;
              startWebRTC(msg.peerId, other, shouldOffer);
            }
            break;
          }

          case 'PEER_JOINED': {
            const creds = credsRef.current;
            if (!creds || msg.peer.peerId === creds.localPeerId) return;
            setRemotePeer(msg.peer);
            // Initiator creates the WebRTC offer when the joiner arrives (or higher peerId on reconnect).
            const shouldOffer =
              creds.role === 'initiator' || creds.localPeerId > msg.peer.peerId;
            startWebRTC(creds.localPeerId, msg.peer, shouldOffer);
            break;
          }

          case 'PEER_LEFT': {
            if (msg.reason === 'left_session') {
              webrtcRef.current?.close();
              engineRef.current?.handleTransportDisconnected();
              setRemotePeer(null);
              setPhase('disconnected');
              setErrorMessage('The other device ended the sharing session.');
            }
            // Note: if reason === 'signalling_disconnected', do NOT close WebRTC —
            // the other peer's WebSocket may have closed while direct P2P remains active!
            break;
          }

          case 'SIGNAL_OFFER': {
            void webrtcRef.current?.handleRemoteOffer(msg.sdp);
            break;
          }

          case 'SIGNAL_ANSWER': {
            void webrtcRef.current?.handleRemoteAnswer(msg.sdp);
            break;
          }

          case 'SIGNAL_ICE': {
            void webrtcRef.current?.handleRemoteIceCandidate(msg.candidate);
            break;
          }

          case 'SESSION_EXPIRED': {
            if (phaseRef.current !== 'connected') {
              setPhase('disconnected');
              setErrorMessage('This sharing session expired due to inactivity.');
              setLookedUpSession(null);
            }
            break;
          }

          case 'SESSION_ERROR': {
            setErrorMessage(msg.message);
            if (
              phaseRef.current === 'creating_session' ||
              phaseRef.current === 'joining_session'
            ) {
              setPhase('failed');
            }
            break;
          }

          case 'PONG':
            break;
        }
      },
    });

    signallingRef.current = client;
    return client;
  }, [startWebRTC]);

  const lookupSession = useCallback(
    async (params: { sessionId?: string; joinToken?: string; manualCode?: string }) => {
      setErrorMessage(null);
      lookupTokenRef.current = params.joinToken;
      try {
        const sig = ensureSignalling();
        await sig.connect();
        sig.send({
          type: 'LOOKUP_SESSION',
          sessionId: params.sessionId,
          joinToken: params.joinToken,
          manualCode: params.manualCode,
        });
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : 'Unable to reach signalling server.',
        );
      }
    },
    [ensureSignalling],
  );

  // Auto-detect QR link query parameters (?s=<sessionId>&t=<joinToken>) on page load.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const sid = params.get('s');
    const tok = params.get('t');
    if (sid && tok) {
      setScreen('join');
      void lookupSession({ sessionId: sid, joinToken: tok });
    }
  }, [lookupSession]);

  const updateDeviceName = useCallback(
    (name: string) => {
      const cleaned = saveDeviceDisplayName(name, device.defaultName);
      setDevice((prev) => ({ ...prev, displayName: cleaned }));
    },
    [device.defaultName],
  );

  const createSharingSession = useCallback(async () => {
    setErrorMessage(null);
    setPhase('creating_session');
    try {
      const sig = ensureSignalling();
      await sig.connect();
      sig.send({
        type: 'CREATE_SESSION',
        deviceName: device.displayName,
        deviceType: device.deviceType,
        maxPeers: 2,
      });
    } catch (err) {
      setPhase('failed');
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to create sharing session.',
      );
    }
  }, [device.displayName, device.deviceType, ensureSignalling]);

  const joinLookedUpSession = useCallback(async () => {
    if (!lookedUpSession) return;
    setErrorMessage(null);
    setPhase('joining_session');
    try {
      const sig = ensureSignalling();
      await sig.connect();
      sig.send({
        type: 'JOIN_SESSION',
        sessionId: lookedUpSession.joinToken ? lookedUpSession.sessionId : undefined,
        joinToken: lookedUpSession.joinToken,
        manualCode: lookedUpSession.joinToken ? undefined : lookedUpSession.manualCode,
        deviceName: device.displayName,
        deviceType: device.deviceType,
      });
    } catch (err) {
      setPhase('failed');
      setErrorMessage(err instanceof Error ? err.message : 'Failed to join session.');
    }
  }, [device.displayName, device.deviceType, ensureSignalling, lookedUpSession]);

  const addQueuedFiles = useCallback((files: FileList | File[]) => {
    const incoming = Array.from(files);
    if (incoming.length === 0) return;
    setQueuedLocalFiles((prev) => [...prev, ...incoming]);
  }, []);

  const removeQueuedFile = useCallback((index: number) => {
    setQueuedLocalFiles((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const sendFilesInSession = useCallback(
    (files: FileList | File[]) => {
      const arr = Array.from(files);
      if (arr.length === 0) return;
      const engine = ensureEngine();
      engine.offerFiles(arr);
    },
    [ensureEngine],
  );

  const disconnectSignallingOnly = useCallback(() => {
    signallingRef.current?.disconnect();
  }, []);

  const pingPeer = useCallback(() => {
    engineRef.current?.sendPing();
  }, []);

  const runBenchmark = useCallback(async () => {
    if (!engineRef.current) return;
    setBenchmarkRunning(true);
    try {
      const res = await engineRef.current.runThroughputBenchmark();
      setBenchmarkResults(res);
    } finally {
      setBenchmarkRunning(false);
    }
  }, []);

  const endSessionAndClear = useCallback(async () => {
    clearTimers();
    try {
      signallingRef.current?.send({ type: 'LEAVE_SESSION' });
    } catch {
      // Ignore if already disconnected.
    }
    signallingRef.current?.disconnect();
    signallingRef.current = null;
    webrtcRef.current?.close();
    webrtcRef.current = null;
    if (engineRef.current) {
      await engineRef.current.cleanupAll();
      engineRef.current = null;
    }
    await clearAllPersistedTransfers();

    setSessionCreds(null);
    setRemotePeer(null);
    setDirectInfo(null);
    setLookedUpSession(null);
    setQueuedLocalFiles([]);
    setP2pRttMs(null);
    setBenchmarkResults(null);
    setErrorMessage(null);
    setPhase('idle');
    setScreen('home');

    // Clean QR query params from URL without reloading.
    if (typeof window !== 'undefined' && window.location.search) {
      window.history.replaceState({}, '', window.location.pathname);
    }
    void refreshStorageCaps();
  }, [clearTimers, refreshStorageCaps]);

  // Clean up on unmount.
  useEffect(() => {
    return () => {
      clearTimers();
      signallingRef.current?.disconnect();
      webrtcRef.current?.close();
    };
  }, [clearTimers]);

  return {
    device,
    updateDeviceName,
    screen,
    setScreen,
    phase,
    signallingStatus,
    errorMessage,
    setErrorMessage,
    sessionCreds,
    remotePeer,
    directInfo,
    lookedUpSession,
    setLookedUpSession,
    queuedLocalFiles,
    addQueuedFiles,
    removeQueuedFile,
    storageCaps,
    p2pRttMs,
    benchmarkResults,
    benchmarkRunning,
    transferSnapshot,
    engine: engineRef.current,
    createSharingSession,
    lookupSession,
    joinLookedUpSession,
    sendFilesInSession,
    disconnectSignallingOnly,
    pingPeer,
    runBenchmark,
    endSessionAndClear,
    configureTransfer: (opts: { maxConcurrentTransfers?: number; chunkSize?: number }) =>
      ensureEngine().configure(opts),
    respondToOffer: (
      offerId: string,
      acceptedIds: string[],
      rejectedIds: string[],
      opts?: { autoDownload?: boolean; customHandles?: Map<string, FileSystemFileHandle> },
    ) => ensureEngine().respondToOffer(offerId, acceptedIds, rejectedIds, opts),
    pauseTransfer: (id: string) => ensureEngine().pauseTransfer(id),
    resumePausedTransfer: (id: string) => ensureEngine().resumePausedTransfer(id),
    cancelTransfer: (id: string) => ensureEngine().cancelTransfer(id),
    downloadCompletedFile: (id: string) => ensureEngine().downloadCompletedFile(id),
  };
}
