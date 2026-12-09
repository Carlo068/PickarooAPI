// Límite de intentos de login (PIC-156) con los scripts reales de Redis. El stack de pruebas usa 3
// intentos fallidos por correo (LOGIN_RATE_LIMIT_EMAIL_MAX en stack.js) y 20 por IP: todas las pruebas
// llegan desde la misma IP, así que aquí solo se agota el límite por correo, con correos propios
// (nunca los del seed), y con pocos fallos en total para no acercarse al de IP.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fails, login, newUser, uid } from './client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(ROOT, 'services', 'mongoAPI', 'package.json'));
const { createClient } = require('redis');

const LOGIN = 'mutation($input: LoginInput!) { login(input: $input) { token } }';
const EMAIL_LIMIT = 3;
const WINDOW_SECONDS = 600;
const WRONG = 'NoEsLaClave1';

const attempt = (email, password) => ({ input: { email, password } });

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

test('an unknown email gets the same answers and the same RATE_LIMITED shape', async () => {
  const email = `it-nadie-${uid()}@pickaroo.test`;
  await exhaust(email);
  const ext = await fails('RATE_LIMITED', LOGIN, attempt(email, WRONG));
  assert.deepEqual(Object.keys(ext).sort(), ['code', 'retryAfterSeconds']);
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
  const redis = createClient({ url: process.env.IT_REDIS_URL });
  redis.on('error', () => {});
  await redis.connect();
  try {
    const key = `auth-login:email:${createHash('sha256').update(email).digest('hex')}`;
    assert.equal(await redis.get(key), '1');
    const ttl = await redis.ttl(key);
    assert.ok(ttl > 0 && ttl <= WINDOW_SECONDS, `TTL ${ttl}`);
    const plain = [];
    for await (const batch of redis.scanIterator({ MATCH: 'auth-login:*', COUNT: 500 })) {
      for (const k of [batch].flat()) if (k.includes('@') || k.includes('pickaroo.test')) plain.push(k);
    }
    assert.deepEqual(plain, []);
  } finally {
    await redis.quit();
  }
});
