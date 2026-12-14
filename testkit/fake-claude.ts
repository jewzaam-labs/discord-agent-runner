// Offline stand-in for `claude -p --input-format stream-json --output-format stream-json` (ported from discord-router's fake).
// env FAKE_STATE_DIR: transcripts per session id, so --resume works across processes. spawns.log there gets one JSON line per spawn: the --resume / --session-id tokens only, no values.
// env FAKE_BOOM: exit 1 at start with that text on stderr ('1' means 'boom').
// Behaviours by user text: "remember <w>" -> OK; "what word" -> the remembered word; "SLOW <ms>" -> slow, interruptible turn
// (later messages are folded into it); "BIG <n>" -> n euro signs; "TOOLS" -> 3 API calls (per-call usage 100/200/300);
// "ASK" -> AskUserQuestion control_request; "BG <ms>" -> a background task for that long after the turn; "FILE <path>" -> reply with
// a [[file:path]] line; "LIMIT" -> the usage-limit message; "DIE" -> crash before persisting; "DIEP" -> crash after persisting;
// "STDERR" -> reply and write to stderr.
// Start errors copy real claude (exit 1): --session-id of a persisted id -> "already in use"; --resume of an unknown id -> "No conversation found".
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

type Msg = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const args = process.argv.slice(2);
const opt = (f: string) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};
const resume = opt('--resume');
const sid = resume || opt('--session-id') || randomUUID();
const model = opt('--model') || 'sonnet';
const stateDir = process.env.FAKE_STATE_DIR || '.';
const stateFile = path.join(stateDir, sid + '.json'); // file exists = session persisted
fs.mkdirSync(stateDir, { recursive: true });
fs.appendFileSync(
  path.join(stateDir, 'spawns.log'),
  JSON.stringify(args.filter((a) => a === '--resume' || a === '--session-id')) + '\n',
);
const fail = (msg: string): never => {
  process.stderr.write(msg + '\n');
  process.exit(1);
};
if (process.env.FAKE_BOOM) fail(process.env.FAKE_BOOM === '1' ? 'boom' : process.env.FAKE_BOOM);
if (!resume && fs.existsSync(stateFile)) fail('Error: Session ID ' + sid + ' is already in use.');
let transcript: [string, string][] = [];
if (resume) {
  try {
    transcript = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    fail('No conversation found with session ID: ' + sid);
  }
}
const out = (o: Msg) => process.stdout.write(JSON.stringify({ session_id: sid, ...o }) + '\n');
let inited = false;
let busy: { texts: string[]; timer?: NodeJS.Timeout } | null = null;
let procCost = 0;
let pendingAsk: string | null = null;

const reply = (t: string): string => {
  let m: RegExpExecArray | null;
  if ((m = /^BIG (\d+)/.exec(t))) return '€'.repeat(+m[1]!);
  if (/remember (\w+)/i.test(t)) return 'OK';
  if (/what.*word/i.test(t)) {
    const words = transcript.filter((x) => x[0] === 'user').map((x) => /remember (\w+)/i.exec(x[1]));
    const last = words.filter(Boolean).at(-1);
    return last ? last[1]! : 'unknown';
  }
  if ((m = /^FILE (.+)$/.exec(t))) return `here you go\n[[file:${m[1]}]]`;
  if (/^LIMIT\b/.test(t)) return "You've hit your 5-hour limit · resets 10:30pm (America/New_York)";
  return 'echo: ' + t.replace(/^SLOW \d+ ?/, '');
};

function finish(interrupted: boolean) {
  const b = busy!;
  busy = null;
  clearTimeout(b.timer);
  procCost += 0.01;
  const base = { total_cost_usd: procCost, num_turns: 1, modelUsage: { ['fake-' + model]: { contextWindow: 1000 } } };
  if (interrupted) {
    out({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
    });
    return out({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: '',
      usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      ...base,
    });
  }
  const text = b.texts.map(reply).join(' + ');
  transcript.push(['assistant', text]);
  fs.writeFileSync(stateFile, JSON.stringify(transcript));
  const per = (u: Msg, t: string) =>
    out({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { model: 'fake-' + model, content: [{ type: 'text', text: t }], usage: u },
    });
  let usage = { input_tokens: 50, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 };
  if (b.texts.includes('TOOLS')) {
    for (const k of [100, 200, 300])
      per(
        { input_tokens: 0, cache_read_input_tokens: k, cache_creation_input_tokens: 0 },
        k === 300 ? text : `step ${k}`,
      );
    usage = { input_tokens: 0, cache_read_input_tokens: 600, cache_creation_input_tokens: 0 }; // aggregate over the 3 calls
  } else per(usage, text);
  if (b.texts.includes('STDERR')) process.stderr.write('secret-ish stderr detail\n');
  out({ type: 'result', subtype: 'success', is_error: false, result: text, usage, ...base });
  const bg = /^BG (\d+)/.exec(b.texts[0] ?? '');
  if (bg) {
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ id: 't1' }] });
    setTimeout(() => out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }), +bg[1]!);
  }
}

function onMessage(m: Msg) {
  if (m.type === 'control_request' && m.request.subtype === 'interrupt') {
    out({
      type: 'control_response',
      response: { subtype: 'success', request_id: m.request_id, response: { still_queued: [] } },
    });
    if (busy) finish(true);
    return;
  }
  if (m.type === 'control_response' && pendingAsk && m.response.request_id === pendingAsk) {
    pendingAsk = null;
    busy!.texts[0] = 'answers ' + JSON.stringify(m.response.response.updatedInput.answers);
    return finish(false);
  }
  if (m.type !== 'user') return;
  const text: string = m.message.content;
  if (!inited) {
    inited = true;
    out({ type: 'system', subtype: 'init', model: 'fake-' + model });
  }
  if (text === 'DIE') process.exit(3); // dies before anything is persisted
  transcript.push(['user', text]);
  fs.writeFileSync(stateFile, JSON.stringify(transcript)); // real claude persists on the first message, before the turn ends
  if (text === 'DIEP') process.exit(3); // dies after persisting
  if (busy) {
    busy.texts.push(text); // folded into the running turn
    return;
  }
  busy = { texts: [text] };
  if (text === 'ASK') {
    pendingAsk = randomUUID();
    return out({
      type: 'control_request',
      request_id: pendingAsk,
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: {
          questions: [
            {
              question: 'Which color?',
              header: 'Color',
              options: [
                { label: 'Red', description: '' },
                { label: 'Blue', description: '' },
              ],
              multiSelect: false,
            },
          ],
        },
      },
    });
  }
  const slow = /^SLOW (\d+)/.exec(text);
  busy.timer = setTimeout(() => finish(false), slow ? +slow[1]! : 5);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d: string) => {
  buf += d;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const l = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (l.trim()) onMessage(JSON.parse(l));
  }
});
process.stdin.on('end', () => process.exit(0));
