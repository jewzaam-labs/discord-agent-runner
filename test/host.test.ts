// Session hosts: sessions outlive the runner, reattach verifies the host, the host demands its secret.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { nonce, proof } from '../src/handshake.ts';
import { HostProc, secretPath as hostFile } from '../src/host-client.ts';
import { isWin } from '../src/platform.ts';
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

test('the host pipe name carries 128 random bits and the host refuses a runner that cannot prove the secret', async () => {
  const host = saved().find((s) => s.key === 'r1')!.host!;
  assert.match(host.pipe, /[0-9a-f]{32}/);
  const closed = await new Promise<string>((resolve) => {
    const c = net.connect(host.pipe);
    let got = '';
    c.setEncoding('utf8');
    c.on('data', (d: string) => {
      got += d;
      const n = (JSON.parse(d.split('\n')[0]!) as { n: string }).n;
      c.write(JSON.stringify({ a: proof('not-the-secret', n, 'runner'), n: nonce() }) + '\n');
    });
    c.on('close', () => resolve(got));
    c.on('error', () => {});
  });
  assert.match(closed, /^\{"n":"[0-9a-f]{32}"\}\n$/, 'only the host nonce: no proof and no hello');
});

/** A scripted host: expects the runner's proof for `secret` and proves itself with `hostSecret`; records what the runner sends. */
async function fakeHost(secret: string, hostSecret: string) {
  const pipe = isWin ? `\\\\.\\pipe\\dar-fake-${nonce()}` : path.join(h.tmp, `fake-${nonce().slice(0, 8)}.sock`);
  const got: string[] = [];
  const server = net.createServer((c) => {
    c.setEncoding('utf8');
    const n = nonce();
    c.write(JSON.stringify({ n }) + '\n');
    let buf = '';
    c.on('data', (d: string) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const f = JSON.parse(buf.slice(0, i)) as { a?: string; n?: string };
        buf = buf.slice(i + 1);
        got.push(JSON.stringify(f));
        if (f.n) {
          assert.equal(f.a, proof(secret, n, 'runner'));
          c.write(JSON.stringify({ a: proof(hostSecret, f.n, 'host') }) + '\n');
          c.write(JSON.stringify({ o: 'from-host' }) + '\n');
        }
      }
    });
    c.on('error', () => {});
  });
  await new Promise<void>((r) => server.listen(pipe, r));
  const host = { sessionId: 's', pid: 1, startTime: null, owner: null, pipe };
  return { host, got, close: () => server.close() };
}

test('the runner trusts nothing from a host that cannot prove the secret and sends it no input', async () => {
  const f = await fakeHost('real-secret', 'other-secret');
  const p = new HostProc(f.host, 'real-secret', 600);
  const out: string[] = [];
  p.on('out', (d: string) => out.push(d));
  p.write('{"i":"secret-input"}');
  const code = await new Promise<number>((r) => p.once('close', r));
  assert.equal(code, -1);
  assert.deepEqual(out, []);
  assert.ok(!f.got.some((g) => g.includes('secret-input')));
  assert.match(p.reason ?? '', /failed authentication/);
  assert.ok(!f.got.some((g) => g.includes('real-secret')), 'the secret itself never travels');
  f.close();
});

test('a host that proves the secret gets the queued input and its output is delivered', async () => {
  const f = await fakeHost('s3', 's3');
  const p = new HostProc(f.host, 's3', 600);
  p.write('queued');
  const out = await new Promise<string>((r) => p.once('out', r));
  assert.equal(out, 'from-host');
  await waitUntil(() => f.got.some((g) => g.includes('queued')));
  p.detach();
  f.close();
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

test('unauthenticated connections cannot lock the host out: the oldest is dropped, a real runner still gets in', async () => {
  await newSession(h, 'r3');
  await h.api('POST', '/v1/sessions/r3/messages', { text: 'hi' });
  await waitUntil(async () => !!saved().find((s) => s.key === 'r3')?.host?.startTime);
  const host = saved().find((s) => s.key === 'r3')!.host!;
  const idle: net.Socket[] = [];
  const closedFlags: boolean[] = [];
  for (let i = 0; i < 6; i++) {
    const c = net.connect(host.pipe);
    c.on('error', () => {});
    c.resume(); // drain the host nonce so close is delivered
    c.on('close', () => (closedFlags[i] = true));
    idle.push(c);
    await sleep(60);
  }
  await waitUntil(() => closedFlags[0] === true);
  assert.equal(closedFlags[5], undefined, 'the newest idle connection is still open');
  const sessionId = (await h.api('GET', '/v1/sessions/r3')).json.sessionId as string;
  const secret = fs.readFileSync(hostFile(h.stateDir, sessionId), 'utf8').trim();
  const got = await new Promise<string>((resolve) => {
    const c = net.connect(host.pipe);
    let d = '';
    let sent = false;
    c.setEncoding('utf8');
    c.on('data', (x: string) => {
      d += x;
      if (!sent) {
        if (!d.includes('\n')) return;
        sent = true;
        const n = (JSON.parse(d) as { n: string }).n;
        d = '';
        return void c.write(JSON.stringify({ a: proof(secret, n, 'runner'), n: nonce() }) + '\n');
      }
      if (d.split('\n').length > 2) {
        c.destroy();
        resolve(d);
      }
    });
    c.on('error', () => resolve(d));
  });
  assert.match(got, /"a":"[0-9a-f]{64}"\}\n\{"h":\{/);
  for (const c of idle) c.destroy();
  killTree(host.pid);
  await sleep(300);
});
