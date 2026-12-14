// Replay buffer: every event, appended to events.jsonl in the state folder and mirrored in memory.
// Keeps the last 10,000 events or 24 h, whichever is more; nothing older than 7 days.
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from './log.ts';

export interface RunnerEvent {
  seq: number;
  t: string;
  key: string;
  type: string;
  [k: string]: unknown;
}

const DAY = 24 * 3600 * 1000;
export const MIN_EVENTS = 10000;

export class EventStore {
  events: RunnerEvent[] = [];
  lastSeq = 0;
  file: string;
  now: () => number;
  subscribers = new Set<(e: RunnerEvent) => void>();
  logger?: Logger;
  private persistFailing = false; // a write failure is logged once, until a write succeeds again
  constructor(dir: string, now: () => number = Date.now, logger?: Logger) {
    this.logger = logger;
    this.file = path.join(dir, 'events.jsonl');
    this.now = now;
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      let bad = 0;
      let firstBad = 0;
      text.split('\n').forEach((line, i) => {
        if (!line.trim()) return;
        try {
          const e = JSON.parse(line) as RunnerEvent;
          if (!(
            Number.isSafeInteger(e.seq) &&
            typeof e.t === 'string' &&
            typeof e.key === 'string' &&
            typeof e.type === 'string'
          ))
            throw new Error('not an event');
          this.events.push(e);
        } catch {
          if (!bad++) firstBad = i + 1;
        }
      });
      if (bad)
        this.logger?.write('warn', 'events.jsonl lines skipped (torn or invalid)', { lines: bad, firstLine: firstBad });
      // A torn last line has no newline: end it, or the next event would be appended onto it and be lost with it on the next load.
      if (text && !text.endsWith('\n')) this.endTornLine();
    } catch (err) {
      // Only a missing file is a first start; anything else means history exists that we could not read.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
        this.logger?.write('error', 'events.jsonl unreadable; starting with no events', {
          detail: (err as Error).message,
        });
    }
    this.lastSeq = this.events.at(-1)?.seq ?? 0;
    this.prune();
  }

  private endTornLine(): void {
    try {
      fs.appendFileSync(this.file, '\n', { mode: 0o600 });
    } catch (err) {
      this.logger?.write('warn', 'events.jsonl torn last line not terminated', { detail: (err as Error).message });
    }
  }

  append(key: string, type: string, fields: Record<string, unknown> = {}): RunnerEvent {
    const e: RunnerEvent = { ...fields, seq: ++this.lastSeq, t: new Date(this.now()).toISOString(), key, type };
    this.events.push(e);
    try {
      fs.appendFileSync(this.file, JSON.stringify(e) + '\n', { mode: 0o600 });
      this.persistFailing = false;
    } catch (err) {
      if (!this.persistFailing)
        this.logger?.write('warn', 'event not persisted; kept in memory', {
          seq: e.seq,
          detail: (err as Error).message,
        });
      this.persistFailing = true;
    }
    // One failing subscriber must not stop the others, or throw into the session event path that appended the event.
    for (const s of this.subscribers) {
      try {
        s(e);
      } catch (err) {
        this.logger?.write('warn', 'event subscriber failed', {
          seq: e.seq,
          detail: (err as Error)?.message ?? String(err),
        });
      }
    }
    return e;
  }

  /** Events after `since`, or null when `since` is older than the buffer (or newer than anything we issued): the client must resync. */
  replay(since: number): RunnerEvent[] | null {
    if (since > this.lastSeq) return null;
    const first = this.events[0]?.seq ?? this.lastSeq + 1;
    if (since < first - 1) return null;
    return this.events.filter((e) => e.seq > since);
  }

  prune(): void {
    const now = this.now();
    const n = this.events.length;
    const kept = this.events.filter((e, i) => {
      const age = now - Date.parse(e.t);
      return age <= 7 * DAY && (i >= n - MIN_EVENTS || age <= DAY);
    });
    if (kept.length === n) return;
    this.events = kept;
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, kept.map((e) => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.logger?.write('warn', 'event file prune failed', { detail: (err as Error).message });
    }
  }
}
