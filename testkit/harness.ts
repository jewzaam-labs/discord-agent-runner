// Test harness: a real runner on a loopback port, with temp config/state folders and the fake Claude from this folder.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { restrictToOwner } from '../src/platform.ts';
import { startRunner, type Runner } from '../src/runner.ts';
import type { RunnerEvent } from '../src/store.ts';

export const FAKE = fileURLToPath(new URL('./fake-claude.ts', import.meta.url));

export interface Harness {
  tmp: string;
  root: string;
  configDir: string;
  stateDir: string;
  fakeState: string;
  claudeHome: string;
  runner: Runner;
  api(method: string, url: string, body?: unknown, token?: string | null): Promise<{ status: number; json: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Open /v1/events (optionally since=): resolves once the stream is subscribed, with a handle: events collects the SSE data, waitFor(pred) resolves the first match. */
  sse(since?: number): Promise<Sse>;
  restart(between?: () => void): Promise<void>;
  /** Kill all sessions, stop the runner and delete the temp folders. */
  cleanup(): Promise<void>;
}

export interface Sse {
  events: RunnerEvent[];
  /** Socket errors of the stream (a client that failed to connect or was dropped). */
  errors: Error[];
  waitFor(pred: (e: RunnerEvent) => boolean, ms?: number): Promise<RunnerEvent>;
  close(): void;
}

/** Run `fn` with environment variables set (undefined deletes); the previous values come back even if `fn` throws. */
export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (v: Record<string, string | undefined>) => {
    for (const [k, x] of Object.entries(v))
      if (x === undefined) delete process.env[k];
      else process.env[k] = x;
  };
  apply(vars);
  try {
    return await fn();
  } finally {
    apply(prev);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(fn: () => boolean | Promise<boolean>, ms = 15000): Promise<void> {
  const t0 = Date.now();
  while (!(await fn())) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for condition');
    await sleep(25);
  }
}

export async function startHarness(config: Record<string, unknown> = {}, dirs?: Partial<Harness>): Promise<Harness> {
  const tmp = dirs?.tmp ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dar-test-'));
  const root = dirs?.root ?? path.join(tmp, 'root');
  const configDir = path.join(tmp, 'cfg');
  const stateDir = path.join(tmp, 'state');
  const fakeState = path.join(tmp, 'fake');
  const claudeHome = path.join(tmp, 'claude');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  await restrictToOwner(configDir);
  const cfgFile = path.join(configDir, 'config.json');
  if (!fs.existsSync(cfgFile)) {
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        port: 0,
        allowedRoots: [root],
        quarantine: [path.join(tmp, 'quarantine')],
        claudeCommand: process.execPath,
        claudeArgsPrefix: [FAKE],
        idleMinutes: 30,
        ...config,
      }),
    );
  }
  const prevFakeState = process.env.FAKE_STATE_DIR; // restored by cleanup (a harness started inside a test must not leak its own)
  process.env.FAKE_STATE_DIR = fakeState;
  const h = {
    tmp,
    root,
    configDir,
    stateDir,
    fakeState,
    claudeHome,
    runner: undefined as unknown as Runner,
  } as Harness;
  const boot = async () => {
    h.runner = await startRunner({ configDir, stateDir, claudeHome, quiet: true });
  };
  await boot();
  h.api = (method, url, body, token) =>
    new Promise((resolve, reject) => {
      const tk = token === undefined ? h.runner.token : token;
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port: h.runner.port,
          method,
          path: url,
          headers: {
            ...(tk ? { authorization: `Bearer ${tk}` } : {}),
            ...(data ? { 'content-type': 'application/json' } : {}),
          },
        },
        (res) => {
          let s = '';
          res.setEncoding('utf8');
          res.on('data', (d: string) => (s += d));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, json: s ? JSON.parse(s) : undefined }));
        },
      );
      req.on('error', reject);
      req.end(data);
    });
  h.sse = (since) =>
    new Promise<Sse>((resolve, reject) => {
      const events: RunnerEvent[] = [];
      const errors: Error[] = [];
      const req = http.get(
        {
          host: '127.0.0.1',
          port: h.runner.port,
          path: `/v1/events${since === undefined ? '' : `?since=${since}`}`,
          headers: { authorization: `Bearer ${h.runner.token}` },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error(`events stream refused: ${res.statusCode}`));
          }
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (d: string) => {
            buf += d;
            let i: number;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const line = block.split('\n').find((l) => l.startsWith('data: '));
              if (line) events.push(JSON.parse(line.slice(6)));
            }
          });
          // The server subscribes in the same tick as it writes the headers, so the stream is live from here on.
          resolve({
            events,
            errors,
            async waitFor(pred, ms = 15000) {
              let found: RunnerEvent | undefined;
              try {
                await waitUntil(() => !!(found = events.find(pred)), ms);
              } catch {
                const seen = events.map((e) => `${e.key}:${e.type}`).join(', ');
                const errs = errors.map((e) => e.message).join('; ');
                throw new Error(
                  `timed out waiting for an event; seen: [${seen}]${errs ? `; stream errors: ${errs}` : ''}`,
                );
              }
              return found!;
            },
            close: () => req.destroy(),
          });
        },
      );
      // Before the headers: the caller hears about it. After: recorded, and named in waitFor's timeout message.
      let live = false;
      req.on('response', () => (live = true));
      req.on('error', (e) => (live ? errors.push(e) : reject(e)));
    });
  h.restart = async (between) => {
    await h.runner.shutdown();
    between?.();
    await boot();
  };
  h.cleanup = async () => {
    h.runner.manager.killAll();
    await h.runner.shutdown();
    if (prevFakeState === undefined) delete process.env.FAKE_STATE_DIR;
    else process.env.FAKE_STATE_DIR = prevFakeState;
    await sleep(300); // hosts exit shortly after claude does
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
        return;
      } catch {
        await sleep(200);
      }
    }
  };
  return h;
}

/** Create a session and return its key. */
export async function newSession(h: Harness, key: string, extra: Record<string, unknown> = {}) {
  const r = await h.api('PUT', `/v1/sessions/${key}`, { model: 'sonnet', cwd: h.root, ...extra });
  return r;
}
