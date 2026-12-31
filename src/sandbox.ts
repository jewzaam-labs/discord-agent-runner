// OpenShell backend: one sandbox per session; claude runs inside it as a long-lived `openshell sandbox exec`, stream-json over
// the exec's stdin and stdout. Only claude is in the sandbox; the runner stays outside and holds no Claude or GitHub token
// (gateway providers attach to the sandbox, which sees placeholders).
// Not surviving a runner restart: the exec stream dies with the runner, so the session is reported crashed once and the next message
// resumes it (`--resume`) in the same sandbox if its /sandbox storage persisted, else the retry starts a fresh conversation.
// Unverified on a cluster: that `sandbox exec` streams stdin before EOF (make runner-exec-stream-test in setup-k3s measures it),
// that `sandbox upload <dir> <dir>` puts the directory's files under the destination, that a killed local exec stops the remote command (hence the explicit pkill).
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { OpenShellConfig } from './config.ts';
import { SANDBOX_PIPE, type HostLog, type HostRecord, type Proc } from './host-client.ts';
import { isSafeName } from './ids.ts';

/** `dar-` + 15 hex of sha256(session id): 19 chars, the OpenShell 0.1.13 name limit; lowercase alnum and hyphen; stable per session. */
export const sandboxName = (sessionId: string): string =>
  `dar-${createHash('sha256').update(sessionId).digest('hex').slice(0, 15)}`;
/** Where the system prompt goes inside the sandbox (written over exec stdin, which is small and ends at EOF). */
export const remotePromptFile = (sessionId: string): string => `/sandbox/.dar/${sessionId}.md`;

const CREATE_MS = 10 * 60 * 1000; // cold start of a sandbox
const SHORT_MS = 60 * 1000;
const UPLOAD_MS = 2 * 60 * 1000;

/** Last bytes of CLI stderr for runner.log: credential-looking values masked, one line. The CLI text holds no conversation. */
export const cliReason = (t: string, max = 300): string =>
  t
    .trim()
    .replace(/(sk-ant-|ghp_|gho_|ghs_|github_pat_)[\w-]+/g, '$1***')
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]+/gi, '$1 ***')
    .replace(/\b([\w-]*(?:token|secret|password|passwd|key|credential)[\w-]*)([=:]\s*)\S+/gi, '$1$2***')
    .replace(/\s+/g, ' ')
    .slice(-max);

interface CliResult {
  code: number | null;
  out: string;
  err: string;
}

/** Run one CLI command to the end. `input` goes to stdin, which is then closed (exec buffers stdin until EOF anyway). */
function cli(c: OpenShellConfig, args: string[], timeoutMs: number, input = ''): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(c.command, [...c.argsPrefix, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: cliEnv(c),
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out = (out + d).slice(-8000)));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-8000)));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: `${err}${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

const cliEnv = (c: OpenShellConfig): NodeJS.ProcessEnv => ({
  ...process.env,
  ...(c.workspace ? { OPENSHELL_WORKSPACE: c.workspace } : {}),
});

const execArgs = (name: string, env: string[], cmd: string[]): string[] => [
  'sandbox',
  'exec',
  '-n',
  name,
  '--no-tty',
  ...env.flatMap((e) => ['--env', e]),
  '--',
  ...cmd,
];

export interface SandboxStart {
  config: OpenShellConfig;
  sessionId: string;
  file: string;
  args: string[];
  cwd: string;
  /** Variables for the claude process (HUB_THREAD_ID, DISABLE_AUTO_COMPACT): never credentials. */
  env: Record<string, string>;
  /** Content of the system prompt file; written into the sandbox at remotePromptFile(sessionId). */
  prompt: string;
  log?: HostLog;
}

export class SandboxProc extends EventEmitter implements Proc {
  host: HostRecord;
  ready: Promise<void>;
  reason?: string;
  private child: ChildProcess | null = null;
  private queue: string[] = [];
  private closed = false;
  private o: SandboxStart;
  private name: string;

  constructor(o: SandboxStart) {
    super();
    if (!isSafeName(o.sessionId)) throw new Error('session id is not a safe sandbox name');
    this.o = o;
    this.name = sandboxName(o.sessionId);
    this.host = { sessionId: o.sessionId, pid: 0, startTime: null, owner: null, pipe: SANDBOX_PIPE + this.name };
    this.ready = this.start().catch((e: unknown) => {
      this.reason = String((e as Error)?.message ?? e);
      this.emit('err', `${this.reason}\n`);
      this.finish(-1);
    });
  }

  private async start(): Promise<void> {
    const { config: c, sessionId } = this.o;
    const r = await cli(
      c,
      [
        'sandbox',
        'create',
        '--name',
        this.name,
        '--label',
        'created-by=discord-agent-runner',
        '--from',
        c.image,
        ...c.providers.flatMap((p) => ['--provider', p]),
        ...(c.policy ? ['--policy', c.policy] : []),
        ...c.createArgs,
        '--detach',
        '--',
        'sleep',
        'infinity',
      ],
      CREATE_MS,
    );
    let reused = false;
    if (r.code !== 0) {
      // A sandbox of an earlier launch is the normal case: the create is refused and the list names it.
      const l = await cli(c, ['sandbox', 'list'], SHORT_MS);
      if (l.code !== 0 || !l.out.split(/\s+/).includes(this.name))
        throw new Error(`sandbox create failed (exit ${r.code}): ${r.err.trim().slice(-600)}`);
      reused = true;
    }
    if (this.closed) return;
    // A claude of an earlier exec may still run (a dropped exec does not stop the remote command) and would hold the session id.
    if (reused) await cli(c, execArgs(this.name, [], ['pkill', '-f', '--', sessionId]), SHORT_MS);
    if (this.closed) return;
    if (c.rulesDir) {
      const u = await cli(c, ['sandbox', 'upload', this.name, '--no-git-ignore', c.rulesDir, c.rulesDir], UPLOAD_MS);
      // Sessions run without rules rather than not at all; the log says so.
      if (u.code !== 0)
        this.o.log?.('rules upload failed', { sandbox: this.name, exit: u.code, detail: u.err.trim().slice(-200) });
      if (this.closed) return;
    }
    const w = await cli(
      c,
      execArgs(this.name, [], ['sh', '-c', 'mkdir -p /sandbox/.dar && cat > "$1"', 'sh', remotePromptFile(sessionId)]),
      SHORT_MS,
      this.o.prompt,
    );
    if (w.code !== 0)
      throw new Error(`writing the prompt into the sandbox failed (exit ${w.code}): ${w.err.trim().slice(-300)}`);
    if (this.closed) return;
    const env = Object.entries(this.o.env).map(([k, v]) => `${k}=${v}`);
    // cd into the session folder when the sandbox has it, else the sandbox home.
    const run = [
      'sh',
      '-c',
      'cd "$1" 2>/dev/null || cd /sandbox; shift; exec "$@"',
      'sh',
      this.o.cwd,
      this.o.file,
      ...this.o.args,
    ];
    const child = spawn(c.command, [...c.argsPrefix, ...execArgs(this.name, env, run)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: cliEnv(c),
    });
    this.child = child;
    child.stdout.setEncoding('utf8').on('data', (d: string) => this.emit('out', d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => this.emit('err', d));
    child.stdin.on('error', () => {});
    child.on('error', (e) => {
      this.reason = `openshell failed to start: ${e.message}`;
      this.finish(-1);
    });
    child.on('close', (code) => this.finish(code ?? -1));
    for (const q of this.queue.splice(0)) child.stdin.write(q);
  }

  private finish(code: number): void {
    if (this.closed && !this.child) return;
    this.closed = true;
    this.child = null;
    this.emit('close', code);
  }

  write(s: string): void {
    if (this.child?.stdin?.writable) this.child.stdin.write(s);
    else if (!this.closed) this.queue.push(s);
  }

  kill(): void {
    this.closed = true;
    const child = this.child;
    this.child = null;
    child?.kill();
    void cli(this.o.config, execArgs(this.name, [], ['pkill', '-f', '--', this.o.sessionId]), SHORT_MS).then((r) => {
      if (r.code !== 0 && r.code !== 1) this.o.log?.('remote kill failed', { sandbox: this.name, exit: r.code });
    });
  }

  /** Runner exit or idle detach: drop the local stream. The remote claude is stopped by the next launch of this session. */
  detach(): void {
    this.closed = true;
    this.child?.kill();
    this.child = null;
    this.removeAllListeners();
  }
}

export function startSandbox(o: SandboxStart): Proc {
  return new SandboxProc(o);
}

/** Delete a session's sandbox (the session was deleted). Failures are logged: an orphan sandbox is not worth failing the API call. */
export async function deleteSandbox(c: OpenShellConfig, sessionId: string, log?: HostLog): Promise<void> {
  const r = await cli(c, ['sandbox', 'delete', sandboxName(sessionId)], SHORT_MS);
  if (r.code !== 0)
    log?.('sandbox delete failed', { sandbox: sandboxName(sessionId), exit: r.code, detail: r.err.trim().slice(-200) });
}
