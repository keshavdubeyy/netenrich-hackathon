import { createApp } from './app';
import { loadConfig } from './config';
import { createPool } from './db/pool';

const config = loadConfig();
const pool = createPool(config.databaseUrl, config.pgPoolMax);
const app = createApp({ pool });

const server = app.listen(config.port, () => {
  console.log(JSON.stringify({ level: 'info', msg: 'signalops api listening', port: config.port }));
});

// Graceful shutdown: stop accepting connections, let in-flight requests finish, close the pool.
let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(JSON.stringify({ level: 'info', msg: 'shutting down', signal }));
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
