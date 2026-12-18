# LocalDrop

Browser-based peer-to-peer file sharing over encrypted WebRTC DataChannels.

LocalDrop lets two nearby devices pair via QR code or a short 6-character code and exchange files directly between browsers—without uploading files to cloud storage, routing file data through a server, or installing any app or extension.

---

## Architecture

LocalDrop is organized as a modular TypeScript monorepo (`shared`, `server`, `client`):

- **`shared/` (`@localdrop/shared`)**
  - Signalling protocol message types & runtime validators
  - Binary `FILE_CHUNK` frame encoder/decoder (28-byte big-endian header + raw binary payload, zero base64)
  - Filename sanitization (path traversal removal, control character stripping, Windows reserved filename protection)
  - ICE candidate & SDP relay-filtering utilities (`isRelayIceCandidate`, `stripRelayCandidatesFromSdp`)
- **`server/` (`@localdrop/server`)**
  - Lightweight Node.js + TypeScript + `ws` signalling server
  - In-memory temporary session store (`SessionManager`) with cryptographically random `sessionId`, `joinToken`, and 6-character `manualCode`
  - Per-IP rate limiting (messages and manual-code lookup/join brute-force protection)
  - Periodic session expiration & abandoned-session cleanup
  - Strictly rejects binary frames and `typ relay` ICE candidates; never stores, inspects, or relays file data
  - Optional TLS (`TLS_CERT_PATH` / `TLS_KEY_PATH`) and static frontend serving (`STATIC_DIR`)
- **`client/` (`@localdrop/client`)**
  - **Device Identification** (`src/device/deviceInfo.ts`): Detects platform/browser honestly (e.g., `Windows PC (Edge)`, `Android Phone (Chrome)`) without claiming exact hardware models or fingerprinting
  - **WebSocket Signalling** (`src/signalling/SignallingClient.ts`): Pairs peers and exchanges SDP/ICE; can disconnect without interrupting active P2P transfers
  - **Direct-Only WebRTC** (`src/webrtc/WebRTCManager.ts`): STUN-only `RTCPeerConnection` with dual ordered `RTCDataChannel`s (`localdrop-control` and `localdrop-data`), active `getStats()` candidate-pair verification, and hard rejection of any `relay` path
  - **Chunked Transfer Engine** (`src/transfer/TransferEngine.ts`): Progressive `Blob.slice()` reading, configurable chunk size (`64 KiB`, `128 KiB`, `240 KiB`) capped to SCTP `maxMessageSize`, `bufferedAmount` high/low-water backpressure, controlled parallel scheduling (1–6 concurrent transfers), rolling-window speed/ETA calculation, built-in live chunk-size benchmark, and incremental SHA-256 verification (`@noble/hashes`)
  - **Storage & Resume Recovery** (`src/storage/transferStorage.ts`): Origin Private File System (OPFS) disk-backed partial buffering, File System Access API direct disk target option, IndexedDB transfer metadata & chunk fallback, in-memory fallback with honest non-resumable labeling, and `navigator.storage.estimate()` quota checks

---

## Security & Privacy Model

- **Direct P2P Encryption:** All DataChannel traffic uses WebRTC's built-in DTLS/SCTP transport encryption.
- **No File Relay / No Cloud Storage:** No TURN servers are configured. Relay candidates are stripped from SDP and blocked if ever selected in ICE stats.
- **Short-Lived Credentials:** Sessions use unpredictable 128-bit IDs, 144-bit joining tokens in QR links, and automatic idle expiration (`SESSION_TTL_MS`, default 15 minutes).
- **Explicit Receiver Approval:** Incoming file offers display sender name, sanitized filenames, individual sizes, and total size; receivers can accept all, reject all, or accept/reject individual files.
- **IP Address Visibility:** Direct peer-to-peer WebRTC connections inherently reveal your local and/or public IP address to the connected peer. LocalDrop does not claim anonymity.

---

## Local Development

### Prerequisites

- Node.js `>= 20` (tested with Node `v26.15.1` and npm `11.21.3`)

### 1. Install dependencies

```bash
npm install
```

### 2. Run Signalling Server + Vite Frontend

```bash
npm run dev
```

- Frontend: `http://localhost:5173` (proxies `/ws` and `/health` to `http://127.0.0.1:8787`)
- Signalling health check: `http://localhost:8787/health`

> **Testing on a physical phone over Wi-Fi / hotspot:**
> Modern browsers (including Chrome on Android) require a **secure context (HTTPS/WSS)** for full WebRTC + OPFS + clipboard support on non-localhost LAN IPs. Use a local TLS reverse proxy (such as Caddy, mkcert, or a Cloudflare/ngrok HTTPS tunnel) pointing to port `5173` or the built single-server port `8787`.

---

## Testing

### Unit & Integration Tests (`shared`, `server`, `client`)

```bash
npm run typecheck
npm run build
npm test
```

### Real-Browser WebRTC End-to-End Tests

Starts the production signalling + static server and drives two real Microsoft Edge (or Chrome) browser contexts over actual WebRTC DataChannels, verifying QR pairing, manual code pairing, direct non-relayed ICE verification, multi-file SHA-256 transfers, two-way transfers, file rejection, signalling-disconnect independence, and a 100 MiB progressive file transfer:

```bash
npm run build
npm run test:e2e
```

---

## Production Deployment

LocalDrop can be deployed as a single container serving both the static React bundle and the `/ws` signalling endpoint behind an HTTPS/WSS reverse proxy.

### Option A: Docker Compose + Caddy (Automatic HTTPS/WSS)

1. Point your domain's DNS `A`/`AAAA` record to your server.
2. Copy `.env.example` or export `LOCALDROP_DOMAIN=drop.yourdomain.com`.
3. Launch:

```bash
LOCALDROP_DOMAIN=drop.yourdomain.com docker compose up -d --build
```

Caddy automatically provisions Let's Encrypt TLS certificates and proxies HTTPS and WSS traffic to the Node.js server on port `8787`.

### Option B: Nginx + Node.js

1. Build all packages:

```bash
npm ci
npm run build
```

2. Run the server with static serving enabled:

```bash
PORT=8787 STATIC_DIR=/path/to/LocalDrop/client/dist ALLOWED_ORIGINS=https://drop.yourdomain.com node server/dist/index.js
```

3. Use `deploy/nginx.conf` as your HTTPS/WSS reverse proxy template.

### Environment Variables

See [`.env.example`](.env.example) for all server and client environment variables (`PORT`, `HOST`, `SESSION_TTL_MS`, `MAX_SESSIONS`, `ALLOWED_ORIGINS`, `STATIC_DIR`, `TLS_CERT_PATH`, `TLS_KEY_PATH`, `VITE_SIGNALLING_URL`, `VITE_ICE_SERVERS`).

---

## Browser Compatibility & Known Limitations

- **Supported Target Browsers:** Google Chrome (Windows & Android), Microsoft Edge (Windows).
- **Hotspot / Public Wi-Fi Client Isolation:** Some public Wi-Fi networks and mobile hotspots enable AP/client isolation or symmetric NATs that block direct peer-to-peer UDP/TCP traffic. Because LocalDrop strictly refuses TURN relaying, direct pairing will fail with an explanatory error on those networks.
- **File System Access API (`Save to...`):** `showSaveFilePicker` is available on desktop Chrome/Edge on Windows, allowing streaming directly to a chosen file path. It is not available on Android Chrome; Android Chrome uses OPFS disk-backed buffering and streams the verified file to the system Downloads folder via a disk-backed `File` object URL.
- **Browser Storage Quotas:** Very large incoming files buffered in OPFS or IndexedDB are subject to the browser's origin storage quota (`navigator.storage.estimate()`). LocalDrop checks available quota before accepting an incoming file and cleans up temporary OPFS/IndexedDB data when transfers complete or the session ends.
- **Interrupted Transfer Resumption:** Resuming across brief network drops works automatically when the receiver still holds OPFS/IndexedDB partial data AND the sender still holds the open browser `File` handle. If the sender closes or reloads its tab, browsers do not allow silently reopening local files, so the transfer reports that it must be restarted.
