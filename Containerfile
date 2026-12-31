# Runner image: the discord-agent-runner (`node src/main.ts`), the openshell CLI, Claude Code, git and gh. One image, two roles
# (setup-k3s gitops/apps/discord-agent-runner): the runner Deployment (a plain pod; it starts one OpenShell sandbox per session with the
# openshell backend) and the image of those sandboxes, where only `claude`, gh and git run. The sandbox holds only provider placeholders, never a token.
# Built by .github/workflows/image.yml (context = repo root); the cluster pulls it by digest, anonymously (the GHCR package must be public).

ARG CLAUDE_VERSION=2.1.352
# OpenShell CLI = the gateway's appVersion (the CLI has no version negotiation). sha256 of openshell-x86_64-unknown-linux-musl.tar.gz as pinned by
# jewzaam-labs/automated-review-agent orchestrator/Containerfile (release v0.1.13, checked there 2026-12-23).
ARG OPENSHELL_VERSION=0.1.13
ARG OPENSHELL_SHA256=7ecfbee3b9f2014673ba5efe8ac3be9d702d1b030bdff99573bbf29148d9c26d

# node 26 bookworm-slim, index digest checked 2026-12-29 (same base as the hub image; a FROM line takes no trailing comment)
FROM docker.io/library/node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS fetch
ARG OPENSHELL_VERSION
ARG OPENSHELL_SHA256
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
# The download is checked against the pinned sha256 before anything is unpacked; no curl | sh.
RUN curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/openshell.tgz \
      "https://github.com/NVIDIA/OpenShell/releases/download/v${OPENSHELL_VERSION}/openshell-x86_64-unknown-linux-musl.tar.gz" \
    && echo "${OPENSHELL_SHA256}  /tmp/openshell.tgz" | sha256sum -c - \
    && mkdir /opt/openshell && tar -xzf /tmp/openshell.tgz -C /opt/openshell openshell \
    && chmod 0755 /opt/openshell/openshell

# The hub scripts (pr-create, thread-send, todo, schedule ...) that sessions call: copied from the hub image, which carries them in /app/scripts. They are plain Node ESM files
# with no dependencies. UPDATE the digest to a hub image built from a commit that has scripts/hub-client.mjs (jewzaam-labs/discord-agent-hub#198); an older one still works
# but only writes the hub's state folder, which a sandbox cannot reach.
FROM ghcr.io/jewzaam-labs/discord-agent-hub@sha256:d0081aef5b8cd2fa9b9f4daad8db30d0d9ce4772bd8660fb27fe61ad6a7d1a5d AS hubtools

FROM docker.io/library/node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

ARG CLAUDE_VERSION
LABEL org.opencontainers.image.source="https://github.com/jewzaam-labs/discord-agent-runner"

# git, gh (Debian's 2.23), jq, procps for the session tools. openssh-client: `openshell sandbox upload` runs `ssh` (CLI 0.1.13), also used by git over ssh.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git gh jq procps openssh-client \
    && rm -rf /var/lib/apt/lists/*

COPY --from=fetch /opt/openshell/openshell /usr/local/bin/openshell
RUN openshell --version

# Claude Code: --ignore-scripts, then only its own install.cjs (puts the native binary in place), as in automated-review-agent spike/Containerfile.
RUN npm install -g --ignore-scripts --prefix /opt/claude "@anthropic-ai/claude-code@${CLAUDE_VERSION}" \
    && node "$(npm root -g --prefix /opt/claude)/@anthropic-ai/claude-code/install.cjs" \
    && ln -s /opt/claude/bin/claude /usr/local/bin/claude \
    && claude --version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/ src/
COPY --from=hubtools /app/scripts/ /opt/hub-tools/
ENV HUB_SCRIPTS=/opt/hub-tools

# The OpenShell docs ask for a non-root OCI USER and /sandbox as the workspace; the Kubernetes driver picks its own uid (10001 observed).
RUN useradd -m -u 10001 -s /bin/bash -d /sandbox sandbox
ENV HOME=/sandbox XDG_CONFIG_HOME=/sandbox/.config XDG_STATE_HOME=/sandbox/.local/state \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
USER sandbox
WORKDIR /sandbox

# Runner role: the config folder (config.json, token) and the OpenShell gateway registration are prepared by the pod (init container), see setup-k3s.
# Sandbox role: the sandbox's own command replaces this.
WORKDIR /app
ENTRYPOINT ["node", "src/main.ts"]
