# Runner image: the discord-agent-runner (`node src/main.ts`), the openshell CLI, Claude Code, git, gh and the project-gate toolchain (python3/pip, make, ansible, ansible-lint, yamllint, pwsh, shellcheck ...). One image, two roles
# (setup-k3s gitops/apps/discord-agent-runner): the runner Deployment (a plain pod; it starts one OpenShell sandbox per session with the
# openshell backend) and the image of those sandboxes, where claude, gh, git and the gate toolchain run. The sandbox holds only provider placeholders, never a token.
# Built by .github/workflows/image.yml (context = repo root); the cluster pulls it by digest, anonymously (the GHCR package must be public).

ARG CLAUDE_VERSION=2.1.352
# OpenShell CLI = the gateway's appVersion (the CLI has no version negotiation). sha256 of openshell-x86_64-unknown-linux-musl.tar.gz as pinned by
# jewzaam-labs/automated-review-agent orchestrator/Containerfile (release v0.1.13, checked there 2026-12-23).
ARG OPENSHELL_VERSION=0.1.13
ARG OPENSHELL_SHA256=7ecfbee3b9f2014673ba5efe8ac3be9d702d1b030bdff99573bbf29148d9c26d
# PowerShell 7.7.1 linux-x64 tarball; sha256 from the release's hashes.sha256 (checked 2026-12-31).
ARG PWSH_VERSION=7.7.1
ARG PWSH_SHA256=a65a8c81e51dbc4d4f492c737b0a0c635444107748bfb470b04819932dde79eb
# Python CLI tools for project gates (`make check`), in /opt/tools. The pair is the newest that resolves on Debian bookworm's Python 3.11
# (ansible-core 2.20+ and the `ansible` package need 3.12/3.13); checked with `pip download --python-version 3.11` 2026-12-31. Bump together.
ARG ANSIBLE_CORE_VERSION=2.19.15
ARG ANSIBLE_LINT_VERSION=26.11.1
ARG YAMLLINT_VERSION=1.38.0

# Claude Code plugins and skills baked into the image (sessions have no network path to GitHub for `claude`, and a sandbox cannot install them at run time). Pinned by commit; bump together with a
# look at the diff. The plugins are the tags v5.4.0 (ponytail) and v5.1.0 (caveman); the skills are the default-branch heads of jewzaam-labs/claude-skill-* checked 2027-01-02.
# Left out on purpose: voice (microphone), standards (audits ~/source/standards, which a sandbox does not have), summarize-transcript, c4-reverse-engineer (no session use yet).
ARG PONYTAIL_SHA=4b36f09c2754e7663f93afe1ee8b79b684e59356
ARG CAVEMAN_SHA=35c0b3066f039a5e49f07faec2585270da15e37f
ARG SKILL_COMMIT_SHA=e9b900624c0d94fd79708b9c3773ea09672b09e4
ARG SKILL_DUMP_SHA=3edfd4b8e3da1c23a74239ede292cc98a90a9516
ARG SKILL_FIX_SHA=0c2a73ebefa848eeee2e0a18a447161e44aef820
ARG SKILL_REVIEW_SHA=0c62ddf312bcdd3163dec278f2daec4e5156388e
ARG SKILL_WHY_SHA=ac9c5cb510087f13f9693cff883822f46f4bac46
ARG SKILL_VALIDATE_DOCS_SHA=33fd2ecb2221f9287fa8ea0275353043a0da69d8
ARG SKILL_CITED_RESEARCH_SHA=abbd0f7e54ab250868d535c674866be72069d3f5

# node 26 bookworm-slim, index digest checked 2026-12-29 (same base as the hub image; a FROM line takes no trailing comment)
FROM docker.io/library/node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS fetch
ARG OPENSHELL_VERSION
ARG OPENSHELL_SHA256
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git \
    && rm -rf /var/lib/apt/lists/*
# The download is checked against the pinned sha256 before anything is unpacked; no curl | sh.
RUN curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/openshell.tgz \
      "https://github.com/NVIDIA/OpenShell/releases/download/v${OPENSHELL_VERSION}/openshell-x86_64-unknown-linux-musl.tar.gz" \
    && echo "${OPENSHELL_SHA256}  /tmp/openshell.tgz" | sha256sum -c - \
    && mkdir /opt/openshell && tar -xzf /tmp/openshell.tgz -C /opt/openshell openshell \
    && chmod 0755 /opt/openshell/openshell
ARG PWSH_VERSION
ARG PWSH_SHA256
RUN curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/pwsh.tgz \
    "https://github.com/PowerShell/PowerShell/releases/download/v${PWSH_VERSION}/powershell-${PWSH_VERSION}-linux-x64.tar.gz" \
    && echo "${PWSH_SHA256}  /tmp/pwsh.tgz" | sha256sum -c - \
    && mkdir -p /opt/microsoft/powershell/7 && tar -xzf /tmp/pwsh.tgz -C /opt/microsoft/powershell/7 \
    && chmod 0755 /opt/microsoft/powershell/7/pwsh

# Plugins and skills: a shallow fetch of one pinned commit each (git rejects a SHA the server does not advertise, and the checkout is compared with the pin), .git removed.
ARG PONYTAIL_SHA
ARG CAVEMAN_SHA
ARG SKILL_COMMIT_SHA
ARG SKILL_DUMP_SHA
ARG SKILL_FIX_SHA
ARG SKILL_REVIEW_SHA
ARG SKILL_WHY_SHA
ARG SKILL_VALIDATE_DOCS_SHA
ARG SKILL_CITED_RESEARCH_SHA
RUN set -eu; \
    grab() { git init -q "$3" && git -C "$3" fetch -q --depth 1 "https://github.com/$1.git" "$2" && git -C "$3" checkout -q FETCH_HEAD \
      && [ "$(git -C "$3" rev-parse HEAD)" = "$2" ] && rm -rf "$3/.git"; }; \
    grab DietrichGebert/ponytail "${PONYTAIL_SHA}" /opt/claude-plugins/ponytail; \
    grab JuliusBrussee/caveman "${CAVEMAN_SHA}" /opt/claude-plugins/caveman; \
    grab jewzaam-labs/claude-skill-commit "${SKILL_COMMIT_SHA}" /opt/claude-skills/commit; \
    grab jewzaam-labs/claude-skill-dump "${SKILL_DUMP_SHA}" /opt/claude-skills/dump; \
    grab jewzaam-labs/claude-skill-fix "${SKILL_FIX_SHA}" /opt/claude-skills/fix; \
    grab jewzaam-labs/claude-skill-review "${SKILL_REVIEW_SHA}" /opt/claude-skills/review; \
    grab jewzaam-labs/claude-skill-why "${SKILL_WHY_SHA}" /opt/claude-skills/why; \
    grab jewzaam-labs/claude-skill-validate-docs "${SKILL_VALIDATE_DOCS_SHA}" /opt/claude-skills/validate-docs; \
    grab jewzaam-labs/claude-skill-cited-research "${SKILL_CITED_RESEARCH_SHA}" /opt/claude-skills/cited-research; \
    for s in /opt/claude-skills/*; do test -f "$s/SKILL.md"; done; \
    test -f /opt/claude-plugins/ponytail/.claude-plugin/marketplace.json; test -f /opt/claude-plugins/caveman/.claude-plugin/marketplace.json

# The hub scripts (pr-create, thread-send, todo, schedule ...) that sessions call: copied from the hub image, which carries them in /app/scripts. They are plain Node ESM files
# with no dependencies. UPDATE the digest to a hub image built from a commit that has scripts/hub-client.mjs (jewzaam-labs/discord-agent-hub#198); an older one still works
# but only writes the hub's state folder, which a sandbox cannot reach.
FROM ghcr.io/jewzaam-labs/discord-agent-hub@sha256:d0081aef5b8cd2fa9b9f4daad8db30d0d9ce4772bd8660fb27fe61ad6a7d1a5d AS hubtools

FROM docker.io/library/node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

ARG CLAUDE_VERSION
LABEL org.opencontainers.image.source="https://github.com/jewzaam-labs/discord-agent-runner"

# git, gh (Debian's 2.23), jq, procps for the session tools. openssh-client: `openshell sandbox upload` runs `ssh` (CLI 0.1.13), also used by git over ssh.
# The rest is the toolchain of project gates, preinstalled because a sandbox is non-root with no capabilities (OpenShell rejects root, docs/security/best-practices
# "Privilege Drop"), so it cannot `apt install`: python3 + pip + venv + pipx, make + build-essential (C compiler for pip/npm native builds), curl, ripgrep, shellcheck.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git gh jq procps openssh-client \
    python3 python3-pip python3-venv pipx build-essential make curl ripgrep shellcheck \
    && rm -rf /var/lib/apt/lists/*

# yamllint, ansible-core (ansible-playbook, ansible-galaxy ...) and ansible-lint in their own venv; the entry points are linked into /usr/local/bin.
# The venv is not on PATH as a whole, so `pip install` in a session still targets the user site (see ENV below).
ARG ANSIBLE_CORE_VERSION
ARG ANSIBLE_LINT_VERSION
ARG YAMLLINT_VERSION
RUN python3 -m venv /opt/tools \
    && /opt/tools/bin/pip install --no-cache-dir "ansible-core==${ANSIBLE_CORE_VERSION}" "ansible-lint==${ANSIBLE_LINT_VERSION}" "yamllint==${YAMLLINT_VERSION}" \
    && for b in ansible ansible-playbook ansible-galaxy ansible-doc ansible-config ansible-inventory ansible-vault ansible-lint yamllint; do ln -s "/opt/tools/bin/$b" "/usr/local/bin/$b"; done \
    && yamllint --version && ansible --version && ansible-lint --version

COPY --from=fetch /opt/microsoft/powershell/7 /opt/microsoft/powershell/7
RUN ln -s /opt/microsoft/powershell/7/pwsh /usr/local/bin/pwsh && DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 pwsh -NoProfile -Command '$PSVersionTable.PSVersion.ToString()' \
    && git --version && gh --version && make --version && shellcheck --version && rg --version && python3 -m pip --version && node --version && npm --version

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
# Skills live where the rules point (`~/.claude/skills/<name>/...`, HOME=/sandbox). The skills are read and run in place, so they are owned by the session user.
COPY --from=fetch --chown=10001:10001 /opt/claude-skills/ /sandbox/.claude/skills/
# Plugins are read in place from /opt/claude-plugins (root-owned, read-only for the session): a local `directory` marketplace each, installed and enabled at user scope at build time, no network.
# This writes /sandbox/.claude/settings.json (enabledPlugins, extraKnownMarketplaces) and /sandbox/.claude/plugins. ponytail and caveman both activate from their SessionStart hooks (node is on PATH).
COPY --from=fetch /opt/claude-plugins/ /opt/claude-plugins/
USER sandbox
WORKDIR /sandbox
RUN claude plugin marketplace add /opt/claude-plugins/ponytail && claude plugin install ponytail@ponytail \
    && claude plugin marketplace add /opt/claude-plugins/caveman && claude plugin install caveman@caveman \
    && claude plugin list | grep -E 'ponytail@ponytail|caveman@caveman' \
    && test -f /sandbox/.claude/skills/commit/SKILL.md

# Runner role: the config folder (config.json, token) and the OpenShell gateway registration are prepared by the pod (init container), see setup-k3s.
# Sandbox role: the sandbox's own command replaces this.
WORKDIR /app
ENTRYPOINT ["node", "src/main.ts"]
