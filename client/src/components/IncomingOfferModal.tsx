import { useState } from 'react';
import { FileCheck2, FolderOutput, ShieldCheck, X } from 'lucide-react';
import type { PendingOffer } from '../transfer/TransferEngine.js';
import { pickSaveFileDestination } from '../storage/transferStorage.js';
import { formatBytes } from '../utils/format.js';

interface IncomingOfferModalProps {
  offer: PendingOffer;
  supportsDirectSave: boolean;
  onRespond: (
    offerId: string,
    acceptedIds: string[],
    rejectedIds: string[],
    options?: { customHandles?: Map<string, FileSystemFileHandle> },
  ) => Promise<void>;
}

export function IncomingOfferModal({
  offer,
  supportsDirectSave,
  onRespond,
}: IncomingOfferModalProps) {
  const [selected, setSelected] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const f of offer.files) init[f.transferId] = true;
    return init;
  });
  const [customHandles, setCustomHandles] = useState<Map<string, FileSystemFileHandle>>(
    () => new Map(),
  );
  const [submitting, setSubmitting] = useState(false);

  const selectedCount = offer.files.filter((f) => selected[f.transferId]).length;

  const toggle = (id: string) => {
    setSelected((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleChooseDiskPath = async (transferId: string, fileName: string) => {
    const handle = await pickSaveFileDestination(fileName);
    if (!handle) return;
    setCustomHandles((prev) => {
      const next = new Map(prev);
      next.set(transferId, handle);
      return next;
    });
    setSelected((prev) => ({ ...prev, [transferId]: true }));
  };

  const acceptSelected = async () => {
    setSubmitting(true);
    const accepted = offer.files
      .filter((f) => selected[f.transferId])
      .map((f) => f.transferId);
    const rejected = offer.files
      .filter((f) => !selected[f.transferId])
      .map((f) => f.transferId);
    await onRespond(offer.offerId, accepted, rejected, { customHandles });
  };

  const acceptAll = async () => {
    setSubmitting(true);
    await onRespond(
      offer.offerId,
      offer.files.map((f) => f.transferId),
      [],
      { customHandles },
    );
  };

  const rejectAll = async () => {
    setSubmitting(true);
    await onRespond(
      offer.offerId,
      [],
      offer.files.map((f) => f.transferId),
    );
  };

  return (
    <div
      data-testid="incoming-offer-card"
      className="rounded-xl border border-emerald-500/40 bg-zinc-900 p-4 shadow-lg"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="rounded-lg bg-emerald-500/15 p-2 text-emerald-400">
            <FileCheck2 className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-zinc-100">
              Incoming files from {offer.senderName}
            </h3>
            <p className="text-xs text-zinc-400">
              {offer.files.length} {offer.files.length === 1 ? 'file' : 'files'} ·{' '}
              {formatBytes(offer.totalSize)} total
            </p>
          </div>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">
          <ShieldCheck className="h-3 w-3 text-emerald-400" />
          Approval required
        </span>
      </div>

      <div className="mt-3 max-h-56 space-y-1.5 overflow-y-auto pr-1">
        {offer.files.map((file) => {
          const isChecked = Boolean(selected[file.transferId]);
          const hasDiskHandle = customHandles.has(file.transferId);
          return (
            <div
              key={file.transferId}
              className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2"
            >
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                <input
                  type="checkbox"
                  checked={isChecked}
                  onChange={() => toggle(file.transferId)}
                  className="h-4 w-4 rounded border-zinc-600 bg-zinc-900 accent-emerald-500"
                />
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-zinc-200">
                  {file.name}
                </span>
                <span className="shrink-0 text-xs text-zinc-400">{formatBytes(file.size)}</span>
              </label>
              {supportsDirectSave && (
                <button
                  type="button"
                  onClick={() => void handleChooseDiskPath(file.transferId, file.name)}
                  className={`inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-[11px] transition ${
                    hasDiskHandle
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                  }`}
                  title="Stream directly to a chosen disk file"
                >
                  <FolderOutput className="h-3 w-3" />
                  {hasDiskHandle ? 'Disk target set' : 'Save to...'}
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          disabled={submitting}
          onClick={() => void rejectAll()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-700 disabled:opacity-50"
        >
          <X className="h-3.5 w-3.5" />
          Reject All
        </button>
        {selectedCount > 0 && selectedCount < offer.files.length && (
          <button
            type="button"
            disabled={submitting}
            onClick={() => void acceptSelected()}
            className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-300 transition hover:bg-emerald-500/25 disabled:opacity-50"
          >
            Accept Selected ({selectedCount})
          </button>
        )}
        <button
          type="button"
          disabled={submitting}
          onClick={() => void acceptAll()}
          className="rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
        >
          Accept All
        </button>
      </div>
    </div>
  );
}
