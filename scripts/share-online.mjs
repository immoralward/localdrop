import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const staticDir = path.join(rootDir, 'client', 'dist');
const serverEntry = path.join(rootDir, 'server', 'dist', 'index.js');

if (!fs.existsSync(staticDir) || !fs.existsSync(serverEntry)) {
  console.error('Missing build artifacts. Run "npm run build" first.');
  process.exit(1);
}

const cloudflaredCandidates = [
  'cloudflared',
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'cloudflared', 'cloudflared.exe'),
];
const cloudflaredBin =
  cloudflaredCandidates.find((p) => p === 'cloudflared' || fs.existsSync(p)) ?? 'cloudflared';

const port = process.env.PORT || '8787';

const server = spawn(process.execPath, [serverEntry], {
  cwd: rootDir,
  env: {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: port,
    STATIC_DIR: staticDir,
    ALLOWED_ORIGINS: '*',
  },
  stdio: 'inherit',
});

const tunnel = spawn(cloudflaredBin, ['tunnel', '--url', `http://127.0.0.1:${port}`], {
  cwd: rootDir,
  stdio: 'inherit',
});

const shutdown = () => {
  tunnel.kill('SIGINT');
  server.kill('SIGINT');
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
