// Review fixes: config fails closed, logging never throws, corrupt state is kept and reported, kills report failure, host pre-auth limits.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { defaultConfig, parseConfig } from '../src/config.ts';
import { Logger } from '../src/log.ts';
import { ensureOwnerDir, isWin, killTree, restrictToOwner, run } from '../src/platform.ts';
import { startRunner } from '../src/runner.ts';
import { startHarness } from '../testkit/harness.ts';

test('config rejects unknown keys and relative quarantine paths', () => {
  assert.throws(() => parseConfig({ ...defaultConfig(), allowedRoot: ['/x'] }), /unknown key\(s\): allowedRoot/);
  assert.throws(() => parseConfig({ ...defaultConfig(), quarantine: ['rel/q'] }), /quarantine.*absolute/);
  assert.doesNotThrow(() => parseConfig({ ...defaultConfig(), tlsCert: undefined }));
});

test('a log write failure degrades to stderr and does not throw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-log-'));
  try {
    const log = new Logger(dir, true);
    fs.mkdirSync(log.file); // a directory where the log file should be: appends fail
    const id = log.write('error', 'still fine');
    assert.equal(typeof id, 'number');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('killing a process that is already gone is not reported as a failure', async () => {
  const fails: string[] = [];
  killTree(2 ** 22 + 12345, (m) => fails.push(m)); // no such pid
  await new Promise((r) => setTimeout(r, 3000));
  assert.deepEqual(fails, []);
});

test('a corrupt sessions.json is backed up and reported, not silently replaced', async () => {
  const h = await startHarness({ cap: 1 });
  try {
    await h.restart(() => fs.writeFileSync(path.join(h.stateDir, 'sessions.json'), '{not json'));
    const files = fs.readdirSync(h.stateDir);
    assert.ok(
      files.some((f) => f.startsWith('sessions.json.bad-')),
      files.join(','),
    );
    const log = fs.readFileSync(path.join(h.stateDir, 'runner.log'), 'utf8');
    assert.match(log, /sessions\.json unreadable/);
  } finally {
    await h.cleanup();
  }
});

test('a host drops oversized unauthenticated input', async (t) => {
  const h = await startHarness({ cap: 1 });
  try {
    await h.api('PUT', '/v1/sessions/k1', { model: 'sonnet', cwd: h.root });
    await h.api('POST', '/v1/sessions/k1/messages', { text: 'hi' });
    const metaDir = fs.readdirSync(h.stateDir).find((f) => f === 'hosts');
    if (!metaDir) return t.skip('host metadata folder not found');
    const meta = fs.readdirSync(path.join(h.stateDir, 'hosts')).find((f) => f.endsWith('.json'));
    if (!meta) return t.skip('no host metadata yet');
    const pipe = (JSON.parse(fs.readFileSync(path.join(h.stateDir, 'hosts', meta), 'utf8')) as { pipe?: string }).pipe;
    if (!pipe) return t.skip('host metadata has no pipe');
    const closed = await new Promise<boolean>((resolve) => {
      const c = net.connect(pipe, () => c.write('x'.repeat(4096)));
      c.on('close', () => resolve(true));
      c.on('error', () => resolve(true));
      setTimeout(() => resolve(false), 3000);
    });
    assert.ok(closed, 'connection should be closed after oversized pre-auth input');
  } finally {
    await h.cleanup();
  }
});

test('the runner refuses to start when the https key file is accessible to others', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-https-'));
  try {
    const f = path.join(tmp, 'k.bin');
    fs.writeFileSync(f, 'placeholder');
    if (isWin) await run('icacls', [f, '/grant', 'Everyone:R']);
    else fs.chmodSync(f, 0o644);
    await assert.rejects(
      startHarness({ tlsCert: f, tlsKey: f }, { tmp }),
      /(accessible to other users|grants access to others)/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a config refusal on a fresh state folder is written to runner.log', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-fresh-'));
  try {
    const cfg = path.join(tmp, 'cfg');
    const state = path.join(tmp, 'state'); // does not exist yet
    await ensureOwnerDir(cfg);
    fs.writeFileSync(path.join(cfg, 'config.json'), '{ not json');
    const env = { ...process.env, DISCORD_AGENT_RUNNER_CONFIG_DIR: cfg, DISCORD_AGENT_RUNNER_STATE_DIR: state };
    const r = spawnSync(process.execPath, [path.resolve('src/main.ts')], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing to start/);
    assert.match(fs.readFileSync(path.join(state, 'runner.log'), 'utf8'), /refusing to start.*not valid JSON/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sessions.json: version is written, invalid records are skipped, a newer version is kept and never overwritten', async () => {
  const h = await startHarness({ cap: 1 });
  try {
    const file = path.join(h.stateDir, 'sessions.json');
    await h.api('PUT', '/v1/sessions/good', { model: 'sonnet', cwd: h.root });
    await h.restart(() => {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(saved.version, 1);
      saved.extra = 'ignored';
      saved.sessions.push({ key: 'broken' }, 42);
      fs.writeFileSync(file, JSON.stringify(saved));
    });
    assert.equal((await h.api('GET', '/v1/sessions/good')).status, 200);
    const log = fs.readFileSync(path.join(h.stateDir, 'runner.log'), 'utf8');
    assert.match(log, /skipping invalid session record/);

    const newer = JSON.stringify({ version: 2, sessions: [], future: true });
    await h.restart(() => fs.writeFileSync(file, newer));
    await h.api('PUT', '/v1/sessions/other', { model: 'sonnet', cwd: h.root });
    assert.equal(fs.readFileSync(file, 'utf8'), newer, 'a newer file is never overwritten');
    assert.ok(fs.readdirSync(h.stateDir).some((f) => f.startsWith('sessions.json.newer-')));
  } finally {
    await h.cleanup();
  }
});

test('a second runner that cannot bind its port leaves the live hosts with the first runner', async () => {
  const h = await startHarness();
  const cfg2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-second-'));
  try {
    await restrictToOwner(cfg2);
    const first = JSON.parse(fs.readFileSync(path.join(h.configDir, 'config.json'), 'utf8'));
    fs.writeFileSync(path.join(cfg2, 'config.json'), JSON.stringify({ ...first, port: h.runner.port }));
    await h.api('PUT', '/v1/sessions/one', { model: 'sonnet', cwd: h.root });
    const sse = await h.sse(0);
    await h.api('POST', '/v1/sessions/one/messages', { text: 'remember a' });
    await sse.waitFor((e) => e.key === 'one' && e.type === 'turn.finished');
    await assert.rejects(startRunner({ configDir: cfg2, stateDir: h.stateDir, quiet: true }), /EADDRINUSE/);
    // The host still talks to the first runner (a takeover would have dropped it and ended the session in error).
    await h.api('POST', '/v1/sessions/one/messages', { text: 'what word' });
    await sse.waitFor((e) => e.key === 'one' && e.type === 'assistant.text' && e.text === 'a');
    assert.ok(!sse.events.some((e) => e.type === 'session.error'));
    sse.close();
  } finally {
    await h.cleanup();
    fs.rmSync(cfg2, { recursive: true, force: true });
  }
});

test('sessions.json: a file with skipped invalid records is backed up before the next save drops them', async () => {
  const h = await startHarness({ cap: 1 });
  try {
    const file = path.join(h.stateDir, 'sessions.json');
    await h.api('PUT', '/v1/sessions/good', { model: 'sonnet', cwd: h.root });
    await h.restart(() => {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      saved.sessions.push({ key: 'broken' });
      fs.writeFileSync(file, JSON.stringify(saved));
    });
    await h.api('PUT', '/v1/sessions/other', { model: 'sonnet', cwd: h.root });
    const kept = fs.readdirSync(h.stateDir).filter((f) => f.startsWith('sessions.json.skipped-'));
    assert.equal(kept.length, 1);
    assert.match(fs.readFileSync(path.join(h.stateDir, kept[0] ?? ''), 'utf8'), /"broken"/);
  } finally {
    await h.cleanup();
  }
});
