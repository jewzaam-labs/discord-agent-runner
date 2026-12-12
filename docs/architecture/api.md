# Runner API (v1)

The contract between [discord-agent-hub](https://github.com/jewzaam-labs/discord-agent-hub) (the only client) and this runner. The runner starts, stops and talks to Claude Code sessions; it knows nothing about Discord. Both sides build against this document; a change to it is a change to both.

## Principles

- **One session per key.** A key is an opaque string `[A-Za-z0-9_-]{1,64}` chosen by the hub (it uses the Discord thread id). Each key maps to one Claude Code session id (a lowercase UUID).
- **Explicit session ids.** A session is first started with `--session-id <uuid>` and afterwards always resumed with `--resume <uuid>`. Never `--continue`, never `--resume` without an id.
- **Commands are idempotent where possible** and return quickly; results arrive as events.
- **Events are the source of truth.** Every state change and every output is an event with a monotonically increasing sequence number. The hub can reconnect with `since=<seq>` and miss nothing that is still in the replay buffer.
- **Sessions outlive the runner process.** Claude Code runs under a detached host per session (as `discord-router` does today), so a runner restart does not kill work; on start the runner reattaches and replays output produced meanwhile.

## Transport and security

- HTTP/1.1 with JSON bodies; events as Server-Sent Events (`text/event-stream`).
- Binds to `127.0.0.1` by default. Binding elsewhere requires an explicit setting.
- Every request carries `Authorization: Bearer <token>`. The token is read from a file in the runner's per-user config folder (Windows `%APPDATA%\discord-agent-runner\`, Linux `~/.config/discord-agent-runner/`), readable only by the user. The hub reads the same file or its own copy. Wrong or missing token: `401`.
- Paths are versioned: `/v1/...`.

## Session model

```ts
type SessionState = 'running' | 'pending' | 'stopped';

interface Session {
  key: string; // opaque, chosen by the hub
  sessionId: string; // Claude Code session id (UUID)
  state: SessionState;
  question: Question | null; // open AskUserQuestion; the session stays 'running'
  model: string; // e.g. 'sonnet', 'opus'
  cwd: string; // working folder
  live: boolean; // a Claude Code process exists (may be idle)
  background: number; // background tasks or sub-agents still running after the turn
  lastUserMessageAt: string | null; // ISO time the hub last delivered user text (the hub's sort key)
  lastActivityAt: string | null; // ISO time of the last event from the session
  contextPercent: number | null; // last top-level API call's input usage / context window
  queued: number; // user messages waiting for a slot
}

interface Question {
  requestId: string; // id of the permission/control request to answer
  questions: {
    question: string;
    header: string;
    multiSelect: boolean;
    options: { label: string; description: string }[];
  }[];
}
```

State rules:

- `running`: a turn is in progress, or background tasks are still running, or a question is open.
- `pending`: a message is waiting because the live-session cap is reached.
- `stopped`: no turn and no background work; the process may still exist (`live: true`, idle) or not (`live: false`). Idle processes exit after the idle timeout (default 30 minutes) and are resumed by id on the next message.

## Commands

| Method and path                     | Body                                              | Result                                   | Notes                                                                                                                                                                                 |
| ----------------------------------- | ------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/health`                    |                                                   | `{ ok, version, live, cap }`             | No auth needed for `ok` only; details need auth.                                                                                                                                      |
| `GET /v1/sessions`                  |                                                   | `Session[]`                              |                                                                                                                                                                                       |
| `GET /v1/sessions/{key}`            |                                                   | `Session` or `404`                       |                                                                                                                                                                                       |
| `PUT /v1/sessions/{key}`            | `{ model, cwd, appendSystemPrompt?, sessionId? }` | `Session` (`201` created, `200` updated) | Creates the mapping without starting a process. `sessionId` only when adopting an existing session. Changing `model` or `cwd` of a live session restarts it with `--resume`.          |
| `POST /v1/sessions/{key}/messages`  | `{ text, attachments?: string[] }`                | `202 { queued }`                         | Starts or resumes the process if needed. A message sent mid-turn is folded into the running turn (Claude Code behaviour). `attachments` are absolute file paths the session may read. |
| `POST /v1/sessions/{key}/answer`    | `{ requestId, answers: Record<string, string> }`  | `202` or `409` (no such open question)   | Answers an AskUserQuestion; keys are the question texts.                                                                                                                              |
| `POST /v1/sessions/{key}/interrupt` |                                                   | `202` or `409` (no turn running)         | Interrupts the current turn; the session stays live.                                                                                                                                  |
| `POST /v1/sessions/{key}/stop`      |                                                   | `202`                                    | Ends the process; the session can be resumed by the next message.                                                                                                                     |
| `DELETE /v1/sessions/{key}`         |                                                   | `204`                                    | Stops the process and forgets the mapping. The Claude Code transcript is not deleted.                                                                                                 |
| `GET /v1/events?since={seq}`        |                                                   | SSE stream                               | Replays buffered events after `seq`, then streams live. `410` if `seq` is older than the buffer; the hub then re-reads `GET /v1/sessions`.                                            |

Errors are `{ error: string }` with `400` (invalid key, body or path), `401`, `404`, `409`, `503` (runner shutting down).

## Events

Each SSE message has `id: <seq>` and `data: <json>`; the JSON always has `seq`, `t` (ISO time), `key` and `type`.

| `type`             | Extra fields                                                                   | When                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `session.updated`  | `session: Session`                                                             | Any change to a session's fields (state, question, live, queued, model, contextPercent). The hub needs no other event to keep the board current. |
| `message.accepted` | `messageId`                                                                    | A user message was delivered to Claude Code (or folded into the running turn).                                                                   |
| `assistant.text`   | `text`, `final: boolean`                                                       | Assistant text. `final: true` is the last text of a turn (what the hub posts to the thread).                                                     |
| `assistant.file`   | `path`                                                                         | The session asked for a file to be sent to the user (absolute path on the runner host).                                                          |
| `question.asked`   | `question: Question`                                                           | An AskUserQuestion is open.                                                                                                                      |
| `question.cleared` | `requestId`, `answered: boolean`                                               | Answered, or withdrawn by an interrupt or stop.                                                                                                  |
| `turn.finished`    | `result: 'success' \| 'error' \| 'interrupted'`, `costUsd?`, `contextPercent?` | One per turn.                                                                                                                                    |
| `limit.reached`    | `resetsAt?`                                                                    | A usage limit stopped the turn.                                                                                                                  |
| `session.error`    | `message`                                                                      | Process failed to start or crashed; includes the first line of stderr, never secrets.                                                            |

The replay buffer holds at least the last 10,000 events or 24 hours, whichever is larger, and survives a runner restart.

## Limits and defaults

- Live-session cap: configurable, default 2. Messages beyond the cap queue (`pending`) in arrival order.
- Idle exit: 30 minutes without a turn or background work.
- Launch: `claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio` plus the flags the hub's deployment configures (permissions mode, `--strict-mcp-config`, model). The appended system prompt is written to a file per session and passed by path, because Windows limits the command line to about 32 KB.

## Out of scope for v1

Rules delivery, scheduling, to-dos, PR state and anything Discord: these live in the hub, which sends plain messages to sessions.
