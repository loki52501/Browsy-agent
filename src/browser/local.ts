import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserProvider } from '../contracts.ts';
import { cdpSession } from './session.ts';

const READY_TIMEOUT_MS = 20_000;
export const PROFILE_PREFIX = 'browsy-chrome-';

function candidates(): string[] {
  const env = process.env;
  if (process.platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter((root): root is string => Boolean(root));
    return ['Google/Chrome/Application/chrome.exe', 'Chromium/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe'].flatMap((tail) =>
      roots.map((root) => join(root, tail)),
    );
  }
  if (process.platform === 'darwin') {
    const apps = ['Google Chrome.app/Contents/MacOS/Google Chrome', 'Chromium.app/Contents/MacOS/Chromium', 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'];
    return [...apps.map((app) => `/Applications/${app}`), ...apps.map((app) => join(env.HOME ?? '', 'Applications', app))];
  }
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'].flatMap((name) => [
    `/usr/bin/${name}`,
    `/snap/bin/${name}`,
  ]).concat('/opt/google/chrome/chrome');
}

function chromePath(explicit?: string): string {
  const chosen = explicit ?? process.env.BROWSY_CHROME;
  if (chosen) {
    if (!existsSync(chosen)) throw new Error(`Chrome was not found at ${chosen} (from BROWSY_CHROME or the executable option).`);
    return chosen;
  }
  const found = candidates().find((path) => existsSync(path));
  if (!found) throw new Error('Could not find Chrome. Install Google Chrome, or set BROWSY_CHROME to its path.');
  return found;
}

/** The Chrome that localChrome would launch, or undefined when there is none. */
export function findChrome(): string | undefined {
  try {
    return chromePath();
  } catch {
    return undefined;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Chrome processes still alive when Node exits are killed, so a crash leaves no browser behind.
const live = new Set<ChildProcess>();
let exitHooked = false;
const killOnExit = (child: ChildProcess): void => {
  live.add(child);
  if (exitHooked) return;
  exitHooked = true;
  process.once('exit', () => {
    for (const running of live) running.kill();
  });
};

/** Launch Chrome with a fresh temporary profile. `close` kills it and deletes the profile. */
export async function launchChrome(
  opts: { executable?: string; headless?: boolean; tempDir?: string; signal?: AbortSignal } = {},
): Promise<{ cdpUrl: string; close(): Promise<void> }> {
  const executable = chromePath(opts.executable);
  const profile = mkdtempSync(join(opts.tempDir ?? tmpdir(), PROFILE_PREFIX));
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--window-size=1280,900',
    ...(opts.headless === false ? [] : ['--headless']),
    'about:blank',
  ];
  const child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  killOnExit(child);
  let stderr = '';
  let spawnError: Error | undefined;
  let exited = false;
  const exit = new Promise<void>((resolve) => {
    const done = (): void => {
      exited = true;
      live.delete(child);
      resolve();
    };
    child.once('exit', done);
    child.once('error', (error) => {
      spawnError = error;
      done();
    });
  });
  child.stderr?.on('data', (chunk) => (stderr = (stderr + String(chunk)).slice(-4000)));

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      if (!exited) {
        // On Windows only taskkill /T reaches Chrome's child processes.
        if (process.platform === 'win32' && child.pid) {
          await new Promise((resolve) => execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], resolve));
        } else {
          child.kill('SIGTERM');
        }
        await Promise.race([exit, sleep(5000)]);
        if (!exited) child.kill('SIGKILL');
        await Promise.race([exit, sleep(2000)]);
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
    })());

  try {
    const started = Date.now();
    for (;;) {
      opts.signal?.throwIfAborted();
      if (spawnError) throw new Error(`Could not start Chrome at ${executable}: ${spawnError.message}`);
      if (exited) throw new Error(`Chrome exited before it was ready: ${stderr.trim().slice(-500)}`);
      const fromStderr = /DevTools listening on (ws:\/\/\S+)/.exec(stderr)?.[1];
      if (fromStderr) return { cdpUrl: fromStderr, close };
      const portFile = join(profile, 'DevToolsActivePort');
      if (existsSync(portFile)) {
        const [port, path] = readFileSync(portFile, 'utf8').split('\n').map((line) => line.trim());
        if (port && path) return { cdpUrl: `ws://127.0.0.1:${port}${path}`, close };
      }
      if (Date.now() - started > READY_TIMEOUT_MS) throw new Error(`Chrome did not open its DevTools port within ${READY_TIMEOUT_MS / 1000} s.`);
      await sleep(100);
    }
  } catch (error) {
    await close();
    throw error;
  }
}

/** The Chrome installed on this machine, one fresh profile per task. Headless unless told otherwise. */
export function localChrome(opts: { executable?: string; headless?: boolean; tempDir?: string; pointer?: boolean } = {}): BrowserProvider {
  return {
    name: 'local-chrome',
    async open(signal?: AbortSignal, session?: { label?: string }) {
      const chrome = await launchChrome({ ...opts, signal });
      return cdpSession({ cdpUrl: chrome.cdpUrl, onClose: chrome.close, ...(opts.pointer ? { pointer: { label: session?.label ?? 'Browsy', color: '#7F77DD' } } : {}) });
    },
  };
}
