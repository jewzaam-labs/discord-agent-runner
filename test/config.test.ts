import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { checkBearer, defaultConfig, loadConfig, loadToken, parseConfig } from '../src/config.ts';
import { assertOwnerOnly, configDir, isWin, parseAcl, run, runFailure, stateDir } from '../src/platform.ts';

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-cfg-'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('defaults: loopback, cap 2, 30 minutes', () => {
  const c = parseConfig({});
  assert.equal(c.bindAddress, '127.0.0.1');
  assert.equal(c.cap, 2);
  assert.equal(c.idleMinutes, 30);
  assert.equal(c.foregroundLimitSec, 120);
  assert.equal(c.claudeCommand, 'claude');
});

test('invalid values are refused with the key name', () => {
  assert.throws(() => parseConfig([]), /JSON object/);
  assert.throws(() => parseConfig({ port: 'x' }), /"port"/);
  assert.throws(() => parseConfig({ cap: 0 }), /"cap"/);
  assert.throws(() => parseConfig({ allowedRoots: ['relative'] }), /"allowedRoots"/);
  assert.throws(() => parseConfig({ claudeFlags: [1] }), /"claudeFlags"/);
  assert.throws(() => parseConfig({ disableAutoCompact: 'yes' }), /"disableAutoCompact"/);
  assert.equal(parseConfig({}).disableAutoCompact, false);
  assert.equal(parseConfig({ disableAutoCompact: true }).disableAutoCompact, true);
  assert.throws(() => parseConfig({ model: 'a b' }), /"model"/);
  assert.throws(() => parseConfig({ model: '--x' }), /"model"/);
  assert.throws(() => parseConfig({ model: '.x' }), /"model"/);
  assert.equal(parseConfig({ model: 'claude-opus-4.5[1m]' }).model, 'claude-opus-4.5[1m]');
  assert.throws(() => parseConfig({ idleMinutes: 0 }), /"idleMinutes"/);
  assert.throws(() => parseConfig({ foregroundLimitSec: -1 }), /"foregroundLimitSec"/);
  assert.equal(parseConfig({ foregroundLimitSec: 0 }).foregroundLimitSec, 0);
  assert.throws(() => parseConfig({ idleMinutes: 35792 }), /"idleMinutes"/);
  assert.equal(parseConfig({ idleMinutes: 35791 }).idleMinutes, 35791);
});

test('a non-loopback bind needs TLS', () => {
  assert.throws(() => parseConfig({ bindAddress: '0.0.0.0' }), /tlsCert and tlsKey/);
  assert.throws(() => parseConfig({ bindAddress: '0.0.0.0', tlsCert: 'c.pem' }), /tlsCert and tlsKey/);
  assert.equal(parseConfig({ bindAddress: '0.0.0.0', tlsCert: 'c.pem', tlsKey: 'k.pem' }).bindAddress, '0.0.0.0');
});

test('sessionAccount is validated but not implemented: the runner refuses to start', () => {
  assert.throws(() => parseConfig({ sessionAccount: 7 }), /"sessionAccount"/);
  assert.throws(() => parseConfig({ sessionAccount: 'svc-claude' }), /not implemented yet/);
});

test('config and state folders follow the platform conventions', () => {
  const env = { APPDATA: 'A', LOCALAPPDATA: 'L', XDG_CONFIG_HOME: '/x', HOME: '/h' };
  if (isWin) {
    assert.equal(configDir(env), path.join('A', 'discord-agent-runner'));
    assert.equal(stateDir(env), path.join('L', 'discord-agent-runner'));
  } else {
    assert.equal(configDir(env), path.join('/x', 'discord-agent-runner'));
    assert.equal(stateDir({}), path.join(os.homedir(), '.local', 'state', 'discord-agent-runner'));
  }
  assert.equal(configDir({ DISCORD_AGENT_RUNNER_CONFIG_DIR: path.join(tmp, 'c') }), path.join(tmp, 'c'));
  assert.equal(stateDir({ DISCORD_AGENT_RUNNER_STATE_DIR: path.join(tmp, 's') }), path.join(tmp, 's'));
});

test('loadConfig writes the defaults on first start and reads them back', async () => {
  const dir = path.join(tmp, 'cfg1');
  const c = await loadConfig(dir);
  assert.deepEqual(c, defaultConfig());
  fs.writeFileSync(path.join(dir, 'config.json'), '{ nope');
  await assert.rejects(loadConfig(dir), /not valid JSON/);
});

test('the token is 32 random bytes in base64url, created once, owner-only', async () => {
  const dir = path.join(tmp, 'cfg2');
  const t = await loadToken(dir);
  assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await loadToken(dir), t);
  await assertOwnerOnly(path.join(dir, 'token'));
  if (!isWin) assert.equal(fs.statSync(path.join(dir, 'token')).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(dir, 'token'), 'short');
  await assert.rejects(loadToken(dir), /valid token/);
});

test('the runner refuses a token file that grants access to anyone else', async () => {
  const dir = path.join(tmp, 'cfg3');
  await loadToken(dir);
  const file = path.join(dir, 'token');
  if (isWin) await run('icacls', [file, '/grant', 'Everyone:R']);
  else fs.chmodSync(file, 0o644);
  await assert.rejects(loadToken(dir), /(accessible to other users|grants access to others)/);
});

test('checkBearer compares the whole token', () => {
  assert.ok(checkBearer('Bearer abc', 'abc'));
  assert.ok(!checkBearer('Bearer abd', 'abc'));
  assert.ok(!checkBearer('Bearer abc ', 'abc'));
  assert.ok(checkBearer('bearer abc', 'abc'), 'the auth scheme is case-insensitive');
  assert.ok(!checkBearer('abc', 'abc'));
  assert.ok(!checkBearer(undefined, 'abc'));
  assert.ok(!checkBearer('Bearer ', 'abc'));
});

test('parseAcl lists the principals of an ACL listing', () => {
  const out =
    'C:\\x\\token DOMAIN\\me:(F)\n              NT AUTHORITY\\SYSTEM:(I)(F)\n\nSuccessfully processed 1 files; Failed processing 0 files\n';
  assert.deepEqual(parseAcl(out, 'C:\\x\\token'), ['DOMAIN\\me', 'NT AUTHORITY\\SYSTEM']);
});

test('tlsCert without tlsKey (or the reverse) is refused even on loopback', () => {
  assert.throws(() => parseConfig({ tlsCert: 'cert-a' }), /tlsCert and tlsKey must be set together/);
  assert.throws(() => parseConfig({ tlsKey: 'key-a' }), /tlsCert and tlsKey must be set together/);
  assert.equal(parseConfig({ tlsCert: 'cert-a', tlsKey: 'key-a' }).tlsKey, 'key-a');
});

test('run() keeps stderr and tells a timeout from a failing exit', async () => {
  const fail = await run(process.execPath, [
    '-e',
    'process.stderr.write("boom line" + String.fromCharCode(10) + "second"); process.exit(5)',
  ]);
  assert.deepEqual([fail.code, fail.timedOut], [5, false]);
  assert.equal(runFailure(fail), 'exit 5: boom line');
  const slow = await run(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], 300);
  assert.equal(slow.timedOut, true);
  assert.match(runFailure(slow), /^timed out/);
});

test('openshell.hubUrl must be an https URL', () => {
  const os = (hubUrl: unknown) => parseConfig({ backend: 'openshell', openshell: { image: 'i', hubUrl } });
  assert.equal(os('https://hub.test').openshell!.hubUrl, 'https://hub.test');
  assert.equal(os(undefined).openshell!.hubUrl, undefined);
  for (const bad of ['http://hub.test', 'hub.test', '', 5, 'https://']) assert.throws(() => os(bad), /hubUrl/);
});
