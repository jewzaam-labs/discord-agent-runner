// Session hosts: sessions outlive the runner, reattach verifies the host, the host demands its secret.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { userMessage } from '../src/claude.ts';
import { nonce, proof } from '../src/handshake.ts';
import {
  HostProc,
  hostLogPath,
  LookupFailed,
  probes,
  reattachHost,
  removeHostFiles,
  secretPath as hostFile,
  startHost,
} from '../src/host-client.ts';
import { isWin, processInfo } from '../src/platform.ts';
import { killTree } from '../src/platform.ts';
import type { Proc } from '../src/host-client.ts';
import { FAKE, newSession, sleep, startHarness, waitUntil, type Harness } from '../testkit/harness.ts';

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
    sessionId: string;
    host: { pid: number; pipe: string; startTime: string; gen?: string } | null;
  }[];

test('a runner restart leaves claude running; output produced meanwhile is replayed after reattach', async () => {
  await newSession(h, 'r1');
  await h.api('POST', '/v1/sessions/r1/messages', { text: 'SLOW 1500' });
  await waitUntil(async () => (await h.api('GET', '/v1/sessions/r1')).json.state === 'running');
  await waitUntil(() => spawnCount() > 0);
  // The runner holds the message until its handshake with the host completes, and a restart before that drops it. Claude persists the
  // session when it receives the message (the fake does the same), so this is the proof the host has it.
  const sessionFile = path.join(h.fakeState, `${saved().find((x) => x.key === 'r1')!.sessionId}.json`);
  await waitUntil(() => fs.existsSync(sessionFile));
  const before = spawnCount();
  await h.restart(); // the turn finishes while no runner is attached
  const s = await h.api('GET', '/v1/sessions/r1');
  assert.equal(s.json.live, true);
  const sse = await h.sse(0);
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
      c.write(JSON.stringify({ a: proof('not-the-secret', 'runner', n, nonce(), host.pipe), n: nonce() }) + '\n');
    });
    c.on('close', () => resolve(got));
    c.on('error', () => {});
  });
  assert.match(closed, /^\{"n":"[0-9a-f]{32}"\}\n$/, 'only the host nonce: no proof and no hello');
  const log = hostLogPath(h.stateDir, saved().find((s) => s.key === 'r1')!.sessionId);
  await waitUntil(() => fs.existsSync(log) && /runner proof rejected/.test(fs.readFileSync(log, 'utf8')));
});

/** A scripted host: expects the runner's proof for `secret` and proves itself with `hostSecret`; records what the runner sends. */
async function fakeHost(secret: string, hostSecret: string, junk = '') {
  const pipe = isWin ? `\\\\.\\pipe\\dar-fake-${nonce()}` : path.join(h.tmp, `fake-${nonce().slice(0, 8)}.sock`);
  const got: string[] = [];
  const server = net.createServer((c) => {
    c.setEncoding('utf8');
    const n = nonce();
    c.write(junk + JSON.stringify({ n }) + '\n');
    let buf = '';
    c.on('data', (d: string) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const f = JSON.parse(buf.slice(0, i)) as { a?: string; n?: string };
        buf = buf.slice(i + 1);
        got.push(JSON.stringify(f));
        if (f.n) {
          assert.equal(f.a, proof(secret, 'runner', n, f.n, pipe));
          c.write(JSON.stringify({ a: proof(hostSecret, 'host', n, f.n, pipe) }) + '\n');
          c.write(junk + JSON.stringify({ o: 'from-host' }) + '\n');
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

test('the runner skips null and number frames from the host, before and after the handshake', async () => {
  const f = await fakeHost('s4', 's4', 'null\n7\n');
  const p = new HostProc(f.host, 's4', 600);
  assert.equal(await new Promise<string>((r) => p.once('out', r)), 'from-host');
  p.detach();
  f.close();
});

test('detach during the handshake never acks: a fresh reattach still gets the replay', async () => {
  const secret = 'dh';
  const pipe = isWin ? `\\\\.\\pipe\\dar-dh-${nonce()}` : path.join(h.tmp, `dh-${nonce().slice(0, 8)}.sock`);
  let acked = false;
  let conns = 0;
  const server = net.createServer((c) => {
    const first = ++conns === 1;
    c.setEncoding('utf8');
    const n = nonce();
    let buf = '';
    c.on('data', (d: string) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const f = JSON.parse(buf.slice(0, i)) as { a?: string; n?: string; ak?: number };
        buf = buf.slice(i + 1);
        if (f.ak) acked = true;
        else if (f.n) {
          c.write(JSON.stringify({ a: proof(secret, 'host', n, f.n, pipe) }) + '\n');
          c.write(JSON.stringify({ o: 'replay' }) + '\n' + JSON.stringify({ r: 1 }) + '\n');
        }
      }
    });
    c.on('error', () => {});
    setTimeout(() => c.write(JSON.stringify({ n }) + '\n'), first ? 150 : 0); // the first handshake is slow
  });
  await new Promise<void>((r) => server.listen(pipe, r));
  const host = { sessionId: 's', pid: 1, startTime: null, owner: null, pipe };
  const p1 = new HostProc(host, secret, 600);
  await waitUntil(() => conns === 1);
  p1.detach();
  await sleep(400);
  assert.equal(acked, false, 'a detached handshake sent no ack');
  const p2 = new HostProc(host, secret, 600);
  assert.equal(await new Promise<string>((r) => p2.once('out', r)), 'replay');
  p2.detach();
  server.close();
});

test('the host skips null and number frames from a runner, before and after the handshake', async () => {
  const dir = fs.mkdtempSync(path.join(h.tmp, 'nf-'));
  const pipe = isWin ? `\\\\.\\pipe\\dar-nf-${nonce()}` : path.join(dir, 'h.sock');
  const secretFile = path.join(dir, 'secret');
  fs.writeFileSync(secretFile, 'nf-secret');
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      file: process.execPath,
      args: [FAKE, '--session-id', randomUUID()],
      cwd: dir,
      pipe,
      secretFile,
      capBytes: 1e6,
    }),
  );
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/host.ts', import.meta.url)), cfg], {
    stdio: 'ignore',
    env: { ...process.env, FAKE_STATE_DIR: path.join(dir, 'fake') },
  });
  try {
    let c!: net.Socket;
    await waitUntil(
      () =>
        new Promise<boolean>((r) => {
          c = net.connect(pipe, () => r(true));
          c.on('error', () => r(false));
        }),
      10000,
    );
    c.setEncoding('utf8');
    c.on('error', () => {});
    let all = '';
    let done = false;
    c.on('data', (d: string) => {
      all += d;
      const first = all.split('\n')[0]!;
      if (!done && first.startsWith('{"n"') && all.endsWith('\n')) {
        done = true;
        const rn = nonce();
        c.write('null\n5\n'); // pre-auth: must not kill the connection
        c.write(
          JSON.stringify({ a: proof('nf-secret', 'runner', (JSON.parse(first) as { n: string }).n, rn, pipe), n: rn }) +
            '\n',
        );
      }
    });
    await waitUntil(() => all.includes('"r":1'), 10000);
    c.write('null\n5\n' + JSON.stringify({ i: userMessage('BIG 3') }) + '\n'); // post-auth: skipped, input still served
    await waitUntil(() => (all.match(/€/g) ?? []).length >= 3, 10000);
    assert.equal(child.exitCode, null);
    c.destroy();
  } finally {
    child.kill();
  }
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
  const sse = await h.sse(0);
  const err = await sse.waitFor((e) => e.key === 'r2' && e.type === 'session.error');
  assert.equal(err.code, 'crashed');
  sse.close();
  killTree(host.pid);
  await sleep(300);
});

// Socket-level check of the admission rule (the rule itself is unit-tested in handshake.test.ts on every platform).
// Windows only: on the Linux CI runner the refused sockets' close events were not observed within the wait, so the
// assertion raced the 5 s pre-auth deadline; the timing is not reliable there.
test(
  'fresh pending handshakes are not evicted by a burst; stale ones are, so a real runner still gets in',
  { skip: !isWin && 'socket timing is unreliable on the Linux CI runner; rule covered by preauthAdmit tests' },
  async () => {
    await newSession(h, 'r3');
    await h.api('POST', '/v1/sessions/r3/messages', { text: 'hi' });
    await waitUntil(async () => !!saved().find((s) => s.key === 'r3')?.host?.startTime);
    const host = saved().find((s) => s.key === 'r3')!.host!;
    const idle: net.Socket[] = [];
    const closedFlags: boolean[] = [];
    const open = () => {
      const i = idle.length;
      const c = net.connect(host.pipe);
      c.on('error', () => {});
      c.resume(); // drain the host nonce so close is delivered
      c.on('close', () => (closedFlags[i] = true));
      idle.push(c);
      return sleep(60);
    };
    for (let i = 0; i < 4; i++) await open(); // the table is full, all younger than 1 s
    for (let i = 0; i < 3; i++) await open(); // burst: refused, nobody is evicted
    await waitUntil(() => closedFlags[4] === true && closedFlags[5] === true && closedFlags[6] === true);
    assert.ok(![0, 1, 2, 3].some((i) => closedFlags[i]), 'fresh handshakes survive');
    await sleep(1100); // now all four are stale
    await open();
    await open();
    await waitUntil(() => closedFlags[0] === true && closedFlags[1] === true);
    assert.equal(closedFlags[8], undefined, 'the newest idle connection is still open');
    const sessionId = (await h.api('GET', '/v1/sessions/r3')).json.sessionId as string;
    const secret = fs.readFileSync(hostFile(h.stateDir, sessionId, host.gen), 'utf8').trim();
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
          const rn = nonce();
          d = '';
          return void c.write(JSON.stringify({ a: proof(secret, 'runner', n, rn, host.pipe), n: rn }) + '\n');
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
  },
);

test('one chunk holding host proof, hello and more than 1 KB of replayed output is accepted and acknowledged', async () => {
  const pipe = isWin ? `\\\\.\\pipe\\dar-chunk-${nonce()}` : path.join(h.tmp, `chunk-${nonce().slice(0, 8)}.sock`);
  const big = 'x'.repeat(3000);
  const got: string[] = [];
  const server = net.createServer((c) => {
    c.setEncoding('utf8');
    const n = nonce();
    c.write(JSON.stringify({ n }) + '\n');
    let buf = '';
    c.on('data', (d: string) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const f = JSON.parse(buf.slice(0, i)) as { n?: string };
        got.push(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (f.n)
          c.write(
            [
              { a: proof('s4', 'host', n, f.n, pipe) },
              { h: { busy: false, pid: 1, claudePid: 2, bg: null } },
              { o: big },
              { r: 1 },
            ]
              .map((x) => JSON.stringify(x) + '\n')
              .join(''),
          );
      }
    });
    c.on('error', () => {});
  });
  await new Promise<void>((r) => server.listen(pipe, r));
  const p = new HostProc({ sessionId: 's', pid: 1, startTime: null, owner: null, pipe }, 's4', 600);
  const out = await new Promise<string>((r) => p.once('out', r));
  assert.equal(out, big);
  await waitUntil(() => got.some((g) => g.includes('"ak":1')));
  p.detach();
  server.close();
});

test('the host keeps its replay buffer until the runner acknowledges it: a dropped connection never loses output', async () => {
  const dir = fs.mkdtempSync(path.join(h.tmp, 'rh-'));
  const pipe = isWin ? `\\\\.\\pipe\\dar-rh-${nonce()}` : path.join(dir, 'h.sock');
  const secretFile = path.join(dir, 'secret');
  fs.writeFileSync(secretFile, 'rh-secret');
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      file: process.execPath,
      args: [FAKE, '--session-id', randomUUID()],
      cwd: dir,
      pipe,
      secretFile,
      capBytes: 1e6,
    }),
  );
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/host.ts', import.meta.url)), cfg], {
    stdio: 'ignore',
    env: { ...process.env, FAKE_STATE_DIR: path.join(dir, 'fake') },
  });
  /** Handshake, optionally send input, collect frames until `until` matches; then drop the socket (ack first when asked). */
  const session = async (opts: { send?: string; until: (all: string) => boolean; ack?: boolean }) => {
    let c!: net.Socket;
    await waitUntil(
      () =>
        new Promise<boolean>((r) => {
          c = net.connect(pipe, () => r(true));
          c.on('error', () => r(false)); // host still starting
        }),
      10000,
    );
    c.setEncoding('utf8');
    let all = '';
    c.on('error', () => {});
    c.on('data', (d: string) => {
      all += d;
      const first = all.split('\n')[0]!;
      if (first.startsWith('{"n"') && !all.includes('"a"') && all.endsWith('\n') && !(c as { sent?: boolean }).sent) {
        (c as { sent?: boolean }).sent = true;
        const hn = (JSON.parse(first) as { n: string }).n;
        const rn = nonce();
        c.write(JSON.stringify({ a: proof('rh-secret', 'runner', hn, rn, pipe), n: rn }) + '\n');
        if (opts.send) c.write(JSON.stringify({ i: opts.send }) + '\n');
      }
    });
    await waitUntil(() => opts.until(all), 10000);
    if (opts.ack) c.write(JSON.stringify({ ak: 1 }) + '\n');
    await sleep(100);
    c.destroy();
    return all;
  };
  const euros = (s: string) => (s.match(/€/g) ?? []).length;
  try {
    // A connects (empty replay, never acknowledges), makes claude print 2000 euro signs, drops.
    await session({ send: userMessage('BIG 2000'), until: (a) => euros(a) >= 2000 });
    // B and C see the replay again (no ack), D acknowledges it, E finds the buffer empty.
    assert.ok(euros(await session({ until: (a) => a.includes('"r":1') })) >= 2000, 'replayed after a drop');
    assert.ok(euros(await session({ until: (a) => a.includes('"r":1'), ack: true })) >= 2000, 'replayed again');
    assert.equal(euros(await session({ until: (a) => a.includes('"r":1') })), 0, 'acknowledged output is gone');
  } finally {
    child.kill();
  }
});

test('an open question survives a runner restart: still shown, answerable, the turn finishes', async () => {
  await newSession(h, 'r4');
  await h.api('POST', '/v1/sessions/r4/messages', { text: 'ASK' });
  const sse = await h.sse(0);
  const asked = await sse.waitFor((e) => e.key === 'r4' && e.type === 'question.asked');
  sse.close();
  const q = asked.question as { requestId: string };
  await h.restart();
  const s = await h.api('GET', '/v1/sessions/r4');
  assert.equal(s.json.question?.requestId, q.requestId);
  assert.equal(s.json.state, 'running');
  const r = await h.api('POST', '/v1/sessions/r4/answer', {
    requestId: q.requestId,
    answers: { 'Which color?': 'Blue' },
  });
  assert.equal(r.status, 202);
  const sse2 = await h.sse(0);
  const text = await sse2.waitFor((e) => e.key === 'r4' && e.type === 'assistant.text' && e.final === true);
  assert.match(String(text.text), /Blue/);
  sse2.close();
  assert.equal((await h.api('GET', '/v1/sessions/r4')).json.question, null);
  const host = saved().find((x) => x.key === 'r4')?.host;
  if (host) killTree(host.pid);
});

/** A host record for a real sleeping process, with the identity the runner would have recorded. */
async function sleeper() {
  // detached like a real host (startHost): on Linux it leads its own process group, so killTree's group kill reaches it
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    stdio: 'ignore',
    windowsHide: true,
    detached: true,
  });
  const gone = new Promise<void>((r) => child.once('exit', () => r()));
  await waitUntil(async () => !!(await processInfo(child.pid!)));
  const info = (await processInfo(child.pid!))!;
  return { child, gone, host: { sessionId: 'sk', pid: child.pid!, ...info, pipe: '' } };
}
const silentServer = async (pipe: string) => {
  const server = net.createServer((c) => c.on('error', () => {})); // accepts, never sends a nonce
  await new Promise<void>((r) => server.listen(pipe, r));
  return server;
};

test('kill without a completed handshake kills the host by pid and removes the secret only afterwards', async () => {
  const state = fs.mkdtempSync(path.join(h.tmp, 'ks-'));
  fs.mkdirSync(path.join(state, 'hosts'));
  const secret = hostFile(state, 'sk');
  fs.writeFileSync(secret, 'x');
  const s = await sleeper();
  const pipe = isWin ? `\\\\.\\pipe\\dar-silent-${nonce()}` : path.join(state, 'silent.sock');
  const server = await silentServer(pipe);
  const p = new HostProc({ ...s.host, pipe }, 'x', 600, undefined, state);
  p.kill();
  removeHostFiles(state, 'sk'); // the manager sweep runs right after teardown
  assert.ok(fs.existsSync(secret), 'secret survives while the host is being killed');
  await s.gone;
  await waitUntil(() => !fs.existsSync(secret));
  server.close();
});

test('kill by pid never touches a process whose start time differs; the secret is still removed', async () => {
  const state = fs.mkdtempSync(path.join(h.tmp, 'ks-'));
  fs.mkdirSync(path.join(state, 'hosts'));
  const secret = hostFile(state, 'sk');
  fs.writeFileSync(secret, 'x');
  const s = await sleeper();
  const p = new HostProc(
    { ...s.host, startTime: '1', pipe: path.join(state, 'none.sock') },
    'x',
    600,
    undefined,
    state,
  );
  p.kill();
  await waitUntil(() => !fs.existsSync(secret));
  assert.ok(await processInfo(s.child.pid!), 'the unrelated process is still running');
  killTree(s.child.pid!);
  await s.gone;
});

test('a delayed kill of an old host does not delete a newer host secret', async () => {
  const state = fs.mkdtempSync(path.join(h.tmp, 'ks-'));
  fs.mkdirSync(path.join(state, 'hosts'));
  const oldSecret = hostFile(state, 'sk', 'old');
  const newSecret = hostFile(state, 'sk', 'new');
  fs.writeFileSync(oldSecret, 'x');
  fs.writeFileSync(newSecret, 'y');
  const p = new HostProc(
    {
      sessionId: 'sk',
      pid: 2 ** 22 + 12345,
      startTime: '1',
      owner: 'o',
      pipe: path.join(state, 'none.sock'),
      gen: 'old',
    },
    'x',
    600,
    undefined,
    state,
  );
  p.kill(); // the pid does not exist: gone, so only the old generation's secret goes
  await waitUntil(() => !fs.existsSync(oldSecret));
  assert.ok(fs.existsSync(newSecret), 'the newer host keeps its secret');
  removeHostFiles(state, 'sk', 'old');
  assert.ok(fs.existsSync(newSecret));
});

test('a failed identity lookup keeps the secret and does not kill the host', async () => {
  const state = fs.mkdtempSync(path.join(h.tmp, 'ks-'));
  fs.mkdirSync(path.join(state, 'hosts'));
  const secret = hostFile(state, 'sk', 'g1');
  fs.writeFileSync(secret, 'x');
  const s = await sleeper();
  const real = probes.lookup;
  const logs: string[] = [];
  probes.lookup = () => Promise.reject(new Error('lookup broke'));
  try {
    const p = new HostProc(
      { ...s.host, pipe: path.join(state, 'none.sock'), gen: 'g1' },
      'x',
      600,
      (m) => logs.push(m),
      state,
    );
    p.kill();
    await waitUntil(() => logs.some((m) => /identity unknown/.test(m)));
    assert.ok(fs.existsSync(secret), 'secret kept');
    removeHostFiles(state, 'sk'); // sweep also leaves it while the host is not confirmed gone
    assert.ok(fs.existsSync(secret));
    assert.ok(await processInfo(s.child.pid!), 'host not killed');
  } finally {
    probes.lookup = real;
    killTree(s.child.pid!);
    await s.gone;
  }
});

test('the host reports bytes dropped from the replay buffer by the cap, before the replay marker', async () => {
  const dir = fs.mkdtempSync(path.join(h.tmp, 'cap-'));
  const pipe = isWin ? `\\\\.\\pipe\\dar-cap-${nonce()}` : path.join(dir, 'h.sock');
  const secretFile = path.join(dir, 'secret');
  fs.writeFileSync(secretFile, 'cap-secret');
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      file: process.execPath,
      args: [FAKE, '--session-id', randomUUID()],
      cwd: dir,
      pipe,
      secretFile,
      capBytes: 200,
    }),
  );
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/host.ts', import.meta.url)), cfg], {
    stdio: 'ignore',
    env: { ...process.env, FAKE_STATE_DIR: path.join(dir, 'fake') },
  });
  const connect = async (send: string | null, until: (a: string) => boolean) => {
    let c!: net.Socket;
    await waitUntil(
      () =>
        new Promise<boolean>((r) => {
          c = net.connect(pipe, () => r(true));
          c.on('error', () => r(false));
        }),
      10000,
    );
    c.setEncoding('utf8');
    c.on('error', () => {});
    let all = '';
    let sent = false;
    c.on('data', (d: string) => {
      all += d;
      const first = all.split('\n')[0]!;
      if (!sent && first.startsWith('{"n"') && all.endsWith('\n')) {
        sent = true;
        const rn = nonce();
        c.write(
          JSON.stringify({
            a: proof('cap-secret', 'runner', (JSON.parse(first) as { n: string }).n, rn, pipe),
            n: rn,
          }) + '\n',
        );
        if (send) for (let k = 0; k < 3; k++) c.write(JSON.stringify({ i: send }) + '\n'); // several turns = several frames
      }
    });
    await waitUntil(() => until(all), 10000);
    c.destroy();
    return all;
  };
  try {
    await connect(userMessage('BIG 100'), (a) => (a.match(/€/g) ?? []).length >= 300);
    await sleep(300); // let the host finish emitting the turn into the (capped) buffer
    const all = await connect(null, (a) => a.includes('"r":1'));
    const w = all.indexOf('"w":"replay buffer dropped ');
    assert.ok(w >= 0, 'host-problem frame sent');
    assert.ok(w < all.indexOf('"r":1'), 'before the replay marker');
  } finally {
    child.kill();
  }
});

test('reattach retries a failing lookup 3 times, then throws instead of declaring the host gone', async () => {
  const real = probes.lookup;
  const host = { sessionId: 'sk', pid: 1, startTime: 'x', gen: 'g' } as unknown as Parameters<typeof reattachHost>[1];
  try {
    let calls = 0;
    probes.lookup = () => (++calls, Promise.reject(new Error('lookup broke')));
    await assert.rejects(reattachHost(h.tmp, host, 'me'), LookupFailed);
    assert.equal(calls, 3);
    calls = 0;
    probes.lookup = () => (++calls < 3 ? Promise.reject(new Error('flaky')) : Promise.resolve(null));
    assert.equal(await reattachHost(h.tmp, host, 'me'), null); // absent: refused, not thrown
    assert.equal(calls, 3);
  } finally {
    probes.lookup = real;
  }
});

test('Linux host kill: SIGTERM to the host first, SIGKILL to its group only after the grace', async () => {
  const s = await sleeper();
  const real = { ...probes };
  const sent: [number, string][] = [];
  Object.assign(probes, {
    win: false,
    graceMs: 300,
    lookup: () => Promise.resolve({ startTime: s.host.startTime!, owner: s.host.owner! }),
    signal: (pid: number, sig: string) => void sent.push([pid, sig]),
  });
  const pid = s.host.pid;
  try {
    const p = new HostProc({ ...s.host, pipe: 'none.sock' }, 'x', 100, undefined, h.tmp);
    p.kill();
    await waitUntil(() => sent.length === 2);
    assert.deepEqual(sent, [
      [pid, 'SIGTERM'],
      [-pid, 'SIGKILL'],
    ]);
  } finally {
    Object.assign(probes, real);
    killTree(pid);
    await s.gone;
  }
});

test('Linux host kill: claude, in its own group, is SIGKILLed too while it is still the host child', async () => {
  const s = await sleeper();
  const real = { ...probes };
  const sent: [number, string][] = [];
  const claudePid = 424242;
  let parent: number | null = s.host.pid;
  Object.assign(probes, {
    win: false,
    graceMs: 300,
    lookup: () => Promise.resolve({ startTime: s.host.startTime!, owner: s.host.owner! }),
    signal: (pid: number, sig: string) => void sent.push([pid, sig]),
    ppid: () => parent,
  });
  const pid = s.host.pid;
  try {
    new HostProc({ ...s.host, pipe: 'none.sock', claudePid }, 'x', 100, undefined, h.tmp).kill();
    await waitUntil(() => sent.length >= 3);
    assert.deepEqual(sent, [
      [pid, 'SIGTERM'],
      [-pid, 'SIGKILL'],
      [-claudePid, 'SIGKILL'],
    ]);
    // a claude pid that is no longer the host's child (reused by a stranger) is left alone
    sent.length = 0;
    parent = 1;
    new HostProc({ ...s.host, pipe: 'none.sock', claudePid }, 'x', 100, undefined, h.tmp).kill();
    await waitUntil(() => sent.length >= 2);
    assert.deepEqual(sent, [
      [pid, 'SIGTERM'],
      [-pid, 'SIGKILL'],
    ]);
  } finally {
    Object.assign(probes, real);
    killTree(pid);
    await s.gone;
  }
});

test('a Linux socket path over the limit is refused before anything is written', () => {
  const real = probes.win;
  probes.win = false;
  const state = path.join(h.tmp, 'long-' + 'x'.repeat(100));
  try {
    assert.throws(
      () => startHost({ stateDir: state, sessionId: 'sock1', file: 'x', args: [], cwd: h.tmp, env: process.env }),
      /host socket path is \d+ bytes, over the 100-byte limit/,
    );
    assert.ok(!fs.existsSync(state), 'no folder, secret or config created');
  } finally {
    probes.win = real;
  }
});

/** startHost with the real host; `file`/`args` are what the host runs as claude. */
function realHost(sessionId: string, file: string, args: string[], logs: { msg: string; [k: string]: unknown }[] = []) {
  const state = fs.mkdtempSync(path.join(h.tmp, 'sh-'));
  return startHost({
    stateDir: state,
    sessionId,
    file,
    args,
    cwd: os.tmpdir(),
    env: { ...process.env, FAKE_STATE_DIR: path.join(state, 'fake') },
    log: (msg, f) => void logs.push({ msg, ...f }),
  });
}
const stopHost = async (proc: Proc) => {
  proc.kill();
  await waitUntil(async () => !(await processInfo(proc.host.pid)), 20000);
};

test('startHost retries a failing identity lookup and logs the cause of each failure', async () => {
  const real = { ...probes };
  const logs: { msg: string; [k: string]: unknown }[] = [];
  let calls = 0;
  probes.identityPauseMs = 5;
  probes.lookup = (pid) => (++calls < 3 ? Promise.reject(new Error('lookup broke')) : real.lookup(pid));
  let proc: Proc | undefined;
  try {
    proc = realHost('sh1', process.execPath, [FAKE, '--session-id', randomUUID()], logs);
    await proc.ready;
    assert.equal(calls, 3);
    assert.ok(proc.host.startTime && proc.host.owner, 'identity recorded after the retries');
    const failed = logs.filter((l) => l.msg === 'host identity lookup failed');
    assert.deepEqual(
      failed.map((l) => [l.attempt, l.detail]),
      [
        [1, 'lookup broke'],
        [2, 'lookup broke'],
      ],
    );
    assert.ok(!logs.some((l) => /returned nothing/.test(l.msg)));
  } finally {
    Object.assign(probes, real);
    if (proc) await stopHost(proc);
  }
});

test('the host reports claude exiting even if a grandchild keeps its stdio open', async () => {
  const script =
    "require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},10000)']," +
    "{stdio:['ignore','inherit','inherit'],detached:true}).unref();process.exit(7)";
  const proc = realHost('gc1', process.execPath, ['-e', script]);
  try {
    const code = await Promise.race([
      new Promise<number>((r) => proc.once('close', r)),
      sleep(8000).then(() => 'no exit report within 8 s'), // the grandchild lives 10 s: waiting for 'close' would miss this
    ]);
    assert.equal(code, 7);
  } finally {
    await stopHost(proc);
  }
});

test('reattach logs each failed identity lookup with its attempt and cause', async () => {
  const real = probes.lookup;
  const host = { sessionId: 'sk', pid: 1, startTime: 'x', gen: 'g' } as unknown as Parameters<typeof reattachHost>[1];
  const logs: { msg: string; [k: string]: unknown }[] = [];
  try {
    probes.lookup = () => Promise.reject(new Error('lookup broke'));
    await assert.rejects(
      reattachHost(h.tmp, host, 'me', (msg, fields) => void logs.push({ msg, ...fields })),
      LookupFailed,
    );
    assert.deepEqual(
      logs.map((l) => [l.msg, l.attempt, l.detail]),
      [1, 2, 3].map((n) => ['host identity lookup failed', n, 'lookup broke']),
    );
  } finally {
    probes.lookup = real;
  }
});
