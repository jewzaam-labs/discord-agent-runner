// Local JSON-lines log with a monotonic logId. Raw stderr and other details live here, never in events.
import fs from 'node:fs';
import path from 'node:path';

export interface LogFields {
  key?: string;
  sessionId?: string;
  seq?: number;
  [k: string]: unknown;
}

export type Level = 'debug' | 'info' | 'warn' | 'error';
const RANK: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export const MAX_BYTES = 10 * 1024 * 1024;
/** runner.log gets only this summary of Claude stderr; the full text goes to the owner-only host log. */
export function stderrSummary(text: string): { stderrFirst: string; stderrBytes: number } {
  const t = text.trim();
  return { stderrFirst: t.split('\n')[0]!.trimEnd().slice(0, 120), stderrBytes: Buffer.byteLength(text) };
}

/** Same for a failed turn's result text. */
export function resultSummary(text: string): { resultFirst: string; resultBytes: number } {
  const { stderrFirst, stderrBytes } = stderrSummary(text);
  return { resultFirst: stderrFirst, resultBytes: stderrBytes };
}

/** One short line for the hub and runner.log (first line of a result, last line of stderr): credential-looking values masked, at most 200 chars. Pass an error text or stderr, never prompt content. */
export function errorReason(text: string, last = false): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return ((last ? lines.at(-1) : lines[0]) ?? '')
    .replace(/(sk-|ghp_|gho_|ghs_|github_pat_)[\w-]+/g, '$1***')
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]+/gi, '$1 ***')
    .replace(/[A-Za-z0-9_-]{32,}/g, '***')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
}

const KEEP = 5;
const TAIL_BYTES = 64 * 1024;

export class Logger {
  file: string;
  last = 0;
  quiet: boolean;
  /** Entries below this level are neither written to the file nor echoed (--debug: 'debug', --quiet: 'warn'). */
  level: Level;
  /** quiet: no stderr echo at all. opts.file: log file instead of <dir>/runner.log. */
  constructor(dir: string, quiet = false, opts: { level?: Level; file?: string } = {}) {
    this.file = opts.file ?? path.join(dir, 'runner.log');
    this.quiet = quiet;
    this.level = opts.level ?? 'info';
    // The newest entries hold the highest id, except that a reserved id may be written after its successors.
    // runner.log.1 is read too: a restart right after a rotation finds runner.log empty.
    for (const f of [this.file, `${this.file}.1`]) {
      try {
        const fd = fs.openSync(f, 'r');
        try {
          const len = Math.min(fs.fstatSync(fd).size, TAIL_BYTES);
          const b = Buffer.alloc(len);
          fs.readSync(fd, b, 0, len, fs.fstatSync(fd).size - len);
          for (const l of b.toString('utf8').split('\n')) {
            try {
              const id = (JSON.parse(l) as { logId?: unknown }).logId;
              if (Number.isSafeInteger(id)) this.last = Math.max(this.last, id as number); // a foreign value must not poison the counter
            } catch {
              /* torn line */
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        /* missing file */
      }
    }
  }

  private rotate(): void {
    try {
      if (fs.statSync(this.file).size < MAX_BYTES) return;
      fs.rmSync(`${this.file}.${KEEP}`, { force: true });
      for (let i = KEEP - 1; i >= 1; i--)
        if (fs.existsSync(`${this.file}.${i}`)) fs.renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
      fs.renameSync(this.file, `${this.file}.1`);
    } catch (e) {
      // Keep appending, but say so once: a log that cannot rotate grows without bound.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && !this.rotateFailed) {
        this.rotateFailed = true;
        process.stderr.write(`${new Date().toISOString()} warn log rotation failed (${(e as Error).message})\n`);
      }
    }
  }
  private rotateFailed = false;

  /** Reserve an id so an event can carry it before the entry (which then also carries the event's seq) is written. */
  reserve(): number {
    return ++this.last;
  }

  write(level: Level, msg: string, fields: LogFields = {}, logId = this.reserve()): number {
    if (RANK[level] < RANK[this.level]) return logId;
    // The reserved keys come first in the line and win: a caller field named logId, t, level or msg must not overwrite them.
    const reserved = { logId, t: new Date().toISOString(), level, msg };
    const entry = { ...reserved, ...fields, ...reserved };
    this.rotate();
    try {
      fs.appendFileSync(this.file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch (e) {
      // a logging failure must never take the runner down: degrade to stderr
      process.stderr.write(`${entry.t} error log write failed (${(e as Error).message}): ${level} ${msg}\n`);
      return logId;
    }
    if (!this.quiet) process.stderr.write(`${entry.t} ${level} ${msg}\n`);
    return logId;
  }
}
