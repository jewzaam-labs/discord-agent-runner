import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preauthAdmit } from '../src/handshake.ts';

test('pre-auth admission: admit below the limit, refuse when the oldest is fresh, evict when it is stale', () => {
  assert.equal(preauthAdmit(0, undefined, 1000, 4, 1000), 'admit');
  assert.equal(preauthAdmit(3, 0, 1000, 4, 1000), 'admit');
  assert.equal(preauthAdmit(4, 500, 1000, 4, 1000), 'refuse'); // oldest waited 500 ms: a runner may be mid-handshake
  assert.equal(preauthAdmit(4, 0, 999, 4, 1000), 'refuse');
  assert.equal(preauthAdmit(4, 0, 1000, 4, 1000), 'evict'); // waited a full second: no real runner takes that long
  assert.equal(preauthAdmit(9, undefined, 1000, 4, 1000), 'admit');
});
