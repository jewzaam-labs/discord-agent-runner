import assert from 'node:assert/strict';
import { StringDecoder } from 'node:string_decoder';
import { test } from 'node:test';
import {
  LineSplitter,
  buildArgs,
  contextPercent,
  extractFiles,
  launchEnv,
  parseLine,
  parseReset,
  startErrorFor,
  toQuestion,
  userMessage,
} from '../src/claude.ts';

test('LineSplitter reassembles lines and multi-byte characters split across chunks', () => {
  const bytes = Buffer.from('{"t":"€€"}\n{"t":"b"}\npartial', 'utf8');
  const dec = new StringDecoder('utf8');
  const sp = new LineSplitter();
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += 4) lines.push(...sp.push(dec.write(bytes.subarray(i, i + 4))));
  assert.deepEqual(lines, ['{"t":"€€"}', '{"t":"b"}']);
  assert.deepEqual(sp.push('\n'), ['partial']);
});

test('parseLine accepts JSON objects only', () => {
  assert.deepEqual(parseLine('{"type":"result"}'), { type: 'result' });
  assert.equal(parseLine('not json'), null);
  assert.equal(parseLine('[1]'), null);
  assert.equal(parseLine('3'), null);
});

test('buildArgs: documented flags, configured flags, model, prompt file, session flag', () => {
  const base = {
    prefix: ['x.js'],
    flags: ['--strict-mcp-config'],
    model: 'opus',
    sessionId: 'sid',
    promptFile: 'p.md',
  };
  const first = buildArgs({ ...base, resume: false });
  assert.deepEqual(first.slice(0, 10), [
    'x.js',
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-prompt-tool',
    'stdio',
    '--strict-mcp-config',
  ]);
  assert.deepEqual(first.slice(-6), ['--model', 'opus', '--append-system-prompt-file', 'p.md', '--session-id', 'sid']);
  assert.deepEqual(buildArgs({ ...base, resume: true }).slice(-2), ['--resume', 'sid']);
  assert.ok(!first.includes('--continue'));
});

test('start errors map to the retry flag', () => {
  assert.ok(startErrorFor(false).test('Error: Session ID x is already in use.'));
  assert.ok(startErrorFor(true).test('No conversation found with session ID: x'));
  assert.ok(!startErrorFor(true).test('already in use'));
});

test('toQuestion normalises AskUserQuestion input', () => {
  assert.equal(toQuestion('r', undefined), null);
  assert.equal(toQuestion('r', { questions: [] }), null);
  const q = toQuestion('r', { questions: [{ question: 'Q?', header: 'H', options: [{ label: 'A' }] }] });
  assert.deepEqual(q, {
    requestId: 'r',
    questions: [{ question: 'Q?', header: 'H', multiSelect: false, options: [{ label: 'A', description: '' }] }],
  });
});

test('contextPercent: input + cache read + cache creation over the window', () => {
  assert.equal(
    contextPercent({ input_tokens: 50, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 }, 1000),
    10,
  );
  assert.equal(contextPercent({ input_tokens: 0 }, 1000), null);
  assert.equal(contextPercent({ input_tokens: 5 }, undefined), null);
});

test('extractFiles pulls [[file:]] lines out of a reply', () => {
  const r = extractFiles('Done.\n\n[[file:C:\\a b\\x.png]]\n  [[file: "/tmp/y.txt" ]]  \nbye [[file:/not/a/line]]');
  assert.deepEqual(r.requested, ['C:\\a b\\x.png', '/tmp/y.txt']);
  assert.equal(r.text, 'Done.\n\nbye [[file:/not/a/line]]');
});

test('userMessage is one stream-json line', () => {
  const m = userMessage('héllo\nworld');
  assert.ok(m.endsWith('\n') && m.indexOf('\n') === m.length - 1);
  assert.deepEqual(JSON.parse(m), { type: 'user', message: { role: 'user', content: 'héllo\nworld' } });
});

test('parseReset reads the reset time and zone from the usage-limit message', () => {
  const msg = "You've hit your 5-hour limit · resets 10:30pm (America/New_York)";
  const at = parseReset(msg, new Date('2026-12-12T12:00:00Z'));
  assert.equal(at?.toISOString(), '2026-12-13T03:30:00.000Z'); // 22:30 EST = 03:30Z
  assert.equal(parseReset(msg, new Date('2026-12-13T04:00:00Z'))?.toISOString(), '2026-12-14T03:30:00.000Z');
  assert.equal(parseReset('hit your limit · resets 9am (Not/AZone)'), null);
  assert.equal(parseReset('no limit here'), null);
});

test('launchEnv sets DISABLE_AUTO_COMPACT only when asked', () => {
  const base = { PATH: 'x' };
  assert.deepEqual(launchEnv({ disableAutoCompact: false }, base), { PATH: 'x' });
  assert.deepEqual(launchEnv({ disableAutoCompact: true }, base), { PATH: 'x', DISABLE_AUTO_COMPACT: '1' });
  assert.deepEqual(base, { PATH: 'x' });
});

test('launchEnv exports HUB_THREAD_ID for the thread the session serves', () => {
  assert.deepEqual(launchEnv({ disableAutoCompact: false }, { PATH: 'x' }, '123'), { PATH: 'x', HUB_THREAD_ID: '123' });
  assert.equal(launchEnv({ disableAutoCompact: false }, {}).HUB_THREAD_ID, undefined);
});
