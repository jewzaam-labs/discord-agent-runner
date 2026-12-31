# Runner image: the discord-agent-runner (`node src/main.ts`) plus Claude Code, git and gh. It runs as the MAIN PROCESS of an OpenShell sandbox
# (setup-k3s gitops/apps/discord-agent-runner), so the sandbox holds only provider placeholders, never a token.
# Built by .github/workflows/image.yml (context = repo root); the cluster pulls it by digest, anonymously (the GHCR package must be public).

ARG CLAUDE_VERSION=2.1.352

# node 26 bookworm-slim, index digest checked 2026-12-29 (same base as the hub image; a FROM line takes no trailing comment)
FROM docker.io/library/node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

ARG CLAUDE_VERSION
LABEL org.opencontainers.image.source="https://github.com/jewzaam-labs/discord-agent-runner"

# git, gh (Debian's 2.23), jq, procps for the session tools.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git gh jq procps \
    && rm -rf /var/lib/apt/lists/*

# Claude Code: --ignore-scripts, then only its own install.cjs (puts the native binary in place), as in automated-review-agent spike/Containerfile.
RUN npm install -g --ignore-scripts --prefix /opt/claude "@anthropic-ai/claude-code@${CLAUDE_VERSION}" \
    && node "$(npm root -g --prefix /opt/claude)/@anthropic-ai/claude-code/install.cjs" \
    && ln -s /opt/claude/bin/claude /usr/local/bin/claude \
    && claude --version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/ src/
COPY scripts/ scripts/

# The OpenShell docs ask for a non-root OCI USER and /sandbox as the workspace; the Kubernetes driver picks its own uid (10001 observed).
RUN useradd -m -u 10001 -s /bin/bash -d /sandbox sandbox
ENV HOME=/sandbox XDG_CONFIG_HOME=/sandbox/.config XDG_STATE_HOME=/sandbox/.local/state \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
USER sandbox
WORKDIR /sandbox

ENTRYPOINT ["/app/scripts/sandbox-entrypoint.sh"]
