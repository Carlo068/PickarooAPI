// Límite de intentos de login (PIC-156) con los scripts reales de Redis. El stack de pruebas usa 3
// intentos fallidos por correo (LOGIN_RATE_LIMIT_EMAIL_MAX en stack.js) y 1000 por IP: todas las
// pruebas llegan desde la misma IP, así que por la API solo se agota el límite por correo, con correos
// propios (nunca los del seed). El alcance por IP, el TTL, la concurrencia y la devolución se prueban
// llamando a los scripts directamente contra el Redis de pruebas, con llaves propias.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fails, gql, login, newUser, uid } from './client.js';
import { consumeLoginAttempt, refundLoginAttempt, loginRateLimitKey } from '../../services/mongoAPI/src/domain/login-rate-limit.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(ROOT, 'services', 'mongoAPI', 'package.json'));
const { createClient } = require('redis');

const LOGIN = 'mutation($input: LoginInput!) { login(input: $input) { token } }';
const EMAIL_LIMIT = 3;
const WINDOW_SECONDS = 600;
const WRONG = 'NoEsLaClave1';

const attempt = (email, password) => ({ input: { email, password } });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function withRedis(fn) {
  const redis = createClient({ url: process.env.IT_REDIS_URL });
  redis.on('error', () => {});
  await redis.connect();
  try { return await fn(redis); } finally { await redis.quit(); }
}

async function exhaust(email) {
  for (let i = 0; i < EMAIL_LIMIT; i += 1) await fails('INVALID_CREDENTIALS', LOGIN, attempt(email, WRONG));
}

test(`a registered email is limited after ${EMAIL_LIMIT} failed logins, even with the right password`, async () => {
  const user = await newUser('CUSTOMER');
  await exhaust(user.email);
  const ext = await fails('RATE_LIMITED', LOGIN, attempt(user.email, user.password));
  assert.ok(Number.isInteger(ext.retryAfterSeconds), JSON.stringify(ext));
  assert.ok(ext.retryAfterSeconds >= 1 && ext.retryAfterSeconds <= WINDOW_SECONDS);
});

// Lo que el cliente puede distinguir de un RATE_LIMITED: el mensaje, las llaves de extensions (el
// Gateway agrega serviceName y, fuera de producción, stacktrace a todo error) y los valores del contrato.
async function rateLimitedAnswer(email, password) {
  const res = await gql(LOGIN, attempt(email, password));
  const [error] = res.errors ?? [];
  assert.equal(error?.extensions?.code, 'RATE_LIMITED', JSON.stringify(res));
  const ext = error.extensions;
  return {
    message: error.message,
    keys: Object.keys(ext).sort(),
    code: ext.code,
    retryAfterSeconds: Number.isInteger(ext.retryAfterSeconds) && ext.retryAfterSeconds >= 1 && ext.retryAfterSeconds <= WINDOW_SECONDS,
    field: ext.field ?? null,
    serviceName: ext.serviceName ?? null,
  };
}

test('an unknown email gets the same answers and the same RATE_LIMITED response as a registered one', async () => {
  const user = await newUser('CUSTOMER');
  const unknown = `it-nadie-${uid()}@pickaroo.test`;
  await exhaust(user.email);
  await exhaust(unknown);
  const registered = await rateLimitedAnswer(user.email, WRONG);
  assert.deepEqual(await rateLimitedAnswer(unknown, WRONG), registered);
  assert.equal(registered.retryAfterSeconds, true);
});

test('a successful login does not count against the limit', async () => {
  const user = await newUser('CUSTOMER');
  for (let i = 0; i < EMAIL_LIMIT - 1; i += 1) await fails('INVALID_CREDENTIALS', LOGIN, attempt(user.email, WRONG));
  for (let i = 0; i < 3; i += 1) assert.ok((await login(user.email, user.password)).token);
  // Los logins correctos devolvieron su intento: queda exactamente uno antes del bloqueo.
  await fails('INVALID_CREDENTIALS', LOGIN, attempt(user.email, WRONG));
  await fails('RATE_LIMITED', LOGIN, attempt(user.email, user.password));
});

test('the Redis counters carry only hashes and expire with the window', async () => {
  const email = `it-hash-${uid()}@pickaroo.test`;
  await fails('INVALID_CREDENTIALS', LOGIN, attempt(email, WRONG));
  await withRedis(async redis => {
    const key = `auth-login:email:${createHash('sha256').update(email).digest('hex')}`;
    assert.equal(await redis.get(key), '1');
    const ttl = await redis.ttl(key);
    assert.ok(ttl > 0 && ttl <= WINDOW_SECONDS, `TTL ${ttl}`);
    const plain = [];
    for await (const batch of redis.scanIterator({ MATCH: 'auth-login:*', COUNT: 500 })) {
      for (const k of [batch].flat()) if (k.includes('@')) plain.push(k);
    }
    assert.deepEqual(plain, []);
  });
});

// ---------- Los scripts Lua contra Redis, sin pasar por la API ----------
const target = () => ({ ip: `198.51.100.${Math.floor(Math.random() * 250) + 1}-${uid()}`, email: `it-lua-${uid()}@pickaroo.test` });

test('script: retryAfterSeconds is the PTTL of the exhausted counter', async () => {
  await withRedis(async redis => {
    const who = target();
    const limits = { ipLimit: 100, emailLimit: 1, windowSeconds: 600 };
    assert.equal((await consumeLoginAttempt(redis, who, limits)).allowed, true);
    const blocked = await consumeLoginAttempt(redis, who, limits);
    const pttl = await redis.pTTL(loginRateLimitKey('email', who.email));
    assert.deepEqual(blocked.scope, ['email']);
    assert.ok(blocked.retryAfterSeconds >= 599 && blocked.retryAfterSeconds <= 600, String(blocked.retryAfterSeconds));
    assert.ok(Math.abs(blocked.retryAfterSeconds - Math.ceil(pttl / 1000)) <= 1);
    assert.equal(await redis.get(loginRateLimitKey('email', who.email)), '1', 'a blocked attempt reserves nothing');
  });
});

test('script: the IP scope blocks other e-mails from the same IP', async () => {
  await withRedis(async redis => {
    const { ip } = target();
    const limits = { ipLimit: 2, emailLimit: 100, windowSeconds: 600 };
    for (let i = 0; i < 2; i += 1) assert.equal((await consumeLoginAttempt(redis, { ip, email: `it-lua-${uid()}@pickaroo.test` }, limits)).allowed, true);
    const blocked = await consumeLoginAttempt(redis, { ip, email: `it-lua-${uid()}@pickaroo.test` }, limits);
    assert.deepEqual(blocked.scope, ['ip']);
  });
});

test('script: two parallel attempts at limit - 1 reserve exactly one', async () => {
  await withRedis(async redis => {
    const who = target();
    const limits = { ipLimit: 100, emailLimit: 2, windowSeconds: 600 };
    await consumeLoginAttempt(redis, who, limits);
    const results = await Promise.all([consumeLoginAttempt(redis, who, limits), consumeLoginAttempt(redis, who, limits)]);
    assert.equal(results.filter(r => r.allowed).length, 1);
    assert.equal(await redis.get(loginRateLimitKey('email', who.email)), '2');
  });
});

test('script: a refund after the window expired neither goes below 0 nor creates a key', async () => {
  await withRedis(async redis => {
    const who = target();
    const reserved = await consumeLoginAttempt(redis, who, { ipLimit: 100, emailLimit: 100, windowSeconds: 1 });
    await sleep(1_300);
    await refundLoginAttempt(redis, reserved.keys);
    assert.equal(await redis.exists(reserved.keys), 0);
    // Una devolución dentro de la ventana baja a 0 y conserva el TTL; el siguiente fallo vuelve a 1.
    const again = await consumeLoginAttempt(redis, who, { ipLimit: 100, emailLimit: 100, windowSeconds: 600 });
    await refundLoginAttempt(redis, again.keys);
    await refundLoginAttempt(redis, again.keys);
    assert.equal(await redis.get(again.keys[1]), '0');
    assert.ok((await redis.ttl(again.keys[1])) > 0);
  });
});
