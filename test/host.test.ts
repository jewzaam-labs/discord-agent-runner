// Session hosts: sessions outlive the runner, reattach verifies the host, the host demands its secret.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { killTree } from '../src/platform.ts';
import { newSession, sleep, startHarness, waitUntil, type Harness } from '../testkit/harness.ts';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.cleanup();
});

const spawnCount = () => {
  try {
    return fs.readFileSync(path.join(h.fakeState, 'spawns.log'), 'utf8').trim().split('\n').length;
  } catch {
    return 0;
  }
};
const saved = () =>
  JSON.parse(fs.readFileSync(path.join(h.stateDir, 'sessions.json'), 'utf8')).sessions as {
    key: string;
    host: { pid: number; pipe: string; startTime: string } | null;
  }[];

test('a runner restart leaves claude running; output produced meanwhile is replayed after reattach', async () => {
  await newSession(h, 'r1');
  await h.api('POST', '/v1/sessions/r1/messages', { text: 'SLOW 1500' });
  await waitUntil(async () => (await h.api('GET', '/v1/sessions/r1')).json.state === 'running');
  await waitUntil(() => spawnCount() > 0);
  const before = spawnCount();
  await h.restart(); // the turn finishes while no runner is attached
  const s = await h.api('GET', '/v1/sessions/r1');
  assert.equal(s.json.live, true);
  const sse = h.sse(0);
  const fin = await sse.waitFor((e) => e.key === 'r1' && e.type === 'turn.finished');
  assert.equal(fin.result, 'success');
  await waitUntil(async () => (await h.api('GET', '/v1/sessions/r1')).json.state === 'stopped');
  await h.api('POST', '/v1/sessions/r1/messages', { text: 'again' });
  await sse.waitFor((e) => e.key === 'r1' && e.type === 'assistant.text' && e.text === 'echo: again');
  assert.equal(spawnCount(), before, 'no new claude process was started');
  sse.close();
});

test('the host refuses a connection that does not present the secret', async () => {
  const host = saved().find((s) => s.key === 'r1')!.host!;
  const closed = await new Promise<string>((resolve) => {
    const c = net.connect(host.pipe);
    let got = '';
    c.setEncoding('utf8');
    c.on('connect', () => c.write(JSON.stringify({ a: 'not-the-secret' }) + '\n'));
    c.on('data', (d: string) => (got += d));
    c.on('close', () => resolve(got));
    c.on('error', () => {});
  });
  assert.equal(closed, '');
});

test('a host that is not the process we started is a crashed session', async () => {
  await newSession(h, 'r2');
  await h.api('POST', '/v1/sessions/r2/messages', { text: 'hi' });
  await waitUntil(
    async () =>
      (await h.api('GET', '/v1/sessions/r2')).json.live === true &&
      !!saved().find((s) => s.key === 'r2')?.host?.startTime,
  );
  const host = saved().find((s) => s.key === 'r2')!.host!;
  await h.restart(() => {
    const f = path.join(h.stateDir, 'sessions.json');
    const data = JSON.parse(fs.readFileSync(f, 'utf8'));
    data.sessions.find((s: { key: string }) => s.key === 'r2').host.startTime = '1';
    fs.writeFileSync(f, JSON.stringify(data));
  });
  const s = await h.api('GET', '/v1/sessions/r2');
  assert.equal(s.json.live, false);
  const sse = h.sse(0);
  const err = await sse.waitFor((e) => e.key === 'r2' && e.type === 'session.error');
  assert.equal(err.code, 'crashed');
  sse.close();
  killTree(host.pid);
  await sleep(300);
});
