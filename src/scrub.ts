// Credential placeholders in a session's transcript. In an OpenShell sandbox the provider credentials are placeholders that the gateway proxy
// rewrites in request HEADERS only. One printed into the conversation (env, printenv, gh auth token) sits in Claude Code's transcript, every
// turn resends the whole history, and the proxy then refuses each request: "A credential placeholder in the request body cannot be forwarded".
// Format (OpenShell v0.1.13, crates/openshell-core/src/secrets.rs): the lowercase colon-separated resolve/env prefix, or the provider-shaped
// uppercase hyphen-separated alias after a token prefix, then an optional revision or handle part and KEY = [A-Za-z0-9_]+. The markers are
// built from parts: a diff holding one whole marker is itself refused by the gateway, because tools put the diff in a request body. Only the marker and the key are replaced: a
// prefix such as `sk-ant-` stays (it is not a marker), and a JSON escape in front of the alias can never be cut in half.
// Not covered: a placeholder inside base64 (Basic auth value) or percent-encoded; the proxy also detects those.
/** ERE for grep/sed -E and, with the g flag, for JS. */
export const MARK = ['openshell', 'resolve', 'env'].join(':') + ':';
export const ALIAS = ['OPENSHELL', 'RESOLVE', 'ENV'].join('-') + '-';
export const PLACEHOLDER_ERE = `(${ALIAS}|${MARK})[A-Za-z0-9_]+`;
export const PLACEHOLDER_REPLACEMENT = '[redacted placeholder]';

/** args: session id. Rewrites the session's own transcripts (main and subagent .jsonl under the Claude config dir) in place; prints one count per changed file. */
export const SCRUB = `#dar:scrub
id=$1
root="\${CLAUDE_CONFIG_DIR:-\${HOME:-/sandbox}/.claude}/projects"
[ -d "$root" ] || exit 0
find "$root" -type f -name '*.jsonl' \\( -name "$id.jsonl" -o -path "*/$id/*" \\) | while IFS= read -r f; do
  n=$(grep -oE '${PLACEHOLDER_ERE}' "$f" | wc -l)
  [ "$n" -gt 0 ] && sed -i -E 's/${PLACEHOLDER_ERE}/${PLACEHOLDER_REPLACEMENT}/g' "$f" && echo "$n"
done
true`;

/** Total of the per-file counts the script printed. */
export const scrubbedCount = (out: string): number =>
  out
    .split('\n')
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isInteger(n) && n > 0)
    .reduce((a, b) => a + b, 0);
