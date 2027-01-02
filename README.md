# discord-agent-runner

[![test](https://github.com/jewzaam-labs/discord-agent-runner/actions/workflows/test.yml/badge.svg)](https://github.com/jewzaam-labs/discord-agent-runner/actions/workflows/test.yml) [![quality](https://github.com/jewzaam-labs/discord-agent-runner/actions/workflows/quality.yml/badge.svg)](https://github.com/jewzaam-labs/discord-agent-runner/actions/workflows/quality.yml)
[![Node 26](https://img.shields.io/badge/node-26-green.svg)](https://nodejs.org/) [![TypeScript](https://img.shields.io/badge/typescript-7-blue.svg)](https://www.typescriptlang.org/)

Runs Claude Code agent sessions for [discord-agent-hub](https://github.com/jewzaam-labs/discord-agent-hub): starts, stops, talks to and streams one session per key, on the machine where Claude Code and the source tree live. It has no Discord code; the hub is its only client.

## Overview

One HTTP service per machine. The hub talks to it with the API in [docs/architecture/api.md](docs/architecture/api.md) (the v1 contract); the runner starts `claude -p` sessions, keeps them alive across its own restarts, and turns their output into a numbered event stream.

- **Sessions outlive the runner.** Each session runs under a detached host process (`src/host.ts`) that owns the Claude Code child, buffers its output (50 MB) while the runner is away and listens on a named pipe (Windows) or a Unix socket in an owner-only folder (Linux). On start the runner reattaches, after checking that the host is the process it started (pid, start time, owner), and replays what happened meanwhile.
- **Events are the source of truth.** Every state change and output gets a sequence number, is kept in a replay buffer (at least 10,000 events or 24 h, 7 days at most, survives restarts) and is streamed over SSE with `GET /v1/events?since=<seq>`.
- **Cap and queue.** At most `cap` Claude processes are live (default 2); further messages wait as `pending` in arrival order. A live session that is idle (no turn, no background work, no open question) is dropped to make room; it resumes by id on its next message.

## Installation

Requires Node.js 26 (see `.nvmrc`) and the Claude Code CLI.

```bash
make install    # npm ci --ignore-scripts
```

## Usage

```bash
npm start             # or: node src/main.ts, or make run
npm start -- --help   # options: --debug, -q/--quiet, --log-file PATH, --dryrun
```

The first start creates the per-user config folder, `config.json` with defaults and the bearer `token`, then listens on `http://127.0.0.1:8420`. Install, configuration, logs and troubleshooting: [docs/operations.md](docs/operations.md).

```bash
TOKEN=$(cat ~/.config/discord-agent-runner/token)        # Windows: %APPDATA%\discord-agent-runner\token
curl -s http://127.0.0.1:8420/v1/health                  # {"ok":true}
curl -s -H "Authorization: Bearer $TOKEN" -X PUT -d '{"model":"sonnet","cwd":"/home/me/source"}' http://127.0.0.1:8420/v1/sessions/demo
curl -s -H "Authorization: Bearer $TOKEN" -X POST -d '{"text":"hello"}' http://127.0.0.1:8420/v1/sessions/demo/messages
curl -N -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8420/v1/events?since=0"
```

## Configuration

`config.json` in the config folder (Windows `%APPDATA%\discord-agent-runner\`, Linux `$XDG_CONFIG_HOME` or `~/.config/discord-agent-runner/`); missing keys take the default.

| Key                  | Default                          | Meaning                                                                                                                                                                             |
| -------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port`               | `8420`                           | TCP port (`0` picks a free one).                                                                                                                                                    |
| `bindAddress`        | `127.0.0.1`                      | Anything else needs `tlsCert` and `tlsKey`, otherwise the runner refuses to start.                                                                                                  |
| `tlsCert`, `tlsKey`  | none                             | PEM files; serve HTTPS.                                                                                                                                                             |
| `allowedRoots`       | `[~/source]`                     | Folders sessions may work in and files may be sent from. Must exist.                                                                                                                |
| `quarantine`         | `C:\quarantine` / `~/quarantine` | Never reachable, even inside a root; a root inside one is refused. The config and state folders are always excluded as well.                                                        |
| `cap`                | `2`                              | Live Claude processes.                                                                                                                                                              |
| `idleMinutes`        | `30`                             | Idle process exit.                                                                                                                                                                  |
| `foregroundLimitSec` | `120`                            | A main-agent Bash/PowerShell/Agent/Task call running in the foreground longer than this is interrupted and the session gets an automatic note to use background work. `0` disables. |
| `claudeCommand`      | `claude`                         | Executable (a real executable: on Windows give the path to `claude.exe`).                                                                                                           |
| `claudeArgsPrefix`   | `[]`                             | Arguments before the Claude flags (for a wrapper such as `node fake-claude.ts`).                                                                                                    |
| `claudeFlags`        | `[]`                             | Extra launch flags (permission mode, `--strict-mcp-config`, ...).                                                                                                                   |
| `model`              | `sonnet`                         | Used when `PUT` has no model.                                                                                                                                                       |
| `disableAutoCompact` | `false`                          | `true` starts claude with `DISABLE_AUTO_COMPACT=1`. Set it when the hub's `autoCompactPct` is on (default 70): the hub compacts, claude must not race it.                           |
| `sessionAccount`     | none                             | Reserved for running sessions under a separate OS account. **Not implemented**: setting it makes the runner refuse to start.                                                        |
| `backend`            | `local`                          | `openshell`: run each session's Claude in its own OpenShell sandbox (see below). Default unchanged.                                                                                 |
| `openshell`          | none                             | Required with `backend: openshell`: `image` (required), `providers`, `policy`, `workspace`, `rulesDir`, `createArgs`, `command` (`openshell`), `argsPrefix`.                        |

## OpenShell backend

`"backend": "openshell"` starts each session's Claude with `openshell sandbox exec` in a sandbox of its own (`dar-<sessionId>`), created on the session's first launch (a refused create that finds the name in `sandbox list` reuses it) from `openshell.image` with the gateway `providers` and `policy`. Only the `claude` process runs in the sandbox; the runner stays outside and holds no Claude or GitHub token (the gateway providers hand the sandbox placeholders). The runner needs the `openshell` CLI and a gateway identity; `claudeCommand`, `claudeArgsPrefix` and `claudeFlags` apply inside the sandbox.

- `rulesDir` (the same absolute path in the runner and in each sandbox) is uploaded at every launch; an upload failure is logged and the session starts without the refresh.
- The system prompt is written to `/sandbox/.dar/<sessionId>.md` over a short exec. Claude then runs **detached and durable** (`setsid`, `nohup`) in `/sandbox/.dar/<sessionId>/`: stdin is a FIFO (`in`), stdout is an append-only event log (`out.log`), stderr goes to `err.log`, and `pid` / `exit` record the process. The runner sends messages with short execs (`cat` into the FIFO) and follows the log with one long `tail -c +<offset> -f` exec that it drops and re-opens at any offset.
- **A runner restart (every image bump) loses nothing.** The session's host record in `sessions.json` (on the state volume) holds the byte offset of the last complete log line forwarded, plus the busy flag. On startup the runner asks each sandbox whether its claude is alive and re-opens the tail at the saved offset: the turn in flight completes, events are forwarded without gaps, and the hub's event ids and replay (`/v1/events?since=`) are unchanged. An open AskUserQuestion survives too, and its answer goes through the same FIFO. The offset is saved at most every 200 ms; a hard crash (not a SIGTERM) between forwarding a line and saving may forward the last few lines twice.
- **Credential placeholders never stay in the history.** The gateway rewrites placeholders (the lowercase `resolve:env` prefix form and its uppercase alias form; OpenShell v0.1.13 `secrets.rs`) in request headers only and refuses a request whose body carries one. Before a relaunch into an existing sandbox (`--resume`, model swap) the runner replaces every placeholder in that session's transcripts under `~/.claude/projects` with `[redacted placeholder]` and logs `removed N credential placeholder(s) from the conversation history`. A failed scrub is logged and the launch goes on.
- A claude that ended while the runner was down is still attached: its unread log is replayed, then the session is reported ended (`session.error`, once) and the next message resumes it (`--resume`). A sandbox that is gone, or a record from the earlier exec-based backend (no offset), is reported `crashed` the same way. Claude's stderr is forwarded when it ends, not live.
- Idle exit and stop kill claude by its pid file (TERM, then KILL) and keep the sandbox; deleting the session deletes the sandbox. A launch into an existing sandbox only stops a claude of that session found alive through its own pid file; the old `pkill -f <sessionId>` runs only when the sandbox reports nothing running (a claude left by the exec-based backend has no pid file). Known gaps: a message accepted while the sandbox is still being created is lost if the runner exits before the launch finishes (the session is then reported crashed); a `send` retried after a timeout can deliver twice; assistant text held back by the Session (shown when the next text or the result arrives) is lost if the restart falls between it and its result.
- Prove it on the cluster: `make runner-restart-test` in setup-k3s (starts a session, restarts the runner pod mid-turn, expects the turn to finish and a follow-up to work).
- Unverified on a cluster: that `sandbox exec` streams the stdout of a long `tail -f`, that detached `setsid`/`nohup` children outlive their exec, and that `sandbox upload <dir> <dir>` puts the directory's files under the destination.

### Tools in a sandbox

The sandbox is non-root with no Linux capabilities and `no_new_privs` (OpenShell rejects root; there is no `sudo` and no `apt install`), so the image (`Containerfile`) carries the toolchain of project gates: git, gh, make, build-essential, python3 with pip/venv/pipx, node/npm, jq, curl, ripgrep, shellcheck, yamllint, ansible-core and ansible-lint (`/opt/tools`), and PowerShell (`pwsh`). The image also carries Claude Code skills in `/sandbox/.claude/skills` (`commit`, `dump`, `fix`, `review`, `why`, `validate-docs`, `cited-research`, from `jewzaam-labs/claude-skill-*`) and the `ponytail` and `caveman` plugins, installed and enabled at user scope at build time from `/opt/claude-plugins` (local marketplaces, no run-time network). All are pinned by commit in the `Containerfile` (`*_SHA` build args). More is installed at run time in user space under `/sandbox`: `pip install` (user site `/sandbox/.local`), `pipx`, `npm install -g` (prefix `/sandbox/.npm-global`), both bin directories are on `PATH`. The sandbox policy (setup-k3s) must allow the package registries and list the interpreters as network binaries.

### Local model sessions (`openshell.local`)

`PUT /v1/sessions/<key>` with `"backend": "local"` (default `"claude"`) runs that session's Claude Code against a local model server (llama-server) instead of Anthropic. Needs `backend: openshell` and `openshell.local`: `baseUrl` (no `/v1`: Claude Code appends `/v1/messages`), `model` (the server's model id; it also replaces the PUT's `model`), `providers` (gateway providers added to every sandbox next to `openshell.providers`, so a session can swap backend live), `keyEnv` (env var the key provider exposes as a placeholder, default `REVIEW_ORCHESTRATOR_AUTH_TOKEN_LOCAL`), optional `policy` (the policy of every sandbox when `local` is set: it must allow Anthropic and the server; default `openshell.policy`), `contextTokens` (default 131072, `CLAUDE_CODE_MAX_CONTEXT_TOKENS`), `autoCompactPct` (default 75, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`). Without `openshell.local` the PUT is refused with 400.

- Launch: Claude starts through a small `sh` wrapper (`LOCAL_WRAPPER` in `src/sandbox.ts`) that probes `<baseUrl>/health` (6 tries, 5 s apart), copies the placeholder in `keyEnv` to `ANTHROPIC_AUTH_TOKEN`, unsets `CLAUDE_CODE_OAUTH_TOKEN` and execs claude. The real key is put on the wire by the gateway provider; it is never in the sandbox or the runner. Server off: claude never starts and stderr says `local model server <url> is not reachable` (the session ends `exited`/`crashed` with that text). There is no fallback to Claude.
- Swap: a PUT naming the other backend for an existing key restarts claude with `--resume <same sessionId>` under the other environment, in the same sandbox (every sandbox has both backends' providers and the combined policy; sandboxes created before `openshell.local` was set lack them and must be deleted, or the swap fails at launch: exit 70 for the server key, an auth error for Claude). Only between turns: a running turn is 409 `a turn is running: try again when it finishes`. Into the local model only when the last turn's context (`contextTokens`, input tokens of its last API call, kept in sessions.json) is at most `contextTokens * autoCompactPct / 100` (98304 by default): else 409 `...: compact first`. Back to Claude has no limit; the model is the PUT's or the runner default. A session with no finished turn since this field existed has no size and is not refused. Records written before this field are `claude`.
- Upgrade note: in the first version of this feature (PR 25) `openshell.local.providers` replaced `openshell.providers` for local sessions and `local.policy` applied to them only. Now they apply to EVERY sandbox (the swap needs both models in one sandbox, and a live attach is not verified on OpenShell 0.1.13): put only the server's provider in `local.providers` (not the Claude and GitHub ones again) and make `local.policy` the normal policy plus the server. This widens every Claude session: each sandbox can reach the local server and holds its key provider, so `local.policy` should allow only the local server's host and port.
- Not verified here: that `llama-server`'s `/v1/messages` carries everything Claude Code sends (the local-model runbook `docs/runbook/claude-code.md` was written from docs and source, not run), and that the gateway rewrites the placeholder on a plain-HTTP request from a `claude` process.

## Security model

- **Token.** 32 CSPRNG bytes, base64url, created on first start in `token` (Linux mode `600`; Windows: inheritance removed, one grant for the current user). The runner refuses to start if the file, the config folder or the state folder is accessible to anyone else. Compared in constant time; never in URLs, logs or events. Only `GET /v1/health` works without it and then returns only `{"ok":true}` (`false` while shutting down).
- **Transport.** Loopback by default; any other bind address requires TLS.
- **Paths.** `cwd`, attachments and files a session asks to send are resolved with `realpath` (symlinks followed) and must be inside an allowed root and outside quarantine. A requested file outside the roots is not sent: `file.refused` carries a reason, never the path.
- **Events never carry raw stderr.** Failures are `session.error` with a `code` and a `logRef`; the detail is in `runner.log` in the state folder (JSON lines, monotonic `logId`, `key`, `sessionId`, `seq`).
- **Session hosts.** The host and runner authenticate each other on every connection with HMAC-SHA256 proofs over the full transcript (role, both fresh nonces, endpoint name) from a per-session 32-byte secret (owner-only file); the secret is never sent. On Linux the socket lives in a mode `700` folder. On Windows Node cannot set a pipe ACL, so the pipe name is not a secret (local users can enumerate pipes); protection is the HMAC secret, and the pre-auth admission rule limits starvation; this is a known deviation from the API document.
- **TLS key.** When `tlsKey` is set, the runner refuses to start unless that file is accessible to the current user only (same check as the token).
- **Host pre-auth limits.** A host holds at most 4 unauthenticated connections, each limited to 1 KB and 5 s. When the table is full, the oldest is evicted only if it has been pending for more than 1 s (a real runner finishes the handshake in milliseconds); otherwise the new connection is refused, so a burst cannot displace the runner's own handshake.
- **Tool permissions.** The API has no approval channel, so tool permission requests other than `AskUserQuestion` are allowed; restrict what sessions may do with `claudeFlags`.
- **Not done:** a separate OS account for sessions (`sessionAccount`, see above). Sessions run as the runner's account.

## Development

```bash
make help       # list targets
make check      # format check, type check, unit tests with 80% line coverage
make format     # rewrite sources with prettier
npm test        # unit and end-to-end tests (the fake Claude in testkit/, never the real one)
```

Node runs the TypeScript sources directly (type stripping), so there is no build step; `tsc` only type-checks. Sources may use only erasable TypeScript syntax (no enums or namespaces). Test helpers and the fake Claude live in `testkit/`, not under `test/`.
