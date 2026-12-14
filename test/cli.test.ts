import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { dryRun, parseCli } from '../src/cli.ts';
import { Logger } from '../src/log.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dar-cli-'));

test('options map to a log level and path; debug wins over quiet', () => {
  assert.equal(parseCli([]).level, 'info');
  assert.equal(parseCli(['-q']).level, 'warn');
  assert.equal(parseCli(['--quiet']).level, 'warn');
  assert.equal(parseCli(['--debug']).level, 'debug');
  assert.equal(parseCli(['--debug', '--quiet']).level, 'debug');
  assert.equal(parseCli(['--dryrun']).dryrun, true);
  assert.equal(parseCli(['--log-file', 'x.log']).logFile, path.resolve('x.log'));
  assert.equal(parseCli(['--log-file', '~/x.log'], '/home/me').logFile, path.resolve('/home/me/x.log'));
});

test('unknown options, stray arguments and an empty --log-file are refused', () => {
  assert.throws(() => parseCli(['--nope']), /nope/);
  assert.throws(() => parseCli(['extra']), /unexpected argument: extra/);
  assert.throws(() => parseCli(['--log-file']), /log-file/);
  assert.throws(() => parseCli(['--log-file', '']), /needs a path/);
});

test('the logger drops entries below its level and writes to the chosen file', () => {
  const d = tmp();
  const file = path.join(d, 'sub.log');
  const l = new Logger(d, true, { level: 'warn', file });
  l.write('debug', 'd');
  l.write('info', 'i');
  l.write('warn', 'w');
  l.write('error', 'e');
  const msgs = fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x).msg);
  assert.deepEqual(msgs, ['w', 'e']);
  assert.ok(!fs.existsSync(path.join(d, 'runner.log')));
  const dbg = new Logger(d, true, { level: 'debug', file });
  dbg.write('debug', 'd2');
  assert.match(fs.readFileSync(file, 'utf8'), /"msg":"d2"/);
});

test('dryrun validates config.json and creates nothing', () => {
  const d = tmp();
  const cli = parseCli(['--dryrun']);
  const out = dryRun(d, cli);
  assert.match(out.join('\n'), /no config.json yet.*\n.*http:\/\/127\.0\.0\.1:\d+/);
  assert.deepEqual(fs.readdirSync(d), []);
  fs.writeFileSync(path.join(d, 'config.json'), '{"cap":3}');
  assert.match(dryRun(d, cli)[0]!, /config.json is valid/);
  fs.writeFileSync(path.join(d, 'config.json'), '{"nope":1}');
  assert.throws(() => dryRun(d, cli), /unknown key/);
});
