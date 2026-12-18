import { useRef, useState, type DragEvent } from 'react';
import {
  ArrowLeft,
  Download,
  Gauge,
  HardDrive,
  Plus,
  QrCode,
  Send,
  Shield,
  SlidersHorizontal,
  Trash2,
  Upload,
} from 'lucide-react';
import { CHUNK_SIZE_OPTIONS } from '@localdrop/shared';
import { ConnectionBanner } from './components/ConnectionBanner.js';
import { DeviceBadge, DeviceIcon } from './components/DeviceBadge.js';
import { IncomingOfferModal } from './components/IncomingOfferModal.js';
import { QrCodeCard } from './components/QrCodeCard.js';
import { TransferDashboard } from './components/TransferDashboard.js';
import { useLocalDropSession } from './session/useLocalDropSession.js';
import { formatBytes, formatManualCode, formatSpeed } from './utils/format.js';

export default function App() {
  const {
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
    createSharingSession,
    lookupSession,
    joinLookedUpSession,
    sendFilesInSession,
    disconnectSignallingOnly,
    pingPeer,
    runBenchmark,
    endSessionAndClear,
    configureTransfer,
    respondToOffer,
    pauseTransfer,
    resumePausedTransfer,
    cancelTransfer,
    downloadCompletedFile,
  } = useLocalDropSession();

  const [manualInput, setManualInput] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const shareFileInputRef = useRef<HTMLInputElement | null>(null);
  const sessionFileInputRef = useRef<HTMLInputElement | null>(null);

  const totalQueuedSize = queuedLocalFiles.reduce((acc, f) => acc + f.size, 0);

  const joinUrl = sessionCreds
    ? `${window.location.origin}/?s=${encodeURIComponent(sessionCreds.sessionId)}&t=${encodeURIComponent(sessionCreds.joinToken)}`
    : '';

  const handleDrop = (e: DragEvent<HTMLDivElement>, mode: 'queue' | 'session') => {
    e.preventDefault();
    setDragActive(false);
    if (!e.dataTransfer?.files || e.dataTransfer.files.length === 0) return;
    if (mode === 'queue') {
      addQueuedFiles(e.dataTransfer.files);
    } else {
      sendFilesInSession(e.dataTransfer.files);
    }
  };

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <header className="border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <button
            type="button"
            onClick={() => {
              if (screen !== 'session' && !sessionCreds) {
                setErrorMessage(null);
                setScreen('home');
              }
            }}
            className="flex items-center gap-2.5 text-left"
          >
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30">
              <Send className="h-4 w-4" />
            </div>
            <div>
              <span className="block text-base font-semibold tracking-tight text-white">
                LocalDrop
              </span>
              <span className="block text-[11px] text-zinc-400">
                Direct browser-to-browser transfer
              </span>
            </div>
          </button>

          <div className="flex flex-wrap items-center gap-2.5">
            <DeviceBadge
              deviceType={device.deviceType}
              displayName={device.displayName}
              editable
              onRename={updateDeviceName}
            />
            <span
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300"
              title="Signalling server connection status"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  signallingStatus === 'connected'
                    ? 'bg-emerald-400'
                    : signallingStatus === 'connecting'
                      ? 'bg-amber-400'
                      : 'bg-zinc-600'
                }`}
              />
              {phase === 'connected' ? 'P2P Connected' : `Signalling: ${signallingStatus}`}
            </span>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-4 py-6 sm:py-8">
        {/* ----------------------------------------------------------------- */}
        {/* HOME SCREEN                                                       */}
        {/* ----------------------------------------------------------------- */}
        {screen === 'home' && (
          <div className="space-y-6">
            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-6 sm:p-8">
              <h1 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">
                Share files directly between nearby devices.
              </h1>
              <p className="mt-2 max-w-2xl text-sm leading-relaxed text-zinc-400">
                Pair with a QR code or short joining code and transfer files straight over an
                encrypted WebRTC DataChannel. No cloud uploads, no file relay servers, and no
                apps to install.
              </p>

              <div className="mt-6 grid gap-4 sm:grid-cols-2">
                <button
                  type="button"
                  data-testid="home-send-btn"
                  onClick={() => {
                    setErrorMessage(null);
                    setScreen('share');
                  }}
                  className="group flex flex-col items-start rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-5 text-left transition hover:border-emerald-400/60 hover:bg-emerald-500/15"
                >
                  <div className="rounded-lg bg-emerald-500 p-2.5 text-zinc-950">
                    <Upload className="h-5 w-5" />
                  </div>
                  <span className="mt-4 text-base font-semibold text-white">Send Files</span>
                  <span className="mt-1 text-xs leading-relaxed text-zinc-400">
                    Select files, generate a QR code, and pair with another device. Both peers
                    can send once connected.
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="home-receive-btn"
                  onClick={() => {
                    setErrorMessage(null);
                    setLookedUpSession(null);
                    setScreen('join');
                  }}
                  className="group flex flex-col items-start rounded-xl border border-zinc-800 bg-zinc-900 p-5 text-left transition hover:border-zinc-700 hover:bg-zinc-800/80"
                >
                  <div className="rounded-lg bg-zinc-800 p-2.5 text-emerald-400">
                    <Download className="h-5 w-5" />
                  </div>
                  <span className="mt-4 text-base font-semibold text-white">Receive Files</span>
                  <span className="mt-1 text-xs leading-relaxed text-zinc-400">
                    Enter a manual joining code or scan the sender&apos;s QR code with your phone
                    camera to join directly.
                  </span>
                </button>
              </div>
            </div>

            <div className="grid gap-3 text-xs text-zinc-400 sm:grid-cols-3">
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
                <p className="font-medium text-zinc-200">Direct P2P Only</p>
                <p className="mt-1 leading-relaxed">
                  LocalDrop verifies ICE candidate pairs and rejects TURN relays. Files never pass
                  through our server.
                </p>
              </div>
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
                <p className="font-medium text-zinc-200">Chunked &amp; Verified</p>
                <p className="mt-1 leading-relaxed">
                  Streams files in chunks with backpressure, OPFS disk buffering, resume support,
                  and SHA-256 verification.
                </p>
              </div>
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
                <p className="font-medium text-zinc-200">Network Transparency</p>
                <p className="mt-1 leading-relaxed">
                  Direct WebRTC exposes your local/public IP to the connected peer. Some hotspots
                  block peer-to-peer traffic.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* ----------------------------------------------------------------- */}
        {/* SHARING / WAITING SCREEN                                          */}
        {/* ----------------------------------------------------------------- */}
        {screen === 'share' && (
          <div className="space-y-5">
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => void endSessionAndClear()}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-400 transition hover:text-zinc-100"
              >
                <ArrowLeft className="h-4 w-4" />
                Back to Home
              </button>
              {sessionCreds && (
                <button
                  type="button"
                  onClick={() => void endSessionAndClear()}
                  className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 transition hover:bg-zinc-800"
                >
                  Cancel Session
                </button>
              )}
            </div>

            {sessionCreds && (
              <ConnectionBanner
                phase={phase}
                signallingStatus={signallingStatus}
                remotePeer={remotePeer}
                directInfo={directInfo}
                p2pRttMs={p2pRttMs}
                errorMessage={errorMessage}
              />
            )}

            {!sessionCreds && errorMessage && (
              <div
                role="alert"
                className="rounded-xl border border-red-500/30 bg-red-950/30 px-4 py-3 text-xs text-red-200"
              >
                {errorMessage}
              </div>
            )}

            <div className="grid gap-5 md:grid-cols-2">
              <div className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-base font-semibold text-white">Selected Files</h2>
                    <p className="text-xs text-zinc-400">
                      {queuedLocalFiles.length}{' '}
                      {queuedLocalFiles.length === 1 ? 'file' : 'files'} ·{' '}
                      {formatBytes(totalQueuedSize)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => shareFileInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add Files
                  </button>
                  <input
                    ref={shareFileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) addQueuedFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                </div>

                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={(e) => handleDrop(e, 'queue')}
                  className={`min-h-40 rounded-xl border border-dashed p-3 transition ${
                    dragActive
                      ? 'border-emerald-400 bg-emerald-500/10'
                      : 'border-zinc-700 bg-zinc-950/60'
                  }`}
                >
                  {queuedLocalFiles.length === 0 ? (
                    <button
                      type="button"
                      onClick={() => shareFileInputRef.current?.click()}
                      className="flex h-36 w-full flex-col items-center justify-center gap-2 text-center text-xs text-zinc-400"
                    >
                      <Upload className="h-6 w-6 text-zinc-500" />
                      <span>Click to select files or drag and drop here</span>
                      <span className="text-[11px] text-zinc-500">
                        You can also add more files after connecting
                      </span>
                    </button>
                  ) : (
                    <ul className="max-h-60 space-y-1.5 overflow-y-auto">
                      {queuedLocalFiles.map((file, idx) => (
                        <li
                          key={`${file.name}-${file.size}-${idx}`}
                          className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/90 px-3 py-2 text-xs"
                        >
                          <span className="min-w-0 flex-1 truncate text-zinc-200">{file.name}</span>
                          <span className="shrink-0 text-zinc-400">{formatBytes(file.size)}</span>
                          <button
                            type="button"
                            onClick={() => removeQueuedFile(idx)}
                            className="text-zinc-500 hover:text-red-400"
                            title="Remove file"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {!sessionCreds && (
                  <button
                    type="button"
                    data-testid="create-session-btn"
                    disabled={phase === 'creating_session'}
                    onClick={() => void createSharingSession()}
                    className="w-full rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
                  >
                    {phase === 'creating_session'
                      ? 'Creating Sharing Session...'
                      : 'Create Sharing Session'}
                  </button>
                )}
              </div>

              <div>
                {sessionCreds ? (
                  <QrCodeCard joinUrl={joinUrl} manualCode={sessionCreds.manualCode} />
                ) : (
                  <div className="flex h-full flex-col items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900/40 p-6 text-center">
                    <QrCode className="h-10 w-10 text-zinc-600" />
                    <p className="mt-3 text-sm font-medium text-zinc-300">
                      QR Code &amp; Joining Code
                    </p>
                    <p className="mt-1 max-w-xs text-xs text-zinc-500">
                      Press &ldquo;Create Sharing Session&rdquo; to generate a temporary QR code
                      and 6-character pairing code for the receiving device.
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ----------------------------------------------------------------- */}
        {/* JOIN SCREEN (QR LINK OR MANUAL CODE)                              */}
        {/* ----------------------------------------------------------------- */}
        {screen === 'join' && (
          <div className="mx-auto max-w-xl space-y-5">
            <button
              type="button"
              onClick={() => void endSessionAndClear()}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-400 transition hover:text-zinc-100"
            >
              <ArrowLeft className="h-4 w-4" />
              Back to Home
            </button>

            {(phase !== 'idle' || errorMessage) && (
              <ConnectionBanner
                phase={phase}
                signallingStatus={signallingStatus}
                remotePeer={remotePeer}
                directInfo={directInfo}
                p2pRttMs={p2pRttMs}
                errorMessage={errorMessage}
              />
            )}

            <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 sm:p-6">
              <h2 className="text-base font-semibold text-white">Join Sharing Session</h2>
              <p className="mt-1 text-xs text-zinc-400">
                Enter the 6-character code displayed on the sending device, or open a QR link
                directly.
              </p>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const clean = manualInput.toUpperCase().replace(/[^A-Z0-9]/g, '');
                  if (clean.length >= 4) {
                    void lookupSession({ manualCode: clean });
                  }
                }}
                className="mt-4 flex gap-2"
              >
                <input
                  type="text"
                  data-testid="manual-code-input"
                  value={manualInput}
                  onChange={(e) => setManualInput(e.target.value.toUpperCase())}
                  placeholder="e.g. ABC-234"
                  maxLength={10}
                  className="flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-4 py-2.5 font-mono text-sm uppercase tracking-widest text-zinc-100 outline-none focus:border-emerald-500"
                />
                <button
                  type="submit"
                  data-testid="lookup-session-btn"
                  className="rounded-xl border border-zinc-700 bg-zinc-800 px-4 py-2.5 text-xs font-semibold text-zinc-100 transition hover:bg-zinc-700"
                >
                  Find Session
                </button>
              </form>

              {lookedUpSession && (
                <div
                  data-testid="session-preview-card"
                  className="mt-5 rounded-xl border border-emerald-500/30 bg-zinc-950/80 p-4"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="rounded-lg bg-emerald-500/15 p-2 text-emerald-400">
                        <DeviceIcon type={lookedUpSession.initiatorType} className="h-5 w-5" />
                      </div>
                      <div>
                        <p className="text-xs text-zinc-400">Session Host</p>
                        <p className="text-sm font-semibold text-white">
                          {lookedUpSession.initiatorName}
                        </p>
                      </div>
                    </div>
                    <span className="rounded-md bg-zinc-900 px-2.5 py-1 font-mono text-xs text-emerald-400">
                      {formatManualCode(lookedUpSession.manualCode)}
                    </span>
                  </div>

                  <button
                    type="button"
                    data-testid="join-session-btn"
                    disabled={
                      phase === 'joining_session' ||
                      phase === 'negotiating' ||
                      phase === 'establishing_direct'
                    }
                    onClick={() => void joinLookedUpSession()}
                    className="mt-4 w-full rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
                  >
                    {phase === 'joining_session' ||
                    phase === 'negotiating' ||
                    phase === 'establishing_direct'
                      ? 'Connecting Directly...'
                      : 'Join Session'}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ----------------------------------------------------------------- */}
        {/* CONNECTED SESSION SCREEN                                          */}
        {/* ----------------------------------------------------------------- */}
        {screen === 'session' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <span>Session Code:</span>
                <span className="rounded bg-zinc-900 px-2 py-0.5 font-mono text-emerald-400">
                  {sessionCreds ? formatManualCode(sessionCreds.manualCode) : '—'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowSettings((s) => !s)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 transition hover:bg-zinc-800"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  Transfer Settings
                </button>
                <button
                  type="button"
                  data-testid="end-session-btn"
                  onClick={() => void endSessionAndClear()}
                  className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-300 transition hover:bg-red-500/20"
                >
                  End Session &amp; Clear Data
                </button>
              </div>
            </div>

            <ConnectionBanner
              phase={phase}
              signallingStatus={signallingStatus}
              remotePeer={remotePeer}
              directInfo={directInfo}
              p2pRttMs={p2pRttMs}
              errorMessage={errorMessage}
              onDisconnectSignalling={disconnectSignallingOnly}
              onPingPeer={pingPeer}
            />

            {showSettings && (
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4 text-xs">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className="block font-medium text-zinc-300">
                      Chunk Size (SCTP framing)
                    </label>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {CHUNK_SIZE_OPTIONS.map((size) => (
                        <button
                          key={size}
                          type="button"
                          onClick={() => configureTransfer({ chunkSize: size })}
                          className={`rounded-lg px-3 py-1.5 font-mono transition ${
                            transferSnapshot.chunkSize === size
                              ? 'bg-emerald-500 font-semibold text-zinc-950'
                              : 'border border-zinc-700 bg-zinc-950 text-zinc-300 hover:bg-zinc-800'
                          }`}
                        >
                          {Math.round(size / 1024)} KiB
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block font-medium text-zinc-300">
                      Max Concurrent Transfers ({transferSnapshot.maxConcurrentTransfers})
                    </label>
                    <input
                      type="range"
                      min={1}
                      max={6}
                      value={transferSnapshot.maxConcurrentTransfers}
                      onChange={(e) =>
                        configureTransfer({
                          maxConcurrentTransfers: Number.parseInt(e.target.value, 10),
                        })
                      }
                      className="mt-3 w-full accent-emerald-500"
                    />
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-3">
                  <div className="flex items-center gap-2 text-zinc-400">
                    <HardDrive className="h-4 w-4 text-zinc-500" />
                    <span>
                      Storage: {storageCaps?.opfs ? 'OPFS Disk Stream' : 'IndexedDB/Memory'} ·{' '}
                      {storageCaps?.availableBytes !== null && storageCaps?.availableBytes !== undefined
                        ? `${formatBytes(storageCaps.availableBytes)} free`
                        : 'Quota unknown'}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={benchmarkRunning || phase !== 'connected'}
                    onClick={() => void runBenchmark()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 font-medium text-zinc-200 transition hover:bg-zinc-700 disabled:opacity-50"
                  >
                    <Gauge className="h-3.5 w-3.5 text-emerald-400" />
                    {benchmarkRunning ? 'Benchmarking...' : 'Benchmark Chunk Sizes'}
                  </button>
                </div>

                {benchmarkResults && (
                  <div className="mt-3 grid gap-2 sm:grid-cols-3">
                    {benchmarkResults.map((b) => (
                      <div
                        key={b.chunkSize}
                        className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5"
                      >
                        <p className="font-mono text-zinc-200">
                          {Math.round(b.chunkSize / 1024)} KiB
                        </p>
                        <p className="mt-0.5 font-mono text-emerald-400">
                          {formatSpeed(b.throughputBytesPerSec)}
                        </p>
                        <p className="text-[11px] text-zinc-500">{b.durationMs} ms</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Two-Way Send Action */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => handleDrop(e, 'session')}
              className={`flex flex-col items-center justify-between gap-3 rounded-xl border border-dashed p-4 sm:flex-row ${
                dragActive
                  ? 'border-emerald-400 bg-emerald-500/10'
                  : 'border-zinc-700 bg-zinc-900/40'
              }`}
            >
              <div>
                <p className="text-sm font-medium text-zinc-100">
                  Send files to {remotePeer?.deviceName ?? 'peer'}
                </p>
                <p className="text-xs text-zinc-400">
                  Two-way transfer enabled — drop files here or pick multiple files at once.
                </p>
              </div>
              <button
                type="button"
                data-testid="session-send-files-btn"
                disabled={phase !== 'connected'}
                onClick={() => sessionFileInputRef.current?.click()}
                className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
              >
                <Upload className="h-4 w-4" />
                Send Files
              </button>
              <input
                ref={sessionFileInputRef}
                data-testid="session-file-input"
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files) sendFilesInSession(e.target.files);
                  e.target.value = '';
                }}
              />
            </div>

            {/* Pending Incoming Offers */}
            {transferSnapshot.pendingOffers.map((offer) => (
              <IncomingOfferModal
                key={offer.offerId}
                offer={offer}
                supportsDirectSave={Boolean(storageCaps?.fileSystemAccess)}
                onRespond={respondToOffer}
              />
            ))}

            {/* Active & Completed Transfers */}
            <TransferDashboard
              snapshot={transferSnapshot}
              onPause={pauseTransfer}
              onResume={resumePausedTransfer}
              onCancel={cancelTransfer}
              onDownloadAgain={downloadCompletedFile}
            />

            <p className="flex items-center gap-2 text-[11px] text-zinc-500">
              <Shield className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              Encrypted direct WebRTC DataChannel. Direct P2P reveals your network IP to the
              connected peer; session history is cleared when you end the session.
            </p>
          </div>
        )}
      </main>
    </div>
  );
}
