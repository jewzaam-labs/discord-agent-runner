import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSessionId, isSessionKey, newSessionId } from '../src/ids.ts';

test('generated session ids are lowercase UUIDs and unique', () => {
  const a = newSessionId();
  assert.ok(isSessionId(a));
  assert.notEqual(a, newSessionId());
});

test('isSessionId rejects anything but a lowercase UUID', () => {
  assert.ok(!isSessionId('ABCDEF00-0000-0000-0000-000000000000'));
  assert.ok(!isSessionId('not-a-uuid'));
  assert.ok(!isSessionId(42));
});

test('isSessionKey accepts short opaque keys only', () => {
  assert.ok(isSessionKey('1580956736787845374'));
  assert.ok(isSessionKey('main'));
  assert.ok(!isSessionKey(''));
  assert.ok(!isSessionKey('a/b'));
  assert.ok(!isSessionKey('x'.repeat(65)));
});
