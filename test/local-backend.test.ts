// Local-model backend: config validation, the launch wrapper in a real shell, and the session backend rules of Manager.put.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { Manager } from '../src/manager.ts';
import { forBackend, localLaunch } from '../src/sandbox.ts';

const local = {
  baseUrl: 'http://bob.test:8080',
  model: 'gptoss-np1-128k',
  providers: ['local-model-fqdn', 'github-runner'],
};
const osCfg = (l: unknown) =>
  parseConfig({ backend: 'openshell', openshell: { image: 'i', providers: ['claude-runner'], local: l } });

test('openshell.local is validated and defaulted', () => {
  const l = osCfg(local).openshell!.local!;
  assert.deepEqual([l.contextTokens, l.autoCompactPct, l.keyEnv], [131072, 75, 'REVIEW_ORCHESTRATOR_AUTH_TOKEN_LOCAL']);
  assert.equal(parseConfig({ backend: 'openshell', openshell: { image: 'i' } }).openshell!.local, undefined);
  assert.throws(() => osCfg({ ...local, baseUrl: 'http://bob.test:8080/v1' }), /baseUrl/);
  assert.throws(() => osCfg({ ...local, model: '--flag' }), /model/);
  assert.throws(() => osCfg({ ...local, keyEnv: 'lower' }), /keyEnv/);
  assert.throws(() => osCfg({ ...local, contextTokens: 10 }), /contextTokens/);
  assert.throws(() => osCfg({ ...local, extra: 1 }), /unknown/);
});

test('a local session gets the local providers and policy, a claude session the normal ones', () => {
  const c = osCfg({ ...local, policy: '/etc/runner/policy-local.yaml' }).openshell!;
  assert.deepEqual(forBackend(c, 'claude').providers, ['claude-runner']);
  assert.deepEqual(forBackend(c, 'local').providers, local.providers);
  assert.equal(forBackend(c, 'local').policy, '/etc/runner/policy-local.yaml');
  assert.equal(forBackend(c, 'claude').policy, undefined);
});

test('localLaunch sets the gateway variables and never a key', () => {
  const l = osCfg(local).openshell!.local!;
  const r = localLaunch(l, 'claude', ['-p']);
  assert.equal(r.file, 'sh');
  assert.deepEqual(r.args.slice(-2), ['claude', '-p']);
  assert.equal(r.env.ANTHROPIC_BASE_URL, local.baseUrl);
  for (const k of [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
  ])
    assert.equal(r.env[k as keyof typeof r.env], local.model);
  assert.equal(r.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '131072');
  assert.equal(r.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '75');
  assert.ok(!('ANTHROPIC_AUTH_TOKEN' in r.env));
});

const have = (c: string): boolean => spawnSync('sh', ['-c', `command -v ${c}`]).status === 0;
const skip = !have('printenv') ? 'sh or printenv missing' : false;

// Runs the wrapper (which execs a shell printing the two token variables) and collects its result; async so an in-process server can answer its probe.
function wrapper(baseUrl: string, env: Record<string, string>) {
  const l = { ...osCfg(local).openshell!.local!, baseUrl };
  const r = localLaunch(l, 'sh', ['-c', 'echo "$ANTHROPIC_AUTH_TOKEN|$CLAUDE_CODE_OAUTH_TOKEN"']);
  return new Promise<{ status: number | null; out: string; err: string }>((resolve) => {
    const p = spawn(r.file, r.args, { env: { ...process.env, DAR_PROBE_SLEEP: '0', ...env } });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (status) => resolve({ status, out, err }));
  });
}

test(
  'the wrapper probes /health, moves the placeholder to ANTHROPIC_AUTH_TOKEN and drops the OAuth one',
  { skip },
  async () => {
    const srv = http
      .createServer((q, s) => (s.statusCode = q.url === '/health' ? 200 : 404) && s.end())
      .listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
      const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      const env = { REVIEW_ORCHESTRATOR_AUTH_TOKEN_LOCAL: 'ph-local', CLAUDE_CODE_OAUTH_TOKEN: 'ph-claude' };
      const ok = await wrapper(url, env);
      assert.deepEqual([ok.status, ok.out.trim()], [0, 'ph-local|']);
      const noKey = await wrapper(url, { REVIEW_ORCHESTRATOR_AUTH_TOKEN_LOCAL: '' });
      assert.equal(noKey.status, 70);
      assert.match(noKey.err, /provider is not attached/);
    } finally {
      srv.close();
    }
  },
);

test('an unreachable server is a one-line error and claude never starts', { skip }, async () => {
  const dead = await wrapper('http://127.0.0.1:1', { REVIEW_ORCHESTRATOR_AUTH_TOKEN_LOCAL: 'ph-local' });
  assert.equal(dead.status, 69);
  assert.match(dead.err, /not reachable/);
  assert.equal(dead.out, '');
});

function manager(config: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-loc-'));
  const m = new Manager({
    config: { cap: 5, idleMinutes: 1, model: 'sonnet', ...config },
    store: { append: () => ({ seq: 1 }) },
    logger: { write: () => 1, reserve: () => 1 },
    policy: { canonical: (p: string) => p },
    stateDir: dir,
    owner: 'me',
  } as unknown as ConstructorParameters<typeof Manager>[0]);
  return { m, dir };
}
const enabled = { backend: 'openshell', openshell: { local: osCfg(local).openshell!.local } };

test('put: backend local uses the configured model, is visible in the view, and cannot change later', () => {
  const { m, dir } = manager(enabled);
  const a = m.put('a', { cwd: dir, backend: 'local', model: 'opus' });
  assert.deepEqual([a.session.view().backend, a.session.view().model], ['local', local.model]);
  assert.equal(m.put('a', { cwd: dir }).session.view().backend, 'local', 'an omitted backend keeps it');
  assert.throws(() => m.put('a', { cwd: dir, backend: 'claude' }), /cannot change/);
  const b = m.put('b', { cwd: dir, model: 'opus' });
  assert.deepEqual([b.session.view().backend, b.session.view().model], ['claude', 'opus']);
  assert.throws(() => m.put('b', { cwd: dir, backend: 'local' }), /cannot change/);
  assert.throws(() => m.put('c', { cwd: dir, backend: 'gpu' }), /backend must be/);
});

test('put: backend local is refused when it is not configured', () => {
  for (const cfg of [{}, { backend: 'openshell', openshell: {} }])
    assert.throws(() => manager(cfg).m.put('a', { cwd: '/x', backend: 'local' }), /not configured/);
});

test('put: a local session with a sessionId is refused as such, before any transcript lookup', () => {
  const { m, dir } = manager(enabled);
  assert.throws(() => m.put('a', { cwd: dir, backend: 'local', sessionId: 'not-a-uuid' }), /cannot adopt/);
  assert.throws(
    () => m.put('b', { cwd: dir, backend: 'local', sessionId: '11111111-1111-4111-8111-111111111111' }),
    /cannot adopt/,
  );
});
