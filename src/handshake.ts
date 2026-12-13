// Mutual authentication of the runner/host pipe: the secret never travels, only HMACs over fresh nonces.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const nonce = () => randomBytes(16).toString('hex');
/**
 * HMAC-SHA256(secret, JSON [role, hostNonce, runnerNonce, endpoint]); role is 'runner' (runner proves itself) or 'host'.
 * Both proofs bind the whole transcript (JSON array = unambiguous encoding), so neither can be replayed on another
 * connection, role or endpoint.
 */
export const proof = (
  secret: string,
  role: 'runner' | 'host',
  hostNonce: string,
  runnerNonce: string,
  endpoint: string,
) =>
  createHmac('sha256', secret)
    .update(JSON.stringify([role, hostNonce, runnerNonce, endpoint]))
    .digest('hex');
const digest = (s: string) => createHash('sha256').update(s).digest();
/** Constant-time comparison of two proofs of any length. */
export const sameProof = (a: unknown, b: string) => typeof a === 'string' && timingSafeEqual(digest(a), digest(b));

/**
 * Admission decision for a new unauthenticated connection, given the connect time of the oldest pending one.
 * Full table: evict the oldest only if it has waited longer than `evictMs` (a real runner finishes the handshake in
 * milliseconds), otherwise refuse the newcomer, so neither strangers nor eviction can displace a real runner.
 */
export function preauthAdmit(
  pending: number,
  oldestSince: number | undefined,
  now: number,
  max: number,
  evictMs: number,
): 'admit' | 'evict' | 'refuse' {
  if (pending < max || oldestSince === undefined) return 'admit';
  return now - oldestSince < evictMs ? 'refuse' : 'evict';
}
