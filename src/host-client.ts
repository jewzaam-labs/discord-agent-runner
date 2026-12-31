// Runner side of the session host (host.ts): start a detached host, connect to a running one, verify its identity.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nonce, proof, sameProof } from './handshake.ts';
import { isWin, killTree, lookupProcess, rmQuiet } from './platform.ts';

export interface HostRecord {
  sessionId: string;
  pid: number;
  startTime: string | null;
  owner: string | null;
  pipe: string;
  /** Unique per host start; names its secret and cfg files. Absent in records from before it existed. */
  gen?: string;
  /** The claude pid from the host's hello (Linux: also its process group id), so a hard kill of a hung host can reach claude too. */
  claudePid?: number;
  /** openshell backend: bytes of the sandbox event log forwarded up to the last complete line (the reattach resumes there). Absent = exec-based record, not reattachable. */
  offset?: number;
  /** openshell backend: a user message was sent and no result seen yet. */
  busy?: boolean;
  /** openshell backend: the last background_tasks_changed line, for the hello of a reattach. */
  bg?: string | null;
}

export interface Hello {
  busy: boolean;
  pid: number;
  claudePid: number;
  bg: string | null;
}

/** What a Session needs from its Claude Code process. Events: hello(Hello), out(string), err(string), close(code), info(). */
export interface Proc extends EventEmitter {
  host: HostRecord;
  /** Resolves once the host's identity (start time, owner) is recorded in `host`. */
  ready?: Promise<void>;
  /** Why the connection or host failed (socket/spawn errors), for the close reason in the log. */
  reason?: string;
  write(s: string): void;
  kill(): void;
  detach(): void;
  /** Resolves once everything written so far has reached the process (the runner waits for it before it exits). */
  drain?(): Promise<void>;
}

/** A session of the openshell backend has no host process: its record names a sandbox, so a pid lookup or kill must skip it. */
export const SANDBOX_PIPE = 'openshell:';
export const isSandboxHost = (h: HostRecord): boolean => (h.pipe ?? '').startsWith(SANDBOX_PIPE);

const HOST_SCRIPT = fileURLToPath(new URL('./host.ts', import.meta.url));
export const hostsDir = (state: string) => path.join(state, 'hosts');
export const hostLogPath = (state: string, sessionId: string) => path.join(hostsDir(state), `${sessionId}.log`);
export type HostLog = (msg: string, fields: Record<string, unknown>) => void;
export const secretPath = (state: string, sessionId: string, gen?: string) =>
  path.join(hostsDir(state), gen ? `${sessionId}.${gen}.secret` : `${sessionId}.secret`);
/** Seam for tests: the identity lookup killHostByPid uses. */
export const probes = {
  lookup: lookupProcess,
  /** Linux signal sender (negative pid = process group) and platform flag; seams so the Linux sequence is testable anywhere. */
  signal: (pid: number, sig: NodeJS.Signals): void => void process.kill(pid, sig),
  win: isWin,
  /** Linux: how long the host gets after SIGTERM before its group is SIGKILLed. */
  graceMs: 1000,
  /** Linux: parent pid of a process (null when unknown), to confirm claude is still the child of the host being killed. */
  ppid: (pid: number): number | null => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) || null;
    } catch {
      return null;
    }
  },
  /** Identity lookup attempts and the pause before the next one (startHost). */
  identityTries: 3,
  identityPauseMs: 250,
};
/** Secret files whose host is still being killed by pid: removeHostFiles must leave them until the host is gone. */
const killing = new Set<string>();

// Unique per host start (128 random bits): a restarted session must never reach the old host that is still dying.
// The name is not a secret on Windows (local users can enumerate pipes); the HMAC handshake protects the host and the
// admission rule limits starvation. Linux: the file name is 4 + 1 + 32 + 5 chars, but the state folder prefix counts too and a
// Unix socket path must stay under sun_path (108 bytes with the NUL): an overlong path is refused here with a clear message.
export const MAX_SOCKET_PATH = 100;
const endpoint = (state: string, sessionId: string) => {
  const rnd = nonce();
  if (probes.win) return `\\\\.\\pipe\\dar-${sessionId}-${rnd}`;
  const p = path.join(hostsDir(state), `${sessionId.slice(0, 4)}-${rnd}.sock`);
  if (Buffer.byteLength(p) > MAX_SOCKET_PATH)
    throw new Error(
      `host socket path is ${Buffer.byteLength(p)} bytes, over the ${MAX_SOCKET_PATH}-byte limit of a Unix socket path: use a shorter state folder`,
    );
  return p;
};

export class HostProc extends EventEmitter implements Proc {
  host: HostRecord;
  private sock: net.Socket | null = null;
  private conn: net.Socket | null = null; // the current attempt, authenticated or not
  private queue: string[] = [];
  private closed = false;
  private hello = false;
  ready?: Promise<void>;
  reason?: string;
  private log?: HostLog;
  private stateDir?: string;
  constructor(host: HostRecord, secret: string, retryMs: number, log?: HostLog, stateDir?: string) {
    super();
    this.host = host;
    this.stateDir = stateDir;
    this.log = log;
    const t0 = Date.now();
    const attempt = () => {
      if (this.closed) return;
      const s = net.connect(host.pipe);
      this.conn = s;
      s.setEncoding('utf8'); // streaming decoder
      let buf = '';
      let up = false;
      let mine = '';
      let theirs = '';
      let stage: 'nonce' | 'proof' | 'ok' = 'nonce'; // nothing but the handshake is trusted until 'ok'
      s.on('connect', () => (up = true));
      s.on('data', (d: string) => {
        if (this.closed) return;
        buf += d;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const l = buf.slice(0, i);
          buf = buf.slice(i + 1);
          let f: { n?: string; a?: string; h?: Hello; o?: string; e?: string; w?: string; x?: number; r?: number };
          try {
            f = JSON.parse(l);
          } catch {
            if (l.trim()) this.note('malformed frame from host'); // never the content: a squatter's frames are not ours to log
            continue;
          }
          if (typeof f !== 'object' || f === null) {
            this.note('malformed frame from host');
            continue;
          }
          if (stage === 'nonce') {
            if (typeof f.n !== 'string') {
              this.note('host sent no nonce');
              return void s.destroy();
            }
            theirs = f.n;
            mine = nonce();
            s.write(JSON.stringify({ a: proof(secret, 'runner', theirs, mine, host.pipe), n: mine }) + '\n');
            stage = 'proof';
          } else if (stage === 'proof') {
            if (!sameProof(f.a, proof(secret, 'host', theirs, mine, host.pipe))) {
              this.note('host failed authentication');
              return void s.destroy();
            }
            stage = 'ok';
            this.sock = s;
            for (const q of this.queue.splice(0)) s.write(q);
          } else if (f.h) {
            this.hello = true;
            if (Number.isSafeInteger(f.h.claudePid) && f.h.claudePid > 0 && f.h.claudePid !== host.claudePid) {
              host.claudePid = f.h.claudePid;
              this.emit('info'); // the record changed: the Session saves it
            }
            this.emit('hello', f.h);
          } else if (f.o != null) this.emit('out', f.o);
          else if (f.e != null) this.emit('err', f.e);
          else if (f.w != null) {
            // Host problems (kill failures, claude spawn errors) are logged here even if the Session no longer owns us.
            this.log?.(`host reported: ${f.w}`, { hostPid: host.pid });
            this.emit('err', f.w + '\n');
          } else if (f.x != null) this.finish(f.x);
          else if (f.r) s.write(JSON.stringify({ ak: 1 }) + '\n'); // replay complete: the host may drop its buffer
        }
        // Cap only what is left unparsed before the handshake completes (frames are about 100 bytes); replay after it is unbounded.
        if (stage !== 'ok' && buf.length > 1024) {
          this.note('oversized handshake frame');
          s.destroy();
        }
      });
      s.on('error', (e) => this.note(`socket: ${e.message}`));
      s.on('close', () => {
        if (this.sock === s) this.sock = null;
        if (this.closed) return;
        if (this.hello || Date.now() - t0 > retryMs) return this.finish(-1);
        setTimeout(attempt, up ? 200 : 100); // host still starting, or auth not yet accepted
      });
    };
    attempt();
  }
  private send(f: object) {
    const s = JSON.stringify(f) + '\n';
    if (this.sock?.writable) this.sock.write(s);
    else this.queue.push(s);
  }
  /** Remember a socket or spawn error (the last few) for the close reason. */
  note(msg: string) {
    this.reason = [...(this.reason ? this.reason.split('; ') : []), msg].slice(-3).join('; ');
  }
  finish(code: number) {
    if (this.closed) return;
    this.closed = true;
    this.sock?.destroy();
    this.emit('close', code);
  }
  write(s: string) {
    this.send({ i: s });
  }
  kill() {
    if (this.sock?.writable) return this.send({ k: 1 });
    // Not connected (never handshook, or already closed): the host would never hear a queued request, so kill it by pid.
    this.closed = true;
    this.conn?.destroy();
    killHostByPid(this.host, this.stateDir, this.log, this.ready).catch((e: unknown) =>
      this.log?.('host kill by pid failed', { hostPid: this.host.pid, detail: String((e as Error)?.message ?? e) }),
    );
  }
  /** Drop the connection; claude keeps running under its host. */
  detach() {
    this.closed = true;
    this.conn?.destroy(); // also a handshake in progress: it must not ack a replay nobody consumed
    this.sock?.destroy();
    this.removeAllListeners();
  }
}

/** Kill the host tree if the pid is still the host we recorded; the secret goes only once it is confirmed gone or the pid is not ours. */
export async function killHostByPid(
  host: HostRecord,
  stateDir?: string,
  log?: HostLog,
  ready?: Promise<void>,
): Promise<void> {
  if (isSandboxHost(host)) return; // its claude is killed through the CLI by SandboxProc; nothing to find by pid
  const secret = stateDir ? secretPath(stateDir, host.sessionId, host.gen) : null;
  if (secret) killing.add(secret); // stays set unless the host is confirmed gone
  await ready?.catch(() => {});
  const { pid, startTime, owner } = host;
  // 'unknown' (failed lookup, or no recorded identity for a live pid) is never treated as gone.
  const check = async (): Promise<'same' | 'gone' | 'unknown'> => {
    let i: Awaited<ReturnType<typeof probes.lookup>>;
    try {
      i = await probes.lookup(pid);
    } catch (e) {
      log?.('host identity lookup failed', { hostPid: pid, detail: String((e as Error)?.message ?? e) });
      return 'unknown';
    }
    if (!i) return 'gone';
    if (!startTime) return 'unknown';
    return i.startTime === startTime && i.owner === owner ? 'same' : 'gone';
  };
  let gone = false;
  const first = await check();
  if (first === 'gone') gone = true;
  else if (first === 'unknown') log?.('host identity unknown; not killing by pid, secret kept', { hostPid: pid });
  else {
    const fail = (m: string) => log?.(`kill of host pid ${pid} failed: ${m}`, { hostPid: pid });
    // Linux: SIGTERM lets the host kill claude's process group; SIGKILL of the host's group follows if it is still there after the grace.
    const signal = (target: number, sig: NodeJS.Signals) => {
      try {
        probes.signal(target, sig);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') fail((e as Error).message);
      }
    };
    if (probes.win) killTree(pid, fail);
    else signal(pid, 'SIGTERM');
    let hard = probes.win;
    for (let i = 0; i < 50 && !gone; i++) {
      await new Promise((r) => setTimeout(r, 100));
      gone = (await check()) === 'gone';
      if (!gone && !hard && (i + 1) * 100 >= probes.graceMs) {
        hard = true;
        // Linux: claude leads its own process group, which a SIGKILL of the host's group does not reach. While the host is
        // alive claude's parent is the host, which is what rules out a reused pid.
        const cg = host.claudePid && probes.ppid(host.claudePid) === pid ? host.claudePid : 0;
        signal(-pid, 'SIGKILL');
        if (cg) signal(-cg, 'SIGKILL');
      }
    }
    if (!gone) log?.('host still running after kill; secret kept', { hostPid: pid });
  }
  if (gone && secret) {
    killing.delete(secret);
    rmQuiet(secret, (m) => log?.(m, { hostPid: pid }));
  }
}

export interface StartOptions {
  stateDir: string;
  sessionId: string;
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  capBytes?: number;
  log?: HostLog;
}

/**
 * Start a detached host that runs claude, and connect to it.
 * Precondition: the hosts folder is owner-only (startRunner makes it so with ensureOwnerDir); the secret and the launch config
 * written here rely on it, on Windows through the folder's ACL.
 */
export function startHost(o: StartOptions): Proc {
  const dir = hostsDir(o.stateDir);
  const pipe = endpoint(o.stateDir, o.sessionId); // first: an unusable endpoint must leave no file behind
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const secret = randomBytes(32).toString('base64url');
  const gen = randomBytes(8).toString('hex');
  const secretFile = secretPath(o.stateDir, o.sessionId, gen);
  fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  const cfg = path.join(dir, `${o.sessionId}.${gen}.cfg.json`);
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      file: o.file,
      args: o.args,
      cwd: o.cwd,
      pipe,
      secretFile,
      capBytes: o.capBytes ?? 50 * 1024 * 1024,
    }),
    { mode: 0o600 },
  );
  // No host will ever read these if the spawn fails (now or asynchronously): do not leave the secret and the launch config behind.
  const dropLaunchFiles = () => {
    rmQuiet(secretFile, () => {});
    rmQuiet(cfg, () => {});
  };
  // The host's stdout/stderr (its fatal-exit lines, crashes) go to an owner-only per-session file.
  let child: ReturnType<typeof spawn>;
  try {
    const logFd = fs.openSync(hostLogPath(o.stateDir, o.sessionId), 'a', 0o600);
    try {
      child = spawn(process.execPath, [HOST_SCRIPT, cfg], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        env: o.env,
      });
    } finally {
      fs.closeSync(logFd);
    }
  } catch (e) {
    dropLaunchFiles();
    throw e;
  }
  child.unref();
  const host: HostRecord = { sessionId: o.sessionId, pid: child.pid ?? 0, startTime: null, owner: null, pipe, gen };
  const proc = new HostProc(host, secret, 10000, o.log, o.stateDir);
  child.on('error', (e) => {
    proc.note(`host spawn: ${e.message}`);
    dropLaunchFiles();
    proc.finish(-1);
  });
  proc.ready = recordIdentity(host, o.log).then(() => void proc.emit('info'));
  return proc;
}

/** Record the host's start time and owner. A failed lookup is retried (it can fail transiently under load) and logged with its cause. */
async function recordIdentity(host: HostRecord, log?: HostLog): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      const info = await probes.lookup(host.pid);
      if (info) Object.assign(host, info);
      else
        log?.('host identity lookup returned nothing; reattach after a runner restart will fail', {
          hostPid: host.pid,
        });
      return;
    } catch (e) {
      log?.('host identity lookup failed', {
        hostPid: host.pid,
        attempt: i,
        detail: String((e as Error)?.message ?? e),
      });
      if (i >= probes.identityTries) return;
      await new Promise((r) => setTimeout(r, probes.identityPauseMs * i));
    }
  }
}

/** Thrown by reattachHost when the process lookup itself keeps failing: the host may still be alive, so nothing is concluded. */
export class LookupFailed extends Error {}

/**
 * Reattach to a host that survived a runner restart. Returns null when the host is not the process we started or is not ours.
 * Throws LookupFailed when the identity lookup fails 3 times (the caller keeps the host record).
 */
export async function reattachHost(
  stateDir: string,
  host: HostRecord,
  me: string,
  log?: HostLog,
): Promise<Proc | null> {
  if (isSandboxHost(host)) return null; // reattachSandbox (sandbox.ts) handles these
  let info: Awaited<ReturnType<typeof probes.lookup>> = null;
  for (let i = 1; ; i++) {
    try {
      info = await probes.lookup(host.pid);
      break;
    } catch (e) {
      log?.('host identity lookup failed', {
        hostPid: host.pid,
        attempt: i,
        detail: String((e as Error)?.message ?? e),
      });
      if (i >= 3) throw new LookupFailed(String((e as Error)?.message ?? e));
    }
  }
  const refuse = (check: string): null => {
    log?.('reattach refused', { hostPid: host.pid, check });
    return null;
  };
  if (!host.startTime) return refuse('missing identity (no recorded start time)');
  if (!info) return refuse('host pid is gone');
  if (info.startTime !== host.startTime) return refuse('pid reused (start time differs)');
  if (info.owner !== me.toLowerCase()) return refuse('owner mismatch');
  let secret: string;
  try {
    secret = fs.readFileSync(secretPath(stateDir, host.sessionId, host.gen), 'utf8').trim();
  } catch {
    return refuse('secret file missing');
  }
  return new HostProc(host, secret, 3000, log, stateDir);
}

/** Remove the secrets of a session's hosts (one generation, or all when `gen` is omitted) except those still being killed. */
export function removeHostFiles(stateDir: string, sessionId: string, gen?: string, log?: HostLog): void {
  const onFail = (m: string) => log?.(m, { sessionId });
  const all = (): string[] => {
    try {
      return fs.readdirSync(hostsDir(stateDir));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') onFail(`cannot list hosts folder: ${(e as Error).message}`);
      return [];
    }
  };
  const names = gen
    ? [path.basename(secretPath(stateDir, sessionId, gen))]
    : all().filter((n) => n === `${sessionId}.secret` || (n.startsWith(`${sessionId}.`) && n.endsWith('.secret')));
  for (const n of names) {
    const f = path.join(hostsDir(stateDir), n);
    if (!killing.has(f)) rmQuiet(f, onFail);
  }
}
