import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preauthAdmit, proof } from '../src/handshake.ts';

test('pre-auth admission: admit below the limit, refuse when the oldest is fresh, evict when it is stale', () => {
  assert.equal(preauthAdmit(0, undefined, 1000, 4, 1000), 'admit');
  assert.equal(preauthAdmit(3, 0, 1000, 4, 1000), 'admit');
  assert.equal(preauthAdmit(4, 500, 1000, 4, 1000), 'refuse'); // oldest waited 500 ms: a runner may be mid-handshake
  assert.equal(preauthAdmit(4, 0, 999, 4, 1000), 'refuse');
  assert.equal(preauthAdmit(4, 0, 1000, 4, 1000), 'evict'); // waited a full second: no real runner takes that long
  assert.equal(preauthAdmit(9, undefined, 1000, 4, 1000), 'admit');
});

test('proofs bind role, both nonces and the endpoint, unambiguously', () => {
  const base = proof('s', 'runner', 'h', 'r', 'ep');
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.notEqual(base, proof('s', 'host', 'h', 'r', 'ep'));
  assert.notEqual(base, proof('s', 'runner', 'x', 'r', 'ep'));
  assert.notEqual(base, proof('s', 'runner', 'h', 'x', 'ep'));
  assert.notEqual(base, proof('s', 'runner', 'h', 'r', 'other'));
  assert.notEqual(proof('s', 'runner', 'ab', 'c', 'ep'), proof('s', 'runner', 'a', 'bc', 'ep')); // no boundary ambiguity
});
