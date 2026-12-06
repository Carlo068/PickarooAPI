import assert from 'node:assert/strict';
import test from 'node:test';
import { activeSessionForUser } from '../../src/infrastructure/session-access.js';

const session = { userId: 'u1', role: 'CUSTOMER', permissions: [] };

function redisFixture(rawSession, inactive, resetPending = null) {
  return {
    isReady: true,
    async mGet(keys) {
      assert.deepEqual(keys, ['session:jti-1', 'user:u1:inactive', 'auth-password-reset-pending:u1']);
      return [rawSession, inactive, resetPending];
    },
  };
}

test('an inactive marker denies a JWT even while its Redis session entry exists', async () => {
  assert.equal(await activeSessionForUser(redisFixture(JSON.stringify(session), '1'), 'jti-1', 'u1'), null);
});

test('a password reset in progress denies existing sessions until the credential update completes', async () => {
  assert.equal(await activeSessionForUser(redisFixture(JSON.stringify(session), null, 'nonce'), 'jti-1', 'u1'), null);
});

test('active accounts receive only their own valid Redis session', async () => {
  assert.deepEqual(await activeSessionForUser(redisFixture(JSON.stringify(session), null), 'jti-1', 'u1'), session);
  assert.equal(await activeSessionForUser(redisFixture(JSON.stringify({ ...session, userId: 'u2' }), null), 'jti-1', 'u1'), null);
  assert.equal(await activeSessionForUser(redisFixture('invalid-json', null), 'jti-1', 'u1'), null);
  assert.equal(await activeSessionForUser({ isReady: false }, 'jti-1', 'u1'), null);
});
