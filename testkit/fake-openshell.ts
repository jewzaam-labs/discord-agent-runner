// Offline stand-in for the `openshell` CLI (the sandbox get/create/exec/delete calls the openshell backend makes).
// env FAKE_OS_STATE: one folder per sandbox (files/ = its /sandbox, pids/ = running exec commands) plus calls.log, one JSON line per
// call (args only, no stdin). FAKE_OS_CREATE_FAIL=1: `sandbox create` exits 1. The remote commands are recognised by shape:
// `sandbox list` prints the names, `sandbox upload` copies a local folder into the sandbox's files/.
//   pkill -f -- <id> | sh -c 'mkdir -p ... && cat > "$1"' sh <file> (stdin -> file) | sh -c 'cd "$1" ...; shift; exec "$@"' sh <cwd> <cmd...>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
  fs.rmSync(dir, { recursive: true, force: true });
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
  for (const f of fs.readdirSync(pids)) {
    if (!fs.readFileSync(path.join(pids, f), 'utf8').includes(cmd[3] ?? '\0')) continue;
    try {
      process.kill(Number(f));
    } catch {
      /* already gone */
    }
  }
  process.exit(0);
}
if (cmd[0] === 'sh' && cmd[2]?.startsWith('mkdir -p')) {
  const chunks: Buffer[] = [];
  process.stdin.on('data', (d: Buffer) => chunks.push(d));
  process.stdin.on('end', () => {
    const f = path.join(dir, 'files', cmd[4] ?? '');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, Buffer.concat(chunks));
  });
} else if (cmd[0] === 'sh' && cmd[2]?.startsWith('cd ')) {
  const rest = cmd.slice(5);
  const child = spawn(rest[0] ?? '', rest.slice(1), { stdio: 'inherit', env: { ...process.env, ...env } });
  fs.writeFileSync(path.join(pids, String(child.pid)), rest.join(' '));
  child.on('close', (code) => {
    fs.rmSync(path.join(pids, String(child.pid)), { force: true });
    process.exit(code ?? 1);
  });
} else fail('unexpected remote command: ' + cmd.join(' '));
