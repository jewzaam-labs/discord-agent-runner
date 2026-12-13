// Class-wide fixes from the review sweep: persisted state is validated, errors are logged not swallowed, no content in logs.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LineSplitter } from '../src/claude.ts';
import { hostLogPath, type Proc } from '../src/host-client.ts';
import { Logger } from '../src/log.ts';
import { Manager } from '../src/manager.ts';
import { Session, type SessionDeps, type SessionRecord } from '../src/session.ts';
import { EventStore } from '../src/store.ts';
import { newSession, startHarness, waitUntil } from '../testkit/harness.ts';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dar-sweep-'));
const validRec = (over: Record<string, unknown> = {}) => ({
  key: 'ok',
  sessionId: 'sid1',
  model: 'sonnet',
  cwd: os.tmpdir(),
  appendSystemPrompt: '',
  started: false,
  queue: [],
  ...over,
});

// ---- persisted state is re-validated before it reaches a path, a CLI argument or a kill

test('sessions.json records with an unsafe id, model, host gen or queue are skipped; valid ones load', async () => {
  const h = await startHarness({ cap: 1 });
  try {
    await h.restart(() => {
      const bad = [
        validRec({ key: 'a', sessionId: '../escape' }),
        validRec({ key: 'b', sessionId: '--resume' }),
        validRec({ key: 'c', model: '--dangerously-skip-permissions' }),
        validRec({ key: 'd', cwd: 5 }),
        validRec({ key: 'e', queue: [{ text: 5 }] }),
        validRec({
          key: 'f',
          sessionId: 'sidf',
          host: { sessionId: 'sidf', pid: 5, startTime: null, owner: null, pipe: 'p', gen: '../../x' },
        }),
        validRec({
          key: 'g',
          sessionId: 'sidg',
          host: { sessionId: 'other', pid: 5, startTime: null, owner: null, pipe: 'p' },
        }),
        validRec({
          key: 'h',
          sessionId: 'sidh',
          host: { sessionId: 'sidh', pid: 'x', startTime: null, owner: null, pipe: 'p' },
        }),
      ];
      fs.writeFileSync(
        path.join(h.stateDir, 'sessions.json'),
        JSON.stringify({ version: 1, sessions: [...bad, validRec()] }),
      );
    });
    assert.equal((await h.api('GET', '/v1/sessions')).json.length, 1);
    assert.equal((await h.api('GET', '/v1/sessions/ok')).status, 200);
    const log = fs.readFileSync(path.join(h.stateDir, 'runner.log'), 'utf8');
    assert.equal(log.match(/skipping invalid session record/g)?.length, 8);
  } finally {
    await h.cleanup();
  }
});

test('an unreadable sessions.json does not copy a snippet of its content into runner.log', async () => {
  const h = await startHarness({ cap: 1 });
  try {
    await h.restart(() => fs.writeFileSync(path.join(h.stateDir, 'sessions.json'), '{"queue":"TOPSECRETPROMPT'));
    const log = fs.readFileSync(path.join(h.stateDir, 'runner.log'), 'utf8');
    assert.match(log, /sessions\.json unreadable/);
    assert.ok(!log.includes('TOPSECRETPROMPT'));
  } finally {
    await h.cleanup();
  }
});

// ---- errors are logged, not swallowed; nothing throws into a caller

test('an events.jsonl that cannot be read is logged, not mistaken for a first start; foreign lines are ignored', () => {
  const dir = tmpDir();
  const writes: string[] = [];
  const logger = { write: (_l: string, msg: string) => void writes.push(msg) } as unknown as Logger;
  try {
    fs.mkdirSync(path.join(dir, 'events.jsonl')); // reading a directory fails with EISDIR, not ENOENT
    new EventStore(dir, Date.now, logger);
    assert.deepEqual(writes, ['events.jsonl unreadable; starting with no events']);
    new EventStore(tmpDir(), Date.now, logger); // a missing file is a first start: silent
    assert.equal(writes.length, 1);
    const d2 = tmpDir();
    fs.writeFileSync(
      path.join(d2, 'events.jsonl'),
      [
        'null',
        '{"seq":"7"}',
        '{"seq":1.5,"t":"x","key":"k","type":"t"}',
        JSON.stringify({ seq: 2, t: new Date().toISOString(), key: 'k', type: 't' }),
      ].join('\n'),
    );
    assert.deepEqual(
      new EventStore(d2).events.map((e) => e.seq),
      [2],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a throwing event subscriber is logged and does not stop the others or throw into the appender', () => {
  const dir = tmpDir();
  const writes: string[] = [];
  try {
    const s = new EventStore(dir, Date.now, {
      write: (_l: string, msg: string) => void writes.push(msg),
    } as unknown as Logger);
    const seen: number[] = [];
    s.subscribers.add(() => {
      throw new Error('boom');
    });
    s.subscribers.add((e) => seen.push(e.seq));
    assert.doesNotThrow(() => s.append('k', 't'));
    assert.deepEqual(seen, [1]);
    assert.deepEqual(writes, ['event subscriber failed']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a foreign logId in runner.log does not poison the id counter', () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'runner.log'), '{"logId":"abc"}\n{"logId":7}\n{"logId":1e999}\n');
    assert.equal(new Logger(dir, true).reserve(), 8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a claude output line over the limit is dropped and counted instead of buffered without bound', () => {
  const l = new LineSplitter(10);
  assert.deepEqual(l.push('abc\nde'), ['abc']);
  assert.equal(l.dropped, 0);
  assert.deepEqual(l.push('0123456789ABC'), []);
  assert.equal(l.dropped, 1);
  assert.deepEqual(l.push('rest\nok\n'), ['rest', 'ok']);
});

// ---- session event paths

class FakeProc extends EventEmitter {
  host = { sessionId: 's', pid: 1, startTime: '1', owner: 'me', pipe: 'p' };
  writes: string[] = [];
  write(s: string) {
    this.writes.push(s);
  }
  kill() {}
  detach() {}
}

function session(over: Partial<SessionDeps> = {}, queue: SessionRecord['queue'] = []) {
  const events: { type: string; [k: string]: unknown }[] = [];
  const logs: { msg: string; level?: string; [k: string]: unknown }[] = [];
  const procs: FakeProc[] = [];
  let launchThrows = false;
  const deps: SessionDeps = {
    emit: (_k, type, f) => void events.push({ type, ...f }),
    launch: () => {
      if (launchThrows) throw new Error('spawn EPERM');
      const p = new FakeProc();
      procs.push(p);
      return p as unknown as Proc;
    },
    fail: () => {},
    hostNote: () => {},
    checkFile: () => ({ ok: false, reason: 'outside the allowed roots' }),
    recheckHost: () => {},
    killHost: () => {},
    settled: () => {},
    save: () => {},
    log: (msg, fields, level) => void logs.push({ msg, level, ...fields }),
    idleMs: 60000,
    ...over,
  };
  const rec: SessionRecord = {
    key: 'k',
    sessionId: 's',
    model: 'sonnet',
    cwd: '/w',
    appendSystemPrompt: '',
    started: false,
    lastUserMessageAt: null,
    lastActivityAt: null,
    contextPercent: null,
    queue,
    host: null,
  };
  return { s: new Session(rec, deps), events, logs, procs, failLaunch: () => (launchThrows = true) };
}
const result = (text: string) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0 }) + '\n';

test('a refused [[file:]] delivery is logged without the path, besides the event', () => {
  const t = session();
  t.s.deliver('x');
  t.procs[0]!.emit('out', result('hi\n[[file:/etc/TOPSECRET]]'));
  assert.ok(t.events.some((e) => e.type === 'file.refused'));
  const l = t.logs.find((e) => e.msg === 'file delivery refused')!;
  assert.equal(l.level, 'warn');
  assert.ok(!JSON.stringify(l).includes('TOPSECRET'));
});

test('a throw while handling a claude output line is logged and does not escape the socket handler', () => {
  const t = session({
    checkFile: () => {
      throw new Error('policy exploded');
    },
  });
  t.s.deliver('x');
  assert.doesNotThrow(() => t.procs[0]!.emit('out', result('[[file:/a]]')));
  assert.ok(t.logs.some((e) => e.msg === 'failed to process a claude output line' && e.level === 'warn'));
});

test('messages requeued after a failed start retry keep redeliver, so message.accepted is not announced twice', () => {
  const t = session();
  t.s.deliver('hello');
  assert.equal(t.events.filter((e) => e.type === 'message.accepted').length, 1);
  t.failLaunch();
  t.procs[0]!.emit('err', 'Error: Session ID s is already in use.');
  t.procs[0]!.emit('close', 1);
  assert.deepEqual(t.s.rec.queue, [{ text: 'hello', redeliver: true }]);
});

// ---- queue order

test('a message for a live session that still has queued messages goes behind them', () => {
  const dir = tmpDir();
  try {
    const rec = validRec({ key: 'k1', sessionId: 'sid', cwd: dir, queue: [] });
    fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [rec] }));
    const procs: FakeProc[] = [];
    const m = new Manager({
      config: { cap: 1, idleMinutes: 1 },
      store: { append: () => ({ seq: 1 }) },
      logger: { write: () => 1, reserve: () => 1 },
      policy: { canonical: (p: string) => p },
      stateDir: dir,
      owner: 'me',
      launch: () => (procs.push(new FakeProc()), procs.at(-1) as unknown as Proc),
    } as unknown as ConstructorParameters<typeof Manager>[0]);
    m.message('k1', { text: 'first' });
    m.get('k1').rec.queue.push({ text: 'queued' }); // e.g. left over from before a reattach
    m.message('k1', { text: 'last' });
    const sent = procs[0]!.writes.map((w) => (JSON.parse(w) as { message: { content: string } }).message.content);
    assert.deepEqual(sent, ['first', 'queued', 'last']);
    assert.equal(m.get('k1').rec.queue.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- API and host edges (real runner)

test('delete answers 204 and stays deleted when a leftover file cannot be removed; attachments are capped', async () => {
  const h = await startHarness({ cap: 1 });
  try {
    await newSession(h, 'd1');
    const id = (await h.api('GET', '/v1/sessions/d1')).json.sessionId as string;
    const log = hostLogPath(h.stateDir, id);
    fs.mkdirSync(log, { recursive: true }); // a non-empty folder where the host log should be: rmSync throws
    fs.writeFileSync(path.join(log, 'x'), '');
    assert.equal((await h.api('DELETE', '/v1/sessions/d1')).status, 204);
    const saved = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'sessions.json'), 'utf8')) as {
      sessions: unknown[];
    };
    assert.equal(saved.sessions.length, 0);
    assert.match(fs.readFileSync(path.join(h.stateDir, 'runner.log'), 'utf8'), /cannot remove/);

    await newSession(h, 'a1');
    const r = await h.api('POST', '/v1/sessions/a1/messages', { text: 'x', attachments: Array(51).fill(h.root) });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /too many attachments/);
    // a refused path leaves a trace in the log, without the path itself
    const r2 = await h.api('POST', '/v1/sessions/a1/messages', {
      text: 'x',
      attachments: [path.join(os.tmpdir(), 'NOPE')],
    });
    assert.equal(r2.status, 400);
    const text = fs.readFileSync(path.join(h.stateDir, 'runner.log'), 'utf8');
    assert.match(text, /path refused/);
    assert.ok(!text.includes('NOPE'));
  } finally {
    await h.cleanup();
  }
});

test('the host logs a malformed pre-auth frame', async () => {
  const h = await startHarness({ cap: 1 });
  try {
    await newSession(h, 'm1');
    await h.api('POST', '/v1/sessions/m1/messages', { text: 'hi' });
    const read = () =>
      (
        JSON.parse(fs.readFileSync(path.join(h.stateDir, 'sessions.json'), 'utf8')) as {
          sessions: { sessionId: string; host: { pipe: string } | null }[];
        }
      ).sessions[0]!;
    await waitUntil(() => !!read().host);
    const rec = read();
    const hostLog = hostLogPath(h.stateDir, rec.sessionId);
    // the host may still be starting: connect (retrying) and write once its nonce frame arrives
    let c: net.Socket | undefined;
    await waitUntil(
      () =>
        new Promise<boolean>((resolve) => {
          const s = net.connect(rec.host!.pipe);
          s.on('error', () => resolve(false));
          s.once('data', () => {
            s.write('this is not json\n');
            c = s;
            resolve(true);
          });
        }),
    );
    await waitUntil(() => fs.existsSync(hostLog) && /malformed pre-auth frame/.test(fs.readFileSync(hostLog, 'utf8')));
    c?.destroy();
  } finally {
    await h.cleanup();
  }
});
