// Review follow-ups: prompt file lifetime, oversize text, failed deliveries stay queued, SSE overflow is logged and counted.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createRunnerServer } from '../src/server.ts';
import { newSession, startHarness, waitUntil, type Harness } from '../testkit/harness.ts';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.cleanup();
});

const say = (key: string, text: string) => h.api('POST', `/v1/sessions/${key}/messages`, { text });
const promptFile = async (key: string) =>
  path.join(h.stateDir, 'prompts', `${(await h.api('GET', `/v1/sessions/${key}`)).json.sessionId}.md`);

test('the prompt file exists until claude has spoken, and delete removes it too', async () => {
  await newSession(h, 'p1', { appendSystemPrompt: 'be brief' });
  const f = await promptFile('p1');
  await say('p1', 'SLOW 800');
  await waitUntil(() => fs.existsSync(f)); // written at launch
  await waitUntil(() => !fs.existsSync(f)); // removed once claude produced output
  await waitUntil(async () => (await h.api('GET', '/v1/sessions/p1')).json.state === 'stopped');
  await newSession(h, 'p2');
  const g = await promptFile('p2');
  fs.mkdirSync(path.dirname(g), { recursive: true });
  fs.writeFileSync(g, 'x');
  assert.equal((await h.api('DELETE', '/v1/sessions/p2')).status, 204);
  assert.equal(fs.existsSync(g), false);
});

test('a resume launch rewrites the prompt file, so removing it after the first launch is safe', async () => {
  await newSession(h, 'p3', { appendSystemPrompt: 'again' });
  const f = await promptFile('p3');
  await say('p3', 'one');
  await waitUntil(async () => (await h.api('GET', '/v1/sessions/p3')).json.state === 'stopped' && !fs.existsSync(f));
  await h.api('PUT', '/v1/sessions/p3', { model: 'opus' }); // restart path: --resume relaunch
  await say('p3', 'two');
  await waitUntil(async () => (await h.api('GET', '/v1/sessions/p3')).json.state === 'stopped');
  assert.equal(fs.existsSync(f), false);
});

test('oversize text gets its own error', async () => {
  await newSession(h, 'big');
  const r = await say('big', 'x'.repeat(1024 * 1024 + 1));
  assert.equal(r.status, 400);
  assert.match(r.json.error, /too long/);
  assert.match((await say('big', ' ')).json.error, /non-empty/);
});

test('a delivery that fails to launch is queued and the session waits for a slot; nothing is dropped', async () => {
  await newSession(h, 'f1');
  const m = h.runner.manager;
  m.o.launch = () => {
    throw new Error('boom');
  };
  const r = await say('f1', 'hello');
  assert.equal(r.status, 202);
  assert.equal(r.json.queued, 1);
  assert.deepEqual(
    m.get('f1').rec.queue.map((q) => q.text),
    ['hello'],
  );
  assert.ok(m.waiting.includes('f1'));
  m.o.launch = undefined;
  const sse = h.sse(0);
  m.settled();
  await sse.waitFor((e) => e.key === 'f1' && e.type === 'assistant.text' && e.text === 'echo: hello');
  assert.equal(m.get('f1').rec.queue.length, 0);
  sse.close();
});

test('an SSE client that cannot keep up is dropped with a warn log and counted in the health output', async () => {
  const server = createRunnerServer({
    config: h.runner.config,
    manager: h.runner.manager,
    store: h.runner.store,
    token: 't',
    version: 'x',
    sseBacklogMax: 1000,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  const req = http.get({ host: '127.0.0.1', port, path: '/v1/events', headers: { authorization: 'Bearer t' } });
  const res = await new Promise<http.IncomingMessage>((r) => req.on('response', r));
  res.pause(); // never read: the server-side backlog grows
  const big = 'z'.repeat(512 * 1024);
  for (let i = 0; i < 40; i++) h.runner.store.append('flood', 'x', { big });
  const health = () =>
    new Promise<{ sseDropped: number }>((resolve) =>
      http.get({ host: '127.0.0.1', port, path: '/v1/health', headers: { authorization: 'Bearer t' } }, (r) => {
        let s = '';
        r.on('data', (d) => (s += d));
        r.on('end', () => resolve(JSON.parse(s)));
      }),
    );
  await waitUntil(async () => (await health()).sseDropped === 1);
  const log = fs
    .readFileSync(h.runner.logger.file, 'utf8')
    .split('\n')
    .filter((l) => l.includes('SSE client dropped'));
  assert.equal(log.length, 1);
  const e = JSON.parse(log[0]!);
  assert.equal(e.level, 'warn');
  assert.equal(e.remote, '127.0.0.1');
  assert.equal(typeof e.lastSeq, 'number');
  assert.ok(e.backlog > 1000);
  req.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
