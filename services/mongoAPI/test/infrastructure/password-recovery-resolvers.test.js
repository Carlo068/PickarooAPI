import test from 'node:test';
import assert from 'node:assert/strict';
import { createPasswordRecoveryResolvers } from '../../src/infrastructure/password-recovery-resolvers.js';
import { hashPasswordRecoveryToken } from '../../src/domain/password-recovery.js';
import { passwordResetPendingKey } from '../../src/infrastructure/session-access.js';
import { loginRateLimitKey } from '../../src/domain/login-rate-limit.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const tokenFromMail = mail => decodeURIComponent(new URL(mail.recoveryUrl).hash.slice('#token='.length));

function fixture(initialUser = null, { failEmail = false, failRevoke = false } = {}) {
  const settings = { failEmail, failRevoke };
  const user = initialUser ? { ...initialUser } : null;
  const sent = [];
  const events = [];
  const counters = new Map();
  const keys = new Map();
  const lockTails = new Map();
  let revokeCount = 0;
  let lookupCount = 0;
  const matches = (doc, query) => {
    if (!doc) return false;
    for (const [key, expected] of Object.entries(query)) {
      if (key === 'passwordResetExpiresAt' && expected?.$gt) {
        if (!(doc.passwordResetExpiresAt && doc.passwordResetExpiresAt > expected.$gt)) return false;
      } else if (doc[key] !== expected) return false;
    }
    return true;
  };
  const User = {
    findOne(query) {
      lookupCount++;
      return { select: async () => matches(user, query) ? user : null };
    },
    async updateOne(query, update) {
      if (!matches(user, query)) return { matchedCount: 0, modifiedCount: 0 };
      for (const [key, value] of Object.entries(update.$set ?? {})) user[key] = value;
      for (const key of Object.keys(update.$unset ?? {})) delete user[key];
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async findById(id) { return user && String(user._id) === String(id) ? user : null; },
  };
  const redisClient = {
    isReady: true,
    async eval(script, { keys: evalKeys, arguments: args }) {
      if (script.includes('INCR')) {
        const count = (counters.get(evalKeys[0]) ?? 0) + 1;
        counters.set(evalKeys[0], count);
        return count;
      }
      if (script.includes("redis.call('GET'")) {
        if (keys.get(evalKeys[0]) === args[0]) { keys.delete(evalKeys[0]); return 1; }
        return 0;
      }
      throw new Error('Unexpected Redis script');
    },
    async set(key, value, options) {
      if (options?.NX && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    async get(key) { return keys.get(key) ?? null; },
    async del(key) { return keys.delete(key) ? 1 : 0; },
  };
  const resolvers = createPasswordRecoveryResolvers({
    User,
    redisClient,
    sendEmail: async mail => { if (settings.failEmail) throw new Error('provider unavailable'); sent.push(mail); },
    buildEmail: token => ({ recoveryUrl: `https://pickaroo.space/reset-password#token=${encodeURIComponent(token)}`, text: 'reset', html: '<p>reset</p>' }),
    hashPassword: password => `test-hash:${password}`,
    revokeUserSessions: async (_client, userId) => {
      assert.ok(keys.has(passwordResetPendingKey(userId)), 'reset gate must be active during session revocation');
      revokeCount++;
      if (settings.failRevoke) throw new Error('Redis unavailable');
      return { sessions: 1, families: 1 };
    },
    withUserLifecycleLock: async (_client, userId, work) => {
      const key = String(userId);
      const previous = lockTails.get(key) ?? Promise.resolve();
      let release;
      const current = new Promise(resolve => { release = resolve; });
      lockTails.set(key, current);
      await previous;
      try { return await work(); }
      finally { release(); if (lockTails.get(key) === current) lockTails.delete(key); }
    },
    cacheUser: async () => {},
    emitEvent: event => events.push(event),
    securityCategory: 'SECURITY',
  });
  return {
    resolvers, sent, events, keys, user, settings, redisClient,
    get revokeCount() { return revokeCount; },
    get lookupCount() { return lookupCount; },
  };
}

const context = { ip: '198.51.100.24' };
const account = () => ({ _id: 'u-1', email: 'customer@example.com', role: 'CUSTOMER', isActive: true, passwordHash: 'old-hash' });

test('known and unknown addresses return identical neutral confirmations; delivery runs outside the response', async () => {
  const known = fixture(account());
  const unknown = fixture(null);
  const knownResult = await known.resolvers.requestPasswordRecovery(null, { email: ' CUSTOMER@example.com ' }, context);
  const unknownResult = await unknown.resolvers.requestPasswordRecovery(null, { email: 'nobody@example.com' }, context);
  assert.deepEqual(knownResult, { accepted: true });
  assert.deepEqual(knownResult, unknownResult);
  assert.equal(known.sent.length, 0);
  assert.equal(known.lookupCount, 0);
  await Promise.all([tick(), tick()]);
  assert.equal(known.sent.length, 1);
  assert.equal(unknown.sent.length, 0);
  assert.equal(known.events[0].type, unknown.events[0].type);
  assert.equal(Object.hasOwn(known.events[0], 'metadata'), false);
});

test('delivery failure does not change the generic request result', async () => {
  const app = fixture(account(), { failEmail: true });
  assert.deepEqual(await app.resolvers.requestPasswordRecovery(null, { email: 'customer@example.com' }, context), { accepted: true });
  await Promise.all([tick(), tick()]);
  assert.equal(app.sent.length, 0);
});

test('request throttling returns the same confirmation and avoids further account lookups', async () => {
  const app = fixture(account());
  const results = await Promise.all(Array.from({ length: 4 }, () =>
    app.resolvers.requestPasswordRecovery(null, { email: 'customer@example.com' }, context)));
  assert.deepEqual(results, Array.from({ length: 4 }, () => ({ accepted: true })));
  await Promise.all([tick(), tick()]);
  assert.equal(app.lookupCount, 3);
  assert.equal(app.sent.length, 3);
});

test('reset IP and token throttles fail closed with the same false result', async () => {
  const app = fixture(account());
  for (let attempt = 0; attempt < 11; attempt++) {
    const token = `invalid-${attempt}`;
    assert.equal(await app.resolvers.resetPassword(null, { token, newPassword: 'new-secure-password' }, context), false);
  }
  const sameToken = 'same-invalid-token';
  const results = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    results.push(await app.resolvers.resetPassword(null, { token: sameToken, newPassword: 'new-secure-password' }, { ip: `198.51.100.${attempt + 1}` }));
  }
  assert.deepEqual(results, Array(6).fill(false));
  assert.equal(app.user.passwordHash, 'old-hash');
  assert.equal(app.revokeCount, 0);
});

test('Redis outage fails closed before any account lookup for both request and redemption', async () => {
  const app = fixture(account());
  app.redisClient.isReady = false;
  await assert.rejects(
    app.resolvers.requestPasswordRecovery(null, { email: 'customer@example.com' }, context),
    error => error.extensions?.code === 'SERVICE_UNAVAILABLE',
  );
  await assert.rejects(
    app.resolvers.resetPassword(null, { token: 'A'.repeat(43), newPassword: 'new-secure-password' }, context),
    error => error.extensions?.code === 'SERVICE_UNAVAILABLE',
  );
  assert.equal(app.lookupCount, 0);
});

test('the newest request invalidates the previous recovery token', async () => {
  const app = fixture(account());
  await app.resolvers.requestPasswordRecovery(null, { email: 'customer@example.com' }, context);
  await Promise.all([tick(), tick()]);
  const oldToken = tokenFromMail(app.sent[0]);
  await app.resolvers.requestPasswordRecovery(null, { email: 'customer@example.com' }, context);
  await Promise.all([tick(), tick()]);
  const newestToken = tokenFromMail(app.sent[1]);
  assert.equal(await app.resolvers.resetPassword(null, { token: oldToken, newPassword: 'new-secure-password' }, context), false);
  assert.equal(await app.resolvers.resetPassword(null, { token: newestToken, newPassword: 'new-secure-password' }, context), true);
});

test('a valid reset changes the shared account once and revokes sessions behind the gate', async () => {
  const app = fixture(account());
  await app.resolvers.requestPasswordRecovery(null, { email: 'customer@example.com' }, context);
  await Promise.all([tick(), tick()]);
  const token = tokenFromMail(app.sent[0]);
  assert.ok(token);
  assert.equal(await app.resolvers.resetPassword(null, { token, newPassword: 'new-secure-password' }, context), true);
  assert.equal(app.user.passwordHash, 'test-hash:new-secure-password');
  assert.equal(app.user.passwordResetTokenHash, undefined);
  assert.equal(app.revokeCount, 1);
  assert.equal(app.keys.has(passwordResetPendingKey('u-1')), false);
  assert.equal(await app.resolvers.resetPassword(null, { token, newPassword: 'another-secure-password' }, context), false);
  assert.equal(app.revokeCount, 1);
});

test('two concurrent redemptions of the same token can change the password at most once', async () => {
  const app = fixture(account());
  await app.resolvers.requestPasswordRecovery(null, { email: 'customer@example.com' }, context);
  await Promise.all([tick(), tick()]);
  const token = tokenFromMail(app.sent[0]);
  const results = await Promise.all([
    app.resolvers.resetPassword(null, { token, newPassword: 'new-secure-password' }, context),
    app.resolvers.resetPassword(null, { token, newPassword: 'another-secure-password' }, context),
  ]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(app.revokeCount, 1);
  assert.ok(['test-hash:new-secure-password', 'test-hash:another-secure-password'].includes(app.user.passwordHash));
});

test('a session-revocation failure leaves the token retryable and keeps old sessions blocked until retry', async () => {
  const app = fixture(account(), { failRevoke: true });
  await app.resolvers.requestPasswordRecovery(null, { email: 'customer@example.com' }, context);
  await Promise.all([tick(), tick()]);
  const token = tokenFromMail(app.sent[0]);
  const previousTokenHash = app.user.passwordResetTokenHash;
  await assert.rejects(app.resolvers.resetPassword(null, { token, newPassword: 'new-secure-password' }, context));
  assert.equal(app.user.passwordResetTokenHash, previousTokenHash);
  assert.equal(app.user.passwordHash, 'old-hash');
  assert.equal(app.keys.has(passwordResetPendingKey('u-1')), true);
  assert.equal(app.events.at(-1).type, 'PASSWORD_RECOVERY_FAILED');
  assert.equal(JSON.stringify(app.events.at(-1)).includes(token), false);
  app.settings.failRevoke = false;
  assert.equal(await app.resolvers.resetPassword(null, { token, newPassword: 'new-secure-password' }, context), true);
  assert.equal(app.keys.has(passwordResetPendingKey('u-1')), false);
});

test('expired and malformed reset tokens safely return false without changing the account', async () => {
  const app = fixture(account());
  assert.equal(await app.resolvers.resetPassword(null, { token: 'malformed', newPassword: 'new-secure-password' }, context), false);
  const expiredToken = 'A'.repeat(43);
  app.user.passwordResetTokenHash = hashPasswordRecoveryToken(expiredToken);
  app.user.passwordResetExpiresAt = new Date(Date.now() - 1_000);
  assert.equal(await app.resolvers.resetPassword(null, { token: expiredToken, newPassword: 'new-secure-password' }, context), false);
  assert.equal(app.user.passwordHash, 'old-hash');
  assert.equal(app.revokeCount, 0);
});

test('a completed reset clears the login rate-limit counter of the account e-mail; a failed one does not', async () => {
  const app = fixture(account());
  const limitKey = loginRateLimitKey('email', 'customer@example.com');
  app.keys.set(limitKey, '8');
  await app.resolvers.requestPasswordRecovery(null, { email: 'customer@example.com' }, context);
  await Promise.all([tick(), tick()]);
  const token = tokenFromMail(app.sent[0]);
  assert.equal(await app.resolvers.resetPassword(null, { token: 'B'.repeat(43), newPassword: 'new-secure-password' }, context), false);
  assert.equal(app.keys.get(limitKey), '8');
  assert.equal(await app.resolvers.resetPassword(null, { token, newPassword: 'new-secure-password' }, context), true);
  assert.equal(app.keys.has(limitKey), false);
});

test('a reset still succeeds when clearing the login rate-limit counter fails', async () => {
  const app = fixture(account());
  app.redisClient.del = async () => { throw new Error('ECONNRESET'); };
  await app.resolvers.requestPasswordRecovery(null, { email: 'customer@example.com' }, context);
  await Promise.all([tick(), tick()]);
  assert.equal(await app.resolvers.resetPassword(null, { token: tokenFromMail(app.sent[0]), newPassword: 'new-secure-password' }, context), true);
});
