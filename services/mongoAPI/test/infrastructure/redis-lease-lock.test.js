import assert from 'node:assert/strict';
import test from 'node:test';
import { withRedisLeaseLock } from '../../src/infrastructure/redis-lease-lock.js';

function redisFixture() {
  const leases = new Map();
  return {
    isReady: true,
    async eval(script, { keys, arguments: args }) {
      const key = keys[0];
      if (script.includes("'NX'")) {
        if (leases.has(key)) return 0;
        leases.set(key, args[0]);
        return 1;
      }
      if (leases.get(key) === args[0]) leases.delete(key);
      return 1;
    },
    leases,
  };
}

test('serializes session creation and account deactivation for the same user', async () => {
  const redis = redisFixture();
  let running = 0;
  let maximum = 0;
  const task = label => withRedisLeaseLock(redis, 'lock:user-auth:u1', async () => {
    running += 1;
    maximum = Math.max(maximum, running);
    await new Promise(resolve => setTimeout(resolve, 5));
    running -= 1;
    return label;
  });
  const outcomes = await Promise.allSettled([task('login'), task('deactivate')]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(maximum, 1);
  assert.equal(redis.leases.size, 0);
});

test('different accounts do not block each other', async () => {
  const redis = redisFixture();
  let running = 0;
  let maximum = 0;
  const task = key => withRedisLeaseLock(redis, key, async () => {
    running += 1;
    maximum = Math.max(maximum, running);
    await new Promise(resolve => setTimeout(resolve, 5));
    running -= 1;
  });
  await Promise.all([task('lock:user-auth:u1'), task('lock:user-auth:u2')]);
  assert.equal(maximum, 2);
  assert.equal(redis.leases.size, 0);
});
