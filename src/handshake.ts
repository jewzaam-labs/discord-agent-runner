// Mutual authentication of the runner/host pipe: the secret never travels, only HMACs over fresh nonces.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const nonce = () => randomBytes(16).toString('hex');
/** HMAC-SHA256(secret, nonce || role); role is 'runner' (runner proves itself) or 'host'. */
export const proof = (secret: string, n: string, role: 'runner' | 'host') =>
  createHmac('sha256', secret).update(n).update(role).digest('hex');
const digest = (s: string) => createHash('sha256').update(s).digest();
/** Constant-time comparison of two proofs of any length. */
export const sameProof = (a: unknown, b: string) => typeof a === 'string' && timingSafeEqual(digest(a), digest(b));
