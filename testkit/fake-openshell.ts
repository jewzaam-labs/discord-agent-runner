// Offline stand-in for the `openshell` CLI (the sandbox get/create/exec/delete calls the openshell backend makes).
// env FAKE_OS_STATE: one folder per sandbox (files/ = its /sandbox, pids/ = running exec commands) plus calls.log, one JSON line per
// call (args only, no stdin). FAKE_OS_CREATE_FAIL=1: `sandbox create` exits 1. The remote commands are recognised by shape:
// `sandbox list` prints the names, `sandbox upload` copies a local folder into the sandbox's files/.
// Remote scripts are recognised by their first line (#dar:start|status|watch|kill|send|scrub, see src/sandbox.ts) and emulated: start spawns a detached
// fake-supervisor.ts that owns the fake claude, so the claude outlives the exec and the runner like the real one. Also: pkill -f -- <id> |
// tail -c +N <file> | cat <file> | sh -c 'mkdir -p ... && cat > "$1"' sh <file> (stdin -> file)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLACEHOLDER_ERE, PLACEHOLDER_REPLACEMENT } from '../src/scrub.ts';

const a = process.argv.slice(2);
const root = process.env.FAKE_OS_STATE ?? '.';
fs.mkdirSync(root, { recursive: true });
fs.appendFileSync(path.join(root, 'calls.log'), JSON.stringify(a) + '\n');
const fail = (m: string, code = 1): never => {
  process.stderr.write(m + '\n');
  process.exit(code);
};
const opt = (f: string) => a[a.indexOf(f) + 1] ?? '';
if (a[0] !== 'sandbox') fail('unknown command');
const verb = a[1];
const name =
  verb === 'list'
    ? ''
    : verb === 'upload'
      ? (a[2] ?? '')
      : verb === 'get' || verb === 'delete'
        ? (a[2] ?? '')
        : opt(verb === 'create' ? '--name' : '-n');
const dir = path.join(root, name);
const exists = fs.existsSync(dir);

if (verb === 'list') {
  for (const n of fs.readdirSync(root)) if (n.startsWith('dar-')) console.log(n + '  Ready');
  process.exit(0);
}
if (verb === 'upload') {
  // upload <name> --no-git-ignore <local dir> <dest>: the files of the local dir land under dest
  if (!exists) fail('sandbox not found');
  const [from, to] = a.slice(-2);
  fs.cpSync(from ?? '', path.join(dir, 'files', (to ?? '').replace(/^[A-Za-z]:/, '')), { recursive: true });
  process.exit(0);
}
if (verb === 'create') {
  if (process.env.FAKE_OS_CREATE_FAIL) fail('create refused');
  // OpenShell 0.1.13: "name exceeds maximum length (25 > 19)"
  if (name.length > 19) fail(`name exceeds maximum length (${name.length} > 19)`);
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name)) fail('invalid name');
  if (exists) fail('sandbox already exists');
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'pids'));
  process.exit(0);
}
if (verb === 'delete') {
  if (!exists) fail('not found');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }); // the claude of the sandbox may still hold its logs open (Windows)
  process.exit(0);
}
if (verb !== 'exec') fail('unknown verb');
if (!exists) fail('sandbox not found');

const cmd = a.slice(a.indexOf('--') + 1);
const env: Record<string, string> = {};
a.forEach((x, i) => {
  if (x === '--env') {
    const [k, ...v] = (a[i + 1] ?? '').split('=');
    env[k ?? ''] = v.join('=');
  }
});
const pids = path.join(dir, 'pids');
if (cmd[0] === 'pkill') {
  for (const f of fs.existsSync(pids) ? fs.readdirSync(pids) : []) {
    if (!fs.readFileSync(path.join(pids, f), 'utf8').includes(cmd[3] ?? '\0')) continue;
    try {
      process.kill(Number(f));
    } catch {
      /* already gone */
    }
  }
  process.exit(0);
}
const rdir = (d: string) => path.join(dir, 'files', d);
const num = (p: string): number => Number(fs.readFileSync(p, 'utf8').trim());
const alive = (d: string): boolean => {
  try {
    if (fs.existsSync(path.join(d, 'exit'))) return false;
    process.kill(num(path.join(d, 'pid')), 0);
    return true;
  } catch {
    return false;
  }
};
const script = cmd[0] === 'sh' && cmd[1] === '-c' ? (cmd[2] ?? '') : '';
if (script.startsWith('#dar:start')) {
  const [, , , , d = '', cwd = '', ...run] = cmd;
  const sd = rdir(d);
  fs.mkdirSync(sd, { recursive: true });
  for (const n of ['pid', 'exit', 'cpid']) fs.rmSync(path.join(sd, n), { force: true });
  for (const n of ['out.log', 'err.log', 'in']) fs.writeFileSync(path.join(sd, n), '');
  const sup = spawn(
    process.execPath,
    [fileURLToPath(new URL('./fake-supervisor.ts', import.meta.url)), sd, cwd, ...run],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ...env },
    },
  );
  sup.unref();
  const t0 = Date.now();
  setInterval(() => {
    if (fs.existsSync(path.join(sd, 'cpid'))) process.exit(0);
    if (Date.now() - t0 > 5000) fail('claude did not start');
  }, 10);
} else if (script.startsWith('#dar:status')) {
  const sd = rdir(cmd[4] ?? '');
  const ex = path.join(sd, 'exit');
  console.log(fs.existsSync(ex) ? 'exit ' + fs.readFileSync(ex, 'utf8').trim() : alive(sd) ? 'alive' : 'none');
} else if (script.startsWith('#dar:send')) {
  const chunks: Buffer[] = [];
  process.stdin.on('data', (d: Buffer) => chunks.push(d));
  process.stdin.on('end', () => fs.appendFileSync(path.join(rdir(cmd[4] ?? ''), 'in'), Buffer.concat(chunks)));
} else if (script.startsWith('#dar:scrub')) {
  // the transcripts of session <id> under <sandbox>/.claude/projects: same pattern as the real script, one count per changed file
  const id = cmd[4] ?? '';
  const re = new RegExp(PLACEHOLDER_ERE, 'g');
  const walk = (d: string): string[] =>
    !fs.existsSync(d)
      ? []
      : fs
          .readdirSync(d, { withFileTypes: true })
          .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(rdir('/sandbox/.claude/projects')).map((x) => x.split(path.sep).join('/'))) {
    if (!f.endsWith('.jsonl') || !(f.endsWith(`/${id}.jsonl`) || f.includes(`/${id}/`))) continue;
    const t = fs.readFileSync(f, 'utf8');
    const n = t.match(re)?.length ?? 0;
    if (n) {
      fs.writeFileSync(f, t.replace(re, PLACEHOLDER_REPLACEMENT));
      console.log(n);
    }
  }
} else if (script.startsWith('#dar:kill')) {
  const sd = rdir(cmd[4] ?? '');
  if (alive(sd)) {
    for (const n of ['pid', 'cpid'])
      try {
        process.kill(num(path.join(sd, n)));
      } catch {
        /* gone */
      }
    fs.writeFileSync(path.join(sd, 'exit'), '143');
  }
} else if (script.startsWith('#dar:watch')) {
  // follow out.log from byte N-1 until the process has ended, then once more
  const sd = rdir(cmd[4] ?? '');
  let off = Number(cmd[5]) - 1;
  const pump = () => {
    const b = fs.readFileSync(path.join(sd, 'out.log'));
    if (b.length > off) process.stdout.write(b.subarray(off));
    off = b.length;
  };
  const timer = setInterval(() => {
    pump();
    if (!alive(sd)) {
      pump();
      clearInterval(timer);
    }
  }, 20);
} else if (script.startsWith('#dar:file')) {
  // emulates FETCH (src/sandbox-files.ts): exit 3 missing, 4 outside the roots, 5 not a regular file, 7 empty; prints base64
  const [p = '', ...roots] = cmd.slice(4);
  const base = fs.realpathSync(path.join(dir, 'files'));
  let real: string;
  try {
    real = fs.realpathSync(path.join(base, p));
  } catch {
    process.exit(3);
  }
  const f = '/' + path.relative(base, real).split(path.sep).join('/');
  if (!roots.some((r) => f.startsWith(r + '/'))) process.exit(4);
  if (!fs.statSync(real).isFile()) process.exit(5);
  const b = fs.readFileSync(real);
  if (!b.length) process.exit(7);
  process.stdout.write(b.toString('base64'));
} else if (cmd[0] === 'tail' || cmd[0] === 'cat') {
  const b = fs.readFileSync(path.join(dir, 'files', cmd.at(-1) ?? ''));
  process.stdout.write(cmd[0] === 'tail' ? b.subarray(Number((cmd[2] ?? '+1').slice(1)) - 1) : b);
} else if (cmd[0] === 'sh' && cmd[2]?.startsWith('mkdir -p')) {
  const chunks: Buffer[] = [];
  process.stdin.on('data', (d: Buffer) => chunks.push(d));
  if (process.env.FAKE_OS_PUSH_FAIL && (cmd[4] ?? '').startsWith('/sandbox/in/')) process.exit(1); // an unpushable staged file
  process.stdin.on('end', () => {
    const f = path.join(dir, 'files', cmd[4] ?? '');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, Buffer.concat(chunks));
  });
} else fail('unexpected remote command: ' + cmd.join(' '));
