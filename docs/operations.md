# Operations

Install, configure, run and debug the runner on the machine that hosts Claude Code and the source tree. The API is in [architecture/api.md](architecture/api.md).

## Install

1. Node.js 26 (`.nvmrc`) and the Claude Code CLI, logged in as the account that will run the runner.
2. `make install` (`npm ci --ignore-scripts`). There is no build step: Node runs the TypeScript directly.

## Folders

| What                            | Windows                                | Linux                                                   |
| ------------------------------- | -------------------------------------- | ------------------------------------------------------- |
| Config (`config.json`, `token`) | `%APPDATA%\discord-agent-runner\`      | `$XDG_CONFIG_HOME` or `~/.config/discord-agent-runner/` |
| State                           | `%LOCALAPPDATA%\discord-agent-runner\` | `~/.local/state/discord-agent-runner/`                  |

`DISCORD_AGENT_RUNNER_CONFIG_DIR` and `DISCORD_AGENT_RUNNER_STATE_DIR` override them (tests, side-by-side instances). Both folders are created owner-only (Linux mode `700`; Windows ACL with inheritance removed and one grant for the current user) and checked on every start; a folder that is more open makes the runner refuse to start. Create them by starting the runner, not by hand.

State folder contents: `sessions.json` (key to session map, host records, queued messages), `events.jsonl` (replay buffer), `runner.log` (JSON lines), `hosts/` (per host start: the secret, the launch `cfg.json` which the host removes when it starts, and on Linux the Unix socket; per session: `<sessionId>.log`, the host's stdout/stderr), `prompts/` (appended system prompt per session).

`sessions.json` schema contract: `{ "version": 1, "sessions": [record, ...] }`. Unknown extra fields are ignored. A record that is invalid is skipped with a warn log (its `key` if present); the rest still load. A file without `version` is read as version 1. A file with a higher `version` is copied to `sessions.json.newer-<ts>`, not loaded, and never overwritten (saves are refused and logged as errors) until a runner that understands it is started. A file that is not valid JSON is copied to `sessions.json.bad-<ts>` and the runner starts empty.

## Configure

Start the runner once (`npm start`); it writes `config.json` with the defaults and a `token`. Stop it, edit `config.json` (keys in the README), start again. Typical settings:

```json
{
  "allowedRoots": ["C:\\Users\\me\\source", "C:\\drop\\threads"],
  "claudeCommand": "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe",
  "claudeFlags": ["--strict-mcp-config"],
  "cap": 3,
  "disableAutoCompact": true
}
```

**Warning:** do not add `--dangerously-skip-permissions` to `claudeFlags` unless you accept that it disables Claude Code permission checks for every session. An operator adds it only for unattended sessions that must run tools without prompts, in a trusted, access-restricted environment. See the Security model in the README (tool permissions).

A non-loopback `bindAddress` needs `tlsCert` and `tlsKey` (PEM). `sessionAccount` is not implemented; the runner refuses to start with it set.

`disableAutoCompact` pairs with the hub: the hub runs `!compact` (dump, handoff note, `/compact`) automatically when a thread reaches its `autoCompactPct` (default 70, 0 = off). Set `disableAutoCompact: true` here whenever that is on, so claude's own auto-compaction (`DISABLE_AUTO_COMPACT=1`) does not race it. It applies to sessions started afterwards.

## Token

The hub reads `token` from the config folder, on the same machine. To rotate it: stop the runner, delete `token`, start the runner, restart the hub. Never copy the token into chat, logs or tickets.

## Run

- `npm start` (or `node src/main.ts`, or `make run ARGS="..."`) in the repository. Output goes to stderr and `runner.log` (see Options). The owner-only state folder is created first, so a startup refusal (bad config, token or key) is written to `runner.log` too; if the folder cannot be created, the refusal goes to stderr only.
- `SIGINT` / `SIGTERM` stops the HTTP server and detaches. **Session hosts keep running**, so a runner restart loses no work; the next start reattaches and replays buffered output.
- Under a service manager use `npm start` as the command and restart on failure. Do not kill the host processes (`node ... host.ts <cfg>`) unless a session is stuck: use `POST /v1/sessions/{key}/stop` instead.
- Health: `curl http://127.0.0.1:8420/v1/health` returns `{"ok":true}`; with the token it adds `version`, `live`, `cap`, `sseDropped`. Health answers `503` (`ok:false`) while the runner is shutting down; every other route also answers `503` while it is still reattaching to its hosts at start-up. The port is bound before the reattach, so a second runner on the same state folder fails to start without touching the running hosts.

## Options

| Option            | Effect                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `--debug`         | Also log debug entries (to the log file and stderr). Wins over `--quiet`.                                          |
| `-q`, `--quiet`   | Log and echo warnings and errors only; info entries ("runner started", ...) are dropped.                           |
| `--log-file PATH` | Write the JSON log to PATH (`~` expanded, made absolute, appended to, folder created) instead of `runner.log`.     |
| `--dryrun`        | Read-only check: validate `config.json`, print what would start, exit. Writes no file or folder, starts no server. |
| `-h`, `--help`    | Print the options.                                                                                                 |

Unknown options or stray arguments exit with code 2 and the usage text. Without options the level is info. Under `--log-file` the rotation (10 MB, 5 files) applies to that path.

## Logs

`runner.log` in the state folder (or the `--log-file` path), one JSON object per line: `logId` (increasing), `t`, `level`, `msg`, and `key`, `sessionId`, `seq` for session entries, plus `detail` (stderr and exit codes live here, never in events). A `session.error` event carries `logRef`: the `logId` of the entry. Find it with `grep '"logId":123,' runner.log` and read the neighbouring lines.

Retention: `runner.log` rotates at 10 MB to `runner.log.1` (newest) through `runner.log.5`; the oldest is deleted, so at most about 60 MB is kept. `logId` keeps increasing across rotations and restarts, so a `logRef` may point into a numbered file (`grep` them all) or, for old entries, nowhere.

## Troubleshooting

| Symptom                                                        | Cause and fix                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refusing to start: ... grants access to others`               | The config or state folder or `token` is open to other accounts. Remove the extra permissions (Linux `chmod 600 token`, `chmod 700 dir`; Windows remove other principals from the ACL) or delete the folder and let the runner recreate it.                                |
| `bindAddress ... is not loopback; set tlsCert and tlsKey`      | Bind to `127.0.0.1` or configure TLS.                                                                                                                                                                                                                                      |
| `allowed root does not exist` / `inside a quarantine folder`   | Fix `allowedRoots` in `config.json`. The runner's own config and state folders are always quarantined too, even without being listed.                                                                                                                                      |
| `400 path not allowed`                                         | A cwd, attachment or transcript folder was refused. The API never says why (that would reveal what exists outside the roots); `runner.log` has a `path refused` line with the reason.                                                                                      |
| `sessionAccount ... not implemented yet`                       | Remove the key.                                                                                                                                                                                                                                                            |
| `401`                                                          | Wrong or missing `Authorization: Bearer <token>`. `runner.log` has an `unauthorized request` line (method, path, remote address; never the token), once a minute per address. Other 4xx answers leave a `request refused` line with the status, rate-limited the same way. |
| `410` on `/v1/events`                                          | The hub's `since` is older than the replay buffer (or the state was reset). Re-read `GET /v1/sessions`, then stream without `since`.                                                                                                                                       |
| `session.error` with `spawn_failed` / `resume_failed`          | Claude did not start: check `claudeCommand` and `claudeFlags`, then the `logRef` entry (stderr). `resume_failed` after the one automatic retry means the transcript is gone.                                                                                               |
| `session.error` `crashed` right after a runner start           | The recorded host was not running, or was not the process the runner started (pid reuse, other owner). The session resumes by id on its next message.                                                                                                                      |
| `host socket path is N bytes, over the 100-byte limit` (Linux) | A Unix socket path is limited to 108 bytes including the state folder prefix. Set `DISCORD_AGENT_RUNNER_STATE_DIR` to a shorter folder.                                                                                                                                    |
| A session never leaves `pending`                               | All `cap` slots hold running turns. Raise `cap`, or stop a session.                                                                                                                                                                                                        |
| Leftover `host.ts` or `claude` processes                       | After a crash a host may outlive its session map entry. Stop the process tree; hosts also exit one hour after their Claude process ends if nobody collects it.                                                                                                             |

## Known deviation: Windows pipe access

Node cannot set an ACL on a named pipe, so on Windows the host pipe (`\.\pipe\dar-...`) uses the default security descriptor and other local accounts may connect to it. The pipe name is not a secret: on Windows local users can enumerate pipe names, so the 128 random bits only avoid collisions. The 256-bit per-host secret is the access control: it is never sent, both sides prove knowledge of it with HMAC-SHA256 over the full transcript (role, host nonce, runner nonce and endpoint name, JSON-encoded) (the host challenges, the runner answers and challenges back, and the runner trusts no output and sends no input until the host has answered correctly); the host closes unauthenticated connections after 5 s or 1 KB. At most 4 unauthenticated connections are held: a fifth is refused unless the oldest has waited over 1 s (the pre-auth admission rule), which limits starvation by a local stranger. No native helper is used. Linux uses a socket in an owner-only folder (mode `600`).

Host stdout/stderr (one line per refused connection, failed handshake or malformed frame as `<time> warn host <pid>: <what>` with repeats counted per second, and `error` before each fatal exit) go to `hosts/<sessionId>.log` in the state folder, owner-only; `session.error` log entries carry its path as `hostLog`.

## Container image (k3s)

`Containerfile` builds an image with the runner, Claude Code (`CLAUDE_VERSION` build arg, default 2.1.352, installed with `--ignore-scripts` plus its own `install.cjs`), `git`, `gh` (Debian bookworm's 2.23), `jq` and the pinned `openshell` CLI, running as uid 10001 with `/sandbox` as home. `make image` builds it; `.github/workflows/image.yml` builds on pull requests and pushes `ghcr.io/jewzaam-labs/discord-agent-runner:<sha>` on `main`, then the `bump` job opens the `jewzaam-labs/setup-k3s` pin PR (skipped until the repo has `IMAGE_BUMP_CLIENT_ID` and `IMAGE_BUMP_PRIVATE_KEY`). The package must be public: the cluster pulls anonymously.

One image, two roles (design: discord-agent-hub `docs/architecture/k3s-sessions.md`). The **runner role** is a plain pod (a Deployment in setup-k3s): `node src/main.ts` with the `openshell` CLI (v0.1.13, the gateway's version, sha256-checked download), `openssh-client` (`openshell sandbox upload` runs `ssh`) and the `openshell` backend (README, OpenShell backend). The pod prepares the config folder (`config.json`, `token`, mode 700/600) and the gateway registration in an init container; the image holds no credential and no entrypoint script. The **sandbox role**: the same image is `openshell.image`, so each session sandbox has `claude`, `git` and `gh` (Claude and GitHub reach it as OpenShell provider placeholders). Not verified: a container build (none ran locally; CI builds it) and the openshell backend against a real gateway. The runner image must contain the backend before `backend: openshell` is configured.
