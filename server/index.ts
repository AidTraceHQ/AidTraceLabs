import './environment.js';
import { app } from './app.js';
import { pool } from './db.js';
import { assertRequiredMigrationsApplied } from './startup.js';

const port = Number(process.env.PORT || 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}

// Fail before opening the listener so an unmigrated database never serves requests.
try {
  await assertRequiredMigrationsApplied(pool);
} catch (error) {
  console.error(
    `Startup aborted: ${error instanceof Error ? error.message : 'could not verify migrations.'}`,
  );
  await pool.end().catch(() => {});
  process.exit(1);
}

const server = app.listen(port, () => {
  console.log(`AidTrace API listening on port ${port}.`);
});

async function shutdown(signal: string) {
  console.log(`Received ${signal}; shutting down.`);
  server.close(async (error) => {
    try {
      await pool.end();
    } catch (poolError) {
      console.error('Failed to close database pool:', poolError);
      process.exitCode = 1;
    }
    if (error) {
      console.error('Failed to close HTTP server:', error);
      process.exitCode = 1;
    }
  });
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
