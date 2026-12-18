import { loadConfig } from './config.js';
import { createSignallingServer } from './server.js';

const config = loadConfig();
const server = createSignallingServer(config);

server
  .start()
  .then(({ port, protocol }) => {
    const wsProto = protocol === 'https' ? 'wss' : 'ws';
    console.log(
      `[LocalDrop Signalling] Listening on ${protocol}://${config.host}:${port} (${wsProto}://${config.host}:${port}/ws)`,
    );
  })
  .catch((err) => {
    console.error('[LocalDrop Signalling] Failed to start:', err);
    process.exit(1);
  });

const shutdown = async () => {
  await server.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
