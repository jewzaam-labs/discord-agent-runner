// Per-user configuration (config.json) and the bearer token (token), both in the config folder.
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertOwnerOnly, ensureOwnerDir, isWin, restrictToOwner } from './platform.ts';

/** Model name: first char alphanumeric, so it can never read as a CLI flag. */
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/;

/** Sessions with `backend: "local"`: Claude Code pointed at a local model server (llama-server) instead of Anthropic. */
export interface LocalModelConfig {
  /** http(s) URL of the server, without `/v1`: Claude Code appends `/v1/messages`. */
  baseUrl: string;
  /** Model id the server knows (a llama-server preset); also the --model of the session. */
  model: string;
  /** Gateway providers attached to every sandbox IN ADDITION to `providers` (so a session can swap backend live). One of them holds the server key. */
  providers: string[];
  /** Env var the key provider exposes as a placeholder in the sandbox; the launch wrapper copies it to ANTHROPIC_AUTH_TOKEN. */
  keyEnv: string;
  /** Sandbox policy of every sandbox when `local` is set: must allow Anthropic and the server; defaults to `openshell.policy`. */
  policy?: string;
  /** The server's real context window (CLAUDE_CODE_MAX_CONTEXT_TOKENS): Claude Code assumes 1M for a model id it does not know. */
  contextTokens: number;
  /** CLAUDE_AUTOCOMPACT_PCT_OVERRIDE. */
  autoCompactPct: number;
}

/** Where Claude runs for the `openshell` backend: one OpenShell sandbox per session, started and driven through the CLI. */
export interface OpenShellConfig {
  command: string;
  argsPrefix: string[];
  /** Sandbox image (a digest-pinned reference). */
  image: string;
  /** Gateway providers attached to each sandbox (their credentials stay in the gateway). */
  providers: string[];
  /** Sandbox network policy file (a path the CLI can read). */
  policy?: string;
  /** Gateway workspace; sets OPENSHELL_WORKSPACE for the CLI. */
  workspace?: string;
  /** Absolute folder (same path in the runner and in each sandbox, e.g. the rules clone) uploaded into a sandbox at every launch. */
  rulesDir?: string;
  /** https URL of the hub, exported to each session as HUB_URL: the hub scripts in the sandbox call it instead of writing the hub's state folder. Not a credential (the token is a gateway provider). */
  hubUrl?: string;
  /** Enables `backend: "local"` sessions; absent = the PUT is refused. */
  local?: LocalModelConfig;
  /** Extra `sandbox create` arguments, e.g. ["--cpu", "2", "--memory", "4Gi"]. */
  createArgs: string[];
}

export interface Config {
  backend: 'local' | 'openshell';
  openshell?: OpenShellConfig;
  port: number;
  bindAddress: string;
  tlsCert?: string;
  tlsKey?: string;
  allowedRoots: string[];
  quarantine: string[];
  cap: number;
  idleMinutes: number;
  foregroundLimitSec: number;
  claudeCommand: string;
  claudeArgsPrefix: string[];
  claudeFlags: string[];
  model: string;
  disableAutoCompact: boolean;
  sessionAccount?: string;
}

const OPTIONAL_KEYS = ['tlsCert', 'tlsKey', 'sessionAccount', 'openshell'];

export const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function defaultConfig(): Config {
  return {
    backend: 'local',
    port: 8420,
    bindAddress: '127.0.0.1',
    allowedRoots: [path.join(os.homedir(), 'source')],
    quarantine: [isWin ? 'C:\\quarantine' : path.join(os.homedir(), 'quarantine')],
    cap: 2,
    idleMinutes: 30,
    foregroundLimitSec: 120,
    claudeCommand: 'claude',
    claudeArgsPrefix: [],
    claudeFlags: [],
    model: 'sonnet',
    disableAutoCompact: false,
  };
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

const HTTPS_URL = /^https:\/\/[^\s/]+(\/\S*)?$/;
const OPENSHELL_KEYS = [
  'command',
  'argsPrefix',
  'image',
  'providers',
  'policy',
  'workspace',
  'createArgs',
  'rulesDir',
  'hubUrl',
  'local',
];

const LOCAL_KEYS = ['baseUrl', 'model', 'providers', 'keyEnv', 'policy', 'contextTokens', 'autoCompactPct'];

function parseLocal(raw: unknown): LocalModelConfig {
  const bad = (k: string, what: string) => {
    throw new Error(`config.json: "openshell.local.${k}" must be ${what}`);
  };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error('config.json: "openshell.local" must be an object');
  const unknown = Object.keys(raw).filter((k) => !LOCAL_KEYS.includes(k));
  if (unknown.length) throw new Error(`config.json: unknown "openshell.local" key(s): ${unknown.join(', ')}`);
  const o = {
    providers: [],
    keyEnv: 'REVIEW_ORCHESTRATOR_AUTH_TOKEN_LOCAL',
    contextTokens: 131072,
    autoCompactPct: 75,
    ...raw,
  } as Record<string, unknown>;
  if (typeof o.baseUrl !== 'string' || !/^https?:\/\/[^\s/]+$/.test(o.baseUrl))
    bad('baseUrl', 'an http(s) URL without a path');
  if (typeof o.model !== 'string' || !MODEL_RE.test(o.model)) bad('model', 'a model name');
  if (!isStrings(o.providers)) bad('providers', 'an array of strings');
  if (typeof o.keyEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(o.keyEnv))
    bad('keyEnv', 'an environment variable name');
  if (o.policy !== undefined && (typeof o.policy !== 'string' || !o.policy)) bad('policy', 'a non-empty string');
  if (!Number.isInteger(o.contextTokens) || (o.contextTokens as number) < 8192)
    bad('contextTokens', 'an integer >= 8192');
  if (!Number.isInteger(o.autoCompactPct) || (o.autoCompactPct as number) < 1 || (o.autoCompactPct as number) > 100)
    bad('autoCompactPct', 'an integer 1-100');
  return o as unknown as LocalModelConfig;
}

function parseOpenShell(raw: unknown): OpenShellConfig {
  const bad = (k: string, what: string) => {
    throw new Error(`config.json: "openshell.${k}" must be ${what}`);
  };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error('config.json: "openshell" must be an object');
  const unknown = Object.keys(raw).filter((k) => !OPENSHELL_KEYS.includes(k));
  if (unknown.length) throw new Error(`config.json: unknown "openshell" key(s): ${unknown.join(', ')}`);
  const o = { command: 'openshell', argsPrefix: [], providers: [], createArgs: [], ...raw } as Record<string, unknown>;
  if (typeof o.command !== 'string' || !o.command) bad('command', 'a non-empty string');
  if (!isStrings(o.argsPrefix)) bad('argsPrefix', 'an array of strings');
  if (typeof o.image !== 'string' || !o.image) bad('image', 'a non-empty string');
  if (!isStrings(o.providers)) bad('providers', 'an array of strings');
  if (!isStrings(o.createArgs)) bad('createArgs', 'an array of strings');
  for (const k of ['policy', 'workspace', 'rulesDir'])
    if (o[k] !== undefined && (typeof o[k] !== 'string' || !o[k])) bad(k, 'a non-empty string');
  if (o.hubUrl !== undefined && (typeof o.hubUrl !== 'string' || !HTTPS_URL.test(o.hubUrl)))
    bad('hubUrl', 'an https URL');
  if (o.local !== undefined) o.local = parseLocal(o.local);
  return o as unknown as OpenShellConfig;
}

/** Merge user JSON over the defaults and validate it. Throws an Error with a message fit for the operator. */
export function parseConfig(raw: unknown): Config {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error('config.json must be a JSON object');
  const known = new Set([...Object.keys(defaultConfig()), ...OPTIONAL_KEYS]);
  const unknown = Object.keys(raw).filter((k) => !known.has(k));
  if (unknown.length) throw new Error(`config.json: unknown key(s): ${unknown.join(', ')}`);
  const c: Config = { ...defaultConfig(), ...(raw as Record<string, unknown>) };
  const bad = (k: string, what: string) => {
    throw new Error(`config.json: "${k}" must be ${what}`);
  };
  if (c.backend !== 'local' && c.backend !== 'openshell') bad('backend', '"local" or "openshell"');
  if (c.backend === 'openshell') c.openshell = parseOpenShell(c.openshell ?? {});
  else if (c.openshell !== undefined) throw new Error('config.json: "openshell" needs "backend": "openshell"');
  if (!Number.isInteger(c.port) || c.port < 0 || c.port > 65535) bad('port', 'an integer 0-65535');
  if (typeof c.bindAddress !== 'string' || !c.bindAddress) bad('bindAddress', 'a non-empty string');
  if (!isStrings(c.allowedRoots) || !c.allowedRoots.every((r) => path.isAbsolute(r)))
    bad('allowedRoots', 'an array of absolute paths');
  if (!isStrings(c.quarantine) || !c.quarantine.every((r) => path.isAbsolute(r)))
    bad('quarantine', 'an array of absolute paths');
  if (!Number.isInteger(c.cap) || c.cap < 1) bad('cap', 'an integer >= 1');
  // The idle timer is a setTimeout, which overflows above 2^31-1 ms.
  if (typeof c.idleMinutes !== 'number' || !(c.idleMinutes > 0) || c.idleMinutes * 60000 > 2147483647)
    bad('idleMinutes', 'a positive number of at most 35791 minutes');
  if (!Number.isInteger(c.foregroundLimitSec) || c.foregroundLimitSec < 0 || c.foregroundLimitSec > 2147483)
    bad('foregroundLimitSec', 'an integer 0-2147483 (0 disables the cap)');
  if (typeof c.claudeCommand !== 'string' || !c.claudeCommand) bad('claudeCommand', 'a non-empty string');
  if (!isStrings(c.claudeArgsPrefix)) bad('claudeArgsPrefix', 'an array of strings');
  if (!isStrings(c.claudeFlags)) bad('claudeFlags', 'an array of strings');
  if (typeof c.model !== 'string' || !MODEL_RE.test(c.model)) bad('model', 'a model name');
  if (typeof c.disableAutoCompact !== 'boolean') bad('disableAutoCompact', 'true or false');
  for (const k of ['tlsCert', 'tlsKey', 'sessionAccount'] as const) {
    if (c[k] !== undefined && (typeof c[k] !== 'string' || !c[k])) bad(k, 'a non-empty string');
  }
  if (!c.tlsCert !== !c.tlsKey) throw new Error('config.json: tlsCert and tlsKey must be set together');
  if (!LOOPBACK.has(c.bindAddress) && !(c.tlsCert && c.tlsKey)) {
    throw new Error(
      `config.json: bindAddress ${c.bindAddress} is not loopback; set tlsCert and tlsKey or bind to 127.0.0.1`,
    );
  }
  if (c.sessionAccount) {
    throw new Error(
      `config.json: sessionAccount "${c.sessionAccount}" is not implemented yet (sessions run as the runner's own account); remove it`,
    );
  }
  return c;
}

/** Load config.json from the config folder; the first start writes the defaults. */
export async function loadConfig(dir: string): Promise<Config> {
  await ensureOwnerDir(dir);
  const file = path.join(dir, 'config.json');
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(defaultConfig(), null, 2) + '\n');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`config.json is not valid JSON: ${(e as Error).message}`);
  }
  return parseConfig(raw);
}

/** Read the bearer token, creating it (32 CSPRNG bytes, base64url, owner-only) on the first start. Refuses broader access. */
export async function loadToken(dir: string): Promise<string> {
  await ensureOwnerDir(dir);
  const file = path.join(dir, 'token');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
    await restrictToOwner(file);
  }
  await assertOwnerOnly(file);
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error(`${file} does not hold a valid token; delete it to generate a new one`);
  return token;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Constant-time check of an `Authorization: Bearer` header against the token. */
export function checkBearer(header: string | undefined, token: string): boolean {
  const m = /^Bearer +(\S+)$/i.exec(header ?? '');
  return !!m?.[1] && timingSafeEqual(digest(m[1]), digest(token));
}
