import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createSignallingServer } from '../server/dist/server.js';
import { loadConfig } from '../server/dist/config.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findBrowserExecutable() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error('Could not find Edge or Chrome executable for E2E test.');
}

function createTempFile(dir, name, sizeBytes) {
  const filePath = path.join(dir, name);
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'w');
  let remaining = sizeBytes;
  const block = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1024, sizeBytes)));
  // Deterministic non-zero pattern with random seed per block.
  crypto.randomFillSync(block);
  try {
    while (remaining > 0) {
      const writeLen = Math.min(remaining, block.length);
      const slice = block.subarray(0, writeLen);
      fs.writeSync(fd, slice);
      hash.update(slice);
      remaining -= writeLen;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { filePath, sha256: hash.digest('hex'), size: sizeBytes };
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localdrop-e2e-'));
  const browserPath = findBrowserExecutable();
  console.log(`[E2E] Using browser: ${browserPath}`);

  const fSmall = createTempFile(tempDir, 'hello.txt', 4_096);
  const fMedium = createTempFile(tempDir, 'photo.bin', 2 * 1024 * 1024);
  const fReply = createTempFile(tempDir, 'reply.bin', 512 * 1024);
  const fReject = createTempFile(tempDir, 'reject-me.bin', 64 * 1024);
  const fOffline = createTempFile(tempDir, 'offline-signalling.bin', 1024 * 1024);
  const fLarge = createTempFile(tempDir, 'large-100mb.bin', 100 * 1024 * 1024);

  const server = createSignallingServer({
    ...loadConfig({}),
    host: '127.0.0.1',
    port: 0,
    staticDir: path.join(rootDir, 'client', 'dist'),
  });

  const { port } = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`[E2E] Server started on ${baseUrl}`);

  const browser = await chromium.launch({
    executablePath: browserPath,
    headless: true,
    args: ['--no-sandbox'],
  });

  try {
    const ctxA = await browser.newContext({ acceptDownloads: true });
    const ctxB = await browser.newContext({ acceptDownloads: true });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const errors = [];
    pageA.on('pageerror', (e) => errors.push(`PageA: ${e.message}`));
    pageB.on('pageerror', (e) => errors.push(`PageB: ${e.message}`));
    pageA.on('console', (m) => { if (m.type() === 'error') console.log('[PageA console.error]', m.text()); });
    pageB.on('console', (m) => { if (m.type() === 'error') console.log('[PageB console.error]', m.text()); });

    // -----------------------------------------------------------------------
    // 1. Device A creates sharing session with 2 pre-selected files
    // -----------------------------------------------------------------------
    await pageA.goto(baseUrl, { waitUntil: 'networkidle' });
    await pageA.getByTestId('home-send-btn').click();

    const shareInput = pageA.locator('input[type="file"]');
    await shareInput.setInputFiles([fSmall.filePath, fMedium.filePath]);
    await pageA.getByTestId('create-session-btn').click();

    await pageA.getByTestId('manual-code').waitFor({ state: 'visible' });
    const joinUrl = await pageA.locator('span.font-mono.text-xs.text-zinc-400').textContent();
    const manualCode = (await pageA.getByTestId('manual-code').textContent())?.trim() ?? '';
    assert.ok(joinUrl && joinUrl.includes('?s='), `Expected QR join URL, got: ${joinUrl}`);
    console.log(`[E2E] Session created. Code=${manualCode}`);

    // -----------------------------------------------------------------------
    // 2. Device B opens QR link, sees host name, and clicks Join
    // -----------------------------------------------------------------------
    await pageB.goto(joinUrl, { waitUntil: 'networkidle' });
    await pageB.getByTestId('session-preview-card').waitFor({ state: 'visible' });
    await pageB.getByTestId('join-session-btn').click();

    // Wait for both devices to establish direct WebRTC DataChannel
    await Promise.all([
      pageA.getByTestId('connection-phase').filter({ hasText: 'Connected' }).waitFor({ timeout: 15_000 }),
      pageB.getByTestId('connection-phase').filter({ hasText: 'Connected' }).waitFor({ timeout: 15_000 }),
    ]);

    const directBadgeA = await pageA.getByTestId('direct-badge').textContent();
    const directBadgeB = await pageB.getByTestId('direct-badge').textContent();
    assert.ok(directBadgeA && directBadgeA.includes('Direct'), `Unexpected badge A: ${directBadgeA}`);
    assert.ok(directBadgeB && directBadgeB.includes('Direct'), `Unexpected badge B: ${directBadgeB}`);
    assert.ok(!directBadgeA.toLowerCase().includes('relay'));
    console.log(`[E2E] Direct WebRTC established: A="${directBadgeA}", B="${directBadgeB}"`);

    // -----------------------------------------------------------------------
    // 3. Device B accepts the 2 pre-selected files and verifies SHA-256 + downloads
    // -----------------------------------------------------------------------
    await pageB.getByTestId('incoming-offer-card').waitFor({ state: 'visible', timeout: 10_000 });
    const downloadsB = [];
    const onDownloadB = (d) => downloadsB.push(d);
    pageB.on('download', onDownloadB);

    await pageB.getByRole('button', { name: 'Accept All' }).click();

    try {
      await Promise.all([
        pageB.getByTestId(`transfer-row-hello.txt`).filter({ hasText: 'SHA-256 verified' }).waitFor({ timeout: 10_000 }),
        pageB.getByTestId(`transfer-row-photo.bin`).filter({ hasText: 'SHA-256 verified' }).waitFor({ timeout: 10_000 }),
      ]);
    } catch (err) {
      console.log('[E2E Debug A hello]', await pageA.getByTestId('transfer-row-hello.txt').textContent().catch(() => 'missing'));
      console.log('[E2E Debug A photo]', await pageA.getByTestId('transfer-row-photo.bin').textContent().catch(() => 'missing'));
      console.log('[E2E Debug B hello]', await pageB.getByTestId('transfer-row-hello.txt').textContent().catch(() => 'missing'));
      console.log('[E2E Debug B photo]', await pageB.getByTestId('transfer-row-photo.bin').textContent().catch(() => 'missing'));
      throw err;
    }

    // Wait for browser download events
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(downloadsB.length, 2, `Expected 2 downloads on B, got ${downloadsB.length}`);
    for (const dl of downloadsB) {
      const savedPath = await dl.path();
      assert.ok(savedPath, 'Download path missing');
      const actualHash = await sha256File(savedPath);
      const expected = dl.suggestedFilename() === 'hello.txt' ? fSmall.sha256 : fMedium.sha256;
      assert.equal(actualHash, expected, `Checksum mismatch for ${dl.suggestedFilename()}`);
    }
    pageB.off('download', onDownloadB);
    console.log('[E2E] Multi-file A -> B transfer & SHA-256 downloads verified');

    // -----------------------------------------------------------------------
    // 4. Two-way transfer: Device B sends reply.bin to Device A
    // -----------------------------------------------------------------------
    const dlPromiseA = pageA.waitForEvent('download', { timeout: 20_000 });
    await pageB.getByTestId('session-file-input').setInputFiles(fReply.filePath);
    await pageA.getByTestId('incoming-offer-card').waitFor({ state: 'visible', timeout: 10_000 });
    await pageA.getByRole('button', { name: 'Accept All' }).click();

    await pageA.getByTestId('transfer-row-reply.bin').filter({ hasText: 'SHA-256 verified' }).waitFor({ timeout: 20_000 });
    const dlA = await dlPromiseA;
    const dlAPath = await dlA.path();
    assert.equal(await sha256File(dlAPath), fReply.sha256);
    console.log('[E2E] Two-way B -> A transfer & SHA-256 verified');

    // -----------------------------------------------------------------------
    // 5. Reject incoming file
    // -----------------------------------------------------------------------
    await pageA.getByTestId('session-file-input').setInputFiles(fReject.filePath);
    await pageB.getByTestId('incoming-offer-card').waitFor({ state: 'visible', timeout: 10_000 });
    await pageB.getByRole('button', { name: 'Reject All' }).click();
    await pageA.getByTestId('transfer-row-reject-me.bin').filter({ hasText: 'rejected' }).waitFor({ timeout: 10_000 });
    console.log('[E2E] File rejection verified');

    // -----------------------------------------------------------------------
    // 6. Drop Signalling WebSocket and verify transfer continues over P2P!
    // -----------------------------------------------------------------------
    await pageA.getByRole('button', { name: 'Drop Signalling' }).click();
    await pageA.getByText('Signalling: disconnected (P2P active)').waitFor({ timeout: 5_000 });

    const dlOfflineP = pageB.waitForEvent('download', { timeout: 20_000 });
    await pageA.getByTestId('session-file-input').setInputFiles(fOffline.filePath);
    await pageB.getByTestId('incoming-offer-card').waitFor({ state: 'visible', timeout: 10_000 });
    await pageB.getByRole('button', { name: 'Accept All' }).click();
    await pageB.getByTestId('transfer-row-offline-signalling.bin').filter({ hasText: 'SHA-256 verified' }).waitFor({ timeout: 20_000 });
    const dlOffline = await dlOfflineP;
    assert.equal(await sha256File(await dlOffline.path()), fOffline.sha256);
    console.log('[E2E] Transfer after signalling disconnect verified');

    // -----------------------------------------------------------------------
    // 7. Large-file test: 100 MB progressive streaming + OPFS + SHA-256
    // -----------------------------------------------------------------------
    const t0 = Date.now();
    const dlLargeP = pageB.waitForEvent('download', { timeout: 120_000 });
    await pageA.getByTestId('session-file-input').setInputFiles(fLarge.filePath);
    await pageB.getByTestId('incoming-offer-card').waitFor({ state: 'visible', timeout: 10_000 });
    await pageB.getByRole('button', { name: 'Accept All' }).click();
    await pageB
      .getByTestId('transfer-row-large-100mb.bin')
      .filter({ hasText: 'SHA-256 verified' })
      .waitFor({ timeout: 120_000 });
    const dlLarge = await dlLargeP;
    const largePath = await dlLarge.path();
    assert.equal(fs.statSync(largePath).size, fLarge.size);
    assert.equal(await sha256File(largePath), fLarge.sha256);
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);
    console.log(`[E2E] 100 MiB large-file transfer + SHA-256 verified in ${elapsedSec}s`);

    // -----------------------------------------------------------------------
    // 8. End session & verify manual-code join flow
    // -----------------------------------------------------------------------
    await pageA.getByTestId('end-session-btn').click();
    await pageB.getByTestId('end-session-btn').click();
    await pageA.getByTestId('home-send-btn').waitFor({ state: 'visible' });

    // Manual code join test
    await pageA.getByTestId('home-send-btn').click();
    await pageA.getByTestId('create-session-btn').click();
    await pageA.getByTestId('manual-code').waitFor({ state: 'visible' });
    const code2 = (await pageA.getByTestId('manual-code').textContent())?.trim() ?? '';

    await pageB.getByTestId('home-receive-btn').click();
    await pageB.getByTestId('manual-code-input').fill(code2);
    await pageB.getByTestId('lookup-session-btn').click();
    await pageB.getByTestId('join-session-btn').waitFor({ state: 'visible' });
    await pageB.getByTestId('join-session-btn').click();

    await Promise.all([
      pageA.getByTestId('connection-phase').filter({ hasText: 'Connected' }).waitFor({ timeout: 15_000 }),
      pageB.getByTestId('connection-phase').filter({ hasText: 'Connected' }).waitFor({ timeout: 15_000 }),
    ]);
    console.log('[E2E] Manual code pairing & reconnection verified');

    assert.equal(errors.length, 0, `Unexpected page errors: ${errors.join('; ')}`);
    console.log('[E2E] ALL REAL-BROWSER WEBRTC TESTS PASSED!');
  } finally {
    await browser.close();
    await server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});
