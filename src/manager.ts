// Session registry: the key -> session map (persisted), the live-session cap with its FIFO queue, adoption, reattach.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildArgs, FILE_HINT, launchEnv } from './claude.ts';
import {
  deleteSandbox,
  localLaunch,
  sandboxConfig,
  reattachSandbox,
  remotePromptFile,
  startSandbox,
} from './sandbox.ts';
import { SANDBOX_FILE_HINT, inPath, outPath, pushStaged, safeName, stageDir, stageLocal } from './sandbox-files.ts';
import { MODEL_RE, type Config } from './config.ts';
import {
  hostLogPath,
  isSandboxHost,
  killHostByPid,
  reattachHost,
  removeHostFiles,
  startHost,
  type HostLog,
  type HostRecord,
  type Proc,
} from './host-client.ts';
import { isSafeName, isSessionId, isSessionKey, newSessionId } from './ids.ts';
import { stderrSummary, type Logger } from './log.ts';
import { type PathPolicy, RunnerError } from './paths.ts';
import { rmQuiet } from './platform.ts';
import { Session, type ErrorCode, type SessionDeps, type SessionRecord, type SessionView } from './session.ts';
import type { EventStore } from './store.ts';

export interface ManagerOptions {
  config: Config;
  policy: PathPolicy;
  store: EventStore;
  logger: Logger;
  stateDir: string;
  /** Owner string of the runner's own process (as processInfo reports it); hosts must belong to it. */
  owner: string;
  /** Where Claude Code keeps its data (transcripts live in <claudeHome>/projects/*). */
  claudeHome?: string;
  /** Test hook: replace the real host launch. */
  launch?: (s: Session, resume: boolean) => Proc;
}

const SESSIONS_VERSION = 1;
const MAX_PROMPT = 512 * 1024;
const MAX_TEXT = 1024 * 1024;
const MAX_ATTACHMENTS = 50;
const MAX_NOTE = 64 * 1024; // one host-log entry

export class Manager {
  o: ManagerOptions;
  sessions = new Map<string, Session>();
  waiting: string[] = []; // keys with queued messages, in arrival order
  closing = false;
  private deps: SessionDeps;
  private file: string;
  private readOnly = false;
  private saveFailing = false; // a failure is logged once, until a save succeeds again
  private readOnlyLogged = false;
  private brokenNotes = new Set<string>(); // host logs whose last write failed (logged once each)

  constructor(o: ManagerOptions) {
    this.o = o;
    this.file = path.join(o.stateDir, 'sessions.json');
    this.deps = {
      emit: (key, type, fields) => void o.store.append(key, type, fields),
      launch: (s, resume) => this.launch(s, resume),
      fail: (s, code, detail) => this.fail(s, code, detail),
      hostNote: (s, label, detail) => void this.hostNote(s, label, detail),
      checkFile: (p) => {
        try {
          // a sandbox session's file lives in the sandbox: a lexical check here, the hub fetches the bytes (sandbox-files.ts)
          return { ok: true, path: o.config.backend === 'openshell' ? outPath(p) : o.policy.canonical(p, 'file') };
        } catch (e) {
          return { ok: false, reason: (e as Error).message };
        }
      },
      recheckHost: (s) =>
        void this.recheckHost(s).catch((e: unknown) =>
          o.logger.write('error', 'host recheck failed', { key: s.key, detail: (e as Error)?.message ?? String(e) }),
        ),
      killHost: (s, host) =>
        void killHostByPid(host, o.stateDir, this.hostLog(s)).catch((e: unknown) =>
          this.hostLog(s)('host kill by pid failed', { hostPid: host.pid, detail: (e as Error)?.message ?? String(e) }),
        ),
      settled: () => this.settled(),
      save: () => this.save(),
      log: (msg, fields, level = 'info') => void o.logger.write(level, msg, fields),
      idleMs: o.config.idleMinutes * 60 * 1000,
      foregroundLimitMs: o.config.foregroundLimitSec * 1000,
    };
    this.load();
    for (const s of this.sessions.values()) if (s.rec.queue.length) this.waiting.push(s.key);
  }

  /** sessions.json: { version, sessions[] }. Unknown fields are ignored, invalid records skipped; a newer version is never overwritten. */
  private load(): void {
    const { logger } = this.o;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: unknown; sessions?: unknown };
      if (typeof saved.version === 'number' && saved.version > SESSIONS_VERSION) {
        const copy = `${this.file}.newer-${Date.now()}`;
        fs.copyFileSync(this.file, copy);
        this.readOnly = true;
        logger.write('error', 'sessions.json is from a newer version; not loading or overwriting it', {
          version: saved.version,
          copy,
        });
        return;
      }
      if (!Array.isArray(saved.sessions)) throw new Error('"sessions" is not an array');
      let skipped = false;
      for (const rec of saved.sessions as unknown[]) {
        if (!isSessionRecord(rec)) {
          skipped = true;
          const key = (rec as { key?: unknown } | null)?.key;
          logger.write('warn', 'skipping invalid session record', typeof key === 'string' ? { key } : {});
          continue;
        }
        this.sessions.set(rec.key, new Session(rec, this.deps));
      }
      // the next save() rewrites the file without the skipped records: keep them recoverable
      if (skipped) {
        const backup = `${this.file}.skipped-${Date.now()}`;
        try {
          fs.copyFileSync(this.file, backup);
          logger.write('warn', 'invalid session records were skipped; original file kept', { backup });
        } catch (e) {
          logger.write('error', 'invalid session records were skipped; backup failed', {
            detail: (e as Error).message,
          });
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        // corrupt or unreadable state: keep a copy and say so instead of silently starting empty
        const backup = `${this.file}.bad-${Date.now()}`;
        try {
          fs.copyFileSync(this.file, backup);
        } catch {
          /* unreadable: nothing to copy */
        }
        logger.write('error', 'sessions.json unreadable; starting with no sessions', {
          // a JSON.parse message quotes a snippet of the file, which holds prompts and messages
          detail: e instanceof SyntaxError ? 'not valid JSON' : (e as Error).message,
          backup,
        });
        this.sessions.clear();
      }
    }
  }

  save(): void {
    if (this.readOnly) {
      if (!this.readOnlyLogged) this.o.logger.write('error', 'sessions.json is from a newer version; not saved');
      this.readOnlyLogged = true;
      return;
    }
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: SESSIONS_VERSION, sessions: [...this.sessions.values()].map((s) => s.rec) }, null, 1),
        {
          mode: 0o600,
        },
      );
      fs.renameSync(tmp, this.file);
      this.saveFailing = false;
    } catch (e) {
      if (!this.saveFailing)
        this.o.logger.write('error', 'sessions.json not saved; state is kept in memory', {
          detail: (e as Error).message,
        });
      this.saveFailing = true;
    }
  }

  private hostLog(s: Session): HostLog {
    return (msg, fields) =>
      void this.o.logger.write('warn', msg, { key: s.key, sessionId: s.rec.sessionId, ...fields });
  }

  /** A local-model session keeps claude's own auto-compact (it knows the real window, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE): a big tool output inside one turn would pass the limit before the hub's post-turn compaction. Claude sessions: the hub compacts. */
  private sandboxBaseEnv(s: Session): NodeJS.ProcessEnv {
    const { config } = this.o;
    const local = s.rec.backend === 'local';
    return launchEnv({ disableAutoCompact: config.disableAutoCompact && !local }, {}, s.key);
  }

  private launch(s: Session, resume: boolean): Proc {
    // sessions.json is not trusted for the work folder: the path policy may have been tightened since the session was made.
    // A refusal throws; Session.launch reports it as spawn_failed and starts nothing.
    s.rec.cwd = this.o.policy.canonical(s.rec.cwd, 'dir');
    if (this.o.launch) return this.o.launch(s, resume);
    const { config, stateDir } = this.o;
    if (config.backend === 'openshell' && config.openshell) {
      const prompt = this.promptText(s);
      this.o.logger.write('info', 'starting claude in a sandbox', { key: s.key, sessionId: s.rec.sessionId, resume });
      const local = s.rec.backend === 'local' ? config.openshell.local : undefined;
      if (s.rec.backend === 'local' && !local)
        throw new RunnerError(400, 'the local model is not configured (openshell.local)'); // a record outlived its config
      const launch = {
        file: config.claudeCommand,
        args: buildArgs({
          prefix: config.claudeArgsPrefix,
          flags: config.claudeFlags,
          model: s.rec.model,
          sessionId: s.rec.sessionId,
          resume,
          promptFile: remotePromptFile(s.rec.sessionId),
        }),
      };
      const l = local ? localLaunch(local, launch.file, launch.args) : { ...launch, env: {} };
      return startSandbox({
        config: sandboxConfig(config.openshell),
        sessionId: s.rec.sessionId,
        file: l.file,
        args: l.args,
        cwd: s.rec.cwd,
        env: {
          ...(this.sandboxBaseEnv(s) as Record<string, string>),
          ...(config.openshell.hubUrl ? { HUB_URL: config.openshell.hubUrl } : {}),
          ...l.env,
        },
        prompt,
        log: this.hostLog(s),
        push: this.pusher(s, config.openshell),
      });
    }
    const dir = path.join(stateDir, 'prompts');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const promptFile = this.promptFile(s.rec.sessionId);
    fs.writeFileSync(promptFile, [s.rec.appendSystemPrompt, FILE_HINT].filter(Boolean).join('\n\n'), { mode: 0o600 });
    const args = buildArgs({
      prefix: config.claudeArgsPrefix,
      flags: config.claudeFlags,
      model: s.rec.model,
      sessionId: s.rec.sessionId,
      resume,
      promptFile,
    });
    this.o.logger.write('info', 'starting claude', { key: s.key, sessionId: s.rec.sessionId, resume });
    // Claude has read the prompt file once it speaks (or died): remove it. Every launch, --resume included, rewrites it above.
    const rm = () =>
      rmQuiet(promptFile, (m) => this.o.logger.write('warn', m, { key: s.key, sessionId: s.rec.sessionId }));
    let proc: Proc;
    try {
      proc = startHost({
        stateDir,
        sessionId: s.rec.sessionId,
        file: config.claudeCommand,
        args,
        cwd: s.rec.cwd,
        env: launchEnv(config, process.env, s.key),
        log: this.hostLog(s),
      });
    } catch (e) {
      rm(); // no process will ever read it
      throw e;
    }
    proc.once('out', rm);
    proc.once('err', rm);
    proc.once('close', rm);
    return proc;
  }

  private promptText(s: Session): string {
    return [s.rec.appendSystemPrompt, SANDBOX_FILE_HINT].filter(Boolean).join('\n\n');
  }

  private promptFile(sessionId: string): string {
    return path.join(this.o.stateDir, 'prompts', `${sessionId}.md`);
  }

  /** Append a line to the owner-only host log; runner.log keeps summaries only. Routine stderr and turn errors stop at HOST_LOG_CAP; failures are always written. */
  private hostNote(s: Session, label: string, detail: string): string {
    const hostLog = hostLogPath(this.o.stateDir, s.rec.sessionId);
    try {
      if ((label === 'stderr' || label === 'turn error') && fileSize(hostLog) > HOST_LOG_CAP) return hostLog;
      if (detail.length > MAX_NOTE)
        detail = `${detail.slice(0, MAX_NOTE)}... (${detail.length - MAX_NOTE} more characters cut)`;
      fs.mkdirSync(path.dirname(hostLog), { recursive: true, mode: 0o700 }); // a launch refused before any host start
      fs.appendFileSync(hostLog, `${new Date().toISOString()} ${label}: ${detail}\n`, { mode: 0o600 });
      this.brokenNotes.delete(hostLog);
    } catch (e) {
      // The summary in runner.log still stands; say once per log file that its detail is lost (never the text).
      if (!this.brokenNotes.has(hostLog))
        this.o.logger.write('warn', 'host log not written; detail lost', {
          key: s.key,
          sessionId: s.rec.sessionId,
          hostLog,
          detail: (e as Error).message,
        });
      this.brokenNotes.add(hostLog);
    }
    return hostLog;
  }

  private fail(s: Session, code: ErrorCode, detail: string): void {
    const id = this.o.logger.reserve();
    const hostLog = this.hostNote(s, code, detail);
    const e = this.o.store.append(s.key, 'session.error', { code, logRef: String(id) });
    this.o.logger.write(
      'error',
      `session ${code}`,
      {
        key: s.key,
        sessionId: s.rec.sessionId,
        seq: e.seq,
        ...stderrSummary(detail),
        hostLog,
      },
      id,
    );
  }

  /** Reattach to the hosts that survived a runner restart; a host that is not the one we started counts as a crashed session. */
  async reattachAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => this.reattachOne(s)));
    this.save();
    this.settled();
  }

  private async reattachOne(s: Session): Promise<void> {
    const host = s.rec.host;
    if (!host) return;
    let proc: Proc | null;
    try {
      const oc = this.o.config.openshell;
      proc =
        isSandboxHost(host) && oc
          ? await reattachSandbox(oc, host, this.hostLog(s), this.pusher(s, oc))
          : await reattachHost(this.o.stateDir, host, this.o.owner, this.hostLog(s));
    } catch (e) {
      // Unknown, not gone: keep the host record; the next start (or settle) tries again.
      this.o.logger.write('warn', 'host lookup failed; keeping the host record', {
        key: s.key,
        sessionId: s.rec.sessionId,
        detail: (e as Error).message,
      });
      return;
    }
    // The lookup was async: a stop or delete meanwhile killed this host by pid and cleared its record. Do not wire it back in.
    if (this.sessions.get(s.key) !== s || s.rec.host !== host) {
      proc?.detach();
      return;
    }
    if (proc) {
      s.attach(proc);
      this.o.logger.write('info', 'reattached host', { key: s.key, sessionId: s.rec.sessionId });
    } else {
      s.rec.host = null;
      delete s.rec.ask; // the question died with the process
      this.fail(s, 'crashed', 'session host is gone or is not the process that was started');
      s.touch();
    }
  }

  private rechecking = new Set<string>();
  /** A message found a recorded host without a connection: retry the reattach; launch only once the host is known gone. */
  private async recheckHost(s: Session): Promise<void> {
    if (this.rechecking.has(s.key)) return;
    this.rechecking.add(s.key);
    try {
      await this.reattachOne(s);
    } finally {
      this.rechecking.delete(s.key);
    }
    this.save();
    if (s.rec.host && !s.live) {
      this.o.logger.write('warn', 'host state still unknown; not launching a second host, messages stay queued', {
        key: s.key,
        sessionId: s.rec.sessionId,
      });
    } else if (s.live) s.flushQueue();
    else this.settled();
  }

  get liveCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.live) n++;
    return n;
  }

  // ---- cap and queue

  /**
   * Side-effect free: `true` = a slot is free, a Session = the idle victim that would be evicted, `false` = none.
   * The caller evicts the victim only after the new session's launch succeeded (evictFor), so a failed launch leaves
   * the idle session untouched. Between the spawn and the eviction the cap is exceeded by one, briefly.
   */
  private slot(): Session | boolean {
    if (this.liveCount < this.o.config.cap) return true;
    let victim: Session | undefined;
    for (const s of this.sessions.values()) {
      if (s.evictable && (!victim || (s.lastActivityAt ?? '') < (victim.lastActivityAt ?? ''))) victim = s;
    }
    return victim ?? false;
  }

  private evictFor(s: Session, slot: Session | boolean): void {
    if (typeof slot === 'object' && s.live && slot.evictable) slot.evict();
  }

  /** A slot may be free: start waiting sessions in arrival order. Also sweeps secrets of sessions without a host. */
  settled(): void {
    // A live session needs no slot: deliver what is queued for it first, in order, wherever it stands in the waiting list.
    for (const s of this.sessions.values()) if (s.live && s.rec.queue.length) s.flushQueue();
    const failed: string[] = []; // re-added after the loop so a failed launch is not retried until the next settle
    while (this.waiting.length) {
      const s = this.sessions.get(this.waiting[0] ?? '');
      if (!s?.rec.queue.length || s.live) {
        this.waiting.shift();
        if (s?.live && s.rec.queue.length) s.flushQueue(); // e.g. reattached with messages still queued: deliver, in order
        continue;
      }
      const slot = this.slot();
      if (!slot) break;
      this.waiting.shift();
      s.flushQueue();
      this.evictFor(s, slot);
      if (s.rec.queue.length && !s.live) failed.push(s.key);
    }
    for (const k of failed) if (!this.waiting.includes(k)) this.waiting.push(k);
    for (const s of this.sessions.values())
      if (!s.rec.host) removeHostFiles(this.o.stateDir, s.rec.sessionId, undefined, this.hostLog(s));
  }

  // ---- API operations

  list(): SessionView[] {
    return [...this.sessions.values()].map((s) => s.view());
  }

  get(key: string): Session {
    const s = this.sessions.get(key);
    if (!s) throw new RunnerError(404, 'no such session');
    return s;
  }

  private transcriptCwd(sessionId: string): string | null {
    const home = this.o.claudeHome ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
    const projects = path.join(home, 'projects');
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(projects);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      void this.o.logger.write('warn', 'cannot read the projects folder', { sessionId, error: String(e) });
      throw new RunnerError(500, 'cannot read the Claude Code projects folder');
    }
    for (const d of dirs) {
      const f = path.join(projects, d, `${sessionId}.jsonl`);
      if (!fs.existsSync(f)) continue;
      const head = readHead(f, 256 * 1024);
      for (const line of head.split('\n')) {
        try {
          const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
          if (typeof cwd === 'string') return cwd;
        } catch {
          /* partial line */
        }
      }
      return '';
    }
    return null;
  }

  /** Canonical path or RunnerError(400); a refusal is logged (never the path) so a probing client leaves a trace. */
  private canon(p: unknown, kind: 'dir' | 'file', what: string): string {
    try {
      return this.o.policy.canonical(p, kind);
    } catch (e) {
      this.o.logger.write('warn', 'path refused', { what, reason: (e as RunnerError).detail ?? (e as Error).message });
      throw e;
    }
  }

  /**
   * An attachment of a sandbox session: a path the upload route returned, or (a hub that predates the upload route) a file of the
   * runner's own filesystem inside the path policy, which is copied to the staging folder. Anything else is unusable: never a 400.
   */
  private sandboxAttachment(s: Session, a: unknown): string {
    try {
      return inPath(a);
    } catch {
      return stageLocal(this.o.stateDir, s.rec.sessionId, this.canon(a, 'file', 'attachment'));
    }
  }

  private pusher(s: Session, oc: NonNullable<Config['openshell']>): () => Promise<string[]> {
    const dir = stageDir(this.o.stateDir, s.rec.sessionId);
    return () => pushStaged(oc, s.rec.sessionId, dir, this.hostLog(s));
  }

  /** Create or update the mapping for `key`. Returns the session and whether it was created. */
  put(key: string, body: unknown): { session: Session; created: boolean } {
    if (!isSessionKey(key)) throw new RunnerError(400, 'invalid key');
    if (typeof body !== 'object' || body === null) throw new RunnerError(400, 'body must be a JSON object');
    const b = body as Record<string, unknown>;
    const existing = this.sessions.get(key);
    if (b.backend !== undefined && b.backend !== 'claude' && b.backend !== 'local')
      throw new RunnerError(400, 'backend must be "claude" or "local"');
    const was: 'claude' | 'local' = existing?.rec.backend ?? 'claude';
    const backend: 'claude' | 'local' = b.backend ?? was;
    const local = this.o.config.openshell?.local;
    if (backend === 'local' && !(this.o.config.backend === 'openshell' && local))
      throw new RunnerError(400, 'the local model is not configured (openshell.local)');
    if (existing && backend !== was) {
      // A live swap: only between turns, and never into a window the transcript does not fit (claude resumes the same conversation).
      // Idle = the same test that lets a slot be taken from a session (evictable); a session without a process is idle when nothing is queued.
      if (existing.live ? !existing.evictable : existing.state !== 'stopped')
        throw new RunnerError(
          409,
          existing.rec.queue.length
            ? 'messages are waiting: try again when they have been answered'
            : 'a turn is running: try again when it finishes',
        );
      const limit = local ? Math.floor((local.contextTokens * local.autoCompactPct) / 100) : 0;
      const tokens = existing.rec.contextTokens;
      if (backend === 'local' && tokens !== undefined && tokens > limit)
        throw new RunnerError(
          409,
          `the conversation is ${tokens} tokens, over the local model's limit of ${limit}: compact first`,
        );
    }
    // back to Claude: the local model id is not a Claude model, so the caller's model (or the default) is used
    const model =
      backend === 'local'
        ? local!.model
        : (b.model ?? (was === 'local' ? undefined : existing?.rec.model) ?? this.o.config.model);
    if (typeof model !== 'string' || !MODEL_RE.test(model)) throw new RunnerError(400, 'invalid model');
    if (
      b.appendSystemPrompt !== undefined &&
      (typeof b.appendSystemPrompt !== 'string' || b.appendSystemPrompt.length > MAX_PROMPT)
    ) {
      throw new RunnerError(400, 'invalid appendSystemPrompt');
    }
    const cwd = this.canon(b.cwd ?? existing?.rec.cwd, 'dir', 'cwd');
    const prompt = (b.appendSystemPrompt as string | undefined) ?? existing?.rec.appendSystemPrompt ?? '';

    if (existing) {
      if (b.sessionId !== undefined && b.sessionId !== existing.rec.sessionId)
        throw new RunnerError(409, 'sessionId of a mapped key cannot change');
      const changed = existing.rec.model !== model || existing.rec.cwd !== cwd || backend !== was;
      Object.assign(existing.rec, { model, cwd, appendSystemPrompt: prompt });
      if (backend === 'local') existing.rec.backend = 'local';
      else delete existing.rec.backend;
      if (changed) {
        existing.restart();
        if (existing.rec.queue.length && !existing.live && !this.waiting.includes(key)) this.waiting.unshift(key);
      }
      existing.touch();
      this.save();
      return { session: existing, created: false };
    }

    let sessionId = newSessionId();
    let started = false;
    if (backend === 'local' && b.sessionId !== undefined)
      throw new RunnerError(400, 'a local session cannot adopt a Claude transcript');
    if (b.sessionId !== undefined) {
      if (!isSessionId(b.sessionId)) throw new RunnerError(400, 'sessionId must be a lowercase UUID');
      for (const s of this.sessions.values())
        if (s.rec.sessionId === b.sessionId) throw new RunnerError(409, 'sessionId is already mapped to another key');
      const tcwd = this.transcriptCwd(b.sessionId);
      if (tcwd === null) throw new RunnerError(400, 'no Claude Code transcript with that sessionId');
      this.canon(tcwd, 'dir', 'transcript cwd');
      sessionId = b.sessionId;
      started = true;
    }
    const rec: SessionRecord = {
      key,
      sessionId,
      model,
      ...(backend === 'local' ? { backend } : {}),
      cwd,
      appendSystemPrompt: prompt,
      started,
      lastUserMessageAt: null,
      lastActivityAt: null,
      contextPercent: null,
      queue: [],
      host: null,
    };
    const session = new Session(rec, this.deps);
    this.sessions.set(key, session);
    this.save();
    this.o.store.append(key, 'session.updated', { session: session.view() });
    return { session, created: true };
  }

  message(key: string, body: unknown): number {
    const s = this.get(key);
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    if (typeof b.text !== 'string' || !b.text.trim()) throw new RunnerError(400, 'text must be a non-empty string');
    if (b.text.length > MAX_TEXT) throw new RunnerError(400, `text is too long (max ${MAX_TEXT} characters)`);
    let text = b.text;
    if (b.attachments !== undefined) {
      if (!Array.isArray(b.attachments)) throw new RunnerError(400, 'attachments must be an array of paths');
      if (b.attachments.length > MAX_ATTACHMENTS)
        throw new RunnerError(400, `too many attachments (max ${MAX_ATTACHMENTS})`);
      const sandbox = this.o.config.backend === 'openshell';
      const files: string[] = [];
      const missing: string[] = [];
      for (const a of b.attachments) {
        try {
          files.push(sandbox ? this.sandboxAttachment(s, a) : this.canon(a, 'file', 'attachment'));
        } catch (e) {
          if (!sandbox) throw e;
          missing.push(typeof a === 'string' ? safeName(a) : '(not a path)'); // a sandbox session loses the file, not the message
          this.o.logger.write('warn', 'attachment unavailable', { key, sessionId: s.rec.sessionId });
        }
      }
      if (files.length) text += `\n\nAttached files (you may read them):\n${files.map((f) => `- ${f}`).join('\n')}`;
      if (missing.length) text += `\n\nAttached files not available: ${missing.join(', ')}`;
    }
    s.rec.lastUserMessageAt = new Date().toISOString();
    // A failed delivery (launch error) is queued like a message that found no slot: nothing is dropped.
    // Queued messages go first: a live session with a queue (e.g. just reattached) gets this one behind them.
    const slot = s.rec.queue.length ? false : s.live || this.slot();
    const canTry = !!slot;
    const wasLive = s.live;
    if (!(canTry && s.deliver(text))) {
      s.enqueue(text);
      if (!this.waiting.includes(key)) this.waiting.push(key);
      // Only a message that found no slot may trigger a flush now; a launch that just failed waits for the next settle.
      if (!canTry) this.settled();
    } else if (!wasLive) this.evictFor(s, slot);
    this.save();
    return s.rec.queue.length;
  }

  answer(key: string, body: unknown): void {
    const s = this.get(key);
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    if (b.expired !== undefined) {
      if (typeof b.requestId !== 'string' || typeof b.expired !== 'string' || !b.expired || b.expired.length > 2000)
        throw new RunnerError(400, 'requestId and expired (non-empty text, at most 2000 chars) are required');
      if (!s.expire(b.requestId, b.expired)) throw new RunnerError(409, 'no such open question');
      return;
    }
    const a = b.answers;
    if (
      typeof b.requestId !== 'string' ||
      typeof a !== 'object' ||
      a === null ||
      Array.isArray(a) ||
      !Object.values(a).every((v) => typeof v === 'string')
    ) {
      throw new RunnerError(400, 'requestId and answers (string map) are required');
    }
    if (!s.answer(b.requestId, a as Record<string, string>)) throw new RunnerError(409, 'no such open question');
  }

  interrupt(key: string): void {
    if (!this.get(key).interrupt()) throw new RunnerError(409, 'no turn is running');
  }

  /** Ends the session's process and discards its queued messages (they are not delivered by a later start). */
  stop(key: string): void {
    this.get(key).stop();
    this.waiting = this.waiting.filter((k) => k !== key);
  }

  delete(key: string): void {
    const s = this.sessions.get(key);
    if (!s) return;
    s.stop();
    this.sessions.delete(key);
    this.waiting = this.waiting.filter((k) => k !== key);
    this.save(); // first: a file that cannot be removed must not bring the session back after a restart
    const log = this.hostLog(s);
    if (this.o.config.backend === 'openshell' && this.o.config.openshell)
      void deleteSandbox(this.o.config.openshell, s.rec.sessionId, log);
    removeHostFiles(this.o.stateDir, s.rec.sessionId, undefined, log);
    try {
      fs.rmSync(stageDir(this.o.stateDir, s.rec.sessionId), { recursive: true, force: true });
    } catch (e) {
      log('cannot remove staged uploads', { detail: (e as Error).message });
    }
    for (const f of [this.promptFile(s.rec.sessionId), hostLogPath(this.o.stateDir, s.rec.sessionId)])
      rmQuiet(f, (m) => log(m, {}));
  }

  /** Runner exit: leave every claude running under its host. */
  async shutdown(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.sessions.values()].map((s) => s.proc?.ready));
    await Promise.all([...this.sessions.values()].map((s) => s.proc?.drain?.())); // messages written so far have reached the sandbox
    // a host's identity must be recorded before we leave it
    for (const s of this.sessions.values()) s.detach();
    this.save();
  }

  /** Stop every session (tests): each loses its process and queued messages; the sessions stay mapped and nothing is saved here. */
  killAll(): void {
    for (const s of this.sessions.values()) s.stop();
  }
}

/** The first `max` bytes of a file as UTF-8, without reading the rest. */
function readHead(file: string, max: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(max);
    const n = fs.readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const HOST_LOG_CAP = 10 * 1024 * 1024;
const fileSize = (f: string): number => {
  try {
    return fs.statSync(f).size;
  } catch {
    return 0;
  }
};

/** sessions.json is not trusted: ids become file names and CLI values, the model a CLI value, the host record a pipe and a pid to kill. */
function isSessionRecord(r: unknown): r is SessionRecord {
  const o = r as Partial<SessionRecord> | null;
  if (!o || !isSessionKey(o.key) || !isSafeName(o.sessionId)) return false;
  if (typeof o.model !== 'string' || !MODEL_RE.test(o.model)) return false;
  if (o.backend !== undefined && o.backend !== 'claude' && o.backend !== 'local') return false;
  if (typeof o.cwd !== 'string' || (o.appendSystemPrompt !== undefined && typeof o.appendSystemPrompt !== 'string'))
    return false;
  if (!Array.isArray(o.queue) || !o.queue.every((m) => typeof (m as { text?: unknown } | null)?.text === 'string'))
    return false;
  const h = o.host as Partial<HostRecord> | null | undefined;
  if (h === null || h === undefined) return true;
  return (
    typeof h === 'object' &&
    h.sessionId === o.sessionId &&
    Number.isSafeInteger(h.pid) &&
    typeof h.pipe === 'string' &&
    (h.gen === undefined || isSafeName(h.gen)) &&
    (h.claudePid === undefined || Number.isSafeInteger(h.claudePid)) &&
    (h.offset === undefined || (Number.isSafeInteger(h.offset) && h.offset >= 0)) &&
    (h.busy === undefined || typeof h.busy === 'boolean') &&
    (h.bg === undefined || h.bg === null || typeof h.bg === 'string') &&
    (h.startTime === null || typeof h.startTime === 'string') &&
    (h.owner === null || typeof h.owner === 'string')
  );
}
