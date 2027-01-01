// OpenShell backend: one sandbox per session. Claude runs DETACHED inside the sandbox (setsid, nohup) so a runner restart does not touch it:
//   /sandbox/.dar/<sessionId>/in        FIFO, claude's stdin (opened read-write by claude, so it never sees EOF)
//   /sandbox/.dar/<sessionId>/out.log   append-only stream-json event log (claude's stdout); the runner follows it from a byte offset
//   /sandbox/.dar/<sessionId>/err.log   claude's stderr, forwarded once when claude has ended
//   /sandbox/.dar/<sessionId>/pid, exit pid of the wrapper shell (process group leader); exit code, written when claude has ended
// The runner talks to it with short `sandbox exec` calls (start, status, send, kill) and one long `tail -f` exec that it can drop and
// re-open at any offset. The offset of the last complete line forwarded to the Session is kept in the session's host record
// (sessions.json on the state volume): after a runner restart reattachSandbox() re-opens the tail there, so nothing is lost or repeated
// (a hard crash between forwarding a line and saving the record may repeat the lines since the last save). The runner holds no Claude or
// GitHub token (gateway providers attach to the sandbox, which sees placeholders).
// Unverified on a cluster: that `sandbox exec` streams stdout of a long `tail -f`, that `sandbox upload <dir> <dir>` puts the directory's files
// under the destination, that setsid/nohup children survive the end of their exec (make runner-restart-test in setup-k3s measures it).
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import type { LocalModelConfig, OpenShellConfig } from './config.ts';
import { SANDBOX_PIPE, type HostLog, type HostRecord, type Proc } from './host-client.ts';
import { isSafeName } from './ids.ts';
import { SCRUB, scrubbedCount } from './scrub.ts';

/** `dar-` + 15 hex of sha256(session id): 19 chars, the OpenShell 0.1.13 name limit; lowercase alnum and hyphen; stable per session. */
export const sandboxName = (sessionId: string): string =>
  `dar-${createHash('sha256').update(sessionId).digest('hex').slice(0, 15)}`;
/** Where the system prompt goes inside the sandbox (written over exec stdin, which is small and ends at EOF). */
export const remotePromptFile = (sessionId: string): string => `/sandbox/.dar/${sessionId}.md`;
/** The durable session folder inside the sandbox (see the header). */
export const remoteDir = (sessionId: string): string => `/sandbox/.dar/${sessionId}`;

const CREATE_MS = 10 * 60 * 1000; // cold start of a sandbox
const SHORT_MS = 60 * 1000;
const UPLOAD_MS = 2 * 60 * 1000;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 10 * 1000;
const FLUSH_MS = 200; // the offset is saved at most this often while output flows

// Remote scripts, run as `sh -c <script> sh <dir> ...`. The first line is a marker the offline fake CLI recognises (testkit/fake-openshell.ts).
/** True when the wrapper shell of the session (pid file) is running and has not written its exit file; $d is the session folder. */
const ALIVE =
  'alive() { p=$(cat "$d/pid" 2>/dev/null) && [ -n "$p" ] && [ ! -s "$d/exit" ] && kill -0 "$p" 2>/dev/null && tr "\\000" " " <"/proc/$p/cmdline" 2>/dev/null | grep -qF -- "$d"; }';
/** args: dir cwd cmd...  Starts the command detached with a fresh log and FIFO; succeeds once the pid file exists. */
const START = `#dar:start
d=$1; cwd=$2; shift 2
mkdir -p "$d" || exit 1
rm -f "$d/in" "$d/pid" "$d/exit" "$d/watch"; : >"$d/out.log"; : >"$d/err.log"
mkfifo "$d/in" || exit 1
cd "$cwd" 2>/dev/null || cd /sandbox
nohup setsid sh -c 'd=$1; shift; echo $$ >"$d/pid"; "$@" <>"$d/in" >>"$d/out.log" 2>>"$d/err.log"; echo $? >"$d/exit"' sh "$d" "$@" >/dev/null 2>&1 </dev/null &
i=0; while [ ! -s "$d/pid" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
[ -s "$d/pid" ]`;
/** args: dir. Prints "alive", "exit <code>" or "none". */
const STATUS = `#dar:status
d=$1
${ALIVE}
if [ -s "$d/exit" ]; then echo "exit $(cat "$d/exit")"; elif alive; then echo alive; else echo none; fi`;
/** args: dir offset(1-based). Follows out.log until claude has ended; a newer watcher replaces an older one left by a dropped exec. */
const WATCH = `#dar:watch
d=$1; n=$2
${ALIVE}
[ -s "$d/watch" ] && kill "$(cat "$d/watch")" 2>/dev/null
echo $$ >"$d/watch"
tail -c +"$n" -f "$d/out.log" & t=$!
trap 'kill $t 2>/dev/null' EXIT
trap 'exit 0' TERM
while alive; do sleep 1; done
sleep 1`;
/** args: dir. Stops the process group of the session: TERM, then KILL after 3 s. */
const KILL = `#dar:kill
d=$1
${ALIVE}
alive || exit 0
kill -s TERM -- "-$p" 2>/dev/null
i=0; while kill -0 "$p" 2>/dev/null && [ $i -lt 30 ]; do sleep 0.1; i=$((i+1)); done
kill -s KILL -- "-$p" 2>/dev/null
true`;
/** args: dir. stdin goes to claude's stdin; the read-write open never blocks on a FIFO without a reader. */
const SEND = `#dar:send
cat 1<>"$1/in"`;

/** Runs inside the sandbox: `sh -c FETCH sh <path> <root>...`. Exit 3 missing, 4 outside the roots, 5 not a regular file, 7 empty. Prints base64. */
export const FETCH = `#dar:file
p=$1; shift
f=$(realpath -e -- "$p" 2>/dev/null) || exit 3
ok=1; for r in "$@"; do case "$f" in "$r"/*) ok=0;; esac; done
[ "$ok" -eq 0 ] || exit 4
[ -f "$f" ] || exit 5
[ -s "$f" ] || exit 7
base64 -w0 <"$f"`;

/** The remote scripts, exported for the real-shell test (test/sandbox-scripts.test.ts). */
export const REMOTE_SCRIPTS = { START, STATUS, WATCH, KILL, SEND, FETCH, SCRUB };

/**
 * What every sandbox is created with when `openshell.local` is set: the providers of both backends and a policy that allows both, so a live
 * session can swap backend (!model local / claude) without a new sandbox: the env of the launch decides which one claude uses.
 * (OpenShell documents `sandbox provider attach` for a running sandbox, but the runner's CLI is 0.1.13 and that is unverified there.)
 */
export const sandboxConfig = (c: OpenShellConfig): OpenShellConfig =>
  c.local
    ? { ...c, providers: [...new Set([...c.providers, ...c.local.providers])], policy: c.local.policy ?? c.policy }
    : c;

/**
 * Launch of a local-model session: the wrapper checks the server before claude starts, so a server that is off is a one-line stderr
 * message (the hub shows it) instead of an API error buried in claude's output. It then puts the key provider's placeholder into
 * ANTHROPIC_AUTH_TOKEN (the real key is put on the wire by the gateway; it is never in the sandbox) and drops the Claude OAuth placeholder.
 * The health probe is node's fetch: the sandbox image has no curl. Tries 6 times, 5 s apart: the server may be waking.
 */
export const LOCAL_WRAPPER = `#dar:local
u=$1; k=$2; shift 2
i=0
until node -e 'fetch(process.argv[1] + "/health", { signal: AbortSignal.timeout(5000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' "$u"; do
  i=$((i+1))
  [ $i -ge 6 ] && { echo "local model server $u is not reachable (is Bob on?); nothing was sent to Claude" >&2; exit 69; }
  sleep "\${DAR_PROBE_SLEEP:-5}"
done
ANTHROPIC_AUTH_TOKEN=$(printenv "$k")
[ -n "$ANTHROPIC_AUTH_TOKEN" ] || { echo "the key provider is not attached to this sandbox ($k is unset)" >&2; exit 70; }
export ANTHROPIC_AUTH_TOKEN
unset CLAUDE_CODE_OAUTH_TOKEN
exec "$@"`;

/** Command, arguments and extra environment that start claude against the local server. */
export function localLaunch(l: LocalModelConfig, file: string, args: string[]) {
  return {
    file: 'sh',
    args: ['-c', LOCAL_WRAPPER, 'sh', l.baseUrl, l.keyEnv, file, ...args],
    env: {
      ANTHROPIC_BASE_URL: l.baseUrl,
      ANTHROPIC_MODEL: l.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: l.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: l.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: l.model,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(l.contextTokens),
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(l.autoCompactPct),
    },
  };
}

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

export const cliEnv = (c: OpenShellConfig): NodeJS.ProcessEnv => ({
  ...process.env,
  ...(c.workspace ? { OPENSHELL_WORKSPACE: c.workspace } : {}),
});

export const execArgs = (name: string, env: string[], cmd: string[]): string[] => [
  'sandbox',
  'exec',
  '-n',
  name,
  '--no-tty',
  ...env.flatMap((e) => ['--env', e]),
  '--',
  ...cmd,
];
export const sh = (script: string, ...args: string[]): string[] => ['sh', '-c', script, 'sh', ...args];

export type RemoteStatus =
  { state: 'alive' } | { state: 'exit'; code: number } | { state: 'none' } | { state: 'error' };

/** Ask the sandbox whether the session's claude runs. `error`: the exec itself failed (sandbox unreachable or gone). */
async function remoteStatus(c: OpenShellConfig, name: string, sessionId: string): Promise<RemoteStatus> {
  const r = await cli(c, execArgs(name, [], sh(STATUS, remoteDir(sessionId))), SHORT_MS);
  if (r.code !== 0) return { state: 'error' };
  const t = r.out.trim();
  if (t === 'alive') return { state: 'alive' };
  const m = /^exit (-?\d+)$/.exec(t);
  return m ? { state: 'exit', code: Number(m[1]) } : { state: 'none' };
}

const sandboxListed = async (c: OpenShellConfig, name: string): Promise<boolean | null> => {
  const l = await cli(c, ['sandbox', 'list'], SHORT_MS);
  return l.code === 0 ? l.out.split(/\s+/).includes(name) : null;
};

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
  /** Copies files the user sent into /sandbox/in before each message; resolves with the names it could not deliver. Never rejects. */
  push?: () => Promise<string[]>;
}

interface Attach {
  config: OpenShellConfig;
  host: HostRecord;
  log?: HostLog;
  push?: () => Promise<string[]>;
}

/** What the model is told about staged files that could not be delivered. */
const unavailableNote = (names: string[]): string =>
  String.fromCharCode(10, 10) +
  'Attached files not available (they could not be copied into the sandbox): ' +
  names.join(', ');

function isUserLine(line: string): boolean {
  try {
    return (JSON.parse(line) as { type?: unknown }).type === 'user';
  } catch {
    return false;
  }
}

/** A user message line (stream-json) with a note about unavailable files added to its text; anything else is sent unchanged. */
function withNote(line: string, names: string[]): string {
  try {
    const m = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
    if (m.type !== 'user' || typeof m.message?.content !== 'string') return line;
    m.message.content += unavailableNote(names);
    return JSON.stringify(m) + String.fromCharCode(10);
  } catch {
    return line;
  }
}

export class SandboxProc extends EventEmitter implements Proc {
  host: HostRecord;
  ready: Promise<void>;
  reason?: string;
  private child: ChildProcess | null = null; // the current tail exec
  private queue: string[] = [];
  private sends: Promise<void> = Promise.resolve();
  private closed = false;
  private o: SandboxStart | null;
  private c: OpenShellConfig;
  private name: string;
  private sessionId: string;
  private log?: HostLog;
  private push?: () => Promise<string[]>;
  private pos = 0; // bytes of out.log received (a partial line included): where an in-process re-open continues
  private dec = new StringDecoder('utf8');
  private scanBuf = '';
  private flushTimer: NodeJS.Timeout | undefined;
  private started = false;

  constructor(o: SandboxStart | Attach) {
    super();
    if ('host' in o) {
      this.o = null;
      this.c = o.config;
      this.log = o.log;
      this.push = o.push;
      this.host = o.host;
      this.sessionId = o.host.sessionId;
      this.name = sandboxName(this.sessionId);
      this.pos = o.host.offset ?? 0;
      this.ready = Promise.resolve();
      // After the caller has wired its listeners (it does so in the same tick that receives this object).
      setImmediate(() => {
        this.started = true;
        this.emit('hello', { busy: !!this.host.busy, pid: 0, claudePid: 0, bg: this.host.bg ?? null });
        void this.follow();
      });
      return;
    }
    if (!isSafeName(o.sessionId)) throw new Error('session id is not a safe sandbox name');
    this.o = o;
    this.c = o.config;
    this.log = o.log;
    this.push = o.push;
    this.sessionId = o.sessionId;
    this.name = sandboxName(o.sessionId);
    this.host = {
      sessionId: o.sessionId,
      pid: 0,
      startTime: null,
      owner: null,
      pipe: SANDBOX_PIPE + this.name,
      offset: 0,
      busy: false,
    };
    this.ready = this.start().catch((e: unknown) => {
      this.reason = String((e as Error)?.message ?? e);
      this.emit('err', `${this.reason}\n`);
      this.finish(-1);
    });
  }

  private async start(): Promise<void> {
    const o = this.o!;
    const c = this.c;
    const { sessionId } = o;
    const dir = remoteDir(sessionId);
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
      if (!(await sandboxListed(c, this.name)))
        throw new Error(`sandbox create failed (exit ${r.code}): ${r.err.trim().slice(-600)}`);
      reused = true;
    }
    if (this.closed) return;
    if (reused) {
      // Reaching a launch means the runner has no record it could reattach to. A claude of ours still running would hold the session id:
      // stop exactly that one (by its pid file), never a pattern match over other processes.
      const st = await remoteStatus(c, this.name, sessionId);
      if (st.state === 'alive') await cli(c, execArgs(this.name, [], sh(KILL, dir)), SHORT_MS);
      // A claude of the exec-based backend (before it was durable) has no pid file; its dropped exec left it running.
      else if (st.state === 'none') await cli(c, execArgs(this.name, [], ['pkill', '-f', '--', sessionId]), SHORT_MS);
    }
    if (this.closed) return;
    if (reused) await this.scrub();
    if (this.closed) return;
    if (c.rulesDir) {
      const u = await cli(c, ['sandbox', 'upload', this.name, '--no-git-ignore', c.rulesDir, c.rulesDir], UPLOAD_MS);
      // Sessions run without rules rather than not at all; the log says so.
      if (u.code !== 0)
        this.log?.('rules upload failed', { sandbox: this.name, exit: u.code, detail: u.err.trim().slice(-200) });
      if (this.closed) return;
    }
    const w = await cli(
      c,
      execArgs(
        this.name,
        [],
        [
          'sh',
          '-c',
          'mkdir -p /sandbox/.dar /sandbox/out /sandbox/in && cat > "$1"',
          'sh',
          remotePromptFile(sessionId),
        ],
      ),
      SHORT_MS,
      o.prompt,
    );
    if (w.code !== 0)
      throw new Error(`writing the prompt into the sandbox failed (exit ${w.code}): ${w.err.trim().slice(-300)}`);
    if (this.closed) return;
    const env = Object.entries(o.env).map(([k, v]) => `${k}=${v}`);
    // The start script cds into the session folder when the sandbox has it, else the sandbox home.
    const s = await cli(c, execArgs(this.name, env, sh(START, dir, o.cwd, o.file, ...o.args)), SHORT_MS);
    if (s.code !== 0)
      throw new Error(`starting claude in the sandbox failed (exit ${s.code}): ${s.err.trim().slice(-300)}`);
    this.o = null; // the prompt and the launch arguments are not kept
    if (this.closed) return;
    this.started = true;
    for (const q of this.queue.splice(0)) this.send(q);
    void this.follow();
  }

  /** Before a relaunch: remove credential placeholders from the session's transcript so the proxy accepts the resumed history. Never blocks the launch. */
  private async scrub(): Promise<void> {
    const r = await cli(this.c, execArgs(this.name, [], sh(SCRUB, this.sessionId)), SHORT_MS);
    if (r.code !== 0)
      return this.log?.('transcript scrub failed', { sandbox: this.name, exit: r.code, detail: cliReason(r.err, 200) });
    const n = scrubbedCount(r.out);
    if (n)
      this.log?.(`removed ${n} credential placeholder(s) from the conversation history`, {
        sandbox: this.name,
        count: n,
      });
  }

  /** Forward the log from the current position until claude has ended; re-open the tail when its exec drops while claude lives. */
  private async follow(): Promise<void> {
    let wait = RETRY_MIN_MS;
    while (!this.closed) {
      const before = this.pos;
      await this.stream(sh(WATCH, remoteDir(this.sessionId), String(this.pos + 1)));
      if (this.closed) return;
      if (this.pos > before) wait = RETRY_MIN_MS;
      const st = await remoteStatus(this.c, this.name, this.sessionId);
      if (this.closed) return;
      if (st.state === 'exit' || st.state === 'none') {
        // Ended (or died without an exit file): the rest of the log, then its stderr, then the close.
        await this.stream(['tail', '-c', `+${this.pos + 1}`, `${remoteDir(this.sessionId)}/out.log`]);
        if (this.closed) return;
        const e = await cli(this.c, execArgs(this.name, [], ['cat', `${remoteDir(this.sessionId)}/err.log`]), SHORT_MS);
        if (e.out) this.emit('err', e.out);
        return this.finish(st.state === 'exit' ? st.code : -1);
      }
      // null = the list itself failed: keep trying
      if (st.state === 'error' && (await sandboxListed(this.c, this.name)) === false) {
        this.reason = 'the sandbox is gone';
        return this.finish(-1);
      }
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, RETRY_MAX_MS);
    }
  }

  /** One exec whose stdout is log bytes: runs until it ends or detach/kill drops it. */
  private stream(cmd: string[]): Promise<void> {
    return new Promise((resolve) => {
      const child = spawn(this.c.command, [...this.c.argsPrefix, ...execArgs(this.name, [], cmd)], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        env: cliEnv(this.c),
      });
      this.child = child;
      child.stdout.on('data', (b: Buffer) => this.data(b));
      child.on('error', () => resolve());
      child.on('close', () => {
        if (this.child === child) this.child = null;
        resolve();
      });
    });
  }

  private data(b: Buffer): void {
    if (this.closed) return;
    const start = this.pos;
    this.pos += b.length;
    this.emit('out', this.dec.write(b));
    this.scan(b.toString('utf8'));
    const nl = b.lastIndexOf(10);
    // The Session holds a partial line in its splitter; a restarted runner has none, so only whole lines are committed.
    if (nl >= 0 && start + nl + 1 > (this.host.offset ?? 0)) {
      this.host.offset = start + nl + 1;
      this.changed();
    }
  }

  /** Track busy (a user message was sent, no result yet) and the last background_tasks_changed, for the hello of a reattach. */
  private scan(d: string): void {
    this.scanBuf += d;
    if (this.scanBuf.length > 1 << 20 && !this.scanBuf.includes('\n')) this.scanBuf = '';
    let i: number;
    while ((i = this.scanBuf.indexOf('\n')) >= 0) {
      const l = this.scanBuf.slice(0, i);
      this.scanBuf = this.scanBuf.slice(i + 1);
      if (l.includes('"background_tasks_changed"')) {
        this.host.bg = l.length < 4096 ? l : null;
        this.changed();
      } else if (l.includes('"type":"result"')) {
        try {
          if ((JSON.parse(l) as { type?: string }).type === 'result' && this.host.busy) {
            this.host.busy = false;
            this.changed();
          }
        } catch {
          /* foreign line */
        }
      }
    }
  }

  /** The host record changed: the Session saves it (sessions.json), at most every FLUSH_MS. */
  private changed(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      if (!this.closed) this.emit('info');
    }, FLUSH_MS);
    this.flushTimer.unref();
  }

  private finish(code: number): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.flushTimer);
    this.child?.kill();
    this.child = null;
    this.emit('close', code);
  }

  write(s: string): void {
    if (this.closed) return;
    if (s.includes('"type":"user"') && !this.host.busy) {
      this.host.busy = true;
      this.changed();
    }
    if (this.started) this.send(s);
    else this.queue.push(s);
  }

  /** Messages go through short execs, one after the other (order matters), each retried a few times. */
  private send(s: string): void {
    this.sends = this.sends.then(async () => {
      // Files the user sent go in before the user message that names them (an interrupt or an answer neither waits for a push nor carries
      // the note: staged files stay for the next user message). A file that cannot go in is dropped and the model is told; the send goes on.
      if (this.push && isUserLine(s)) {
        try {
          const bad = await this.push();
          if (bad.length) s = withNote(s, bad);
        } catch (e) {
          this.log?.('pushing files into the sandbox failed', { sandbox: this.name, detail: (e as Error).message });
        }
      }
      for (let i = 0; i < 3 && !this.closed; i++) {
        const r = await cli(this.c, execArgs(this.name, [], sh(SEND, remoteDir(this.sessionId))), SHORT_MS, s);
        if (r.code === 0) return;
        this.log?.('sending to the sandbox failed', { sandbox: this.name, exit: r.code, attempt: i + 1 });
        await new Promise((x) => setTimeout(x, 1000));
      }
      if (!this.closed) {
        this.reason = 'sending a message to the sandbox failed';
        this.finish(-1);
      }
    });
  }

  /** Resolves once the messages written so far have reached the sandbox (the runner waits for it before it exits). */
  drain(): Promise<void> {
    return this.sends;
  }

  kill(): void {
    this.closed = true;
    clearTimeout(this.flushTimer);
    this.child?.kill();
    this.child = null;
    void cli(this.c, execArgs(this.name, [], sh(KILL, remoteDir(this.sessionId))), SHORT_MS).then((r) => {
      if (r.code !== 0) this.log?.('remote kill failed', { sandbox: this.name, exit: r.code });
    });
  }

  /** Runner exit or idle detach: drop the local tail. Claude keeps running in the sandbox; the next runner reattaches at the saved offset. */
  detach(): void {
    this.closed = true;
    clearTimeout(this.flushTimer);
    this.child?.kill();
    this.child = null;
    this.removeAllListeners();
  }
}

export function startSandbox(o: SandboxStart): Proc {
  return new SandboxProc(o);
}

/** Thrown when the sandbox cannot be asked (exec fails while the sandbox is listed): the caller keeps the host record and tries again. */
export class SandboxUnreachable extends Error {}

/**
 * Reattach to the claude of a session after a runner restart: the tail re-opens at the saved offset. Returns null when there is nothing to
 * reattach to (record from the exec-based backend, or the sandbox is gone). A claude that has ended meanwhile is still attached: its
 * unread log is replayed and it then closes with its exit code.
 */
export async function reattachSandbox(
  c: OpenShellConfig,
  host: HostRecord,
  log?: HostLog,
  push?: () => Promise<string[]>,
): Promise<Proc | null> {
  if (host.offset === undefined) return null;
  const name = sandboxName(host.sessionId);
  for (let i = 1; ; i++) {
    const st = await remoteStatus(c, name, host.sessionId);
    if (st.state !== 'error') break;
    const listed = await sandboxListed(c, name);
    if (listed === false) {
      log?.('sandbox is gone', { sandbox: name });
      return null;
    }
    if (i >= 3) throw new SandboxUnreachable(`sandbox ${name} did not answer`);
    await new Promise((r) => setTimeout(r, 1000 * i));
  }
  return new SandboxProc({ config: c, host, log, push });
}

/** Delete a session's sandbox (the session was deleted). Failures are logged: an orphan sandbox is not worth failing the API call. */
export async function deleteSandbox(c: OpenShellConfig, sessionId: string, log?: HostLog): Promise<void> {
  const r = await cli(c, ['sandbox', 'delete', sandboxName(sessionId)], SHORT_MS);
  if (r.code !== 0)
    log?.('sandbox delete failed', { sandbox: sandboxName(sessionId), exit: r.code, detail: r.err.trim().slice(-200) });
}
