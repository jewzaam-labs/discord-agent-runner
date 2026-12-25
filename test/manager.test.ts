// Manager: a session whose host is recorded but not attached never gets a second host while the old one's state is unknown.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { probes, secretPath, type Proc } from '../src/host-client.ts';
import { Manager } from '../src/manager.ts';
import { waitUntil } from '../testkit/harness.ts';

class FakeProc extends EventEmitter {
  host = { sessionId: 'sid', pid: 5, startTime: '1', owner: 'me', pipe: 'p' };
  write() {}
  kill() {}
  detach() {}
}

function setup(queue: { text: string }[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-mgr-'));
  const host = { sessionId: 'sid', pid: 42, startTime: 'x', owner: 'me', pipe: path.join(dir, 'none.sock'), gen: 'g' };
  const rec = { key: 'k1', sessionId: 'sid', model: 'sonnet', cwd: dir, appendSystemPrompt: '', started: true, host };
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{ ...rec, queue }] }));
  fs.mkdirSync(path.join(dir, 'hosts'));
  fs.writeFileSync(secretPath(dir, 'sid', 'g'), 's');
  const launches: boolean[] = [];
  const logs: string[] = [];
  const m = new Manager({
    config: { cap: 5, idleMinutes: 1 },
    store: { append: () => ({ seq: 1 }) },
    logger: { write: (_l: string, msg: string) => void logs.push(msg), reserve: () => 1 },
    policy: { canonical: (p: string) => p },
    stateDir: dir,
    owner: 'me',
    launch: (_s: unknown, resume: boolean) => (launches.push(resume), new FakeProc() as unknown as Proc),
  } as unknown as ConstructorParameters<typeof Manager>[0]);
  return { m, launches, logs, s: m.get('k1') };
}

const withLookup = async (lookup: typeof probes.lookup, fn: () => Promise<void>) => {
  const real = probes.lookup;
  probes.lookup = lookup;
  try {
    await fn();
  } finally {
    probes.lookup = real;
  }
};

test('a stored cwd the path policy now refuses is spawn_failed and nothing is launched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-mgr-'));
  const rec = {
    key: 'k',
    sessionId: 'k',
    model: 'sonnet',
    cwd: dir,
    appendSystemPrompt: '',
    started: false,
    queue: [],
  };
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [rec] }));
  const launches: string[] = [];
  const errors: unknown[] = [];
  const m = new Manager({
    config: { cap: 1, idleMinutes: 1 },
    store: {
      append: (_k: string, type: string, f: unknown) => (type === 'session.error' && errors.push(f), { seq: 1 }),
    },
    logger: { write: () => 1, reserve: () => 1 },
    policy: {
      canonical: () => {
        throw new Error('dir is outside the allowed roots');
      },
    },
    stateDir: dir,
    owner: 'me',
    launch: (s: { key: string }) => (launches.push(s.key), new FakeProc() as unknown as Proc),
  } as unknown as ConstructorParameters<typeof Manager>[0]);
  m.message('k', { text: 'hi' });
  assert.deepEqual(launches, []);
  assert.deepEqual(errors, [{ code: 'spawn_failed', logRef: '1' }]);
  assert.match(fs.readFileSync(path.join(dir, 'hosts', 'k.log'), 'utf8'), /outside the allowed roots/);
});

test('host state unknown: the message stays queued and no second host is launched', async () => {
  const t = setup();
  await withLookup(
    () => Promise.reject(new Error('lookup broke')),
    async () => {
      assert.equal(t.m.message('k1', { text: 'hi' }), 1);
      await waitUntil(() => t.logs.some((l) => /still unknown/.test(l)));
      assert.deepEqual(t.launches, []);
      assert.equal(t.s.rec.queue.length, 1);
      assert.ok(t.s.rec.host, 'host record kept');
    },
  );
});

test('host now gone: the queued message launches normally', async () => {
  const t = setup();
  await withLookup(
    () => Promise.resolve(null),
    async () => {
      t.m.message('k1', { text: 'hi' });
      await waitUntil(() => t.launches.length === 1);
      assert.deepEqual(t.launches, [true]);
      assert.equal(t.s.rec.queue.length, 0);
    },
  );
});

test('host alive: reattach instead of launching, and the queue is delivered to it', async () => {
  const t = setup();
  await withLookup(
    () => Promise.resolve({ startTime: 'x', owner: 'me' }),
    async () => {
      t.m.message('k1', { text: 'hi' });
      await waitUntil(() => t.s.live && t.s.rec.queue.length === 0);
      assert.deepEqual(t.launches, []);
      t.s.detach();
    },
  );
});

test('a reattach delivers messages that were queued before the restart, in order', async () => {
  const t = setup([{ text: 'first' }, { text: 'second' }]);
  await withLookup(
    () => Promise.resolve({ startTime: 'x', owner: 'me' }),
    async () => {
      await t.m.reattachAll();
      assert.ok(t.s.live);
      assert.deepEqual(t.s.rec.queue, []);
      assert.deepEqual(t.launches, []);
      t.s.detach();
    },
  );
});

test('at the cap a failed launch leaves the idle session live; a successful one evicts it afterwards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-mgr-'));
  const rec = (key: string) => ({
    key,
    sessionId: key,
    model: 'sonnet',
    cwd: dir,
    appendSystemPrompt: '',
    started: false,
    queue: [],
  });
  fs.writeFileSync(
    path.join(dir, 'sessions.json'),
    JSON.stringify({ version: 1, sessions: [rec('idle'), rec('new')] }),
  );
  fs.mkdirSync(path.join(dir, 'hosts'));
  let fail = false;
  const m = new Manager({
    config: { cap: 1, idleMinutes: 1 },
    store: { append: () => ({ seq: 1 }) },
    logger: { write: () => 1, reserve: () => 1 },
    policy: { canonical: (p: string) => p },
    stateDir: dir,
    owner: 'me',
    launch: (s: { key: string }) => {
      if (s.key === 'new' && fail) throw new Error('boom');
      return new FakeProc() as unknown as Proc;
    },
  } as unknown as ConstructorParameters<typeof Manager>[0]);
  m.message('idle', { text: 'hi' });
  const idle = m.get('idle');
  idle.turn = false; // idle: live with no turn running
  assert.equal(idle.state, 'stopped');
  fail = true;
  m.message('new', { text: 'x' });
  assert.ok(!m.get('new').live);
  assert.ok(idle.live, 'failed launch must not evict the idle session');
  fail = false;
  m.settled();
  assert.ok(m.get('new').live);
  assert.ok(!idle.live, 'evicted once the new launch succeeded');
  m.killAll();
});

test('at the cap a session with background work is never the eviction victim', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-mgr-'));
  const rec = (key: string) => ({
    key,
    sessionId: key,
    model: 'sonnet',
    cwd: dir,
    appendSystemPrompt: '',
    started: false,
    queue: [],
  });
  fs.writeFileSync(
    path.join(dir, 'sessions.json'),
    JSON.stringify({ version: 1, sessions: [rec('busy'), rec('idle'), rec('new')] }),
  );
  fs.mkdirSync(path.join(dir, 'hosts'));
  const procs: FakeProc[] = [];
  const m = new Manager({
    config: { cap: 2, idleMinutes: 1 },
    store: { append: () => ({ seq: 1 }) },
    logger: { write: () => 1, reserve: () => 1 },
    policy: { canonical: (p: string) => p },
    stateDir: dir,
    owner: 'me',
    launch: () => {
      const p = new FakeProc();
      procs.push(p);
      return p as unknown as Proc;
    },
  } as unknown as ConstructorParameters<typeof Manager>[0]);
  const result = { type: 'result', subtype: 'success', is_error: false, result: '' };
  const send = (p: FakeProc, o: object) => p.emit('out', JSON.stringify(o) + '\n');
  m.message('busy', { text: 'a' }); // the least recently active
  m.message('idle', { text: 'b' });
  send(procs[0]!, result);
  send(procs[0]!, { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't' }] });
  send(procs[1]!, result); // newer activity than busy
  m.message('new', { text: 'c' });
  assert.ok(m.get('busy').live, 'background work keeps its session');
  assert.ok(!m.get('idle').live, 'the idle session is the victim');
  send(procs[0]!, { type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  m.killAll();
});

test('a reattach that resolves after a stop does not wire the killed host back in', async () => {
  const t = setup();
  const dir = t.m.o.stateDir;
  const secret = secretPath(dir, 'sid', 'g');
  let release!: () => void;
  let calls = 0;
  await withLookup(
    // call 1 is the reattach, held open; later calls (the kill by pid of the unattached host) find the pid gone
    () =>
      ++calls === 1 ? new Promise((r) => (release = () => r({ startTime: 'x', owner: 'me' }))) : Promise.resolve(null),
    async () => {
      const done = t.m.reattachAll();
      await waitUntil(() => calls === 1);
      t.m.stop('k1');
      await waitUntil(() => !fs.existsSync(secret)); // killHostByPid finished and removed the secret
      fs.writeFileSync(secret, 's'); // so that the late reattach gets as far as a connection
      release();
      await done;
      assert.equal(t.s.live, false);
      assert.equal(t.s.rec.host, null);
      assert.deepEqual(t.launches, []);
      assert.ok(!t.logs.includes('reattached host'));
    },
  );
});

test('a failing sessions.json save is logged once until a save succeeds again', () => {
  const t = setup();
  const file = path.join(t.m.o.stateDir, 'sessions.json');
  const errors = () => t.logs.filter((l) => l === 'sessions.json not saved; state is kept in memory').length;
  fs.rmSync(file);
  fs.mkdirSync(file); // a folder where the file belongs: the rename fails
  t.m.save();
  t.m.save();
  assert.equal(errors(), 1);
  fs.rmdirSync(file);
  t.m.save();
  assert.ok(fs.statSync(file).isFile());
  fs.rmSync(file);
  fs.mkdirSync(file);
  t.m.save();
  assert.equal(errors(), 2, 'logged again after a success');
});

test('a host log that cannot be written is reported once, never with the text', () => {
  const t = setup();
  const log = path.join(t.m.o.stateDir, 'hosts', 'sid.log');
  fs.mkdirSync(log); // a folder where the log file belongs
  const deps = t.s.deps;
  deps.hostNote(t.s, 'stderr', 'SECRET-TEXT');
  deps.hostNote(t.s, 'stderr', 'SECRET-TEXT');
  assert.equal(t.logs.filter((l) => l === 'host log not written; detail lost').length, 1);
});
