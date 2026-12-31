// Stand-in for the detached `setsid sh -c` wrapper of src/sandbox.ts START, used by fake-openshell.ts. Outlives the exec that started it.
// Usage: fake-supervisor.ts <session dir> <cwd> <cmd> [args...]. Writes pid, cpid and (when the command ends) exit into the dir; appends the
// command's stdout/stderr to out.log/err.log; feeds it whatever is appended to the `in` file (the FIFO of the real thing).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [dir = '.', cwd = '', cmd = '', ...args] = process.argv.slice(2);
const f = (n: string) => path.join(dir, n);
fs.writeFileSync(f('pid'), String(process.pid));
const child = spawn(cmd, args, {
  stdio: ['pipe', fs.openSync(f('out.log'), 'a'), fs.openSync(f('err.log'), 'a')],
  cwd: fs.existsSync(cwd) ? cwd : undefined,
});
fs.writeFileSync(f('cpid'), String(child.pid));
child.stdin?.on('error', () => {});
let off = 0;
const feed = setInterval(() => {
  const b = fs.readFileSync(f('in'));
  if (b.length > off) child.stdin?.write(b.subarray(off));
  off = b.length;
}, 20);
child.on('close', (code) => {
  clearInterval(feed);
  if (!fs.existsSync(f('exit'))) fs.writeFileSync(f('exit'), String(code ?? 1));
  process.exit(0);
});
