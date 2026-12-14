// Session host: a detached process that owns ONE Claude Code child so the runner can restart without killing it.
// Usage: node host.ts <cfg.json>   cfg: { file, args, cwd, pipe, secretFile, capBytes }
// The runner talks to us over a named pipe (Windows) or Unix socket in an owner-only folder (Linux), newline-delimited JSON:
//   host -> runner: {n:hostNonce} first frame on every connection
//   runner -> host: {a:proof,n:runnerNonce} mandatory reply | {i:str} write to claude stdin | {k:1} kill claude and exit | {ak:1} the replay was processed
//   host -> runner: {a:proof} proves the host knows the secret, then {h:{busy,pid,claudePid,bg}} hello | {o:str} claude stdout | {e:str} claude stderr
//     | {w:str} host problem | {x:code} claude exited | {r:1} end of the replay
//   proof = HMAC(secret, JSON[role, hostNonce, runnerNonce, endpoint]) with role 'runner' or 'host' (see handshake.ts).
// While no runner is connected, output is buffered (capped, oldest dropped) and replayed on the next connect; after the replay
// the buffer is kept until the runner answers {ak:1}.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { nonce, preauthAdmit, proof, sameProof } from './handshake.ts';
import { isWin, killTree } from './platform.ts';

const GRACE_MS = 60 * 60 * 1000; // claude gone and nobody collected the exit: leave after this
const AUTH_MS = 5000;
const EXIT_DRAIN_MS = 500;
const PREAUTH_MAX_BYTES = 1024; // the auth frame is about 60 bytes
const PREAUTH_MAX_SOCKETS = 4;
const MAX_LINE = 32 * 1024 * 1024; // longest claude stdout line the busy scan keeps in memory
// When the table is full, the oldest unauthenticated socket is evicted only if it is older than this; otherwise the new connection is refused.
// Evicting at once would let a peer displace the runner's own handshake; never evicting would let idle strangers lock the runner out
// for AUTH_MS. A real runner completes the HMAC handshake in milliseconds, so a socket still unauthenticated after 1 s is not one.
const PREAUTH_EVICT_MS = 1000;

interface HostConfig {
  file: string;
  args: string[];
  cwd: string;
  pipe: string;
  secretFile: string;
  capBytes: number;
}

// Fatal exits leave one line in the host's log file (stderr goes there, see startHost).
const die = (msg: string): never => {
  process.stderr.write(`${new Date().toISOString()} error host ${process.pid}: ${msg}\n`);
  process.exit(1);
};

// Endpoint refusals and swallowed errors: one line per kind per second, with the count suppressed since the last line.
const noted = new Map<string, { t: number; n: number }>();
const note = (kind: string, detail = ''): void => {
  const now = Date.now();
  const e = noted.get(kind);
  if (e && now - e.t < 1000) {
    e.n++;
    return;
  }
  noted.set(kind, { t: now, n: 0 });
  const more = e?.n ? ` (${e.n} more since the last line)` : '';
  process.stderr
    .write(`${new Date(now).toISOString()} warn host ${process.pid}: ${kind}${detail ? `: ${detail}` : ''}${more}
`);
};

function main(): void {
  const cfgFile = process.argv[2] ?? '';
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as HostConfig;
  fs.rmSync(cfgFile, { force: true });
  const secret = fs.readFileSync(cfg.secretFile, 'utf8').trim();

  const claude = spawn(cfg.file, cfg.args, {
    cwd: cfg.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // Linux: claude leads its own process group, so killTree(claude.pid) reaches its tool children. Windows: the child stays in the
    // host's job/group so that killTree's taskkill /T reaches it; a detached claude would be orphaned when the host is killed.
    detached: !isWin,
  });
  let client: net.Socket | null = null;
  let buffered: string[] = [];
  let size = 0;
  let dropped = 0; // bytes lost from the replay buffer to the cap since the last ack
  let acked = true; // the attached runner confirmed it processed the replay
  let busy = false;
  let lastBg: string | null = null;
  let exited: number | null = null;
  let tail = '';

  const bye = () => {
    if (!isWin) fs.rmSync(cfg.pipe, { force: true });
    process.exit(0);
  };
  // Linux: the runner stops a host it cannot talk to with SIGTERM; claude runs in its own process group, so take it down too.
  if (!isWin)
    process.on('SIGTERM', () => {
      if (claude.pid) killTree(claude.pid);
      bye();
    });
  const emit = (f: object) => {
    const s = JSON.stringify(f);
    if (client && !client.destroyed) {
      client.write(s + '\n');
      if (acked) return; // else keep it too until the runner confirms the replay
    }
    buffered.push(s);
    size += s.length;
    while (size > cfg.capBytes && buffered.length > 1) {
      const n = buffered.shift()!.length;
      size -= n;
      dropped += n;
    }
  };

  // Track busy (a user message was sent and no result came yet) and the last background_tasks_changed, for the hello frame.
  const scan = (d: string) => {
    tail += d;
    if (tail.length > MAX_LINE && !tail.includes('\n')) {
      note('claude stdout line over the scan limit; skipped for busy tracking');
      tail = ''; // a line this long is not a result or background frame; do not hold it all
    }
    let i: number;
    while ((i = tail.indexOf('\n')) >= 0) {
      const l = tail.slice(0, i);
      tail = tail.slice(i + 1);
      if (l.includes('"background_tasks_changed"')) lastBg = l;
      else if (l.includes('"type":"result"')) {
        try {
          if ((JSON.parse(l) as { type?: string }).type === 'result') busy = false;
        } catch {
          /* foreign line */
        }
      }
    }
  };

  claude.stdout.setEncoding('utf8'); // StringDecoder: multi-byte characters can straddle pipe chunks
  claude.stderr.setEncoding('utf8');
  claude.stdout.on('data', (d: string) => {
    scan(d);
    emit({ o: d });
  });
  claude.stderr.on('data', (d: string) => emit({ e: d }));
  claude.stdin.on('error', (e) => note('claude stdin error', e.message));
  // Report the exit once: a spawn failure fires 'error' and may fire 'close' as well.
  const finish = (code: number, problem?: string) => {
    if (exited !== null) return;
    exited = code;
    if (problem) emit({ w: problem });
    emit({ x: code });
    setTimeout(bye, client ? 2000 : GRACE_MS).unref();
  };
  claude.on('error', (e) => finish(-1, `claude failed to start: ${e.message}`));
  // 'close' waits for every holder of claude's stdio pipes: a grandchild that outlives claude would delay the report forever.
  // After 'exit' the already written output gets a moment to drain, then the exit is reported.
  claude.on('exit', (code) => void setTimeout(() => finish(code ?? -1), EXIT_DRAIN_MS).unref());
  claude.on('close', (code) => finish(code ?? -1));

  const unauthed = new Map<net.Socket, number>(); // socket -> connect time; insertion order = age
  const server = net.createServer((c) => {
    let authed = false;
    let buf = '';
    const hostNonce = nonce();
    const first = unauthed.entries().next().value;
    const decision = preauthAdmit(unauthed.size, first?.[1], Date.now(), PREAUTH_MAX_SOCKETS, PREAUTH_EVICT_MS);
    if (decision === 'refuse') {
      note('connection refused: pre-auth table full');
      return void c.destroy(); // table full of fresh handshakes: refuse the newcomer
    }
    if (decision === 'evict' && first) {
      unauthed.delete(first[0]); // not waiting for its close event, or a burst could overfill the table
      note('stale pre-auth connection evicted');
      first[0].destroy();
    }
    unauthed.set(c, Date.now());
    const settle = () => unauthed.delete(c);
    c.setEncoding('utf8');
    const deadline = setTimeout(() => {
      if (authed) return;
      note('handshake timed out');
      c.destroy();
    }, AUTH_MS);
    c.on('error', (e) => note('socket error', e.message));
    c.write(JSON.stringify({ n: hostNonce }) + '\n');
    c.on('close', () => {
      settle();
      clearTimeout(deadline);
      if (client === c) client = null;
    });
    c.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let f: { a?: string; n?: string; i?: string; k?: number; ak?: number };
        try {
          f = JSON.parse(l);
        } catch {
          if (l.trim()) note(authed ? 'malformed frame from runner' : 'malformed pre-auth frame');
          continue;
        }
        if (typeof f !== 'object' || f === null) {
          note(authed ? 'malformed frame from runner' : 'malformed pre-auth frame');
          continue;
        }
        if (!authed) {
          if (typeof f.n !== 'string' || !sameProof(f.a, proof(secret, 'runner', hostNonce, f.n, cfg.pipe))) {
            note('runner proof rejected');
            return void c.destroy();
          }
          authed = true;
          settle();
          clearTimeout(deadline);
          if (client) client.destroy(); // newest runner wins
          client = c;
          acked = false;
          c.write(JSON.stringify({ a: proof(secret, 'host', hostNonce, f.n, cfg.pipe) }) + '\n');
          c.write(JSON.stringify({ h: { busy, pid: process.pid, claudePid: claude.pid ?? 0, bg: lastBg } }) + '\n');
          if (dropped) c.write(JSON.stringify({ w: `replay buffer dropped ${dropped} bytes` }) + '\n');
          for (const s of buffered) c.write(s + '\n');
          c.write(JSON.stringify({ r: 1 }) + '\n'); // the buffer is kept until the runner answers {ak:1}
          if (exited !== null) setTimeout(bye, 2000).unref();
        } else if (f.ak) {
          if (client === c) {
            acked = true; // shortcut: frames written live between the replay marker and the ack are dropped with it
            buffered = [];
            size = 0;
            dropped = 0;
          }
        } else if (typeof f.i === 'string') {
          if (f.i.includes('"type":"user"')) busy = true;
          claude.stdin.write(f.i);
        } else if (f.k) {
          if (claude.pid) killTree(claude.pid, (m) => emit({ w: `kill of claude pid ${claude.pid} failed: ${m}` }));
          setTimeout(bye, 1000).unref();
        }
      }
      if (!authed && buf.length > PREAUTH_MAX_BYTES) {
        note('oversized pre-auth input');
        c.destroy(); // unparsed leftover only
      }
    });
  });
  server.on('error', (e) => die(`pipe server error: ${e.message}`));
  server.listen(cfg.pipe, () => {
    if (!isWin) fs.chmodSync(cfg.pipe, 0o600);
  });
}

main();
