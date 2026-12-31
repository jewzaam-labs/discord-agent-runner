#!/bin/sh
# Main process of the runner sandbox. Writes a default config.json once, waits (bounded) for the bearer token that the setup-k3s bootstrap Job
# puts in the config folder over `sandbox exec` (mode 600), then runs the runner. The runner is the only thing started here; it holds no credential.
set -eu
cfg="$XDG_CONFIG_HOME/discord-agent-runner"
mkdir -p -m 700 "$cfg" "$XDG_STATE_HOME" /sandbox/source
if [ ! -e "$cfg/config.json" ]; then
  umask 077
  cat > "$cfg/config.json" <<'J'
{"allowedRoots": ["/sandbox/source"], "cap": 2, "disableAutoCompact": true}
J
fi
n=0
while [ ! -s "$cfg/token" ]; do
  n=$((n + 1))
  [ "$n" -le 120 ] || { echo "no token in $cfg/token after 120 s" >&2; exit 1; }
  sleep 1
done
cd /app
exec node src/main.ts "$@"
