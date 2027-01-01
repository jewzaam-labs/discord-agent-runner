// End to end: a real runner, real detached session hosts, the fake Claude from testkit/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { newSession, sleep, startHarness, waitUntil, withEnv, type Harness } from '../testkit/harness.ts';

let h: Harness;
before(async () => {
  h = await startHarness({ cap: 2 });
});
after(async () => {
  await h.cleanup();
});

const spawns = () => {
  try {
    return fs
      .readFileSync(path.join(h.fakeState, 'spawns.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l)[0] as string);
  } catch {
    return [];
  }
};
const say = (key: string, text: string) => h.api('POST', `/v1/sessions/${key}/messages`, { text });

describe('auth and health', () => {
  test('health: bare ok without a token, details with one', async () => {
    const anon = await h.api('GET', '/v1/health', undefined, null);
    assert.equal(anon.status, 200);
    assert.deepEqual(anon.json, { ok: true });
    const bad = await h.api('GET', '/v1/health', undefined, 'wrong');
    assert.deepEqual(bad.json, { ok: true });
    const full = await h.api('GET', '/v1/health');
    assert.equal(full.json.ok, true);
    assert.equal(full.json.cap, 2);
    assert.equal(typeof full.json.version, 'string');
    assert.equal(typeof full.json.live, 'number');
    assert.equal(full.json.files, false, 'the local backend moves no sandbox files');
  });

  test('the sandbox file routes do not exist on the local backend', async () => {
    assert.equal((await h.api('GET', '/v1/sessions/x/file?path=%2Fsandbox%2Fout%2Fa.txt')).status, 404);
    assert.equal((await h.api('PUT', '/v1/sessions/x/upload?name=a.txt')).status, 404);
  });

  test('everything else needs the token', async () => {
    assert.equal((await h.api('GET', '/v1/sessions', undefined, null)).status, 401);
    assert.equal((await h.api('GET', '/v1/sessions', undefined, 'nope')).status, 401);
    assert.equal((await h.api('GET', '/v1/events', undefined, null)).status, 401);
    assert.equal((await h.api('GET', '/v1/nothing')).status, 404);
  });

  test('401s are logged once per minute per address, without the token or query', async () => {
    // Its own runner and runner.log: the count must not depend on which 401s other tests in this file caused.
    const own = await startHarness();
    try {
      const log = () => fs.readFileSync(path.join(own.stateDir, 'runner.log'), 'utf8');
      const logged = () =>
        log()
          .split('\n')
          .filter((l) => l.includes('unauthorized request'));
      for (let i = 0; i < 3; i++) await own.api('GET', '/v1/sessions?x=1', undefined, 'secret-wrong-token');
      assert.equal(logged().length, 1);
      const last = JSON.parse(logged().at(-1)!);
      assert.equal(last.level, 'warn');
      assert.equal(last.method, 'GET');
      assert.match(last.path, /^\/v1\/[a-z]+$/); // no query string
      assert.ok(last.remote);
      assert.ok(!log().includes('secret-wrong-token'));
    } finally {
      await own.cleanup();
    }
  });
});

describe('refused 4xx requests', () => {
  test('a 404 and a 400 are each logged once per interval with status, method and path but no query or body', async () => {
    const own = await startHarness();
    try {
      const logged = () =>
        fs
          .readFileSync(path.join(own.stateDir, 'runner.log'), 'utf8')
          .split(String.fromCharCode(10))
          .filter((l) => l.includes('request refused'))
          .map((l) => JSON.parse(l));
      for (let i = 0; i < 3; i++) await own.api('GET', '/v1/nothing?secret=q1');
      for (let i = 0; i < 3; i++) await own.api('PUT', '/v1/sessions/bad%20key', { secretbody: 'b1' });
      const l = logged();
      assert.deepEqual(l.map((e) => e.status).sort(), [400, 404]);
      assert.equal(l.find((e) => e.status === 404).path, '/v1/nothing');
      assert.equal(l.find((e) => e.status === 404).method, 'GET');
      assert.equal(l[0].level, 'warn');
      assert.ok(l[0].remote);
      const raw = fs.readFileSync(path.join(own.stateDir, 'runner.log'), 'utf8');
      assert.ok(!raw.includes('q1') && !raw.includes('b1'));
    } finally {
      await own.cleanup();
    }
  });
});

describe('session mapping', () => {
  test('PUT creates (201) then updates (200); no process is started', async () => {
    const a = await newSession(h, 'map1');
    assert.equal(a.status, 201);
    assert.equal(a.json.state, 'stopped');
    assert.equal(a.json.live, false);
    assert.match(a.json.sessionId, /^[0-9a-f-]{36}$/);
    const b = await newSession(h, 'map1', { model: 'opus' });
    assert.equal(b.status, 200);
    assert.equal(b.json.model, 'opus');
    assert.equal(b.json.sessionId, a.json.sessionId);
    assert.equal((await h.api('GET', '/v1/sessions/map1')).json.model, 'opus');
    assert.ok((await h.api('GET', '/v1/sessions')).json.some((s: { key: string }) => s.key === 'map1'));
    assert.equal((await h.api('GET', '/v1/sessions/unknown')).status, 404);
  });

  test('rejects bad keys, bodies and paths with 400', async () => {
    assert.equal((await h.api('PUT', '/v1/sessions/bad.key', { model: 'sonnet', cwd: h.root })).status, 400);
    assert.equal((await h.api('PUT', '/v1/sessions/x1', { model: 'sonnet', cwd: 'relative' })).status, 400);
    assert.equal(
      (await h.api('PUT', '/v1/sessions/x1', { model: 'sonnet', cwd: path.join(h.root, 'missing') })).status,
      400,
    );
    assert.equal((await h.api('PUT', '/v1/sessions/x1', { model: 'sonnet', cwd: path.dirname(h.root) })).status, 400);
    assert.equal((await h.api('PUT', '/v1/sessions/x1', { model: 'bad model!', cwd: h.root })).status, 400);
    assert.equal((await h.api('PUT', '/v1/sessions/x1', { model: '--dangerous', cwd: h.root })).status, 400);
    assert.equal((await h.api('PUT', '/v1/sessions/x1', [])).status, 400);
    const q = path.join(h.tmp, 'quarantine');
    fs.mkdirSync(q, { recursive: true });
    assert.equal((await h.api('PUT', '/v1/sessions/x1', { model: 'sonnet', cwd: q })).status, 400);
    const r = await new Promise<number>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: h.runner.port,
          method: 'PUT',
          path: '/v1/sessions/x1',
          headers: { authorization: `Bearer ${h.runner.token}` },
        },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.end('{not json');
    });
    assert.equal(r, 400);
  });

  test('adoption: needs a transcript inside an allowed root and an unmapped id', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    assert.equal((await newSession(h, 'adopt1', { sessionId: 'NOT-A-UUID' })).status, 400);
    assert.equal((await newSession(h, 'adopt1', { sessionId: id })).status, 400); // no transcript yet
    const proj = path.join(h.claudeHome, 'projects', 'p1');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(
      path.join(proj, `${id}.jsonl`),
      JSON.stringify({ type: 'user', cwd: path.dirname(h.root) }) + '\n',
    );
    assert.equal((await newSession(h, 'adopt1', { sessionId: id })).status, 400); // transcript cwd outside the roots
    fs.writeFileSync(path.join(proj, `${id}.jsonl`), JSON.stringify({ type: 'user', cwd: h.root }) + '\n');
    const ok = await newSession(h, 'adopt1', { sessionId: id });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.sessionId, id);
    assert.equal((await newSession(h, 'adopt2', { sessionId: id })).status, 409);
    assert.equal((await newSession(h, 'adopt1', { sessionId: '22222222-2222-4333-8444-555555555555' })).status, 409);
    // an adopted session is resumed, not started with --session-id
    await h.api('DELETE', '/v1/sessions/adopt1');
  });
});

describe('turns', () => {
  test('a message streams accepted, text, files and the turn result; the process stays live', async () => {
    const sse = await h.sse();
    await newSession(h, 't1');
    const secret = path.join(h.root, 'shot.txt');
    fs.writeFileSync(secret, 'x');
    const outside = path.join(h.tmp, 'outside.txt');
    fs.writeFileSync(outside, 'x');
    const r = await say('t1', `FILE ${secret}`);
    assert.equal(r.status, 202);
    assert.equal(r.json.queued, 0);
    await sse.waitFor((e) => e.key === 't1' && e.type === 'turn.finished');
    const ev = sse.events.filter((e) => e.key === 't1');
    const types = ev.map((e) => e.type);
    assert.ok(types.indexOf('message.accepted') < types.indexOf('assistant.text'));
    assert.ok(types.indexOf('assistant.text') < types.indexOf('turn.finished'));
    const text = ev.find((e) => e.type === 'assistant.text');
    assert.equal(text?.final, true);
    assert.equal(text?.text, 'here you go');
    assert.equal(ev.find((e) => e.type === 'assistant.file')?.path, fs.realpathSync.native(secret));
    assert.ok(types.indexOf('assistant.file') < types.indexOf('assistant.text'), 'files come before the final text');
    const fin = ev.find((e) => e.type === 'turn.finished');
    assert.equal(fin?.result, 'success');
    assert.equal(typeof fin?.costUsd, 'number');
    assert.ok(ev.some((e) => e.type === 'session.updated' && (e.session as { state: string }).state === 'running'));
    await waitUntil(async () => (await h.api('GET', '/v1/sessions/t1')).json.state === 'stopped');
    const s = (await h.api('GET', '/v1/sessions/t1')).json;
    assert.equal(s.live, true);
    assert.ok(s.lastUserMessageAt && s.lastActivityAt);
    assert.equal(typeof s.contextPercent, 'number');

    // a file outside the roots is refused without its path appearing in the event
    await say('t1', `FILE ${outside}`);
    const refused = await sse.waitFor((e) => e.key === 't1' && e.type === 'file.refused');
    assert.ok(!JSON.stringify(refused).includes('outside.txt'));
    assert.ok(!sse.events.some((e) => e.type === 'assistant.file' && String(e.path).includes('outside.txt')));
    sse.close();
  });

  test('context percent uses the last API call, not the turn aggregate', async () => {
    await newSession(h, 't2');
    await say('t2', 'TOOLS');
    await waitUntil(async () => (await h.api('GET', '/v1/sessions/t2')).json.contextPercent !== null);
    assert.equal((await h.api('GET', '/v1/sessions/t2')).json.contextPercent, 30); // 300 of a 1000 window
  });

  test('a mid-turn message is folded into the running turn (one result)', async () => {
    const sse = await h.sse();
    await newSession(h, 't3');
    await say('t3', 'SLOW 400');
    await say('t3', 'second');
    await sse.waitFor((e) => e.key === 't3' && e.type === 'turn.finished');
    await sleep(300);
    assert.equal(sse.events.filter((e) => e.key === 't3' && e.type === 'turn.finished').length, 1);
    assert.equal(sse.events.filter((e) => e.key === 't3' && e.type === 'message.accepted').length, 2);
    sse.close();
  });

  test('interrupt ends a running turn; 409 when none runs', async () => {
    const sse = await h.sse();
    await newSession(h, 't4');
    assert.equal((await h.api('POST', '/v1/sessions/t4/interrupt')).status, 409);
    await say('t4', 'SLOW 30000');
    await waitUntil(async () => (await h.api('GET', '/v1/sessions/t4')).json.state === 'running');
    assert.equal((await h.api('POST', '/v1/sessions/t4/interrupt')).status, 202);
    const fin = await sse.waitFor((e) => e.key === 't4' && e.type === 'turn.finished');
    assert.equal(fin.result, 'interrupted');
    assert.equal((await h.api('GET', '/v1/sessions/t4')).json.live, true);
    sse.close();
  });

  test('a question keeps the session running until answered', async () => {
    const sse = await h.sse();
    await newSession(h, 't5');
    assert.equal((await h.api('POST', '/v1/sessions/t5/answer', { requestId: 'nope', answers: {} })).status, 409);
    await say('t5', 'ASK');
    const asked = await sse.waitFor((e) => e.key === 't5' && e.type === 'question.asked');
    const q = asked.question as { requestId: string; questions: { question: string; options: unknown[] }[] };
    assert.equal(q.questions[0]?.question, 'Which color?');
    assert.equal((await h.api('GET', '/v1/sessions/t5')).json.state, 'running');
    assert.equal((await h.api('GET', '/v1/sessions/t5')).json.question.requestId, q.requestId);
    assert.equal((await h.api('POST', '/v1/sessions/t5/answer', { requestId: q.requestId, answers: 5 })).status, 400);
    assert.equal(
      (await h.api('POST', '/v1/sessions/t5/answer', { requestId: q.requestId, answers: { 'Which color?': 'Blue' } }))
        .status,
      202,
    );
    const cleared = await sse.waitFor((e) => e.key === 't5' && e.type === 'question.cleared');
    assert.equal(cleared.answered, true);
    const text = await sse.waitFor((e) => e.key === 't5' && e.type === 'assistant.text' && e.final === true);
    assert.match(String(text.text), /Blue/);
    sse.close();
  });

  test('an expired question is denied with the message; bad bodies are refused', async () => {
    const sse = await h.sse();
    await newSession(h, 't5e');
    await say('t5e', 'ASK');
    const asked = await sse.waitFor((e) => e.key === 't5e' && e.type === 'question.asked');
    const id = (asked.question as { requestId: string }).requestId;
    const post = (body: unknown) => h.api('POST', '/v1/sessions/t5e/answer', body);
    assert.equal((await post({ requestId: id, expired: '' })).status, 400);
    assert.equal((await post({ requestId: 'nope', expired: 'x' })).status, 409);
    assert.equal((await post({ requestId: id, expired: 'The owner did not answer.' })).status, 202);
    const cleared = await sse.waitFor((e) => e.key === 't5e' && e.type === 'question.cleared');
    assert.equal(cleared.answered, false);
    assert.equal((await post({ requestId: id, expired: 'again' })).status, 409);
    sse.close();
  });

  test('background tasks keep the session running after the turn', async () => {
    await newSession(h, 't6');
    await say('t6', 'BG 700');
    await waitUntil(async () => (await h.api('GET', '/v1/sessions/t6')).json.background === 1);
    assert.equal((await h.api('GET', '/v1/sessions/t6')).json.state, 'running');
    await waitUntil(async () => (await h.api('GET', '/v1/sessions/t6')).json.state === 'stopped');
  });

  test('a usage-limit reply emits limit.reached', async () => {
    const sse = await h.sse();
    await newSession(h, 't7');
    await say('t7', 'LIMIT');
    await sse.waitFor((e) => e.key === 't7' && e.type === 'limit.reached');
    sse.close();
  });

  test('stop ends the process, the next message resumes with --resume', async () => {
    const sse = await h.sse();
    await newSession(h, 't8');
    await say('t8', 'remember pineapple');
    await sse.waitFor((e) => e.key === 't8' && e.type === 'turn.finished');
    const before = spawns().length;
    assert.equal((await h.api('POST', '/v1/sessions/t8/stop')).status, 202);
    await waitUntil(async () => (await h.api('GET', '/v1/sessions/t8')).json.live === false);
    await say('t8', 'what word did I say');
    await sse.waitFor((e) => e.key === 't8' && e.type === 'assistant.text' && e.text === 'pineapple');
    assert.deepEqual(spawns().slice(before), ['--resume']);
    sse.close();
  });

  test('changing model restarts a live session with --resume', async () => {
    const sse = await h.sse();
    await newSession(h, 't9');
    await say('t9', 'remember kiwi');
    await sse.waitFor((e) => e.key === 't9' && e.type === 'turn.finished');
    const before = spawns().length;
    const r = await newSession(h, 't9', { model: 'opus' });
    assert.equal(r.status, 200);
    await waitUntil(() => spawns().length > before);
    assert.equal(spawns()[before], '--resume');
    assert.equal((await h.api('GET', '/v1/sessions/t9')).json.live, true);
    await say('t9', 'what word');
    await sse.waitFor((e) => e.key === 't9' && e.type === 'assistant.text' && e.text === 'kiwi');
    sse.close();
  });

  test('attachments must be existing files inside a root', async () => {
    await newSession(h, 't10');
    const f = path.join(h.root, 'a.txt');
    fs.writeFileSync(f, 'a');
    assert.equal(
      (await h.api('POST', '/v1/sessions/t10/messages', { text: 'hi', attachments: [path.join(h.tmp, 'nope')] }))
        .status,
      400,
    );
    assert.equal((await h.api('POST', '/v1/sessions/t10/messages', { text: 'hi', attachments: [h.root] })).status, 400);
    assert.equal((await h.api('POST', '/v1/sessions/t10/messages', { text: 'hi', attachments: [f] })).status, 202);
    assert.equal((await h.api('POST', '/v1/sessions/t10/messages', { text: '' })).status, 400);
    assert.equal((await h.api('POST', '/v1/sessions/none/messages', { text: 'hi' })).status, 404);
  });

  test('a start failure is a session.error with a logRef; stderr never reaches events', async () => {
    const sse = await h.sse();
    await newSession(h, 't11');
    const err = await withEnv({ FAKE_BOOM: '1' }, async () => {
      await say('t11', 'hi');
      return sse.waitFor((e) => e.key === 't11' && e.type === 'session.error');
    });
    assert.equal(err.code, 'spawn_failed');
    assert.ok(!JSON.stringify(sse.events).includes('boom'));
    const logged = fs
      .readFileSync(path.join(h.stateDir, 'runner.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const entry = logged.find((l) => String(l.logId) === err.logRef);
    assert.match(fs.readFileSync(entry.hostLog, 'utf8'), /boom/);
    assert.equal(entry.key, 't11');
    assert.equal(entry.seq, err.seq);
    const ids = logged.map((l) => l.logId);
    assert.deepEqual(
      ids,
      [...ids].sort((a, b) => a - b),
    );
    sse.close();
  });

  test('runner.log gets a stderr summary (first line, 120 chars, byte count); the full tail goes to the host log only', async () => {
    const sse = await h.sse();
    await newSession(h, 't11b');
    const err = await withEnv({ FAKE_BOOM: 'e'.repeat(2000) + '\nSECONDLINE' }, async () => {
      await say('t11b', 'hi');
      return sse.waitFor((e) => e.key === 't11b' && e.type === 'session.error');
    });
    sse.close();
    const entry = fs
      .readFileSync(path.join(h.stateDir, 'runner.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .find((l) => String(l.logId) === err.logRef);
    assert.equal(entry.stderrFirst.length, 120);
    assert.ok(entry.stderrBytes >= 2000);
    assert.equal(entry.detail, undefined);
    assert.match(fs.readFileSync(entry.hostLog, 'utf8'), /e{2000}\nSECONDLINE/);
    assert.ok(!fs.readFileSync(path.join(h.stateDir, 'runner.log'), 'utf8').includes('SECONDLINE'));
  });

  test('DELETE forgets the mapping (idempotent)', async () => {
    await newSession(h, 'del1');
    await say('del1', 'hi');
    assert.equal((await h.api('DELETE', '/v1/sessions/del1')).status, 204);
    assert.equal((await h.api('GET', '/v1/sessions/del1')).status, 404);
    assert.equal((await h.api('DELETE', '/v1/sessions/del1')).status, 204);
  });
});

describe('events', () => {
  test('since replays, a stale since is 410, ids are the sequence numbers', async () => {
    const all = await new Promise<string>((resolve) => {
      const req = http.get(
        {
          host: '127.0.0.1',
          port: h.runner.port,
          path: '/v1/events?since=0',
          headers: { authorization: `Bearer ${h.runner.token}` },
        },
        (res) => {
          let s = '';
          res.setEncoding('utf8');
          res.on('data', (d: string) => {
            s += d;
            if (s.includes('id: 3\n')) {
              req.destroy();
              resolve(s);
            }
          });
        },
      );
    });
    assert.match(all, /id: 1\ndata: \{.*"seq":1,"t":"[^"]+","key":"[^"]+","type":"[^"]+"/);
    const stale = await h.api('GET', `/v1/events?since=${h.runner.store.lastSeq + 5}`);
    assert.equal(stale.status, 410);
    assert.equal((await h.api('GET', '/v1/events?since=abc')).status, 400);
  });
});

describe('cap', () => {
  test('beyond the cap messages queue as pending, in arrival order, and start when a slot frees', async () => {
    h.runner.manager.killAll();
    const sse = await h.sse();
    for (const k of ['c1', 'c2', 'c3', 'c4']) await newSession(h, k);
    await say('c1', 'SLOW 1500');
    await say('c2', 'SLOW 1500');
    const q3 = await say('c3', 'three');
    const q4 = await say('c4', 'four');
    assert.equal(q3.json.queued, 1);
    assert.equal(q4.json.queued, 1);
    assert.equal((await h.api('GET', '/v1/sessions/c3')).json.state, 'pending');
    assert.equal((await h.api('GET', '/v1/sessions/c3')).json.live, false);
    assert.equal((await h.api('GET', '/v1/health')).json.live, 2);
    await sse.waitFor((e) => e.key === 'c3' && e.type === 'turn.finished');
    await sse.waitFor((e) => e.key === 'c4' && e.type === 'turn.finished');
    const acc = sse.events.filter((e) => ['c3', 'c4'].includes(e.key) && e.type === 'message.accepted');
    assert.deepEqual(
      acc.map((e) => e.key),
      ['c3', 'c4'],
    );
    sse.close();
  });
});

describe('shutdown', () => {
  test('commands get 503 and health reports not ok once shutting down', async () => {
    h.runner.manager.closing = true;
    assert.equal((await h.api('GET', '/v1/sessions')).status, 503);
    const hl = await h.api('GET', '/v1/health', undefined, null);
    assert.equal(hl.status, 503);
    assert.deepEqual(hl.json, { ok: false });
    h.runner.manager.closing = false;
  });
});

test('an oversized request body gets 413 and the connection is closed', async () => {
  const h = await startHarness();
  try {
    const big = Buffer.alloc(5 * 1024 * 1024, 97);
    const r = await new Promise<{ status: number; closed: string | undefined }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: h.runner.port,
          method: 'PUT',
          path: '/v1/sessions/big',
          headers: { authorization: `Bearer ${h.runner.token}`, 'content-length': big.length },
        },
        (res) => {
          // status and headers are known now; the body may never end if the server closes while we are still writing
          res.on('error', () => {});
          res.resume();
          resolve({ status: res.statusCode ?? 0, closed: res.headers.connection });
        },
      );
      // a reset before any response must fail the test, not leave it waiting forever
      req.on('close', () => reject(new Error('connection closed before a response')));
      req.on('error', (e) => {
        // the server may reset after the 413 while we are still writing; the response event fires first when it arrived
        if ((e as NodeJS.ErrnoException).code !== 'ECONNRESET' && (e as NodeJS.ErrnoException).code !== 'EPIPE')
          reject(e);
      });
      req.end(big);
    });
    assert.equal(r.status, 413);
    assert.equal(r.closed, 'close');
  } finally {
    await h.cleanup();
  }
});
