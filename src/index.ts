import { createApp } from './app';
import { loadConfig } from './config';
import { createPool } from './db/pool';
import { createSimulator } from './sim/live';

const config = loadConfig();
const pool = createPool(config.databaseUrl, config.pgPoolMax);
const simulator = process.env.ENABLE_SIMULATOR === '1' ? createSimulator(pool) : undefined;
const app = createApp({ pool, apiKeyPepper: config.apiKeyPepper, adminToken: config.adminToken, simulator });
// Localhost only by default; set HOST=0.0.0.0 deliberately to expose it.
const host = process.env.HOST ?? '127.0.0.1';

const server = app.listen(config.port, host, () => {
  console.log(JSON.stringify({ level: 'info', msg: 'signalops api listening', host, port: config.port, simulator: Boolean(simulator) }));
});

// Graceful shutdown: stop accepting connections, let in-flight requests finish, close the pool.
let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  simulator?.stopAll();
  console.log(JSON.stringify({ level: 'info', msg: 'shutting down', signal }));
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
