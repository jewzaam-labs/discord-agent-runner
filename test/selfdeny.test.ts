// The runner's own config and state folders are denied even when an allowed root contains them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { newSession, startHarness } from '../testkit/harness.ts';

test('a file in the state dir is refused even when an allowed root contains it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-self-'));
  const h = await startHarness({ allowedRoots: [tmp] }, { tmp });
  const sse = await h.sse();
  try {
    assert.equal((await newSession(h, 's1')).status, 201);
    const secret = path.join(h.stateDir, 'leak.txt');
    fs.writeFileSync(secret, 'x');
    const ok = path.join(h.root, 'ok.txt');
    fs.writeFileSync(ok, 'x');
    await h.api('POST', '/v1/sessions/s1/messages', { text: `FILE ${secret}` });
    await sse.waitFor((e) => e.key === 's1' && e.type === 'file.refused');
    assert.ok(!sse.events.some((e) => e.type === 'assistant.file'));
    assert.equal((await newSession(h, 's2', { cwd: h.stateDir })).status, 400);
    assert.equal((await newSession(h, 's3', { cwd: h.configDir })).status, 400);
  } finally {
    sse.close();
    await h.cleanup();
  }
});

test('an allowed root inside the config dir refuses to start', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-self-'));
  const root = path.join(tmp, 'cfg', 'r');
  try {
    await assert.rejects(startHarness({ allowedRoots: [root] }, { tmp, root }), /quarantine/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
