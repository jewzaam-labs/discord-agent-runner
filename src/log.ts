// Local JSON-lines log with a monotonic logId. Raw stderr and other details live here, never in events.
import fs from 'node:fs';
import path from 'node:path';

export interface LogFields {
  key?: string;
  sessionId?: string;
  seq?: number;
  [k: string]: unknown;
}

export class Logger {
  file: string;
  last = 0;
  quiet: boolean;
  constructor(dir: string, quiet = false) {
    this.file = path.join(dir, 'runner.log');
    this.quiet = quiet;
    try {
      // The newest entries hold the highest id, except that a reserved id may be written after its successors.
      const text = fs.readFileSync(this.file, 'utf8');
      for (const l of text.slice(-256 * 1024).split('\n')) {
        try {
          this.last = Math.max(this.last, (JSON.parse(l) as { logId?: number }).logId ?? 0);
        } catch {
          /* torn line */
        }
      }
    } catch {
      /* first start */
    }
  }

  /** Reserve an id so an event can carry it before the entry (which then also carries the event's seq) is written. */
  reserve(): number {
    return ++this.last;
  }

  write(level: 'info' | 'warn' | 'error', msg: string, fields: LogFields = {}, logId = this.reserve()): number {
    const entry = { logId, t: new Date().toISOString(), level, msg, ...fields };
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
