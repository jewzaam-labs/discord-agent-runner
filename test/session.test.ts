// The session state machine against a scripted Proc (no processes involved).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';
import type { Proc } from '../src/host-client.ts';
import { errorReason } from '../src/log.ts';
import { Session, type ErrorCode, type SessionDeps, type SessionRecord } from '../src/session.ts';

class FakeProc extends EventEmitter implements Proc {
  host = { sessionId: 's', pid: 1, startTime: '1', owner: 'me', pipe: 'p' };
  writes: any[] = [];
  killed = false;
  detached = false;
  reason?: string;
  write(s: string) {
    this.writes.push(JSON.parse(s));
  }
  kill() {
    this.killed = true;
  }
  detach() {
    this.detached = true;
  }
  out(o: object) {
    this.emit('out', JSON.stringify(o) + '\n');
  }
}

function setup(over: Partial<SessionRecord> = {}, idleMs = 60000, settleMs = 60000, foregroundLimitMs = 0) {
  const events: { type: string; [k: string]: unknown }[] = [];
  const procs: FakeProc[] = [];
  const launches: boolean[] = [];
  const fails: { code: ErrorCode; detail: string }[] = [];
  const logs: { msg: string; [k: string]: unknown }[] = [];
  const notes: { label: string; detail: string }[] = [];
  const ctl = { throwLaunch: false };
  const saves: number[] = []; // queue length at each save
  let settled = 0;
  let rechecks = 0;
  const killed: number[] = [];
  const deps: SessionDeps = {
    emit: (_k, type, fields) => void events.push({ type, ...fields }),
    launch: (_s, resume) => {
      if (ctl.throwLaunch) throw new Error('spawn EPERM');
      launches.push(resume);
      const p = new FakeProc();
      procs.push(p);
      return p;
    },
    fail: (_s, code, detail) => void fails.push({ code, detail }),
    hostNote: (_s, label, detail) => void notes.push({ label, detail }),
    checkFile: (p) =>
      p.startsWith('/ok') ? { ok: true, path: p } : { ok: false, reason: 'outside the allowed roots' },
    recheckHost: () => void rechecks++,
    killHost: (_s, host) => void killed.push(host.pid),
    settled: () => void settled++,
    save: () => void saves.push(rec.queue.length),
    log: (msg, fields, level) => void logs.push({ msg, level, ...fields }),
    idleMs,
    settleMs,
    foregroundLimitMs,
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
    queue: [],
    host: null,
    ...over,
  };
  const s = new Session(rec, deps);
  const types = () => events.map((e) => e.type);
  return {
    s,
    ctl,
    saves,
    events,
    procs,
    launches,
    fails,
    logs,
    notes,
    types,
    settled: () => settled,
    rechecks: () => rechecks,
    killed,
    proc: () => procs.at(-1)!,
  };
}

const result = (o: object = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'done',
  total_cost_usd: 0.5,
  modelUsage: { m: { contextWindow: 1000 } },
  usage: { input_tokens: 100 },
  ...o,
});
const assistant = (text: string, usage = { input_tokens: 200 }) => ({
  type: 'assistant',
  message: { model: 'm', content: [{ type: 'text', text }], usage },
});

test('start error: when the retry with the other flag cannot launch, messages are requeued and the turn ends in error', () => {
  const t = setup();
  t.s.deliver('hello');
  t.ctl.throwLaunch = true;
  t.proc().emit('err', 'Error: Session ID s is already in use.');
  t.proc().emit('close', 1);
  assert.deepEqual(
    t.fails.map((f) => f.code),
    ['spawn_failed'],
  );
  assert.deepEqual(t.s.rec.queue, [{ text: 'hello', redeliver: true }]);
  assert.equal(t.events.find((e) => e.type === 'turn.finished')?.result, 'error');
  assert.equal(t.s.live, false);
  assert.equal(t.s.state, 'pending');
});

test('a message starts the process with --session-id; the result ends the turn with events in order', () => {
  const t = setup();
  assert.equal(t.s.state, 'stopped');
  t.s.deliver('hello');
  assert.deepEqual(t.launches, [false]);
  assert.equal(t.s.state, 'running');
  assert.equal(t.s.live, true);
  assert.deepEqual(t.proc().writes[0], { type: 'user', message: { role: 'user', content: 'hello' } });
  t.proc().out(assistant('thinking'));
  t.proc().out(assistant('final words'));
  t.proc().out(result({ result: 'final words' }));
  assert.equal(t.s.state, 'stopped');
  assert.equal(t.s.rec.started, true);
  assert.equal(t.s.rec.contextPercent, 20);
  const texts = t.events.filter((e) => e.type === 'assistant.text');
  assert.deepEqual(
    texts.map((e) => [e.text, e.final]),
    [
      ['thinking', false],
      ['final words', true],
    ],
  );
  const fin = t.events.find((e) => e.type === 'turn.finished')!;
  assert.deepEqual([fin.result, fin.costUsd, fin.contextPercent], ['success', 0.5, 20]);
  assert.ok(t.types().includes('message.accepted'));
  assert.equal(t.types().filter((x) => x === 'session.updated').length >= 2, true);
  // second turn on the live process: no new launch, cost is a delta
  t.s.deliver('again');
  t.proc().out(result({ total_cost_usd: 0.75 }));
  assert.deepEqual(t.launches, [false]);
  assert.equal(t.events.filter((e) => e.type === 'turn.finished').at(-1)?.costUsd, 0.25);
});

test('a started session is resumed by id; split lines and multi-byte text arrive intact', () => {
  const t = setup({ started: true });
  t.s.deliver('x');
  assert.deepEqual(t.launches, [true]);
  const line = JSON.stringify(result({ result: 'héllo €' })) + '\n';
  t.proc().emit('out', line.slice(0, 20));
  t.proc().emit('out', line.slice(20));
  assert.equal(t.events.find((e) => e.type === 'assistant.text')?.text, 'héllo €');
});

test('[[file:]] lines become assistant.file or file.refused, never both, never the raw path in a refusal', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().out(result({ result: 'see\n[[file:/ok/a.png]]\n[[file:/etc/secret]]' }));
  assert.equal(t.events.find((e) => e.type === 'assistant.text')?.text, 'see');
  assert.deepEqual(t.events.find((e) => e.type === 'assistant.file')?.path, '/ok/a.png');
  const refused = t.events.find((e) => e.type === 'file.refused')!;
  assert.ok(!JSON.stringify(refused).includes('secret'));
});

test('a limit message emits limit.reached after the text', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().out(result({ result: "You've hit your 5-hour limit · resets 10:30pm (America/New_York)" }));
  const types = t.types();
  assert.ok(types.indexOf('assistant.text') < types.indexOf('limit.reached'));
  assert.ok(types.indexOf('limit.reached') < types.indexOf('turn.finished'));
  assert.match(String(t.events.find((e) => e.type === 'limit.reached')?.resetsAt), /^\d{4}-\d\d-\d\dT/);
});

test('an open question keeps the session running; answering clears it and writes the control response', () => {
  const t = setup();
  t.s.deliver('ask');
  t.proc().out(assistant('?'));
  t.proc().out({
    type: 'control_request',
    request_id: 'q1',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: { questions: [{ question: 'A or B?', header: 'h', options: [{ label: 'A' }] }] },
    },
  });
  assert.equal(t.s.view().question?.requestId, 'q1');
  assert.equal(t.s.state, 'running');
  assert.equal(t.s.answer('nope', {}), false);
  assert.equal(t.s.answer('q1', { 'A or B?': 'A' }), true);
  assert.equal(t.s.view().question, null);
  const resp = t.proc().writes.at(-1);
  assert.deepEqual(resp.response.response.updatedInput.answers, { 'A or B?': 'A' });
  assert.equal(resp.response.request_id, 'q1');
  assert.deepEqual(
    t.events.find((e) => e.type === 'question.cleared'),
    { type: 'question.cleared', requestId: 'q1', answered: true },
  );
});

test('expiring an open question denies the tool request with the message and clears the question', () => {
  const t = setup();
  t.s.deliver('ask');
  t.proc().out(assistant('?'));
  t.proc().out({
    type: 'control_request',
    request_id: 'q1',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: { questions: [{ question: 'A or B?', header: 'h', options: [{ label: 'A' }] }] },
    },
  });
  assert.equal(t.s.expire('nope', 'x'), false);
  assert.equal(t.s.expire('q1', 'The owner did not answer.'), true);
  assert.equal(t.s.expire('q1', 'again'), false);
  assert.equal(t.s.view().question, null);
  const resp = t.proc().writes.at(-1);
  assert.equal(resp.response.request_id, 'q1');
  assert.deepEqual(resp.response.response, { behavior: 'deny', message: 'The owner did not answer.' });
  assert.deepEqual(
    t.events.find((e) => e.type === 'question.cleared'),
    { type: 'question.cleared', requestId: 'q1', answered: false },
  );
});

test('other tool permission requests are allowed', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().out({
    type: 'control_request',
    request_id: 'p1',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
  });
  assert.deepEqual(t.proc().writes.at(-1).response.response, { behavior: 'allow', updatedInput: { command: 'ls' } });
});

test('interrupt: only during a turn; the aborted result is reported as interrupted and clears an open question', () => {
  const t = setup();
  assert.equal(t.s.interrupt(), false);
  t.s.deliver('x');
  t.proc().out({
    type: 'control_request',
    request_id: 'q1',
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Q' }] } },
  });
  assert.equal(t.s.interrupt(), true);
  assert.equal(t.proc().writes.at(-1).request.subtype, 'interrupt');
  t.proc().out(result({ subtype: 'error_during_execution', is_error: true, result: '', usage: {} }));
  assert.equal(t.events.find((e) => e.type === 'turn.finished')?.result, 'interrupted');
  assert.equal(t.events.find((e) => e.type === 'question.cleared')?.answered, false);
  assert.equal(t.s.state, 'stopped');
  assert.equal(t.s.live, true);
  assert.equal(t.s.rec.started, false, 'an interrupted first turn is not known to be persisted');
});

test('background tasks keep the session running after the turn', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().out(result());
  assert.equal(t.s.state, 'stopped');
  t.proc().out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ id: 1 }, { id: 2 }] });
  assert.equal(t.s.state, 'running');
  assert.equal(t.s.view().background, 2);
  t.proc().out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  assert.equal(t.s.state, 'stopped');
});

const bgTasks = (...tasks: object[]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks });

test('a session with background tasks is not evictable; counts skip ambient and off_host tasks; ending them makes it evictable again', async () => {
  const t = setup({}, 60000, 20);
  t.s.deliver('x');
  t.proc().out(result());
  assert.equal(t.s.evictable, true);
  t.proc().out(bgTasks({ task_id: 'a', task_type: 'local_agent' }, { task_id: 'b', task_type: 'local_bash' }));
  assert.equal(t.s.view().background, 2);
  assert.equal(t.s.evictable, false);
  t.proc().out(bgTasks({ task_id: 'b' }, { task_id: 'w', ambient: true }, { task_id: 'o', off_host: true }));
  assert.equal(t.s.view().background, 1, 'ambient and off_host tasks are not activity');
  t.proc().out(bgTasks({ task_id: 'w', ambient: true }));
  assert.equal(t.s.view().background, 0);
  assert.equal(t.s.state, 'stopped');
  assert.equal(t.s.evictable, false, 'the report turn of the finished task is about to start');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(t.s.evictable, true);
});

test('a task_notification keeps the session from eviction and idle teardown until the report turn ends', async () => {
  const t = setup({ started: true }, 10, 40);
  t.s.deliver('x');
  t.proc().out(result());
  t.proc().out({ type: 'system', subtype: 'task_notification', task_id: 'a', status: 'completed' });
  assert.equal(t.s.evictable, false);
  await new Promise((r) => setTimeout(r, 25)); // idleMs passed
  assert.ok(t.s.live, 'no idle teardown inside the window');
  t.proc().out(assistant('report')); // the CLI starts its own turn
  assert.equal(t.s.state, 'running');
  assert.equal(t.s.evictable, false);
  t.proc().out(result());
  assert.equal(t.s.state, 'stopped');
  assert.equal(t.s.evictable, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!t.s.live, 'idle teardown once nothing is pending');
});

test('background tasks replayed by a reattach protect the session; the window does not outlive the process', () => {
  const t = setup({}, 60000, 20);
  const p = new FakeProc();
  t.s.attach(p);
  p.emit('hello', { busy: false, pid: 9, claudePid: 10, bg: JSON.stringify(bgTasks({ task_id: 'a' })) });
  assert.equal(t.s.view().background, 1);
  assert.equal(t.s.evictable, false);
  p.out(bgTasks());
  assert.equal(t.s.evictable, false);
  t.s.stop();
  assert.equal(t.s.settling, false);
});

test('queued messages make the session pending until it has a process', () => {
  const t = setup();
  t.s.enqueue('later');
  assert.equal(t.s.state, 'pending');
  assert.equal(t.s.view().queued, 1);
  t.s.flushQueue();
  assert.equal(t.s.state, 'running');
  assert.equal(t.s.view().queued, 0);
  t.s.enqueue('x');
  t.s.stop();
  assert.equal(t.s.view().queued, 0);
});

test('stop kills the process, withdraws question and turn, and the next message resumes', () => {
  const t = setup({ started: true });
  t.s.deliver('x');
  t.proc().out({
    type: 'control_request',
    request_id: 'q1',
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Q' }] } },
  });
  const p = t.proc();
  t.s.stop();
  assert.ok(p.killed);
  assert.equal(t.s.live, false);
  assert.equal(t.s.state, 'stopped');
  assert.deepEqual(
    t.events
      .filter((e) => ['question.cleared', 'turn.finished'].includes(e.type))
      .map((e) => [e.type, e.answered ?? e.result]),
    [
      ['question.cleared', false],
      ['turn.finished', 'interrupted'],
    ],
  );
  p.emit('close', 1); // the late exit is ignored
  assert.equal(t.fails.length, 0);
  t.s.deliver('again');
  assert.deepEqual(t.launches, [true, true]);
});

test('start error: retried ONCE with the other flag, pending messages are re-sent', () => {
  const t = setup();
  t.s.deliver('hello');
  t.proc().emit('err', 'Error: Session ID s is already in use.\n');
  t.proc().emit('close', 1);
  assert.deepEqual(t.launches, [false, true]);
  assert.equal(t.proc().writes[0].message.content, 'hello');
  assert.equal(t.s.state, 'running');
  assert.equal(t.fails.length, 0);
  t.proc().emit('err', 'No conversation found with session ID: s');
  t.proc().emit('close', 1);
  assert.deepEqual(t.launches, [false, true], 'no second retry');
  assert.deepEqual(
    t.fails.map((f) => f.code),
    ['resume_failed'],
  );
  assert.match(t.fails[0]!.detail, /No conversation found/);
  assert.equal(t.s.live, false);
  assert.equal(t.s.state, 'stopped');
  assert.equal(t.events.find((e) => e.type === 'turn.finished')?.result, 'interrupted');
});

test('a failure before any output with --session-id is spawn_failed; a crash mid-turn is crashed; an idle exit is exited', () => {
  const a = setup();
  a.s.deliver('x');
  a.proc().emit('err', 'boom');
  a.proc().emit('close', 1);
  assert.equal(a.fails[0]?.code, 'spawn_failed');

  const b = setup({ started: true });
  b.s.deliver('x');
  b.proc().out(assistant('partial'));
  b.proc().emit('close', 3);
  assert.equal(b.fails[0]?.code, 'crashed');
  assert.equal(b.s.live, false);

  const c = setup();
  c.s.deliver('x');
  c.proc().out(result());
  c.proc().emit('close', 0);
  assert.equal(c.fails[0]?.code, 'exited');
});

test('the Windows DLL-init start failure is retried once with the same flag', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().emit('close', 3221225794);
  assert.deepEqual(t.launches, [false, false]);
});

test('idle exit: no turn or background work for the idle time drops the process', async () => {
  const t = setup({}, 30);
  t.s.deliver('x');
  t.proc().out(result());
  assert.equal(t.s.live, true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(t.s.live, false);
  assert.ok(t.proc().killed);
  assert.equal(t.fails.length, 0);
  assert.ok(t.settled() > 0);
});

test('restart (model or cwd change): a live session is relaunched with --resume, a never-started one is just dropped', () => {
  const t = setup({ started: true });
  t.s.restart();
  assert.deepEqual(t.launches, [], 'not live: nothing to restart');
  t.s.deliver('x');
  t.proc().out(result());
  const p = t.proc();
  t.s.restart();
  assert.ok(p.killed);
  assert.deepEqual(t.launches, [true, true]);
  assert.equal(t.s.live, true);

  const u = setup();
  u.s.deliver('x');
  u.s.restart();
  assert.equal(u.s.live, true, 'the unanswered text is relaunched, not dropped');
  assert.deepEqual(u.launches, [false, false]);
});

test('restart keeps unanswered messages: they go back to the head of the queue and run after the relaunch', () => {
  const t = setup({ started: true });
  t.s.deliver('one');
  t.s.deliver('two');
  t.s.restart();
  assert.deepEqual(t.launches, [true, true]);
  assert.equal(t.s.rec.queue.length, 0, 'delivered again to the new process');
  assert.deepEqual(
    t.proc().writes.map((w) => w.message.content),
    ['one', 'two'],
  );

  const f = setup({ started: true });
  f.s.deliver('one');
  f.ctl.throwLaunch = true;
  f.s.restart();
  assert.deepEqual(
    f.s.rec.queue.map((m) => m.text),
    ['one'],
    'a failed relaunch leaves it queued',
  );
  assert.equal(f.s.state, 'pending');
});

test('attach: a busy host means a turn is running; a replayed result finishes it', () => {
  const t = setup();
  const p = new FakeProc();
  t.s.attach(p);
  p.emit('hello', {
    busy: true,
    pid: 9,
    claudePid: 10,
    bg: JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: [{}] }),
  });
  assert.equal(t.s.state, 'running');
  assert.equal(t.s.view().background, 1);
  p.out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  p.out(result());
  assert.equal(t.s.state, 'stopped');
  t.s.detach();
  assert.ok(p.detached);
  assert.equal(t.s.live, false);
});

test('restart redelivers unanswered messages without a second message.accepted', () => {
  const t = setup({ started: true });
  t.s.deliver('one');
  t.s.restart();
  assert.equal(t.types().filter((x) => x === 'message.accepted').length, 1);
  assert.deepEqual(
    t.proc().writes.map((w) => w.message.content),
    ['one'],
  );
});

test('evict drops an idle process quietly', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().out(result());
  const n = t.events.length;
  t.s.evict();
  assert.equal(t.s.live, false);
  assert.deepEqual(
    t.events.slice(n).map((e) => e.type),
    ['session.updated'],
  );
});

test('a synchronous launch failure is spawn_failed, leaves the session stopped, and keeps the other queued messages', () => {
  const t = setup({ queue: [{ text: 'a' }, { text: 'b' }] });
  t.ctl.throwLaunch = true;
  t.s.flushQueue();
  assert.deepEqual(
    t.fails.map((f) => f.code),
    ['spawn_failed'],
  );
  assert.match(t.fails[0]!.detail, /spawn EPERM/);
  assert.equal(t.s.live, false);
  assert.equal(t.s.turn, false);
  assert.deepEqual(
    t.s.rec.queue.map((m) => m.text),
    ['a', 'b'],
  );
  t.ctl.throwLaunch = false;
  t.s.flushQueue();
  assert.equal(t.s.rec.queue.length, 0);
  assert.equal(t.procs.length, 1);
});

test('the close reason of a proc is part of the failure detail', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().reason = 'socket: connect ENOENT';
  t.proc().emit('close', -1);
  assert.match(t.fails[0]!.detail, /exit code -1 \(socket: connect ENOENT\)/);
});

test('lifecycle decisions are logged with key and sessionId: retry flag, restart, eviction, idle teardown, auto-allowed tool', async () => {
  const t = setup({}, 20);
  t.s.deliver('x');
  t.proc().emit('err', 'Error: Session ID s is already in use.\n');
  t.proc().emit('close', 1);
  t.proc().out({
    type: 'control_request',
    request_id: 'r1',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'SECRET' } },
  });
  t.proc().out(result());
  await new Promise((r) => setTimeout(r, 100));
  const msgs = t.logs.map((l) => l.msg);
  assert.ok(msgs.includes('retrying start with the other session flag'));
  assert.equal(t.logs.find((l) => l.flag)?.flag, '--resume');
  const perm = t.logs.find((l) => l.requestId === 'r1')!;
  assert.deepEqual([perm.key, perm.sessionId, perm.tool_name], ['k', 's', 'Bash']);
  assert.ok(!JSON.stringify(t.logs).includes('SECRET'));
  assert.ok(msgs.includes('idle teardown'));

  const u = setup({ started: true });
  u.s.deliver('x');
  u.proc().out(result());
  u.s.restart();
  u.s.evict();
  assert.ok(u.logs.some((l) => l.msg.startsWith('restarting') && l.model === 'sonnet' && l.cwd === '/w'));
  assert.ok(u.logs.some((l) => l.msg === 'evicted to free a slot' && l.key === 'k'));
});

test('flushQueue takes the message off the queue before saving and announcing, so state never lists a delivered message', () => {
  const t = setup({ queue: [{ text: 'a' }, { text: 'b' }] });
  t.s.flushQueue();
  const queued = t.events
    .filter((e) => e.type === 'session.updated')
    .map((e) => (e.session as { queued: number }).queued);
  assert.ok(!queued.includes(2), 'never announces the delivered message as still queued');
  assert.equal(t.s.rec.queue.length, 0);
  assert.ok(!t.saves.includes(2), 'never saves the delivered message as still queued');
});

test('a failed delivery from flushQueue keeps the message queued and announces the true count', () => {
  const t = setup({ queue: [{ text: 'a' }, { text: 'b' }] });
  t.ctl.throwLaunch = true;
  t.s.flushQueue();
  const last = t.events.filter((e) => e.type === 'session.updated').at(-1);
  assert.equal((last!.session as { queued: number }).queued, 2);
  assert.equal(t.saves.at(-1), 2, 'saved state still holds both');
});

test('attach keeps the per-process cost baseline: the first result after a reattach is a delta', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().out(result({ total_cost_usd: 2 }));
  assert.equal(t.s.rec.procCost, 2);
  // runner restart: a new Session over the persisted record, attached to the same host
  const u = setup({ ...t.s.rec });
  const p = new FakeProc();
  u.s.attach(p);
  p.emit('hello', { busy: true, pid: 9, claudePid: 10 });
  p.out(result({ total_cost_usd: 2.5 }));
  assert.equal(u.events.find((e) => e.type === 'turn.finished')?.costUsd, 0.5);
  assert.equal(u.s.rec.procCost, 2.5);
});

test('an open question is persisted, restored by attach, and /answer works after a runner restart', () => {
  const t = setup();
  t.s.deliver('ask');
  const requestId = 'q1';
  t.proc().out({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Q' }] } },
  });
  assert.equal(t.s.rec.ask?.question.requestId, requestId);
  const u = setup(JSON.parse(JSON.stringify(t.s.rec))); // persisted, then loaded by the new runner
  const p = new FakeProc();
  u.s.attach(p);
  p.emit('hello', { busy: true, pid: 9, claudePid: 10 });
  assert.equal(u.s.view().question?.requestId, requestId);
  assert.equal(u.s.state, 'running');
  p.out({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Q' }] } },
  }); // replayed by the host: no second question.asked
  assert.equal(u.events.filter((e) => e.type === 'question.asked').length, 0);
  assert.equal(u.s.answer(requestId, { Q: 'a' }), true);
  assert.equal(u.s.rec.ask, undefined, 'cleared once answered');
  assert.equal(u.s.view().question, null);
});

test('a restarted idle session is torn down after the idle timeout', async () => {
  const t = setup({ started: true }, 30);
  t.s.deliver('x');
  t.proc().out(result());
  t.s.restart();
  assert.equal(t.s.live, true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(t.s.live, false);
});

test('claude stderr chunks and error results are logged at warn with key and sessionId', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().emit(
    'err',
    `  ${'e'.repeat(600)}
second line
`,
  );
  const err = t.logs.find((l) => l.msg === 'claude stderr')!;
  assert.deepEqual(
    [err.level, err.key, err.sessionId, err.stderrFirst, err.stderrBytes, 'text' in err],
    ['warn', 'k', 's', 'e'.repeat(120), 2 + 600 + 1 + 11 + 1, false],
  );
  assert.ok(!JSON.stringify(t.logs).includes('second line'));
  t.proc().out({ ...result(), subtype: 'error_max_turns', is_error: true, result: `${'b'.repeat(200)}\nSECRET` });
  const r = t.logs.find((l) => l.msg === 'turn ended in error')!;
  assert.deepEqual(
    [r.level, r.key, r.sessionId, r.subtype, r.is_error, r.resultFirst, r.resultBytes],
    ['warn', 'k', 's', 'error_max_turns', true, 'b'.repeat(120), 200 + 1 + 6],
  );
  assert.ok(!JSON.stringify(r).includes('SECRET'));
  assert.deepEqual(
    t.notes,
    [
      { label: 'stderr', detail: `  ${'e'.repeat(600)}\nsecond line` },
      { label: 'turn error', detail: `${'b'.repeat(200)}\nSECRET` },
    ],
    'full text to the host log',
  );
});

test('a reattached session that crashes before any new output is crashed, not resume_failed', () => {
  const t = setup();
  const p = new FakeProc();
  t.s.attach(p);
  p.emit('hello', { busy: true, pid: 9, claudePid: 10, bg: null });
  p.emit('err', 'No conversation found with session ID');
  p.emit('close', 1);
  assert.equal(t.fails[0]?.code, 'crashed');
});

test('a recorded host without a connection: deliver does not launch a second host, it asks for a recheck', () => {
  const t = setup({ started: true, host: { sessionId: 's', pid: 1, startTime: '1', owner: 'me', pipe: 'p' } });
  t.s.rec.queue.push({ text: 'hi' });
  t.s.flushQueue();
  assert.deepEqual(t.launches, []);
  assert.equal(t.s.rec.queue.length, 1, 'message stays queued');
  assert.equal(t.rechecks(), 1);
});

test('stop on a recorded but unattached host kills it by pid before forgetting it', () => {
  const t = setup({ started: true, host: { sessionId: 's', pid: 7, startTime: '1', owner: 'me', pipe: 'p' } });
  t.s.stop();
  assert.deepEqual(t.killed, [7]);
  assert.equal(t.s.rec.host, null);
  t.s.stop();
  assert.deepEqual(t.killed, [7], 'nothing left to kill');
});

test('stop on an attached host kills through the connection, not by pid', () => {
  const t = setup({ started: true });
  t.s.rec.queue.push({ text: 'hi' });
  t.s.flushQueue();
  t.s.stop();
  assert.deepEqual(t.killed, []);
});

test('a hello from a reattached host does not clear a turn started after the attach', () => {
  const t = setup();
  const p = new FakeProc();
  t.s.attach(p);
  t.s.deliver('x'); // flushQueue right after attach: the host has not reported this turn yet
  p.emit('hello', { busy: false, pid: 1, claudePid: 2, bg: null });
  assert.equal(t.s.turn, true);
  const idle = setup();
  const q = new FakeProc();
  idle.s.attach(q);
  q.emit('hello', { busy: true, pid: 1, claudePid: 2, bg: null });
  assert.equal(idle.s.turn, true); // the host's turn is adopted
});

test('runner.log gets the summary of the first stderr chunk per process; the host log gets every chunk', () => {
  const t = setup();
  t.s.deliver('x');
  for (let i = 0; i < 5; i++) t.proc().emit('err', `chunk ${i}\n`);
  assert.equal(t.logs.filter((l) => l.msg === 'claude stderr').length, 1);
  assert.equal(t.notes.filter((n) => n.label === 'stderr').length, 5);
});

test('the start retry is logged with the exit reason and a stderr summary', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().emit('err', 'Error: Session ID s is already in use.\nmore\n');
  t.proc().emit('close', 1);
  const l = t.logs.find((x) => x.msg === 'retrying start with the other session flag')!;
  assert.equal(l.why, 'exit code 1');
  assert.equal(l.stderrFirst, 'Error: Session ID s is already in use.');
  assert.ok(!JSON.stringify(l).includes('more'));
});

test('claude output lines that are not JSON objects are counted per turn and logged without their text', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().emit('out', 'PROMPT-TEXT not json\n');
  t.proc().emit('out', '[1,2]\n');
  t.proc().out(result());
  const l = t.logs.filter((x) => x.msg === 'claude output lines that were not JSON objects ignored');
  assert.equal(l.length, 1);
  assert.equal(l[0]!.lines, 2);
  assert.equal(l[0]!.level, 'warn');
  assert.ok(!JSON.stringify(t.logs).includes('PROMPT-TEXT'));
  t.proc().out(result());
  assert.equal(t.logs.filter((x) => x.msg.startsWith('claude output lines')).length, 1, 'nothing new, nothing logged');
});

// ---- foreground cap

const toolUse = (id: string, name: string, input: object = {}, parent?: string) => ({
  type: 'assistant',
  ...(parent ? { parent_tool_use_id: parent } : {}),
  message: { model: 'm', content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 1 } },
});
const toolResult = (id: string) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
});
const capped = (limit = 120000) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const t = setup({}, 60000, 60000, limit);
  t.s.deliver('go');
  return t;
};
const interrupts = (t: ReturnType<typeof setup>) => t.proc().writes.filter((w) => w.request?.subtype === 'interrupt');

test('foreground cap: a foreground Bash over the limit is interrupted once, then an automatic note starts a new turn', () => {
  const t = capped();
  try {
    t.proc().out(toolUse('a', 'Bash', { command: 'sleep 999' }));
    mock.timers.tick(119999);
    assert.equal(interrupts(t).length, 0);
    mock.timers.tick(1);
    mock.timers.tick(500000);
    assert.equal(interrupts(t).length, 1);
    assert.deepEqual(
      t.events.find((e) => e.type === 'foreground.interrupted'),
      { type: 'foreground.interrupted', tool: 'Bash', seconds: 120 },
    );
    assert.equal(
      t.proc().writes.filter((w) => w.type === 'user').length,
      1,
      'the note waits for the interrupted result',
    );
    t.proc().out(result({ subtype: 'error_during_execution', is_error: true, result: '', usage: {} }));
    const note = t.proc().writes.at(-1);
    assert.match(
      note.message.content,
      /^\[runner\] Foreground limit: Bash ran in the foreground for 120 s and was interrupted\. .*run_in_background: true/,
    );
    assert.equal(t.events.find((e) => e.type === 'turn.finished')?.result, 'interrupted');
    assert.equal(t.events.filter((e) => e.type === 'message.accepted').length, 1, 'the note is not owner input');
    assert.equal(t.s.rec.lastUserMessageAt, null);
    assert.equal(t.s.turn, true);
  } finally {
    mock.timers.reset();
  }
});

test('foreground cap: background calls, subagent calls, other tools and calls answered in time do not trigger', () => {
  const t = capped();
  try {
    t.proc().out(toolUse('a', 'Bash', { command: 'x', run_in_background: true }));
    t.proc().out(toolUse('b', 'Bash', { command: 'x' }, 'parentAgent'));
    t.proc().out(toolUse('c', 'Read', { file_path: 'x' }));
    t.proc().out(toolUse('d', 'Bash', { command: 'x' }));
    mock.timers.tick(60000);
    t.proc().out(toolResult('d'));
    mock.timers.tick(600000);
    assert.equal(interrupts(t).length, 0);
    assert.equal(
      t.events.some((e) => e.type === 'foreground.interrupted'),
      false,
    );
  } finally {
    mock.timers.reset();
  }
});

test('foreground cap: a foreground Agent counts; 0 disables the cap', () => {
  const on = capped();
  try {
    on.proc().out(toolUse('a', 'Agent', { prompt: 'x' }));
    mock.timers.tick(120000);
    assert.equal(interrupts(on).length, 1);
  } finally {
    mock.timers.reset();
  }
  const off = capped(0);
  try {
    off.proc().out(toolUse('a', 'Bash', { command: 'x' }));
    mock.timers.tick(10_000_000);
    assert.equal(interrupts(off).length, 0);
  } finally {
    mock.timers.reset();
  }
});

test('an API Error result is the reason, masked and capped; later lines are dropped', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().out({
    ...result(),
    subtype: 'error_during_execution',
    is_error: true,
    result: `API Error: 403 A credential placeholder in the request body cannot be forwarded. ${'q'.repeat(300)}\nsecond`,
  });
  const reason = String(t.events.find((e) => e.type === 'turn.finished')!.reason);
  assert.match(reason, /^API Error: 403 A credential placeholder in the request body cannot be forwarded\. \*\*\*$/);
  assert.ok(reason.length <= 200 && !reason.includes('second'));
  assert.equal(t.logs.find((l) => l.msg === 'turn ended in error')!.reason, reason);
});

test('reason masks every known secret shape', () => {
  const discord = `${'M'.repeat(24)}.${'a'.repeat(6)}.${'b'.repeat(27)}`;
  const cases = [
    discord,
    'api_key=hunter2',
    'token: hunter2',
    'password=hunter2',
    'https://user:hunter2@example.com/x',
    'Bearer hunter2.abc',
    'Basic aHVudGVyMg==',
    'sk-ant-hunter2',
    'ghp_hunter2',
    'github_pat_hunter2',
    'xoxb-hunter2',
    'AKIAABCDEFGHIJKLMNOP',
    '0123456789abcdef0123456789abcdef',
  ];
  for (const c of cases) {
    const r = errorReason(`API Error: 500 x ${c} y`);
    assert.ok(!/hunter2|MMMM|aHVu|AKIA|0123456789abcdef/.test(r), `${c} -> ${r}`);
    assert.match(r, /^API Error: 500 x /);
  }
});

test('free text is not a reason: only the subtype class reaches the event, the text stays in the host log', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().out({ ...result(), subtype: 'error_max_turns', is_error: true, result: 'please use hunter2 for the build' });
  const fin = t.events.find((e) => e.type === 'turn.finished')!;
  assert.equal(fin.reason, 'error_max_turns');
  assert.ok(!JSON.stringify([fin, t.logs.find((l) => l.msg === 'turn ended in error')!.reason]).includes('hunter2'));
  assert.deepEqual(t.notes.at(-1), { label: 'turn error', detail: 'please use hunter2 for the build' });
});

test('with no result text: a network error code from stderr, else the subtype, else "error"', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().emit('err', 'first\nllama-server: connect ECONNREFUSED 10.0.0.1:8080 token=hunter2\n');
  t.proc().out({ ...result(), subtype: 'error_max_turns', is_error: true, result: '' });
  assert.equal(t.events.find((e) => e.type === 'turn.finished')!.reason, 'ECONNREFUSED');
  const u = setup();
  u.s.deliver('x');
  u.proc().out({ ...result(), subtype: 'error_max_turns', is_error: true, result: '' });
  assert.equal(u.events.find((e) => e.type === 'turn.finished')!.reason, 'error_max_turns');
  const v = setup();
  v.s.deliver('x');
  v.proc().out({ ...result(), subtype: 'weird subtype hunter2', is_error: true, result: '' });
  assert.equal(v.events.find((e) => e.type === 'turn.finished')!.reason, 'error');
});

test('a successful turn carries no reason', () => {
  const t = setup();
  t.s.deliver('x');
  t.proc().out(result());
  assert.ok(!('reason' in t.events.find((e) => e.type === 'turn.finished')!));
});
