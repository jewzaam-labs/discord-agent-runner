# discord-agent-runner

[![test](https://github.com/jewzaam-labs/discord-agent-runner/actions/workflows/test.yml/badge.svg)](https://github.com/jewzaam-labs/discord-agent-runner/actions/workflows/test.yml) [![quality](https://github.com/jewzaam-labs/discord-agent-runner/actions/workflows/quality.yml/badge.svg)](https://github.com/jewzaam-labs/discord-agent-runner/actions/workflows/quality.yml)
[![Node 26](https://img.shields.io/badge/node-26-green.svg)](https://nodejs.org/) [![TypeScript](https://img.shields.io/badge/typescript-7-blue.svg)](https://www.typescriptlang.org/)

Runs Claude Code agent sessions for [discord-agent-hub](https://github.com/jewzaam-labs/discord-agent-hub): starts, stops, talks to and streams one session per key, on the machine where Claude Code and the source tree live. It has no Discord code; the hub is its only client.

## Overview

Early baseline. What exists today: session id and session key helpers. The API the hub uses is defined in a separate change.

## Installation

Requires Node.js 26 (see `.nvmrc`).

```bash
make install    # npm ci --ignore-scripts
```

## Development

```bash
make help       # list targets
make check      # format check, type check, unit tests with 80% line coverage
make format     # rewrite sources with prettier
```

Node runs the TypeScript sources directly (type stripping), so there is no build step; `tsc` only type-checks. Sources may use only erasable TypeScript syntax (no enums or namespaces).
