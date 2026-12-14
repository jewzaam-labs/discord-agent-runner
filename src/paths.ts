// Path policy: every path the runner accepts or emits is canonical (symlinks followed) and inside an allowed root,
// and never inside a quarantine folder.
import fs from 'node:fs';
import path from 'node:path';
import { isWin } from './platform.ts';

export class RunnerError extends Error {
  status: number;
  detail: string | undefined; // for the log only, never the response
  constructor(status: number, message: string, detail?: string) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

// One answer for every path refusal: distinct messages would tell a caller what exists outside the roots.
const refused = (detail: string): RunnerError => new RunnerError(400, 'path not allowed', detail);

const norm = (p: string) => (isWin ? p.toLowerCase() : p);

export function isInside(root: string, p: string): boolean {
  const r = path.relative(norm(root), norm(p));
  return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
}

export const realpath = (p: string): string => fs.realpathSync.native(p);

const tryReal = (p: string): string => {
  try {
    return realpath(p);
  } catch {
    return path.resolve(p);
  }
};

export class PathPolicy {
  roots: string[];
  quarantine: string[];
  constructor(roots: string[], quarantine: string[]) {
    this.quarantine = quarantine.map(tryReal);
    this.roots = roots.map((r) => {
      let real: string;
      try {
        real = realpath(r);
      } catch {
        throw new Error(`allowed root does not exist: ${r}`);
      }
      if (this.quarantine.some((q) => isInside(q, real)))
        throw new Error(`allowed root ${r} is inside a quarantine folder`);
      return real;
    });
  }

  allows(real: string): boolean {
    return this.roots.some((r) => isInside(r, real)) && !this.quarantine.some((q) => isInside(q, real));
  }

  /** Canonical absolute path of an existing directory or file inside the roots; throws RunnerError(400) otherwise. */
  canonical(p: unknown, kind: 'dir' | 'file'): string {
    if (typeof p !== 'string' || !p || p.includes('\0') || !path.isAbsolute(p))
      throw refused(`${kind} path must be absolute`);
    let real: string;
    let st: fs.Stats;
    try {
      real = realpath(p);
      st = fs.statSync(real);
    } catch {
      throw refused(`${kind} does not exist`);
    }
    if (kind === 'dir' ? !st.isDirectory() : !st.isFile())
      throw refused(`path is not a ${kind === 'dir' ? 'directory' : 'file'}`);
    if (!this.allows(real)) throw refused(`${kind} is outside the allowed roots`);
    return real;
  }
}
