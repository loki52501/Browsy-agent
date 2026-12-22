import { existsSync } from 'node:fs';
import { redactConsole } from './redact.ts';
import { startService } from './service.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
// Everything the service prints goes to the journal: no key, token or Notte link may reach it.
redactConsole(process.env);
process.on('uncaughtException', (error) => {
  console.error('Uncaught:', error);
  process.exit(1);
});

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
