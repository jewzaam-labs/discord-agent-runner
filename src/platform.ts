// OS specifics: per-user folders, owner-only permissions, process identity. Windows and Linux only.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const isWin = process.platform === 'win32';

/** Remove a file; a failure (locked, permissions) is reported to `onFail` instead of thrown into an event or API path. */
export function rmQuiet(file: string, onFail: (msg: string) => void): void {
  try {
    fs.rmSync(file, { force: true });
  } catch (e) {
    onFail(`cannot remove ${file}: ${(e as Error).message}`);
  }
}
const APP = 'discord-agent-runner';

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DISCORD_AGENT_RUNNER_CONFIG_DIR) return path.resolve(env.DISCORD_AGENT_RUNNER_CONFIG_DIR);
  if (isWin) return path.join(env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), APP);
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), APP);
}

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DISCORD_AGENT_RUNNER_STATE_DIR) return path.resolve(env.DISCORD_AGENT_RUNNER_STATE_DIR);
  if (isWin) return path.join(env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), APP);
  return path.join(os.homedir(), '.local', 'state', APP);
}

export function run(file: string, args: string[], timeout = 15000): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      resolve({ code, stdout: String(stdout ?? '') });
    });
  });
}

const ACL_TOOL = 'icacls';
const winUser = () => `${process.env.USERDOMAIN ?? os.hostname()}\\${os.userInfo().username}`;

/** Make `p` (file or folder) accessible to the current user only. Folders are restricted before files are created in them. */
export async function restrictToOwner(p: string): Promise<void> {
  const dir = fs.statSync(p).isDirectory();
  if (!isWin) return fs.chmodSync(p, dir ? 0o700 : 0o600);
  const r = await run(ACL_TOOL, [p, '/inheritance:r', '/grant:r', `${winUser()}:${dir ? '(OI)(CI)F' : 'F'}`]);
  if (r.code !== 0) throw new Error(`cannot restrict ${p} to the current user (${ACL_TOOL} exit ${r.code})`);
}

/** ACL entries (principal names) of a path on Windows, from the ACL tool's output. */
export function parseAcl(out: string, p: string): string[] {
  const names: string[] = [];
  for (const raw of out.split(/\r?\n/)) {
    let line = raw.trim();
    if (line.toLowerCase().startsWith(p.toLowerCase())) line = line.slice(p.length).trim();
    if (!line || /^Successfully processed|^Failed processing/i.test(line)) continue;
    const m = /^(.+?):\([^)]*\)/.exec(line);
    if (m?.[1]) names.push(m[1]);
  }
  return names;
}

/** Throws unless only the current user can access `p`. */
export async function assertOwnerOnly(p: string): Promise<void> {
  if (!isWin) {
    const st = fs.statSync(p);
    if ((st.mode & 0o077) !== 0)
      throw new Error(`${p} is accessible to other users (mode ${(st.mode & 0o777).toString(8)})`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid())
      throw new Error(`${p} is not owned by the current user`);
    return;
  }
  const r = await run(ACL_TOOL, [p]);
  if (r.code !== 0) throw new Error(`cannot read the ACL of ${p} (${ACL_TOOL} exit ${r.code})`);
  const me = winUser().toLowerCase();
  const names = parseAcl(r.stdout, p);
  const others = names.filter((n) => n.toLowerCase() !== me);
  if (others.length || !names.length)
    throw new Error(`${p} grants access to others: ${others.join(', ') || 'unreadable ACL'}`);
}

export async function ensureOwnerDir(dir: string): Promise<void> {
  const existed = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existed) await restrictToOwner(dir);
  await assertOwnerOnly(dir);
}

export interface ProcInfo {
  startTime: string;
  owner: string;
}

/** Identity of a process (start time and owner), or null when it does not exist. Used to verify a session host before reattaching. */
export const processInfo = (pid: number): Promise<ProcInfo | null> => lookupProcess(pid).catch(() => null);

/** Like processInfo, but null means the pid is confirmed absent; a failed lookup throws. */
export async function lookupProcess(pid: number): Promise<ProcInfo | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!isWin) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return { startTime: fields[19] ?? '', owner: String(fs.statSync(`/proc/${pid}`).uid) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }
  const script =
    `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if (-not $p) { exit 3 }; ` +
    `$o = Invoke-CimMethod -InputObject $p -MethodName GetOwner; [string]$p.CreationDate.ToFileTimeUtc() + '|' + $o.Domain + '\\' + $o.User`;
  // PowerShell start-up can take tens of seconds on a loaded machine: allow 45 s.
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 45000);
  if (r.code === 3) return null; // the script's "no such process"
  const [startTime, owner] = r.stdout.trim().split('|');
  if (r.code !== 0 || !startTime || !owner) throw new Error(`process lookup failed (exit ${r.code})`);
  return { startTime, owner: owner.toLowerCase() };
}

/** Kill a process tree. `onFail` hears about a kill that did not succeed (the process may still run); a process already gone is not a failure. */
export function killTree(pid: number, onFail: (msg: string) => void = () => {}): void {
  try {
    if (isWin)
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { timeout: 10000, windowsHide: true }, (e, _out, err) => {
        // taskkill exits 128 when the process no longer exists
        if (e && (e as { code?: unknown }).code !== 128)
          onFail(
            String(err || e.message)
              .trim()
              .slice(0, 200),
          );
      });
    else process.kill(-pid, 'SIGKILL');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') onFail((e as Error).message);
  }
}
