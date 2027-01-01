// The remote scripts of the openshell backend (src/sandbox.ts) run for real in a POSIX shell, with `cat` as the "claude": the fake openshell CLI
// only recognises their marker line, so this is the only test that executes them. Needs sh, mkfifo and, for the group kill, Linux; setsid is
// shimmed where it is missing (Git for Windows).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REMOTE_SCRIPTS } from '../src/sandbox.ts';
import { ALIAS, MARK, PLACEHOLDER_ERE, scrubbedCount } from '../src/scrub.ts';

const have = (c: string): boolean => spawnSync('sh', ['-c', `command -v ${c}`]).status === 0;
const skip = !have('mkfifo') || !have('nohup') ? 'sh, mkfifo or nohup missing' : false;

test('start, send, status, watch and kill scripts work in a real shell', { skip }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-sh-'));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  if (!have('setsid')) {
    fs.writeFileSync(path.join(bin, 'setsid'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  }
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const d = path.join(tmp, 'sess').split(path.sep).join('/');
  const run = (script: string, args: string[], input = '') =>
    spawnSync('sh', ['-c', script, 'sh', ...args], { env, input, encoding: 'utf8', timeout: 20000 });
  try {
    assert.equal(run(REMOTE_SCRIPTS.START, [d, tmp, 'cat']).status, 0, 'start returns once the pid file exists');
    assert.equal(run(REMOTE_SCRIPTS.STATUS, [d]).stdout.trim(), 'alive');
    assert.equal(run(REMOTE_SCRIPTS.SEND, [d], 'one\n').status, 0);
    assert.equal(run(REMOTE_SCRIPTS.SEND, [d], 'two\n').status, 0);
    const t0 = Date.now();
    while (fs.readFileSync(`${d}/out.log`, 'utf8') !== 'one\ntwo\n') {
      if (Date.now() - t0 > 10000) assert.fail('cat did not echo through the FIFO into out.log');
      await new Promise((r) => setTimeout(r, 50));
    }
    // watch from byte 5 (1-based) prints the second line, and it ends once claude has
    const watch = spawnSync('sh', ['-c', REMOTE_SCRIPTS.WATCH, 'sh', d, '5'], { env, encoding: 'utf8', timeout: 1500 });
    assert.equal(watch.stdout, 'two\n');
    if (process.platform === 'linux') {
      assert.equal(run(REMOTE_SCRIPTS.KILL, [d]).status, 0);
      assert.equal(run(REMOTE_SCRIPTS.STATUS, [d]).stdout.trim(), 'none', 'killed group, no exit file');
      assert.equal(run(REMOTE_SCRIPTS.START, [d, tmp, 'sh', '-c', 'exit 7']).status, 0);
      const t1 = Date.now();
      while (run(REMOTE_SCRIPTS.STATUS, [d]).stdout.trim() !== 'exit 7') {
        if (Date.now() - t1 > 10000) assert.fail('exit code not recorded');
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  } finally {
    for (const n of ['pid', 'watch'])
      try {
        process.kill(Number(fs.readFileSync(`${d}/${n}`, 'utf8')));
      } catch {
        /* gone */
      }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test(
  'file script: prints base64 of a regular file under the roots, refuses the rest with distinct exit codes',
  { skip: !have('realpath') || !have('base64') },
  () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-fetch-'));
    const posix = (p: string) => spawnSync('sh', ['-c', 'realpath "$1"', 'sh', p], { encoding: 'utf8' }).stdout.trim();
    try {
      const out = path.join(tmp, 'out');
      fs.mkdirSync(path.join(out, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'secret.txt'), 'token');
      fs.writeFileSync(path.join(out, 'a.png'), Buffer.from([0, 1, 2, 250, 251]));
      fs.writeFileSync(path.join(out, 'sub', 'empty.txt'), '');
      const root = posix(out);
      const run = (p: string) =>
        spawnSync('sh', ['-c', REMOTE_SCRIPTS.FETCH, 'sh', p, root], { encoding: 'utf8', timeout: 20000 });
      const ok = run(`${root}/a.png`);
      assert.equal(ok.status, 0);
      assert.deepEqual([...Buffer.from(ok.stdout, 'base64')], [0, 1, 2, 250, 251]);
      assert.equal(run(`${root}/none.png`).status, 3);
      assert.equal(run(`${root}/../secret.txt`).status, 4, 'dot-dot resolves out of the root');
      assert.equal(run(`${root}/sub`).status, 5, 'a directory');
      assert.equal(run(`${root}/sub/empty.txt`).status, 7);
      assert.equal(run(`${root}-evil/x`).status, 3);
      if (process.platform === 'linux') {
        fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(out, 'link.txt'));
        fs.symlinkSync(tmp, path.join(out, 'dir'));
        assert.equal(run(`${root}/link.txt`).status, 4, 'a symlink to a file outside the root');
        assert.equal(run(`${root}/dir/secret.txt`).status, 4, 'a symlinked folder that leaves the root');
        assert.equal(run(`${root}/link.txt`).stdout, '', 'nothing is printed for a refusal');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  },
);

test(
  'scrub script replaces every placeholder in the session own transcripts only, and is idempotent',
  { skip: !have('sed') || !have('grep') || !have('find') },
  () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dar-scrub-'));
    const proj = path.join(tmp, '.claude', 'projects', '-sandbox-work');
    const sid = 'sess-1';
    const put = (f: string, t: string) => {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, t);
    };
    const ph = `${MARK}GH_TOKEN`;
    const mine = [
      `{"a":"GH_TOKEN=${ph}\\nx"}`,
      `{"b":"sk-ant-${ALIAS}ANTHROPIC_API_KEY and ${MARK}v3_HUB_TOKEN"}`,
      `{"c":"\\n${ALIAS}K"}`,
      '',
    ].join('\n');
    put(path.join(proj, `${sid}.jsonl`), mine);
    put(path.join(proj, sid, 'subagents', 'a.jsonl'), `{"d":"${ph}"}\n`);
    const other = `{"a":"${ph}"}\n`;
    put(path.join(proj, 'sess-10.jsonl'), other);
    const run = () =>
      spawnSync('sh', ['-c', REMOTE_SCRIPTS.SCRUB, 'sh', sid], {
        env: { ...process.env, HOME: tmp.split(path.sep).join('/') },
        encoding: 'utf8',
        timeout: 20000,
      });
    try {
      const r = run();
      assert.equal(r.status, 0);
      assert.equal(scrubbedCount(r.stdout), 5);
      const t = fs.readFileSync(path.join(proj, `${sid}.jsonl`), 'utf8');
      assert.ok(!new RegExp(PLACEHOLDER_ERE).test(t));
      assert.equal(
        t
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as unknown).length,
        3,
        'still valid JSON lines',
      );
      assert.match(t, /GH_TOKEN=\[redacted placeholder\]\\nx/);
      assert.equal(fs.readFileSync(path.join(proj, 'sess-10.jsonl'), 'utf8'), other, 'another session is untouched');
      assert.equal(scrubbedCount(run().stdout), 0, 'second run changes nothing');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  },
);
