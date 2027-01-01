// One Claude Code session: the running/pending/stopped state machine over a Proc (a session host connection).
import { errorReason, resultSummary, stderrSummary } from './log.ts';
import { randomUUID } from 'node:crypto';
import {
  DLL_INIT,
  LIMIT_RE,
  parseReset,
  LineSplitter,
  MAX_FILES,
  allowResponse,
  answerResponse,
  denyResponse,
  contextPercent,
  usageTokens,
  extractFiles,
  interruptRequest,
  parseLine,
  startErrorFor,
  toQuestion,
  userMessage,
  type Msg,
  type Question,
} from './claude.ts';
import type { Hello, HostRecord, Proc } from './host-client.ts';

export type SessionState = 'running' | 'pending' | 'stopped';

export interface SessionView {
  key: string;
  sessionId: string;
  state: SessionState;
  question: Question | null;
  model: string;
  /** Where the session's Claude Code talks to: Anthropic or the local model server. Fixed at creation. */
  backend: 'claude' | 'local';
  cwd: string;
  live: boolean;
  background: number;
  lastUserMessageAt: string | null;
  lastActivityAt: string | null;
  contextPercent: number | null;
  queued: number;
}

export interface QueuedMessage {
  text: string;
  /** Already accepted once (restart): delivering it again must not emit message.accepted. */
  redeliver?: true;
}

/** Everything persisted about a session (sessions.json). */
export interface SessionRecord {
  key: string;
  sessionId: string;
  model: string;
  /** Absent in records written before the local backend existed: claude. */
  backend?: 'claude' | 'local';
  cwd: string;
  appendSystemPrompt: string;
  started: boolean;
  lastUserMessageAt: string | null;
  lastActivityAt: string | null;
  contextPercent: number | null;
  /** Input tokens of the last turn's last API call: what a swap to a smaller window checks. Absent until a turn has finished. */
  contextTokens?: number;
  queue: QueuedMessage[];
  host: HostRecord | null;
  /** Cumulative cost of the current claude process, so a reattach does not report it as one turn. */
  procCost?: number;
  /** The open AskUserQuestion with the tool input needed to answer it: survives a runner restart (the host's replay buffer may be acked). */
  ask?: { question: Question; input: Msg };
}

export type ErrorCode = 'spawn_failed' | 'resume_failed' | 'exited' | 'crashed';

export interface SessionDeps {
  emit(key: string, type: string, fields?: Record<string, unknown>): void;
  /** Launch claude under a new host. */
  launch(s: Session, resume: boolean): Proc;
  /** Record a failure in the local log and emit session.error with its logRef. */
  fail(s: Session, code: ErrorCode, detail: string): void;
  /** Append full text to the owner-only host log. */
  hostNote(s: Session, label: string, detail: string): void;
  /** Resolve a requested file path: the canonical path, or a refusal reason. */
  checkFile(p: string): { ok: true; path: string } | { ok: false; reason: string };
  /** A host is recorded but not attached (its reattach failed): re-check it; the caller keeps the message queued meanwhile. */
  recheckHost(s: Session): void;
  /** Kill a recorded host that is not attached (pid-verified; its secret is kept until it is gone). */
  killHost(s: Session, host: HostRecord): void;
  /** A slot may have become free or evictable. */
  settled(): void;
  save(): void;
  /** Entry in the local log (info unless a level is given). */
  log(msg: string, fields: Record<string, unknown>, level?: 'info' | 'warn'): void;
  idleMs: number;
  /** How long a finished background task keeps its session from being evicted, for the report turn the CLI starts. Default 60000. */
  settleMs?: number;
  /** A main-agent foreground tool call outstanding longer than this is interrupted. Unset or 0: no cap. */
  foregroundLimitMs?: number;
}

const FOREGROUND_TOOLS = new Set(['Bash', 'PowerShell', 'Agent', 'Task']);

const tail = (s: string, n: number) => s.slice(-n);

export class Session {
  rec: SessionRecord;
  deps: SessionDeps;
  proc: Proc | null = null;
  turn = false; // a turn is in progress
  bg = 0;
  // A background task just ended: the CLI queues its report and starts a turn of its own, but sends nothing until the model answers,
  // so for that gap the session looks idle (evicting it then kills the process before it reads the report).
  settling = false; // not part of state: a finished task must not show as running
  private settleTimer: NodeJS.Timeout | undefined;
  asks = new Map<string, Msg>(); // open AskUserQuestion inputs by request id
  question: Question | null = null;
  lastActivityAt: string | null;
  private sig = '';
  private idleTimer: NodeJS.Timeout | undefined;
  private lines = new LineSplitter();
  private pending: string[] = []; // user texts sent to this process with no result yet
  private resuming = false;
  private sawOutput = false;
  private retried = false;
  private interrupting = false;
  private stderr = '';
  private stderrLogged = false; // runner.log gets the summary of the first stderr chunk of a process; the host log has them all
  private unparsed = 0; // claude stdout lines that were not JSON objects, since the last report
  private lastUsage: Msg | null = null;
  private lastModel: string | null = null;
  private held: string | null = null; // latest assistant text of the turn, not yet known to be the final one
  private procCost = 0;
  private fg = new Map<string, { tool: string; timer: NodeJS.Timeout }>(); // outstanding main-agent foreground calls by tool_use id
  private capNote: string | null = null; // sent as an automatic message once the interrupted turn's result arrives

  constructor(rec: SessionRecord, deps: SessionDeps) {
    this.rec = rec;
    this.deps = deps;
    this.lastActivityAt = rec.lastActivityAt;
    this.sig = this.signature();
  }

  get key() {
    return this.rec.key;
  }
  get live() {
    return this.proc !== null;
  }
  get state(): SessionState {
    if (this.turn || this.bg > 0 || this.question) return 'running';
    return this.rec.queue.length && !this.live ? 'pending' : 'stopped';
  }

  /** Idle and nothing about to start: the only sessions a slot may be taken from. */
  get evictable(): boolean {
    return this.live && this.state === 'stopped' && !this.settling;
  }

  view(): SessionView {
    const r = this.rec;
    return {
      key: r.key,
      sessionId: r.sessionId,
      state: this.state,
      question: this.question,
      model: r.model,
      backend: r.backend ?? 'claude',
      cwd: r.cwd,
      live: this.live,
      background: this.bg,
      lastUserMessageAt: r.lastUserMessageAt,
      lastActivityAt: this.lastActivityAt,
      contextPercent: r.contextPercent,
      queued: r.queue.length,
    };
  }

  private signature(): string {
    return JSON.stringify({ ...this.view(), lastActivityAt: null });
  }

  /** Emit session.updated and persist when anything the API exposes (or the host record) changed. */
  touch(): void {
    const sig = this.signature();
    if (sig === this.sig) return;
    this.sig = sig;
    this.rec.lastActivityAt = this.lastActivityAt;
    this.deps.save();
    this.deps.emit(this.key, 'session.updated', { session: this.view() });
  }

  private activity() {
    this.lastActivityAt = new Date().toISOString();
  }

  // ---- commands

  /** Queue a message for a slot (cap reached). */
  enqueue(text: string): void {
    this.rec.queue.push({ text });
    this.touch();
  }

  /** Deliver a user message, starting or resuming the process if needed. Mid-turn sends are folded into the running turn. */
  deliver(text: string, redeliver = false): boolean {
    if (!this.proc && this.rec.host) {
      // The old host's state is unknown: a second host could run claude twice on one session. Keep the message queued.
      this.deps.recheckHost(this);
      return false;
    }
    if (!this.proc) {
      this.retried = false;
      if (!this.launch(this.rec.started)) {
        this.touch();
        return false;
      }
    }
    clearTimeout(this.idleTimer);
    this.turn = true;
    this.activity();
    this.pending.push(text);
    this.write(userMessage(text));
    if (!redeliver) this.deps.emit(this.key, 'message.accepted', { messageId: randomUUID() });
    this.touch();
    return true;
  }

  /** Start the process for queued messages once a slot is free. */
  flushQueue(): void {
    // One at a time: a failed launch (reported by launch) leaves the rest queued instead of dropping them.
    // The item leaves the queue BEFORE deliver persists and announces, so saved state never lists a delivered message.
    for (let m = this.rec.queue.shift(); m; m = this.rec.queue.shift()) {
      if (!this.deliver(m.text, m.redeliver)) {
        this.rec.queue.unshift(m);
        this.touch();
        break;
      }
    }
  }

  interrupt(): boolean {
    if (!this.turn) return false;
    this.interrupting = true;
    this.write(interruptRequest(randomUUID()));
    return true;
  }

  answer(requestId: string, answers: Record<string, string>): boolean {
    const input = this.asks.get(requestId);
    if (!input || this.question?.requestId !== requestId) return false;
    this.setAsk(null);
    this.write(answerResponse(requestId, input.questions, answers));
    this.deps.emit(this.key, 'question.cleared', { requestId, answered: true });
    this.touch();
    return true;
  }

  /** The owner did not answer in time: deny the AskUserQuestion with `message`, which the model reads as the tool result. */
  expire(requestId: string, message: string): boolean {
    if (!this.asks.has(requestId) || this.question?.requestId !== requestId) return false;
    this.setAsk(null);
    this.write(denyResponse(requestId, message));
    this.deps.emit(this.key, 'question.cleared', { requestId, answered: false });
    this.touch();
    return true;
  }

  /** Track (or clear) the open question in memory and in the persisted record. */
  private setAsk(q: Question | null, input?: Msg) {
    this.question = q;
    this.asks.clear();
    if (q && input) this.asks.set(q.requestId, input);
    if (q && input) this.rec.ask = { question: q, input };
    else delete this.rec.ask;
  }

  /** End the process; the next message resumes the session. Queued messages are discarded, not delivered by that next start. */
  stop(): void {
    this.rec.queue = [];
    this.teardown(true);
    this.touch();
    this.deps.settled();
  }

  /** Drop an idle process to free a slot (cap) without any event besides the state change. */
  evict(): void {
    this.log('evicted to free a slot');
    this.teardown(false);
    this.touch();
  }

  /** Model or cwd changed: restart a live session with --resume. */
  restart(): void {
    if (!this.proc) return;
    this.log('restarting after model or cwd change', { model: this.rec.model, cwd: this.rec.cwd });
    const unanswered = this.pending; // teardown clears it; these still need an answer
    this.teardown(true);
    this.rec.queue.unshift(...unanswered.map((text) => ({ text, redeliver: true as const })));
    if (this.rec.queue.length)
      this.flushQueue(); // a failed launch leaves them queued
    else if (this.rec.started && this.launch(true)) this.armIdle(); // nobody may ever message a restarted idle session
    this.touch();
  }

  /** The runner is exiting: leave the process running under its host. */
  detach(): void {
    clearTimeout(this.idleTimer);
    const p = this.proc;
    this.proc = null;
    p?.detach();
  }

  /** Connect to a host that survived a runner restart. */
  attach(proc: Proc): void {
    const cost = this.rec.procCost ?? 0;
    const rec0 = this.rec.ask;
    this.rec.started = true;
    this.retried = true;
    this.resuming = true;
    this.wire(proc);
    this.sawOutput = true; // a reattached session is past its start phase: a later crash is crashed/exited, not resume_failed
    this.procCost = this.rec.procCost = cost; // wire() starts a new process at 0; this one is the same process
    if (rec0) this.setAsk(rec0.question, rec0.input);
    proc.on('hello', (h: Hello) => {
      if (this.proc !== proc) return;
      this.turn ||= h.busy; // a message delivered after attach already started a turn the host has not heard of yet
      if (h.bg) this.line(h.bg);
      if (!this.turn) this.armIdle();
      this.touch();
    });
  }

  // ---- internals

  private log(msg: string, fields: Record<string, unknown> = {}, level?: 'info' | 'warn') {
    this.deps.log(msg, { key: this.key, sessionId: this.rec.sessionId, ...fields }, level);
  }

  private write(s: string) {
    this.proc?.write(s);
  }

  private teardown(clearTurn: boolean) {
    clearTimeout(this.idleTimer);
    const p = this.proc;
    this.proc = null; // first: the late close event is ignored
    if (clearTurn) {
      if (this.question)
        this.deps.emit(this.key, 'question.cleared', { requestId: this.question.requestId, answered: false });
      if (this.turn) this.deps.emit(this.key, 'turn.finished', { result: 'interrupted' });
    }
    this.setAsk(null);
    this.turn = false;
    this.bg = 0;
    this.endSettle();
    this.interrupting = false;
    this.clearFg();
    this.capNote = null;
    this.pending = [];
    this.held = null;
    // An unattached host (its reattach failed) has no Proc: kill it by pid, never just forget it.
    if (!p && this.rec.host) this.deps.killHost(this, this.rec.host);
    this.rec.host = null;
    p?.kill();
  }

  // resume=false: --session-id; true: --resume. We cannot always know which holds (a first turn that died may or may not have been
  // persisted), so closed() retries ONCE: with the other flag on the matching start error, with the same flag on a Windows DLL-init exit.
  private launch(resume: boolean): boolean {
    this.resuming = resume;
    this.sawOutput = false;
    let proc: Proc;
    try {
      proc = this.deps.launch(this, resume);
    } catch (e) {
      this.proc = null;
      this.turn = false;
      this.rec.host = null;
      this.deps.fail(this, 'spawn_failed', `launch failed: ${(e as Error)?.message ?? e}`);
      return false;
    }
    this.wire(proc);
    return true;
  }

  private wire(proc: Proc) {
    this.proc = proc;
    this.rec.host = proc.host;
    this.stderr = '';
    this.stderrLogged = false;
    this.unparsed = 0;
    this.bg = 0;
    this.endSettle();
    this.procCost = this.rec.procCost = 0;
    this.lines = new LineSplitter();
    proc.on('out', (d: string) => {
      if (this.proc !== proc) return;
      this.sawOutput = true;
      for (const l of this.lines.push(d)) this.line(l);
      if (this.lines.dropped) {
        this.log('claude output line over the size limit dropped', { lines: this.lines.dropped }, 'warn');
        this.lines.dropped = 0;
      }
    });
    proc.on('err', (d: string) => {
      if (this.proc !== proc) return;
      this.stderr = tail(this.stderr + d, 4000);
      if (!this.stderrLogged) this.log('claude stderr', stderrSummary(d), 'warn');
      this.stderrLogged = true;
      this.deps.hostNote(this, 'stderr', d.trimEnd());
    });
    proc.on('info', () => this.proc === proc && this.deps.save());
    proc.on('close', (code: number) => this.closed(proc, `exit code ${code}${proc.reason ? ` (${proc.reason})` : ''}`));
  }

  private closed(proc: Proc, why: string) {
    if (this.proc !== proc) return; // we stopped it ourselves
    this.reportUnparsed();
    const wasTurn = this.turn;
    const dllInit = DLL_INIT.test(why);
    if (wasTurn && !this.sawOutput && !this.retried && (dllInit || startErrorFor(this.resuming).test(this.stderr))) {
      this.retried = true;
      const msgs = this.pending;
      this.proc = null;
      this.pending = [];
      const flag = dllInit ? this.resuming : !this.resuming;
      this.log('retrying start with the other session flag', {
        flag: flag ? '--resume' : '--session-id',
        why,
        ...stderrSummary(this.stderr),
      });
      if (!this.launch(flag)) {
        // launch() reported spawn_failed; keep the messages for the next start and close the turn
        this.rec.queue.unshift(...msgs.map((text) => ({ text, redeliver: true as const }))); // already accepted once
        const reason = errorReason(this.stderr, true);
        this.deps.emit(this.key, 'turn.finished', { result: 'error', ...(reason && { reason }) });
        this.teardown(false);
        this.touch();
        this.deps.settled();
        return;
      }
      for (const t of msgs) {
        this.pending.push(t);
        this.write(userMessage(t));
      }
      return;
    }
    const startPhase = !this.sawOutput;
    const code = startPhase ? (this.resuming ? 'resume_failed' : 'spawn_failed') : wasTurn ? 'crashed' : 'exited';
    const detail = `${why}${this.stderr ? `: ${this.stderr}` : ''}`;
    this.teardown(true); // emits question.cleared / turn.finished(interrupted) for a turn that never finished
    this.deps.fail(this, code, detail);
    this.touch();
    this.deps.settled();
  }

  /** A throw here would surface in a socket event handler and exit the runner: log it (never the line) and carry on. */
  private line(l: string) {
    try {
      this.handleLine(l);
    } catch (e) {
      this.log('failed to process a claude output line', { detail: (e as Error)?.message ?? String(e) }, 'warn');
    }
  }

  private handleLine(l: string) {
    const e = parseLine(l);
    if (!e) {
      this.unparsed++; // reported with the turn result; never the line, which may hold prompts
      return;
    }
    this.activity();
    const top = !e.parent_tool_use_id;
    if (e.type === 'assistant' && top) {
      if (!this.turn) {
        this.turn = true; // a turn the CLI started itself (a background task's report): not evictable until its result
        this.endSettle();
        this.touch();
      }
      if (e.message?.usage) {
        this.lastUsage = e.message.usage; // sub-agent calls have their own window
        this.lastModel = e.message.model ?? null;
      }
      for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          if (this.held !== null) this.deps.emit(this.key, 'assistant.text', { text: this.held, final: false });
          this.held = b.text;
        }
      }
      for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
        if (b?.type === 'tool_use' && FOREGROUND_TOOLS.has(b.name) && b.input?.run_in_background !== true)
          this.watchFg(String(b.id), b.name);
      }
    } else if (e.type === 'user' && top) {
      for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
        if (b?.type === 'tool_result') this.unwatchFg(String(b.tool_use_id));
      }
    } else if (e.type === 'system' && e.subtype === 'background_tasks_changed') {
      const was = this.bg;
      // Background Bash/sub-agents outlive the turn. The CLI says hosts need not count ambient watchers (they would pin the session
      // forever) nor off_host tasks (their work is not in this process).
      this.bg = Array.isArray(e.tasks) ? e.tasks.filter((t: Msg) => !t?.ambient && !t?.off_host).length : 0;
      if (this.bg < was) this.startSettle();
      if (!this.bg) this.armIdle();
      this.touch();
      if (!this.bg) this.deps.settled();
    } else if (e.type === 'system' && e.subtype === 'task_notification') {
      this.startSettle(); // sent before the task leaves background_tasks_changed; also covers a task that was never counted
      this.touch();
    } else if (e.type === 'result') {
      this.result(e);
    } else if (e.type === 'control_request' && e.request?.subtype === 'can_use_tool') {
      this.permission(e);
    }
  }

  private permission(e: Msg) {
    const id = String(e.request_id);
    const req = e.request;
    const q = req.tool_name === 'AskUserQuestion' ? toQuestion(id, req.input) : null;
    if (q) {
      const again = this.question?.requestId === id; // replayed by the host after a reattach
      this.setAsk(q, req.input);
      if (!again) this.deps.emit(this.key, 'question.asked', { question: q });
      this.touch();
    } else {
      // The API has no approval channel: other tool requests are allowed; the deployment limits tools with the configured launch flags.
      this.log('auto-allowed tool permission request', { requestId: id, tool_name: req.tool_name }); // never the input
      this.write(allowResponse(id, req.input));
    }
  }

  private reportUnparsed() {
    if (this.unparsed)
      this.log('claude output lines that were not JSON objects ignored', { lines: this.unparsed }, 'warn');
    this.unparsed = 0;
  }

  private result(e: Msg) {
    this.reportUnparsed();
    const interrupted = this.interrupting && e.subtype === 'error_during_execution';
    const isError = !interrupted && (!!e.is_error || e.subtype !== 'success');
    let reason = '';
    if (isError) {
      const detail = typeof e.result === 'string' ? e.result : '';
      reason = errorReason(detail) || errorReason(this.stderr, true) || errorReason(String(e.subtype ?? ''));
      this.log(
        'turn ended in error',
        { subtype: e.subtype, is_error: !!e.is_error, ...(detail && resultSummary(detail)), reason },
        'warn',
      );
      if (detail) this.deps.hostNote(this, 'turn error', detail);
    }
    this.interrupting = false;
    this.clearFg();
    this.pending = [];
    const mus: Msg = e.modelUsage ?? {};
    const name = this.lastModel && mus[this.lastModel] ? this.lastModel : Object.keys(mus)[0];
    // Interrupt results carry zeroed usage: keep the old value.
    const pct = contextPercent(this.lastUsage ?? e.usage, name ? mus[name]?.contextWindow : undefined);
    if (pct !== null) {
      this.rec.contextPercent = pct;
      this.rec.contextTokens = usageTokens(this.lastUsage ?? e.usage);
    }
    this.lastUsage = this.lastModel = null;
    const total = typeof e.total_cost_usd === 'number' ? e.total_cost_usd : 0; // cumulative per process
    const costUsd = Math.max(0, total - this.procCost);
    if (total !== this.procCost) {
      this.procCost = this.rec.procCost = total;
      this.deps.save();
    }

    const text = interrupted ? '' : typeof e.result === 'string' && e.result.trim() ? e.result : (this.held ?? '');
    this.held = null;
    if (this.question)
      this.deps.emit(this.key, 'question.cleared', { requestId: this.question.requestId, answered: false });
    this.setAsk(null);
    if (!isError && !interrupted) this.rec.started = true; // only a finished turn is certainly persisted
    this.turn = false;
    this.endSettle();

    if (!isError && !interrupted && text) {
      const { text: body, requested } = extractFiles(text);
      // The files go out BEFORE the final text: a client (the hub) posts the reply when it sees the final text, and must already
      // hold this turn's files by then. After the text they arrived too late and were never attached.
      for (const p of requested.slice(0, MAX_FILES)) {
        const c = this.deps.checkFile(p);
        if (c.ok) this.deps.emit(this.key, 'assistant.file', { path: c.path });
        else this.refuseFile(c.reason);
      }
      if (requested.length > MAX_FILES) this.refuseFile(`more than ${MAX_FILES} files`);
      if (body) this.deps.emit(this.key, 'assistant.text', { text: body, final: true });
    }
    // Any result: whether claude marks a usage-limit stop as is_error is not verified, and LIMIT_RE needs the exact reset phrase.
    const limitText = typeof e.result === 'string' ? e.result : '';
    if (LIMIT_RE.test(limitText)) {
      const at = parseReset(limitText);
      this.deps.emit(this.key, 'limit.reached', at ? { resetsAt: at.toISOString() } : {});
    }
    this.deps.emit(this.key, 'turn.finished', {
      result: interrupted ? 'interrupted' : isError ? 'error' : 'success',
      ...(reason && { reason }),
      costUsd,
      ...(this.rec.contextPercent !== null ? { contextPercent: this.rec.contextPercent } : {}),
    });
    this.sendCapNote();
    this.armIdle();
    this.touch();
    this.deps.settled();
  }

  private watchFg(id: string, tool: string) {
    const ms = this.deps.foregroundLimitMs;
    if (!ms || this.fg.has(id)) return;
    const timer = setTimeout(() => this.foregroundExpired(id, tool, ms), ms);
    timer.unref();
    this.fg.set(id, { tool, timer });
  }

  private unwatchFg(id: string) {
    clearTimeout(this.fg.get(id)?.timer);
    this.fg.delete(id);
  }

  private clearFg() {
    for (const id of [...this.fg.keys()]) this.unwatchFg(id);
  }

  /** The hard backstop for long foreground work: the owner cannot reach the thread while it runs. */
  private foregroundExpired(id: string, tool: string, ms: number) {
    this.unwatchFg(id);
    if (!this.interrupt()) return;
    const seconds = Math.round(ms / 1000);
    this.capNote = `[runner] Foreground limit: ${tool} ran in the foreground for ${seconds} s and was interrupted. Re-run long work with run_in_background: true (Bash/PowerShell) or as a background Agent, then continue or end your turn.`;
    this.log('foreground limit reached, turn interrupted', { tool, seconds }, 'warn');
    this.deps.emit(this.key, 'foreground.interrupted', { tool, seconds });
  }

  /** Automatic input: not an owner message, so no message.accepted and lastUserMessageAt stays. Starts a new turn after the interrupted one. */
  private sendCapNote() {
    const text = this.capNote;
    this.capNote = null;
    if (!text || !this.proc) return;
    this.turn = true;
    this.pending.push(text);
    this.write(userMessage(text));
  }

  /** A file the model asked to send was refused: an event for the client and a log entry (never the path) for the operator. */
  private refuseFile(reason: string) {
    this.log('file delivery refused', { reason }, 'warn');
    this.deps.emit(this.key, 'file.refused', { reason });
  }

  private startSettle() {
    if (!this.proc) return;
    this.settling = true;
    clearTimeout(this.settleTimer);
    // shortcut: a fixed window, not a signal: the CLI emits nothing when it dequeues the report, so a model slower than this to start
    // answering can still be evicted; upgrade when the CLI sends an event for it.
    this.settleTimer = setTimeout(() => {
      this.settling = false;
      this.armIdle();
      this.touch();
      this.deps.settled();
    }, this.deps.settleMs ?? 60000);
    this.settleTimer.unref();
  }

  private endSettle() {
    clearTimeout(this.settleTimer);
    this.settling = false;
  }

  private armIdle() {
    clearTimeout(this.idleTimer);
    if (!this.proc || this.turn || this.bg || this.settling || this.question) return;
    this.idleTimer = setTimeout(() => {
      if (this.state === 'running' || this.settling) return;
      this.log('idle teardown');
      this.teardown(false);
      this.touch();
      this.deps.settled();
    }, this.deps.idleMs);
    this.idleTimer.unref();
  }
}
