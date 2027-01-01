// Files in and out of a session's sandbox (openshell backend). The hub cannot see a sandbox's filesystem, so the runner moves the bytes.
//   out (session -> user): `[[file:<path>]]` names a path inside the sandbox. The runner checks it lexically (outPath) and emits
//     assistant.file; the hub then asks GET /v1/sessions/<key>/file?path=..., which runs the FETCH script inside the sandbox and streams the
//     bytes back. The script resolves symlinks and refuses anything that does not resolve to a regular file under /sandbox/out or /tmp.
//     The hub applies its own type, secret-name and size rules (a big file goes to the drop there); the runner sets no size limit.
//   in (user -> session): PUT /v1/sessions/<key>/upload?name=... streams the body into a runner-side staging folder (the sandbox may not
//     exist yet: it is created by the first message). The SandboxProc pushes staged files to /sandbox/in before it sends the next message.
//     No type or size rule: only the name is made safe.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { OpenShellConfig } from './config.ts';
import { RunnerError } from './paths.ts';
import { FETCH, cliEnv, cliReason, execArgs, sandboxName, sh } from './sandbox.ts';

export const SANDBOX_OUT = '/sandbox/out';
export const SANDBOX_IN = '/sandbox/in';
/** Folders a session may hand files out of. */
export const OUT_ROOTS = [SANDBOX_OUT, '/tmp'];
/** The hub's attachable types (discord-agent-hub src/util/files.ts EXT): a refusal here saves a round trip. */
export const EXT = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.txt',
  '.md',
  '.log',
  '.csv',
  '.json',
  '.pdf',
  '.zip',
  '.mp4',
]);
const FETCH_MS = 10 * 60 * 1000;
const PUSH_MS = 10 * 60 * 1000;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Lexical check of a `[[file:]]` path of a sandbox session; the existence and symlink checks run inside the sandbox. */
export function outPath(p: unknown): string {
  if (typeof p !== 'string' || !p || p.length > 1024 || p.includes('\0') || !p.startsWith('/'))
    throw new Error('path must be absolute');
  const n = path.posix.normalize(p);
  if (!OUT_ROOTS.some((r) => n.startsWith(r + '/')))
    throw new Error(`outside the allowed folders (${OUT_ROOTS.join(', ')})`);
  const ext = path.posix.extname(n).toLowerCase();
  if (!EXT.has(ext)) throw new Error(`type ${ext || '(none)'} not allowed`);
  return n;
}

/** An attachment path of a sandbox session: a file this module staged under /sandbox/in. */
export function inPath(p: unknown): string {
  if (typeof p !== 'string' || !p.startsWith(SANDBOX_IN + '/') || !NAME_RE.test(p.slice(SANDBOX_IN.length + 1)))
    throw new Error('attachment path not allowed');
  return p;
}

/** A file name from a client made safe: base name only, no leading dot, [A-Za-z0-9._-], at most 100 chars. */
export function safeName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const s = base
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 100);
  return s || 'file';
}

export const SANDBOX_FILE_HINT =
  `File sharing: to send the user a file or screenshot, write it under ${SANDBOX_OUT}/ (or /tmp) and put a line \`[[file:<absolute path>]]\` in your final reply (one line per file, at most 10). ` +
  `Allowed types: ${[...EXT].map((e) => e.slice(1)).join(' ')}. The line is removed from the message and the file is delivered to the user. ` +
  `Files the user sends you are in ${SANDBOX_IN}/ (the message lists them).`;

export const stageDir = (stateDir: string, sessionId: string): string => path.join(stateDir, 'in', sessionId);

const FETCH_REFUSED: Record<number, [number, string]> = {
  3: [404, 'file not found in the sandbox'],
  4: [400, `outside the allowed folders (${OUT_ROOTS.join(', ')})`],
  5: [400, 'not a regular file'],
  7: [400, 'empty file'],
};

/** Streams the decoded bytes of a sandbox file to `res`; rejects with a RunnerError before the first byte when the file is refused. */
export function fetchFile(
  c: OpenShellConfig,
  sessionId: string,
  p: string,
  res: http.ServerResponse,
  log?: (msg: string, fields: Record<string, unknown>) => void,
): Promise<void> {
  let safe: string;
  try {
    safe = outPath(p);
  } catch (e) {
    throw new RunnerError(400, (e as Error).message);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      c.command,
      [...c.argsPrefix, ...execArgs(sandboxName(sessionId), [], sh(FETCH, safe, ...OUT_ROOTS))],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: cliEnv(c),
      },
    );
    const timer = setTimeout(() => child.kill(), FETCH_MS);
    let err = '';
    child.stderr.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-2000)));
    // never the file's contents or its path: the exit code and the CLI's own stderr tail
    const fail = (why: string, code: number | null) => log?.(why, { exit: code, stderr: cliReason(err) });
    let started = false;
    let rem = '';
    const out = (b: Buffer) => {
      if (!started) {
        started = true;
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
      }
      if (!res.write(b)) {
        child.stdout.pause();
        res.once('drain', () => child.stdout.resume());
      }
    };
    child.stdout.setEncoding('ascii').on('data', (d: string) => {
      const t = (rem + d).replace(/\s/g, '');
      const n = t.length - (t.length % 4);
      rem = t.slice(n);
      if (n) out(Buffer.from(t.slice(0, n), 'base64'));
    });
    res.on('close', () => child.kill());
    child.on('error', (e) => {
      clearTimeout(timer);
      fail('sandbox file fetch could not start: ' + e.message, null);
      reject(new RunnerError(502, 'the sandbox could not be read'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && started && !rem) {
        res.end();
        return resolve();
      }
      if (started) {
        fail('sandbox file fetch ended abnormally after bytes were sent', code);
        res.destroy(); // truncated: the client sees an aborted response, never a short file that looks complete
        return resolve();
      }
      const r = FETCH_REFUSED[code ?? -1];
      if (!r) fail('sandbox file fetch failed with an unknown exit', code);
      reject(r ? new RunnerError(r[0], r[1]) : new RunnerError(502, 'the sandbox could not be read'));
    });
  });
}

/** Stream a request body into the session's staging folder; returns the sandbox path the model will read it from. */
export async function stageUpload(
  stateDir: string,
  sessionId: string,
  rawName: string,
  body: NodeJS.ReadableStream,
): Promise<string> {
  const dir = stageDir(stateDir, sessionId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `${randomUUID().slice(0, 8)}-${safeName(rawName)}`;
  const part = path.join(dir, `.part-${randomUUID()}`);
  try {
    await pipeline(body, fs.createWriteStream(part, { mode: 0o600 }));
    fs.renameSync(part, path.join(dir, name)); // a name without a leading dot: now visible to the push
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw e;
  }
  return `${SANDBOX_IN}/${name}`;
}

/**
 * Push every staged file of the session into the sandbox and delete it locally. A push has its own failure policy: a file that still
 * fails after `tries` attempts is logged and dropped from the stage folder (it would fail every later send too) and its name is returned,
 * so the caller can tell the model it is unavailable. Never throws.
 */
export async function pushStaged(
  c: OpenShellConfig,
  sessionId: string,
  dir: string,
  log?: (msg: string, fields: Record<string, unknown>) => void,
  retryMs = 1000,
  tries = 3,
): Promise<string[]> {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => NAME_RE.test(n));
  } catch {
    return []; // nothing was staged
  }
  const unavailable: string[] = [];
  for (const n of names) {
    const f = path.join(dir, n);
    let r: { code: number | null; err: string } = { code: -1, err: '' };
    for (let i = 0; i < tries && r.code !== 0; i++) {
      if (i) await new Promise((x) => setTimeout(x, retryMs));
      r = await pushOne(c, sessionId, n, f);
    }
    if (r.code !== 0) {
      log?.('a staged file could not be pushed into the sandbox and is dropped', {
        file: n,
        exit: r.code,
        stderr: cliReason(r.err),
      });
      unavailable.push(n);
    }
    fs.rmSync(f, { force: true });
  }
  return unavailable;
}

function pushOne(
  c: OpenShellConfig,
  sessionId: string,
  n: string,
  f: string,
): Promise<{ code: number | null; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      c.command,
      [
        ...c.argsPrefix,
        ...execArgs(
          sandboxName(sessionId),
          [],
          ['sh', '-c', 'mkdir -p /sandbox/in && cat > "$1"', 'sh', `${SANDBOX_IN}/${n}`],
        ),
      ],
      { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, env: cliEnv(c) },
    );
    const timer = setTimeout(() => child.kill(), PUSH_MS);
    let err = '';
    child.stderr.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-2000)));
    child.on('error', (e) => resolve({ code: -1, err: e.message }));
    child.on('close', (x) => {
      clearTimeout(timer);
      resolve({ code: x, err });
    });
    child.stdin.on('error', () => {});
    fs.createReadStream(f)
      .on('error', () => child.kill())
      .pipe(child.stdin);
  });
}

/** Copy a file of the runner's own filesystem (an attachment in the form older hubs send) into the staging folder; returns its sandbox path. */
export function stageLocal(stateDir: string, sessionId: string, file: string): string {
  const dir = stageDir(stateDir, sessionId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = randomUUID().slice(0, 8) + '-' + safeName(file);
  fs.copyFileSync(file, path.join(dir, name));
  return SANDBOX_IN + '/' + name;
}
