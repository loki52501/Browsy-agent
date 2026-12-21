import { existsSync } from 'node:fs';
import { startService } from './service.ts';

if (existsSync('.env')) process.loadEnvFile('.env');

try {
  const service = await startService(process.env);
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    console.log('Stopping. Running tasks are being stopped first.');
    void service.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
