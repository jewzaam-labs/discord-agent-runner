// The openshell backend end to end: a real runner, the fake claude, and a fake `openshell` CLI (testkit/fake-openshell.ts).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { cliReason, sandboxName } from '../src/sandbox.ts';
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
  h = await startHarness({ backend: 'openshell', openshell: { ...openshell, rulesDir: rules } });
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
  assert.ok(!JSON.stringify(calls()).match(/TOKEN|SECRET/i), 'no credential in any CLI argument');
});

test('a restart reuses the sandbox, kills a stale claude first and resumes', async () => {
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
  assert.ok(mine.some((c) => c.includes('pkill') && c.includes(sid)));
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

test('a runner restart drops the exec stream: the session is crashed once and the next message resumes it', async () => {
  await newSession(h, 'o5');
  const first = await h.sse();
  await say('o5', 'remember green');
  await first.waitFor((e) => e.key === 'o5' && e.type === 'turn.finished');
  first.close();
  await h.restart();
  const sse = await h.sse(0);
  await sse.waitFor((e) => e.key === 'o5' && e.type === 'session.error');
  await say('o5', 'what word');
  await sse.waitFor((e) => e.key === 'o5' && e.type === 'assistant.text' && /green/.test(JSON.stringify(e)));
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
