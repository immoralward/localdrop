import { Activity, AlertTriangle, CheckCircle2, Loader2, Radio, WifiOff } from 'lucide-react';
import type { ConnectionPhase, DirectConnectionInfo, PeerInfo } from '@localdrop/shared';
import type { SignallingStatus } from '../signalling/SignallingClient.js';
import { formatConnectionPhase } from '../utils/format.js';
import { DeviceIcon } from './DeviceBadge.js';

interface ConnectionBannerProps {
  phase: ConnectionPhase;
  signallingStatus: SignallingStatus;
  remotePeer: PeerInfo | null;
  directInfo: DirectConnectionInfo | null;
  p2pRttMs: number | null;
  errorMessage: string | null;
  onDisconnectSignalling?: () => void;
  onPingPeer?: () => void;
}

export function ConnectionBanner({
  phase,
  signallingStatus,
  remotePeer,
  directInfo,
  p2pRttMs,
  errorMessage,
  onDisconnectSignalling,
  onPingPeer,
}: ConnectionBannerProps) {
  const isConnected = phase === 'connected';
  const isFailed = phase === 'failed';
  const isBusy =
    phase === 'creating_session' ||
    phase === 'waiting_for_device' ||
    phase === 'joining_session' ||
    phase === 'negotiating' ||
    phase === 'establishing_direct' ||
    phase === 'reconnecting';

  const pathLabel = directInfo
    ? directInfo.localCandidateType === 'host' && directInfo.remoteCandidateType === 'host'
      ? `Direct Local (${directInfo.protocol} host)`
      : `Direct P2P (${directInfo.localCandidateType} ↔ ${directInfo.remoteCandidateType})`
    : 'Verifying direct route...';

  return (
    <div className="space-y-3">
      <div
        className={`flex flex-col gap-3 rounded-xl border p-4 sm:flex-row sm:items-center sm:justify-between ${
          isConnected
            ? 'border-emerald-500/30 bg-emerald-950/20'
            : isFailed
              ? 'border-red-500/30 bg-red-950/20'
              : 'border-zinc-800 bg-zinc-900/70'
        }`}
      >
        <div className="flex items-start gap-3 sm:items-center">
          {isConnected ? (
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400 sm:mt-0" />
          ) : isFailed ? (
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-red-400 sm:mt-0" />
          ) : isBusy ? (
            <Loader2 className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-amber-400 sm:mt-0" />
          ) : (
            <WifiOff className="mt-0.5 h-5 w-5 shrink-0 text-zinc-400 sm:mt-0" />
          )}

          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span data-testid="connection-phase" className="text-sm font-semibold text-zinc-100">
                {formatConnectionPhase(phase)}
              </span>
              {isConnected && directInfo?.isDirect && (
                <span
                  data-testid="direct-badge"
                  className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-medium text-emerald-300"
                >
                  <Radio className="h-3 w-3" />
                  {pathLabel}
                </span>
              )}
              {isConnected && p2pRttMs !== null && (
                <span className="inline-flex items-center gap-1 rounded-full bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">
                  <Activity className="h-3 w-3 text-emerald-400" />
                  {p2pRttMs} ms
                </span>
              )}
            </div>

            {remotePeer ? (
              <p className="mt-0.5 flex items-center gap-1.5 text-xs text-zinc-400">
                <span>Peer:</span>
                <DeviceIcon type={remotePeer.deviceType} className="h-3.5 w-3.5 text-zinc-300" />
                <span className="font-medium text-zinc-200">{remotePeer.deviceName}</span>
                {directInfo?.remoteAddress && (
                  <span className="hidden font-mono text-[11px] text-zinc-500 sm:inline">
                    ({directInfo.remoteAddress})
                  </span>
                )}
              </p>
            ) : (
              <p className="mt-0.5 text-xs text-zinc-400">
                Signalling: {signallingStatus}
              </p>
            )}
          </div>
        </div>

        {isConnected && (
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-md px-2 py-1 text-xs ${
                signallingStatus === 'connected'
                  ? 'bg-zinc-800 text-zinc-300'
                  : 'bg-emerald-500/10 text-emerald-300'
              }`}
            >
              Signalling: {signallingStatus === 'connected' ? 'online' : 'disconnected (P2P active)'}
            </span>
            {onPingPeer && (
              <button
                type="button"
                onClick={onPingPeer}
                className="rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 transition hover:bg-zinc-700"
              >
                Ping
              </button>
            )}
            {signallingStatus === 'connected' && onDisconnectSignalling && (
              <button
                type="button"
                onClick={onDisconnectSignalling}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300 transition hover:bg-zinc-800"
                title="Disconnect signalling WebSocket to verify transfers continue directly over WebRTC"
              >
                Drop Signalling
              </button>
            )}
          </div>
        )}
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-red-500/30 bg-red-950/30 px-4 py-3 text-xs leading-relaxed text-red-200"
        >
          {errorMessage}
        </div>
      )}
    </div>
  );
}
