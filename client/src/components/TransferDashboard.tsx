import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  Download,
  Pause,
  Play,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { TransferEngineSnapshot, TransferRecordView } from '../transfer/TransferEngine.js';
import { formatBytes, formatEta, formatSpeed } from '../utils/format.js';

interface TransferDashboardProps {
  snapshot: TransferEngineSnapshot;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onDownloadAgain: (id: string) => void;
}

const STATUS_BADGE: Record<TransferRecordView['status'], string> = {
  offered: 'bg-zinc-800 text-zinc-300',
  queued: 'bg-zinc-800 text-zinc-300',
  transferring: 'bg-emerald-500/15 text-emerald-300',
  paused: 'bg-amber-500/15 text-amber-300',
  interrupted: 'bg-amber-500/20 text-amber-200',
  verifying: 'bg-sky-500/15 text-sky-300',
  completed: 'bg-emerald-500/15 text-emerald-300',
  rejected: 'bg-zinc-800 text-zinc-400',
  cancelled: 'bg-zinc-800 text-zinc-400',
  failed: 'bg-red-500/15 text-red-300',
};

export function TransferDashboard({
  snapshot,
  onPause,
  onResume,
  onCancel,
  onDownloadAgain,
}: TransferDashboardProps) {
  const { transfers, aggregateSpeedBytesPerSec, activeCount } = snapshot;

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Session Transfers</h2>
          <p className="text-xs text-zinc-400">
            Temporary session-only history · Max {snapshot.maxConcurrentTransfers} concurrent
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs">
          <span className="rounded-md bg-zinc-950 px-2.5 py-1 text-zinc-300">
            Active: <strong className="text-zinc-100">{activeCount}</strong>
          </span>
          <span
            data-testid="aggregate-speed"
            className="rounded-md bg-zinc-950 px-2.5 py-1 font-mono text-emerald-400"
          >
            {formatSpeed(aggregateSpeedBytesPerSec)}
          </span>
        </div>
      </div>

      {transfers.length === 0 ? (
        <div className="py-10 text-center text-xs text-zinc-500">
          No transfers yet in this session. Select or drop files above to send directly to your peer.
        </div>
      ) : (
        <div className="mt-3 space-y-2.5">
          {transfers.map((item) => (
            <div
              key={item.transferId}
              data-testid={`transfer-row-${item.fileName}`}
              className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div
                    className={`rounded-md p-1.5 ${
                      item.direction === 'send'
                        ? 'bg-sky-500/10 text-sky-400'
                        : 'bg-emerald-500/10 text-emerald-400'
                    }`}
                    title={item.direction === 'send' ? 'Outgoing' : 'Incoming'}
                  >
                    {item.direction === 'send' ? (
                      <ArrowUpRight className="h-4 w-4" />
                    ) : (
                      <ArrowDownLeft className="h-4 w-4" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-zinc-100">{item.fileName}</p>
                    <p className="text-xs text-zinc-400">
                      {formatBytes(item.bytesTransferred)} / {formatBytes(item.fileSize)}
                      {item.status === 'transferring' && (
                        <>
                          {' · '}
                          <span className="font-mono text-emerald-400">
                            {formatSpeed(item.speedBytesPerSec)}
                          </span>
                          {' · '}
                          <span>ETA {formatEta(item.etaSeconds)}</span>
                        </>
                      )}
                    </p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium capitalize ${STATUS_BADGE[item.status]}`}
                  >
                    {item.status}
                  </span>

                  {item.direction === 'send' && item.status === 'transferring' && (
                    <button
                      type="button"
                      onClick={() => onPause(item.transferId)}
                      className="rounded p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                      title="Pause transfer"
                    >
                      <Pause className="h-3.5 w-3.5" />
                    </button>
                  )}

                  {item.direction === 'send' && item.status === 'paused' && (
                    <button
                      type="button"
                      onClick={() => onResume(item.transferId)}
                      className="rounded p-1 text-emerald-400 transition hover:bg-zinc-800"
                      title="Resume transfer"
                    >
                      <Play className="h-3.5 w-3.5" />
                    </button>
                  )}

                  {(item.status === 'offered' ||
                    item.status === 'queued' ||
                    item.status === 'transferring' ||
                    item.status === 'paused' ||
                    item.status === 'interrupted') && (
                    <button
                      type="button"
                      onClick={() => onCancel(item.transferId)}
                      className="rounded p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-red-400"
                      title="Cancel transfer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}

                  {item.direction === 'receive' &&
                    item.status === 'completed' &&
                    item.canDownloadAgain && (
                      <button
                        type="button"
                        onClick={() => onDownloadAgain(item.transferId)}
                        className="inline-flex items-center gap-1 rounded bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-200 transition hover:bg-zinc-700"
                        title="Save file again"
                      >
                        <Download className="h-3 w-3" />
                        Save
                      </button>
                    )}
                </div>
              </div>

              {(item.status === 'transferring' ||
                item.status === 'paused' ||
                item.status === 'interrupted' ||
                item.status === 'verifying' ||
                item.status === 'completed') && (
                <div className="mt-2.5">
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className={`h-full transition-all duration-150 ${
                        item.status === 'completed'
                          ? 'bg-emerald-500'
                          : item.status === 'interrupted' || item.status === 'paused'
                            ? 'bg-amber-400'
                            : 'bg-emerald-400'
                      }`}
                      style={{ width: `${item.progressPercent}%` }}
                    />
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[11px] text-zinc-500">
                    <span>{item.progressPercent.toFixed(1)}%</span>
                    {item.verifiedSha256 ? (
                      <span className="inline-flex items-center gap-1 text-emerald-400">
                        <ShieldCheck className="h-3 w-3" />
                        SHA-256 verified ({item.verifiedSha256.slice(0, 12)}…)
                      </span>
                    ) : item.status === 'completed' ? (
                      <span className="inline-flex items-center gap-1 text-emerald-400">
                        <CheckCircle2 className="h-3 w-3" />
                        Verified
                      </span>
                    ) : item.storageKind ? (
                      <span>Storage: {item.storageKind.toUpperCase()}</span>
                    ) : null}
                  </div>
                </div>
              )}

              {item.warningMessage && (
                <p className="mt-1.5 text-[11px] text-amber-300">{item.warningMessage}</p>
              )}
              {item.errorMessage && (
                <p className="mt-1.5 text-[11px] text-red-400">{item.errorMessage}</p>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
