// Claude Code CLI: launch arguments, stream-json parsing, the [[file:...]] reply convention.
// Protocol facts (observed in discord-router's live use of claude -p; testkit/fake-claude.ts reproduces them and test/session.test.ts
// and test/http.test.ts assert them): system/init appears only after the first user message; one `result` per turn;
// a message sent mid-turn is folded into the running turn; AskUserQuestion arrives as a control_request only with
// --permission-prompt-tool stdio and is answered by a control_response carrying `answers`. Not pinned to a Claude Code version.

export interface LaunchOptions {
  prefix: string[];
  flags: string[];
  model: string;
  sessionId: string;
  resume: boolean;
  promptFile: string;
}

// The system prompt goes in a file passed by path: Windows limits the command line to ~32 KB.
export function buildArgs(o: LaunchOptions): string[] {
  return [
    ...o.prefix,
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-prompt-tool',
    'stdio',
    ...o.flags,
    '--model',
    o.model,
    '--append-system-prompt-file',
    o.promptFile,
    o.resume ? '--resume' : '--session-id',
    o.sessionId,
  ];
}

/** Which stderr text means "wrong flag for this session": --session-id on a saved session, --resume on one that never ran. */
export const startErrorFor = (resuming: boolean): RegExp => (resuming ? /No conversation found/ : /already in use/);
// 0xC0000142 (DLL init failed) at process start was seen intermittently on Windows: same flag, one retry.
export const DLL_INIT = /exit code 3221225794/;

/** Splits a decoded text stream into lines. Feed it strings from a streaming UTF-8 decoder, never raw chunks joined by `+=` on Buffers. */
export class LineSplitter {
  private buf = '';
  /** Unterminated lines discarded for exceeding `max`; the caller reads and resets it. */
  dropped = 0;
  private max: number;
  constructor(max = 32 * 1024 * 1024) {
    this.max = max;
  }
  push(chunk: string): string[] {
    this.buf += chunk;
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    if (this.buf.length > this.max) {
      this.buf = '';
      this.dropped++;
    }
    return lines.filter((l) => l.trim());
  }
}

// Claude stream-json frames are untyped
export type Msg = Record<string, any>;

export function parseLine(line: string): Msg | null {
  try {
    const m: unknown = JSON.parse(line);
    return typeof m === 'object' && m !== null && !Array.isArray(m) ? (m as Msg) : null;
  } catch {
    return null;
  }
}

export interface Question {
  requestId: string;
  questions: {
    question: string;
    header: string;
    multiSelect: boolean;
    options: { label: string; description: string }[];
  }[];
}

/** Normalise an AskUserQuestion tool input into the API's Question shape; null when it carries no usable question. */
export function toQuestion(requestId: string, input: Msg | undefined): Question | null {
  const qs: unknown = input?.questions;
  if (!Array.isArray(qs) || !qs.length) return null;
  return {
    requestId,
    questions: qs.map((q: Msg) => ({
      question: String(q?.question ?? ''),
      header: String(q?.header ?? ''),
      multiSelect: !!q?.multiSelect,
      options: (Array.isArray(q?.options) ? q.options : []).map((o: Msg) => ({
        label: String(o?.label ?? ''),
        description: String(o?.description ?? ''),
      })),
    })),
  };
}

export const userMessage = (text: string): string =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';

export const interruptRequest = (id: string): string =>
  JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'interrupt' } }) + '\n';

export const allowResponse = (id: string, input: unknown): string =>
  JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', request_id: id, response: { behavior: 'allow', updatedInput: input } },
  }) + '\n';

/** Deny a tool request: `message` is what the model reads as the tool result. */
export const denyResponse = (id: string, message: string): string =>
  JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', request_id: id, response: { behavior: 'deny', message } },
  }) + '\n';

export const answerResponse = (id: string, questions: unknown, answers: Record<string, string>): string =>
  allowResponse(id, { questions, answers });

/** Input tokens of one API call's usage (fresh + cache read + cache creation). */
export const usageTokens = (usage: Msg | undefined): number =>
  (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0);

/** Context percent: the LAST top-level API call's input usage over the model's window. The turn aggregate is inflated ~5x after tool use. */
export function contextPercent(usage: Msg | undefined, window: unknown): number | null {
  const tok = usageTokens(usage);
  return tok > 0 && typeof window === 'number' && window > 0 ? (tok / window) * 100 : null;
}

export const LIMIT_RE = /hit your .{0,40}limit/i;
const RESET_RE = /hit your .{0,40}limit.{0,6}resets (\d{1,2})(?::(\d{2}))? ?([ap]m) \(([^)]+)\)/i;

// Offset of `tz` from UTC at the instant `utcMs`, in ms (Intl is the only source in Node that knows IANA zone ids).
function tzOffsetMs(utcMs: number, tz: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(utcMs))
      .map((x) => [x.type, x.value]),
  );
  return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - Math.floor(utcMs / 1000) * 1000;
}

/** "You've hit your 5-hour limit · resets 10:30pm (America/New_York)": the next such instant after `now`, or null when unreadable. */
export function parseReset(text: string, now: Date = new Date()): Date | null {
  const m = RESET_RE.exec(text);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (/pm/i.test(m[3]!)) h += 12;
  const min = m[2] ? Number(m[2]) : 0;
  const tz = m[4]!;
  try {
    const d = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(now)
        .map((x) => [x.type, x.value]),
    );
    for (let add = 0; add < 3; add++) {
      const guess = Date.UTC(+d.year!, +d.month! - 1, +d.day! + add, h, min, 0);
      const at = new Date(guess - tzOffsetMs(guess, tz));
      if (at > now) return at;
    }
  } catch {
    /* unknown zone */
  }
  return null;
}

const MARK = /^[ \t]*\[\[file:\s*(.+?)\s*\]\][ \t]*$/gim;
export const MAX_FILES = 10;

/** Pull `[[file:<path>]]` lines out of a final reply. */
export function extractFiles(text: string): { text: string; requested: string[] } {
  const requested: string[] = [];
  const out = text
    .replace(MARK, (_m, p: string) => {
      requested.push(p.replace(/^["']|["']$/g, ''));
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text: out, requested };
}

export const FILE_HINT =
  `File sharing: to send the user a file or screenshot, put a line \`[[file:<absolute path>]]\` in your final reply (one line per file, at most ${MAX_FILES}). ` +
  'The line is removed from the message and the file is delivered if it lies inside the folders this runner allows.';

/** Environment for a claude process. threadId: the hub session key (= the Discord thread id); exported as HUB_THREAD_ID so child processes can name their thread. disableAutoCompact: the hub compacts instead (its autoCompactPct), so claude's own must not race it. */
export function launchEnv(
  c: { disableAutoCompact: boolean },
  base: NodeJS.ProcessEnv,
  threadId?: string,
): NodeJS.ProcessEnv {
  return {
    ...base,
    ...(c.disableAutoCompact ? { DISABLE_AUTO_COMPACT: '1' } : {}),
    ...(threadId ? { HUB_THREAD_ID: threadId } : {}),
  };
}
