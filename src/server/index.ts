import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { buildApp } from './app.js';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidateStatic = path.resolve(here, '../web');
  config.staticDir = candidateStatic;
  const { app } = await buildApp(config, { startScheduler: true, staticDir: candidateStatic });
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    try {
      await app.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
  try {
    await app.listen({ host: config.host, port: config.port });
    app.log.info({ host: config.host, port: config.port, env: config.env }, 'TempoDNS is ready');
  } catch (error) {
    app.log.error({ err: error instanceof Error ? error.name : 'unknown' }, 'failed to start server');
    await app.close();
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : '启动失败');
  process.exit(1);
});
