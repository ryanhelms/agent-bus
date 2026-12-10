#!/usr/bin/env node
import { loadConfig } from './config.js';
import { HybridBusSource } from './bus-source.js';
import { BusBridgeFacade } from './facade.js';
import { createUiHttpServer } from './http.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const source = new HybridBusSource(config);
  const facade = new BusBridgeFacade(config, source);
  const server = createUiHttpServer(config, facade);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      console.log(`Agent Bus Web UI listening on http://${config.host}:${config.port} (mode=${config.mode})`);
      resolve();
    });
  });

  await facade.start();

  const shutdown = async (): Promise<void> => {
    await facade.stop();
    server.close(() => process.exit(0));
  };

  process.once('SIGTERM', () => {
    void shutdown();
  });
  process.once('SIGINT', () => {
    void shutdown();
  });
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
