// Identifiers. Every Claude Code session is started with an id we generate (--session-id <uuid>) and resumed with that id
// (--resume <uuid>), never with --continue. Session keys are opaque to the runner (the hub uses its thread id).
import { randomUUID } from 'node:crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^[A-Za-z0-9_-]{1,64}$/;

/** A name safe to join into a path and to pass as a CLI value (no separators, no leading '-'): for ids read back from persisted state. */
export const isSafeName = (s: unknown): s is string =>
  typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(s);

export const newSessionId = (): string => randomUUID();

export const isSessionId = (s: unknown): s is string => typeof s === 'string' && UUID.test(s);

export const isSessionKey = (s: unknown): s is string => typeof s === 'string' && KEY.test(s);
