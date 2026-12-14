import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Logger, MAX_BYTES } from '../src/log.ts';
import { EventStore, MIN_EVENTS } from '../src/store.ts';

let tmp: string;
let n = 0;
const dir = () => {
  const d = path.join(tmp, String(++n));
  fs.mkdirSync(d, { recursive: true });
  return d;
};
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-store-'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const HOUR = 3600 * 1000;

test('events get increasing seq, replay returns what follows since, and survive a restart', () => {
  const d = dir();
  const s = new EventStore(d);
  const seen: number[] = [];
  s.subscribers.add((e) => seen.push(e.seq));
  const a = s.append('k', 'x', { n: 1 });
  s.append('k', 'y');
  s.append('k2', 'z');
  assert.deepEqual([a.seq, s.lastSeq], [1, 3]);
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(
    s.replay(1)?.map((e) => e.seq),
    [2, 3],
  );
  assert.deepEqual(s.replay(3), []);
  assert.equal(a.n, 1);
  assert.match(a.t, /^\d{4}-\d\d-\d\dT/);

  const again = new EventStore(d);
  assert.equal(again.lastSeq, 3);
  assert.deepEqual(
    again.replay(0)?.map((e) => e.type),
    ['x', 'y', 'z'],
  );
  assert.equal(again.append('k', 'w').seq, 4);
});

test('a since beyond the buffer (too old, or newer than ever issued) is null so the API can answer 410', () => {
  const s = new EventStore(dir());
  assert.deepEqual(s.replay(0), []);
  for (let i = 0; i < 5; i++) s.append('k', 't');
  s.events.splice(0, 3); // 4 and 5 remain
  assert.equal(s.replay(2), null);
  assert.deepEqual(
    s.replay(3)?.map((e) => e.seq),
    [4, 5],
  );
  assert.equal(s.replay(9), null);
});

test('a torn last line is ignored on load', () => {
  const d = dir();
  const s = new EventStore(d);
  s.append('k', 't');
  fs.appendFileSync(path.join(d, 'events.jsonl'), '{"seq":2,"t":');
  assert.equal(new EventStore(d).lastSeq, 1);
});

test('retention: the last 10,000 events or 24 h whichever is more, never past 7 days', () => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const d = dir();
  const s = new EventStore(d, () => now);
  s.append('k', 'ancient');
  now += 8 * 24 * HOUR - 2 * HOUR;
  s.append('k', 'old-but-few'); // 6 days + 22 h at the first prune
  now += 2 * HOUR;
  s.prune();
  assert.deepEqual(
    s.events.map((e) => e.type),
    ['old-but-few'],
    'older than 7 days is deleted',
  );
  now += 3 * HOUR; // old-but-few is now 3 h old: kept, it is within the last 10,000 events
  s.append('k', 'new');
  s.prune();
  assert.equal(s.events.length, 2);
  for (let i = 0; i < MIN_EVENTS; i++)
    s.events.push({ seq: 1000 + i, t: new Date(now - 2 * HOUR).toISOString(), key: 'k', type: 'bulk' });
  now += 30 * HOUR; // everything is older than 24 h, only the newest MIN_EVENTS stay
  s.prune();
  assert.equal(s.events.length, MIN_EVENTS);
  assert.equal(new EventStore(d, () => now).events.length, MIN_EVENTS);
});

test('the log has a monotonic logId that continues after a restart, with key, sessionId and seq on entries', () => {
  const d = dir();
  const l = new Logger(d, true);
  const ref = l.reserve();
  l.write('info', 'a');
  l.write('error', 'b', { key: 'k', sessionId: 's', seq: 7 }, ref);
  const l2 = new Logger(d, true);
  assert.equal(l2.write('warn', 'c'), 3);
  const lines = fs
    .readFileSync(path.join(d, 'runner.log'), 'utf8')
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x));
  assert.deepEqual(
    lines.map((x) => x.logId),
    [2, 1, 3],
  );
  assert.deepEqual([lines[1].key, lines[1].sessionId, lines[1].seq], ['k', 's', 7]);
});

test('a failing append or prune is logged and the in-memory buffer stays authoritative', () => {
  const d = dir();
  fs.mkdirSync(path.join(d, 'events.jsonl')); // appending to / replacing a directory fails
  const l = new Logger(d, true);
  let now = Date.now();
  const s = new EventStore(d, () => now, l);
  const e = s.append('k', 'x');
  assert.deepEqual(
    s.replay(0)?.map((v) => v.seq),
    [e.seq],
  );
  now += 8 * 24 * HOUR;
  s.prune();
  assert.equal(s.events.length, 0);
  const log = fs.readFileSync(path.join(d, 'runner.log'), 'utf8');
  assert.match(log, /event not persisted/);
  assert.match(log, /event file prune failed/);
});

test('the log rotates at the size limit, keeps 5 files, and logIds stay monotonic across rotation and restart', () => {
  const d = dir();
  const f = path.join(d, 'runner.log');
  const l = new Logger(d, true);
  fs.writeFileSync(f, ' '.repeat(MAX_BYTES - 1) + '\n');
  assert.equal(l.write('info', 'a'), 1);
  assert.ok(fs.existsSync(f + '.1'));
  assert.ok(fs.statSync(f).size < 1000);
  for (let i = 0; i < 7; i++) {
    fs.appendFileSync(f, ' '.repeat(MAX_BYTES));
    l.write('info', 'b');
  }
  assert.deepEqual(fs.readdirSync(d).sort(), [
    'runner.log',
    'runner.log.1',
    'runner.log.2',
    'runner.log.3',
    'runner.log.4',
    'runner.log.5',
  ]);
  const last = l.last;
  assert.equal(new Logger(d, true).last, last);
  // restart right after a rotation: runner.log is gone, the id comes from runner.log.1
  fs.renameSync(f, f + '.1');
  assert.equal(new Logger(d, true).last, last);
});

test('a torn last line is terminated on load: the next event survives a reload, and the skipped line is logged', () => {
  const d = dir();
  const l = new Logger(d, true);
  new EventStore(d, Date.now, l).append('k', 't');
  fs.appendFileSync(path.join(d, 'events.jsonl'), '{"seq":2,"t":');
  const s = new EventStore(d, Date.now, l);
  assert.equal(s.lastSeq, 1);
  s.append('k', 'u');
  assert.deepEqual(
    new EventStore(d).events.map((e) => e.type),
    ['t', 'u'],
  );
  const skipped = fs
    .readFileSync(l.file, 'utf8')
    .split('\n')
    .filter((x) => x.includes('lines skipped'));
  assert.equal(skipped.length, 1);
  assert.deepEqual([JSON.parse(skipped[0]!).lines, JSON.parse(skipped[0]!).firstLine], [1, 2]);
});

test('log fields cannot overwrite the reserved logId, t, level and msg', () => {
  const l = new Logger(dir(), true);
  const id = l.write('warn', 'real message', { logId: 999, t: 'x', level: 'error', msg: 'fake', extra: 1 });
  const e = JSON.parse(fs.readFileSync(l.file, 'utf8').trim());
  assert.deepEqual([e.logId, e.level, e.msg, e.extra], [id, 'warn', 'real message', 1]);
  assert.match(e.t, /^\d{4}-/);
});
