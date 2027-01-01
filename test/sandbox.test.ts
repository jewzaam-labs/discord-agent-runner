// The openshell backend end to end: a real runner, the fake claude, and a fake `openshell` CLI (testkit/fake-openshell.ts).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { SandboxProc, cliReason, sandboxName } from '../src/sandbox.ts';
import { ALIAS, MARK } from '../src/scrub.ts';
import { EXT, OUT_ROOTS, SANDBOX_FILE_HINT, fetchFile, outPath, pushStaged } from '../src/sandbox-files.ts';
import { newSession, startHarness, waitUntil, type Harness } from '../testkit/harness.ts';

const FAKE_OS = fileURLToPath(new URL('../testkit/fake-openshell.ts', import.meta.url));
const openshell = {
  command: process.execPath,
  argsPrefix: [FAKE_OS],
  image: 'registry.example/runner@sha256:abc',
  providers: ['claude-runner', 'github-runner'],
  policy: '/policy.yaml',
  createArgs: ['--cpu', '2'],
};

test('config: backend defaults to local; openshell needs an image and rejects unknown keys', () => {
  assert.equal(parseConfig({}).backend, 'local');
  assert.throws(() => parseConfig({ backend: 'x' }), /"backend"/);
  assert.throws(() => parseConfig({ backend: 'openshell' }), /"openshell.image"/);
  assert.throws(
    () => parseConfig({ backend: 'openshell', openshell: { image: 'i', bogus: 1 } }),
    /unknown "openshell"/,
  );
  assert.throws(() => parseConfig({ openshell: { image: 'i' } }), /needs "backend"/);
  const c = parseConfig({ backend: 'openshell', openshell: { image: 'i' } });
  assert.deepEqual(c.openshell, { command: 'openshell', argsPrefix: [], providers: [], createArgs: [], image: 'i' });
});

test('sandboxName: at most 19 chars, lowercase alnum and hyphen, stable, distinct per session', () => {
  const a = '3f2b8c1e-0d4a-4b7e-9c11-aa22bb33cc44';
  assert.match(sandboxName(a), /^[a-z][a-z0-9-]{0,18}$/);
  assert.equal(sandboxName(a), sandboxName(a));
  assert.notEqual(sandboxName(a), sandboxName(a.replace(/4$/, '5')));
});

let h: Harness;
let osState: string;
before(async () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'dar-os-'));
  osState = path.join(tmp, 'os');
  process.env.FAKE_OS_STATE = osState;
  const rules = path.join(tmp, 'rules');
  fs.mkdirSync(rules);
  fs.writeFileSync(path.join(rules, 'git-prs.md'), 'rule');
  h = await startHarness({
    backend: 'openshell',
    openshell: { ...openshell, rulesDir: rules, hubUrl: 'https://hub.test' },
  });
});
after(async () => {
  await h.cleanup();
  delete process.env.FAKE_OS_STATE;
  delete process.env.FAKE_OS_CREATE_FAIL;
  fs.rmSync(path.dirname(osState), { recursive: true, force: true });
});

const calls = (): string[][] =>
  fs
    .readFileSync(path.join(osState, 'calls.log'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
const rulesDirOf = () => h.runner.config.openshell!.rulesDir!;
const say = (key: string, text: string) => h.api('POST', `/v1/sessions/${key}/messages`, { text });
const sidOf = async (key: string) => (await h.api('GET', `/v1/sessions/${key}`)).json.sessionId as string;
const state = async (key: string) => (await h.api('GET', `/v1/sessions/${key}`)).json.state;

test('a session gets its own sandbox, a prompt file and a streaming conversation', async () => {
  await newSession(h, 'o1', { appendSystemPrompt: 'be brief' });
  const sse = await h.sse();
  await say('o1', 'remember blue');
  await sse.waitFor((e) => e.key === 'o1' && e.type === 'turn.finished');
  await say('o1', 'what word');
  await waitUntil(() => sse.events.filter((e) => e.key === 'o1' && e.type === 'turn.finished').length === 2);
  assert.match(JSON.stringify(sse.events.filter((e) => e.key === 'o1')), /blue/);
  sse.close();

  const sid = await sidOf('o1');
  const name = sandboxName(sid);
  const create = calls().find((c) => c[1] === 'create')!;
  assert.deepEqual(create.slice(0, 9), [
    'sandbox',
    'create',
    '--name',
    name,
    '--label',
    'created-by=discord-agent-runner',
    '--from',
    openshell.image,
    '--provider',
  ]);
  assert.deepEqual(create.slice(9), [
    'claude-runner',
    '--provider',
    'github-runner',
    '--policy',
    '/policy.yaml',
    '--cpu',
    '2',
    '--detach',
    '--',
    'sleep',
    'infinity',
  ]);
  assert.equal(calls().filter((c) => c[1] === 'create').length, 1, 'one sandbox for the session, not one per turn');
  const prompt = fs.readFileSync(path.join(osState, name, 'files', 'sandbox', '.dar', `${sid}.md`), 'utf8');
  assert.equal(
    fs.readFileSync(path.join(osState, name, 'files', rulesDirOf().replace(/^[A-Za-z]:/, ''), 'git-prs.md'), 'utf8'),
    'rule',
  );
  assert.match(prompt, /^be brief\n\nFile sharing:/);
  const run = calls().find((c) => c.includes('--session-id'))!;
  assert.ok(run.includes('--append-system-prompt-file') && run.includes(`/sandbox/.dar/${sid}.md`));
  assert.ok(run.includes(`HUB_THREAD_ID=o1`));
  assert.ok(run.includes('HUB_URL=https://hub.test'));
  assert.ok(!JSON.stringify(calls()).match(/TOKEN|SECRET/i), 'no credential in any CLI argument');
});

test('a relaunch reuses the sandbox, stops its own claude by pid file (no pattern kill) and resumes', async () => {
  await newSession(h, 'o2');
  await say('o2', 'remember red');
  await waitUntil(async () => (await state('o2')) === 'stopped');
  const sid = await sidOf('o2');
  await h.api('PUT', '/v1/sessions/o2', { model: 'opus' }); // restart path: relaunch with --resume
  await say('o2', 'what word');
  const sse = await h.sse(0);
  await sse.waitFor((e) => e.key === 'o2' && e.type === 'assistant.text' && /red/.test(JSON.stringify(e)));
  sse.close();
  const mine = calls().filter((c) => c.includes(sandboxName(sid)) || c.includes('pkill'));
  assert.ok(
    calls().some((c) => c[1] === 'list'),
    'the refused second create is checked against the list and the sandbox reused',
  );
  assert.ok(mine.some((c) => (c[c.indexOf('--') + 3] ?? '').startsWith('#dar:kill')));
  assert.ok(!calls().some((c) => c.includes('pkill')), 'a dead or killed claude needs no pattern kill');
  assert.ok(calls().some((c) => c.includes('--resume') && c.includes(sid)));
});

test('deleting a session deletes its sandbox', async () => {
  await newSession(h, 'o3');
  await say('o3', 'remember x');
  const sid = await sidOf('o3');
  await waitUntil(() => fs.existsSync(path.join(osState, sandboxName(sid))));
  assert.equal((await h.api('DELETE', '/v1/sessions/o3')).status, 204);
  await waitUntil(() => !fs.existsSync(path.join(osState, sandboxName(sid))));
});

test('a refused sandbox create is reported as spawn_failed with the CLI text only in the log', async () => {
  process.env.FAKE_OS_CREATE_FAIL = '1';
  try {
    await newSession(h, 'o4');
    const sse = await h.sse();
    await say('o4', 'hi');
    const e = await sse.waitFor((x) => x.key === 'o4' && x.type === 'session.error');
    assert.equal((e as any).code, 'spawn_failed');
    sse.close();
  } finally {
    delete process.env.FAKE_OS_CREATE_FAIL;
  }
});

// ---- durable claude: a runner restart must not lose or repeat anything

const remoteOf = (sid: string) => path.join(osState, sandboxName(sid), 'files', 'sandbox', '.dar', sid);
const hostOf = (key: string): { offset?: number; busy?: boolean } | null => {
  const saved = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'sessions.json'), 'utf8'));
  return saved.sessions.find((s: { key: string }) => s.key === key)?.host ?? null;
};
const spawnsLog = (): string[] => {
  try {
    return fs.readFileSync(path.join(h.fakeState, 'spawns.log'), 'utf8').trim().split('\n');
  } catch {
    return [];
  }
};
/** What the sandbox does when claude dies while the runner is down. */
const killRemote = (sid: string) => {
  const d = remoteOf(sid);
  for (const n of ['pid', 'cpid'])
    try {
      process.kill(Number(fs.readFileSync(path.join(d, n), 'utf8')));
    } catch {
      /* gone */
    }
  fs.writeFileSync(path.join(d, 'exit'), '137');
};
const of = (events: { key: string; type: string }[], key: string, type: string) =>
  events.filter((e) => e.key === key && e.type === type);

test('a runner restart in the middle of a turn: the turn completes, nothing is lost or repeated, claude is not relaunched', async () => {
  const spawned = spawnsLog().length;
  await newSession(h, 'r1');
  const first = await h.sse();
  await say('r1', 'remember green');
  await first.waitFor((e) => e.key === 'r1' && e.type === 'turn.finished');
  await say('r1', 'SLOW 1500 hold on');
  await first.waitFor(
    (e) =>
      e.key === 'r1' &&
      e.type === 'message.accepted' &&
      e.seq > 0 &&
      of(first.events, 'r1', 'message.accepted').length === 2,
  );
  first.close();
  await h.restart();
  const sse = await h.sse(0);
  await waitUntil(() => of(sse.events, 'r1', 'turn.finished').length === 2);
  assert.equal(of(sse.events, 'r1', 'session.error').length, 0, 'no crash is reported');
  assert.equal(of(sse.events, 'r1', 'assistant.text').length, 2, 'each reply once');
  const seqs = sse.events.map((e) => e.seq);
  assert.deepEqual(
    seqs,
    [...new Set(seqs)].sort((a, b) => a - b),
    'event ids strictly increase, no repeat',
  );
  await say('r1', 'what word');
  await sse.waitFor((e) => e.key === 'r1' && e.type === 'assistant.text' && /green/.test(JSON.stringify(e)));
  assert.equal(spawnsLog().length, spawned + 1, 'one claude process served all turns');
  assert.ok(!calls().some((c) => c.includes('pkill')), 'no pattern kill on reattach');
  sse.close();
});

test('the saved offset is the size of the event log once everything is forwarded', async () => {
  await newSession(h, 'r2');
  const sse = await h.sse();
  await say('r2', 'remember blue');
  await sse.waitFor((e) => e.key === 'r2' && e.type === 'turn.finished');
  sse.close();
  const log = path.join(remoteOf(await sidOf('r2')), 'out.log');
  await waitUntil(() => hostOf('r2')?.offset === fs.statSync(log).size && fs.statSync(log).size > 0);
  assert.equal(hostOf('r2')?.busy, false);
});

test('an open question survives the restart and its answer reaches claude through the new transport', async () => {
  await newSession(h, 'r3');
  const first = await h.sse();
  await say('r3', 'ASK');
  const asked = await first.waitFor((e) => e.key === 'r3' && e.type === 'question.asked');
  first.close();
  await h.restart();
  const sse = await h.sse(0);
  const q = (await h.api('GET', '/v1/sessions/r3')).json.question as { requestId: string };
  assert.equal(q.requestId, (asked.question as { requestId: string }).requestId);
  assert.equal(of(sse.events, 'r3', 'question.asked').length, 1, 'the question is not asked twice');
  assert.equal(
    (await h.api('POST', '/v1/sessions/r3/answer', { requestId: q.requestId, answers: { 'Which color?': 'Blue' } }))
      .status,
    202,
  );
  await sse.waitFor((e) => e.key === 'r3' && e.type === 'assistant.text' && /Blue/.test(JSON.stringify(e)));
  sse.close();
});

test('claude died while the runner was down: output it left is delivered, the session ends as crashed or exited, the next message resumes', async () => {
  const spawned = spawnsLog().length;
  await newSession(h, 'r4');
  const first = await h.sse();
  await say('r4', 'remember red');
  await first.waitFor((e) => e.key === 'r4' && e.type === 'turn.finished');
  first.close();
  const sid = await sidOf('r4');
  const line = {
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      model: 'fake-sonnet',
      content: [{ type: 'text', text: 'written while away' }],
      usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  };
  const result = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'written while away',
    usage: line.message.usage,
    total_cost_usd: 0.02,
    num_turns: 1,
    modelUsage: { 'fake-sonnet': { contextWindow: 1000 } },
  };
  await h.restart(() => {
    killRemote(sid);
    const text = [line, result].map((l) => JSON.stringify({ session_id: sid, ...l }) + '\n').join('');
    fs.appendFileSync(path.join(remoteOf(sid), 'out.log'), text);
  });
  const sse = await h.sse(0);
  await sse.waitFor((e) => e.key === 'r4' && e.type === 'session.error');
  assert.equal(of(sse.events, 'r4', 'session.error').length, 1);
  assert.equal(
    sse.events.filter(
      (e) => e.key === 'r4' && e.type === 'assistant.text' && /written while away/.test(JSON.stringify(e)),
    ).length,
    1,
  );
  await say('r4', 'what word');
  await sse.waitFor((e) => e.key === 'r4' && e.type === 'assistant.text' && /red/.test(JSON.stringify(e)));
  assert.ok(
    spawnsLog()
      .slice(spawned)
      .some((l) => l.includes('--resume')),
  );
  sse.close();
});

test('a record from the exec-based backend (no offset) is reported crashed and not reattached', async () => {
  await newSession(h, 'r5');
  const first = await h.sse();
  await say('r5', 'remember pink');
  await first.waitFor((e) => e.key === 'r5' && e.type === 'turn.finished');
  first.close();
  const sid = await sidOf('r5');
  await h.runner.shutdown();
  const file = path.join(h.stateDir, 'sessions.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete saved.sessions.find((s: { key: string }) => s.key === 'r5').host.offset;
  fs.writeFileSync(file, JSON.stringify(saved));
  killRemote(sid); // the old exec-based claude is not ours to adopt; the runner of that time left nothing durable
  h.runner = await (
    await import('../src/runner.ts')
  ).startRunner({ configDir: h.configDir, stateDir: h.stateDir, claudeHome: h.claudeHome, quiet: true });
  const sse = await h.sse(0);
  await sse.waitFor((e) => e.key === 'r5' && e.type === 'session.error');
  await say('r5', 'what word');
  await sse.waitFor((e) => e.key === 'r5' && e.type === 'assistant.text' && /pink/.test(JSON.stringify(e)));
  sse.close();
});

test('cliReason masks credential-looking values and keeps the tail on one line', () => {
  const t = 'bad\nAuthorization: Bearer abc.def-1 token=xyz sk-ant-oat01-AAA ghp_BBB';
  const r = cliReason(t);
  assert.ok(!/abc\.def|xyz|AAA|BBB/.test(r), r);
  assert.ok(!r.includes('\n'));
  assert.equal(cliReason('x'.repeat(500)).length, 300);
});

test('a refused sandbox create puts the CLI reason in runner.log', async () => {
  process.env.FAKE_OS_CREATE_FAIL = '1';
  try {
    await newSession(h, 'o6');
    const sse = await h.sse();
    await say('o6', 'hi');
    await sse.waitFor((x) => x.key === 'o6' && x.type === 'session.error');
    sse.close();
    assert.match(fs.readFileSync(h.runner.logger.file, 'utf8'), /sandbox create failed \(exit 1\): create refused/);
  } finally {
    delete process.env.FAKE_OS_CREATE_FAIL;
  }
});

// ---- files in and out of the sandbox (src/sandbox-files.ts)

const rawApi = (method: string, url: string, body?: Buffer): Promise<{ status: number; body: Buffer }> =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: h.runner.port,
        method,
        path: url,
        headers: { authorization: `Bearer ${h.runner.token}` },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts) }));
        res.on('aborted', () => reject(new Error('aborted')));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
const sbFile = async (key: string, rel: string): Promise<string> => {
  const f = path.join(osState, sandboxName(await sidOf(key)), 'files', rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  return f;
};
const getFile = (key: string, p: string) => rawApi('GET', `/v1/sessions/${key}/file?path=${encodeURIComponent(p)}`);

test('health says the runner moves sandbox files', async () => {
  assert.equal((await h.api('GET', '/v1/health')).json.files, true);
  assert.equal(
    (await h.api('GET', '/v1/health', undefined, null)).json.files,
    undefined,
    'nothing but ok without a token',
  );
});

test('out: a [[file:]] path inside /sandbox/out becomes assistant.file; other paths and types are refused', async () => {
  await newSession(h, 'f1');
  const sse = await h.sse();
  await say('f1', 'FILE /sandbox/out/../out/shot.png');
  await say('f1', 'FILE /etc/hostname.txt');
  await say('f1', 'FILE /sandbox/out/tool.exe');
  await say('f1', 'FILE /sandbox/../etc/x.txt');
  await waitUntil(() => sse.events.filter((e) => e.key === 'f1' && e.type === 'turn.finished').length === 4);
  const mine = sse.events.filter((e) => e.key === 'f1');
  assert.deepEqual(
    mine.filter((e) => e.type === 'assistant.file').map((e) => (e as { path?: string }).path),
    ['/sandbox/out/shot.png'],
  );
  assert.equal(mine.filter((e) => e.type === 'file.refused').length, 3);
  sse.close();
});

test('out: GET file streams the bytes of a file under /sandbox/out and /tmp, any size', async () => {
  await newSession(h, 'f2');
  await say('f2', 'remember x');
  await waitUntil(async () => (await state('f2')) === 'stopped');
  const big = Buffer.alloc(6 * 1024 * 1024 + 3, 0x5a);
  big[0] = 0;
  big[big.length - 1] = 255;
  fs.writeFileSync(await sbFile('f2', 'sandbox/out/big.zip'), big);
  fs.writeFileSync(await sbFile('f2', 'tmp/t.png'), Buffer.from([137, 80, 78, 71, 0, 1, 2]));
  const r = await getFile('f2', '/sandbox/out/big.zip');
  assert.equal(r.status, 200);
  assert.ok(r.body.equals(big), 'no size limit of the runner: a big file arrives whole');
  assert.deepEqual([...(await getFile('f2', '/tmp/t.png')).body], [137, 80, 78, 71, 0, 1, 2]);
});

test('out: GET file refuses missing, outside, wrong type, empty, directory and symlink-escape paths', async () => {
  await newSession(h, 'f3');
  await say('f3', 'remember x');
  await waitUntil(async () => (await state('f3')) === 'stopped');
  fs.writeFileSync(await sbFile('f3', 'sandbox/secret.txt'), 'token');
  fs.writeFileSync(await sbFile('f3', 'sandbox/out/e.txt'), '');
  fs.mkdirSync(await sbFile('f3', 'sandbox/out/d.txt'));
  let link = true;
  try {
    fs.symlinkSync('../secret.txt', await sbFile('f3', 'sandbox/out/link.txt'));
  } catch {
    link = false; // no symlink right on this machine
  }
  assert.equal((await getFile('f3', '/sandbox/out/none.txt')).status, 404);
  assert.equal((await getFile('f3', '/sandbox/secret.txt')).status, 400);
  assert.equal((await getFile('f3', '/sandbox/out/../secret.txt')).status, 400);
  assert.equal((await getFile('f3', '/sandbox/out/a.exe')).status, 400);
  assert.equal((await getFile('f3', 'relative.txt')).status, 400);
  assert.equal((await getFile('f3', '/sandbox/out/e.txt')).status, 400);
  assert.equal((await getFile('f3', '/sandbox/out/d.txt')).status, 400);
  if (link) {
    const r = await getFile('f3', '/sandbox/out/link.txt');
    assert.equal(r.status, 400, 'a symlink that leaves the allowed folders is refused');
    assert.ok(!r.body.includes('token'));
  }
  assert.equal((await getFile('nokey', '/sandbox/out/a.txt')).status, 404);
});

test('in: an upload of any type or size is staged, pushed into /sandbox/in before the message, and named to the session', async () => {
  await newSession(h, 'u1');
  const sse = await h.sse();
  const data = Buffer.alloc(5 * 1024 * 1024, 7); // over the 4 MiB JSON body limit, and an odd type
  const up = await rawApi('PUT', '/v1/sessions/u1/upload?name=' + encodeURIComponent('..\\..\\evil name.exe'), data);
  assert.equal(up.status, 201);
  const p = JSON.parse(up.body.toString()).path as string;
  assert.match(p, /^\/sandbox\/in\/[0-9a-f]{8}-evil_name\.exe$/);
  const m = await h.api('POST', '/v1/sessions/u1/messages', { text: 'remember blue', attachments: [p] });
  assert.equal(m.status, 202);
  await sse.waitFor((e) => e.key === 'u1' && e.type === 'turn.finished');
  sse.close();
  const sid = await sidOf('u1');
  const landed = path.join(osState, sandboxName(sid), 'files', p);
  assert.ok(fs.readFileSync(landed).equals(data));
  assert.deepEqual(fs.readdirSync(path.join(h.stateDir, 'in', sid)), [], 'the staged copy is gone once pushed');
});

test('in: an attachment in the old form (a runner-side path) is staged; an unusable one is dropped with a note, never a 400', async () => {
  await newSession(h, 'u2');
  const sse = await h.sse();
  const local = path.join(h.root, 'old-hub.txt');
  fs.writeFileSync(local, 'from an old hub');
  const bad = [
    '/etc/passwd',
    '/sandbox/in/../x',
    '/sandbox/in/a/b',
    'C:' + String.fromCharCode(92) + 'x.txt',
    42,
    '/nope/missing.txt',
  ];
  const m = await h.api('POST', '/v1/sessions/u2/messages', { text: 'remember blue', attachments: [local, ...bad] });
  assert.equal(m.status, 202);
  await sse.waitFor((e) => e.key === 'u2' && e.type === 'turn.finished');
  sse.close();
  const sid = await sidOf('u2');
  const inDir = path.join(osState, sandboxName(sid), 'files', 'sandbox', 'in');
  const [name] = fs.readdirSync(inDir);
  assert.match(name!, /^[0-9a-f]{8}-old-hub\.txt$/);
  assert.equal(fs.readFileSync(path.join(inDir, name!), 'utf8'), 'from an old hub');
  const said = fs.readFileSync(path.join(remoteOf(sid), 'in'), 'utf8');
  assert.match(said, /Attached files not available: passwd, x, b, x\.txt, \(not a path\), missing\.txt/);
  assert.ok(said.includes('/sandbox/in/' + name));
});

test('in: a file that cannot be pushed is dropped and the model told; the message is still delivered and the session lives', async () => {
  await newSession(h, 'u3');
  const sse = await h.sse();
  const up = await rawApi('PUT', '/v1/sessions/u3/upload?name=a.bin', Buffer.from('x'));
  const p = JSON.parse(up.body.toString()).path as string;
  process.env.FAKE_OS_PUSH_FAIL = '1';
  try {
    await h.api('POST', '/v1/sessions/u3/messages', { text: 'remember blue', attachments: [p] });
    await sse.waitFor((e) => e.key === 'u3' && e.type === 'turn.finished', 30000);
  } finally {
    delete process.env.FAKE_OS_PUSH_FAIL;
  }
  const sid = await sidOf('u3');
  assert.match(fs.readFileSync(path.join(remoteOf(sid), 'in'), 'utf8'), /Attached files not available .*a\.bin/);
  assert.deepEqual(
    fs.readdirSync(path.join(h.stateDir, 'in', sid)),
    [],
    'the dropped file does not poison later sends',
  );
  assert.ok(!sse.events.some((e) => e.key === 'u3' && e.type === 'session.error'));
  await say('u3', 'what word'); // a later message goes through
  await waitUntil(() => sse.events.filter((e) => e.key === 'u3' && e.type === 'turn.finished').length === 2);
  sse.close();
});

test('the prompt hint lists exactly the allowlist the runner enforces', () => {
  const listed = /Allowed types: ([a-z0-9 ]+)\./.exec(SANDBOX_FILE_HINT)![1]!.split(' ').sort();
  assert.deepEqual(listed, [...EXT].map((e) => e.slice(1)).sort());
  assert.ok(listed.includes('jpeg'));
  for (const e of EXT) assert.equal(outPath(`${OUT_ROOTS[0]}/x${e}`), `${OUT_ROOTS[0]}/x${e}`);
});

test('pushStaged: a file that keeps failing is dropped after bounded tries and named; one that works is removed', async () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'dar-push-'));
  try {
    const cfg = (code: number) => ({
      command: process.execPath,
      argsPrefix: ['-e', `process.stdin.resume();process.stdin.on('end',()=>process.exit(${code}))`],
      image: 'i',
      providers: [],
      createArgs: [],
    });
    const dir = path.join(tmp, 'stage');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'aaaaaaaa-a.bin'), 'x');
    fs.writeFileSync(path.join(dir, '.part-hidden'), 'x'); // a half-written upload is not touched
    const logs: string[] = [];
    assert.deepEqual(await pushStaged(cfg(1), 'sid', dir, (m) => logs.push(m), 5, 2), ['aaaaaaaa-a.bin']);
    assert.equal(logs.length, 1);
    assert.deepEqual(fs.readdirSync(dir), ['.part-hidden']);
    fs.writeFileSync(path.join(dir, 'bbbbbbbb-b.bin'), 'x');
    assert.deepEqual(await pushStaged(cfg(0), 'sid', dir, undefined, 5, 2), []);
    assert.deepEqual(fs.readdirSync(dir), ['.part-hidden']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- failures of the file paths are logged, and a push never delays a control line

const nodeCli = (script: string) => ({
  command: process.execPath,
  argsPrefix: ['-e', script],
  image: 'i',
  providers: [],
  createArgs: [],
});
const fetchVia = async (script: string) => {
  const logs: { msg: string; f: Record<string, unknown> }[] = [];
  const srv = http.createServer((_req, res) => {
    fetchFile(nodeCli(script), 'sid', '/sandbox/out/a.png', res, (msg, f) => logs.push({ msg, f })).catch(
      (e: { status?: number }) => {
        res.writeHead(e.status ?? 500).end();
      },
    );
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const r = await new Promise<{ status: number; aborted: boolean }>((resolve) => {
    http
      .get({ host: '127.0.0.1', port }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, aborted: !res.complete }));
        res.on('aborted', () => resolve({ status: res.statusCode ?? 0, aborted: true }));
      })
      .on('error', () => resolve({ status: 0, aborted: true }));
  });
  srv.close();
  return { ...r, logs };
};

test('fetch: an unknown exit, a failure after bytes were sent and a CLI that cannot start are logged with exit and stderr tail', async () => {
  const unknown = await fetchVia("process.stderr.write('gateway down token=abc123');process.exit(9)");
  assert.equal(unknown.status, 502);
  assert.equal(unknown.logs.length, 1);
  assert.equal(unknown.logs[0]!.f.exit, 9);
  assert.match(String(unknown.logs[0]!.f.stderr), /gateway down token=\*\*\*/, 'credential-looking text is masked');
  assert.ok(!JSON.stringify(unknown.logs).includes('/sandbox/out'), 'the path is not logged');

  const cut = await fetchVia("process.stdout.write('QUJD');process.stderr.write('reset');process.exit(3)");
  assert.equal(cut.aborted, true, 'a truncated file is an aborted response');
  assert.equal(cut.logs[0]!.f.exit, 3);
  assert.match(cut.logs[0]!.msg, /after bytes were sent/);

  const refused = await fetchVia('process.exit(3)'); // an expected refusal (not found) is not a failure worth a line
  assert.equal(refused.status, 404);
  assert.equal(refused.logs.length, 0);

  const logs: string[] = [];
  const res = { writeHead() {}, write: () => true, end() {}, on() {}, destroy() {} } as unknown as http.ServerResponse;
  await assert.rejects(
    fetchFile({ ...nodeCli(''), command: '/nonexistent/openshell' }, 'sid', '/sandbox/out/a.png', res, (m) =>
      logs.push(m),
    ),
    (e: { status?: number }) => e.status === 502,
  );
  assert.match(logs[0]!, /could not start/);
});

test('send: the push and its note belong to user messages only; an interrupt goes at once and staged files wait', async () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'dar-send-'));
  const rec = path.join(tmp, 'sent.log');
  const script = `const fs=require('fs');const a=process.argv.join(' ');
if(a.includes('#dar:send')){let d='';process.stdin.on('data',c=>d+=c).on('end',()=>fs.appendFileSync(${JSON.stringify(rec)},d))}
else if(a.includes('#dar:status')){console.log('alive')}else if(a.includes('#dar:watch')){setInterval(()=>{},1000)}`;
  let pushes = 0;
  const proc = new SandboxProc({
    config: nodeCli(script),
    host: { sessionId: 'abcd1234', pid: 0, startTime: null, owner: null, pipe: 'openshell:x', offset: 0, busy: false },
    push: async () => {
      pushes++;
      return ['a.bin'];
    },
  });
  try {
    await new Promise((r) => setImmediate(r));
    proc.write(JSON.stringify({ type: 'control_request', request_id: '1', request: { subtype: 'interrupt' } }) + '\n');
    proc.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success' } }) + '\n');
    await proc.drain();
    assert.equal(pushes, 0, 'control lines do not push');
    proc.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }) + '\n');
    await proc.drain();
    assert.equal(pushes, 1);
    const lines = fs.readFileSync(rec, 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    assert.ok(!lines[0]!.includes('not available') && !lines[1]!.includes('not available'));
    assert.match(lines[2]!, /Attached files not available .*a\.bin/);
  } finally {
    proc.detach();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a relaunch scrubs credential placeholders from the session transcript and logs it', async () => {
  await newSession(h, 'o7');
  await say('o7', 'hello');
  await waitUntil(async () => (await state('o7')) === 'stopped');
  const sid = await sidOf('o7');
  const tf = path.join(osState, sandboxName(sid), 'files', 'sandbox', '.claude', 'projects', '-w', `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(tf), { recursive: true });
  fs.writeFileSync(tf, `{"t":"GH_TOKEN=${MARK}GH_TOKEN"}\n{"t":"x-${ALIAS}HUB_TOKEN"}\n`);
  await h.api('PUT', '/v1/sessions/o7', { model: 'opus' }); // relaunch with --resume
  await say('o7', 'again');
  const logged = () => /removed 2 credential placeholder\(s\)/.test(fs.readFileSync(h.runner.logger.file, 'utf8'));
  await waitUntil(() => !/resolve/i.test(fs.readFileSync(tf, 'utf8')) && logged());
  assert.equal(
    fs.readFileSync(tf, 'utf8'),
    '{"t":"GH_TOKEN=[redacted placeholder]"}\n{"t":"x-[redacted placeholder]"}\n',
  );
  assert.match(
    fs.readFileSync(h.runner.logger.file, 'utf8'),
    /removed 2 credential placeholder\(s\) from the conversation history/,
  );
});
