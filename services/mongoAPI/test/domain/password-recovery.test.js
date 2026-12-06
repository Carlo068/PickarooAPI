import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PASSWORD_RECOVERY_TTL_MS,
  createPasswordRecoveryToken,
  consumePasswordRecoveryLimit,
  hashPasswordRecoveryToken,
  isValidResetPassword,
  isWellFormedPasswordRecoveryToken,
  normalizeRecoveryEmail,
  passwordRecoveryLimitKey,
} from '../../src/domain/password-recovery.js';

test('recovery tokens are unpredictable URL-safe values and are stored by SHA-256 digest', () => {
  const token = createPasswordRecoveryToken();
  assert.equal(token.length, 43);
  assert.ok(isWellFormedPasswordRecoveryToken(token));
  assert.notEqual(hashPasswordRecoveryToken(token), token);
  assert.equal(hashPasswordRecoveryToken(token), hashPasswordRecoveryToken(token));
  assert.equal(PASSWORD_RECOVERY_TTL_MS, 30 * 60_000);
});

test('recovery email normalization and limit keys never retain raw email or IP', () => {
  const email = normalizeRecoveryEmail('  Justin@Example.COM ');
  const key = passwordRecoveryLimitKey('email', email);
  assert.equal(email, 'justin@example.com');
  assert.ok(key.startsWith('auth-password-recovery:email:'));
  assert.ok(!key.includes(email));
  assert.ok(!passwordRecoveryLimitKey('ip', '203.0.113.42').includes('203.0.113.42'));
});

test('new password follows the existing 10–1024 character policy', () => {
  assert.equal(isValidResetPassword('short'), false);
  assert.equal(isValidResetPassword('long-enough'), true);
  assert.equal(isValidResetPassword('x'.repeat(1024)), true);
  assert.equal(isValidResetPassword('x'.repeat(1025)), false);
  assert.equal(isValidResetPassword(null), false);
});

test('fixed-window rate limiting increments atomically and expires its key only on first use', async () => {
  const calls = [];
  const redis = { eval: async (...args) => { calls.push(args); return calls.length; } };
  assert.equal(await consumePasswordRecoveryLimit(redis, 'hashed-key', 2), true);
  assert.equal(await consumePasswordRecoveryLimit(redis, 'hashed-key', 2), true);
  assert.equal(await consumePasswordRecoveryLimit(redis, 'hashed-key', 2), false);
  assert.equal(calls.length, 3);
  assert.match(calls[0][0], /INCR/);
  assert.deepEqual(calls[0][1], { keys: ['hashed-key'], arguments: ['3600'] });
});
