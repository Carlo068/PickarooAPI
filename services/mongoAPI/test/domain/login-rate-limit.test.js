// login (src/auth.js) con el límite de intentos de domain/login-rate-limit.js (PIC-156): por IP y por
// correo, mismo comportamiento para un correo inexistente, retryAfterSeconds, un login correcto no
// cuenta, un error del servidor antes de decidir devuelve el intento y Redis con error falla cerrado.
// Redis y MongoDB se simulan: FakeRedis sigue en JS los mismos pasos que los scripts Lua; los scripts
// reales corren contra Redis en test/integration/login-rate-limit.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthResolvers } from '../../src/auth.js';
import { User } from '../../src/infrastructure/models/index.js';
import { hashPassword } from '../../src/infrastructure/passwords.js';
import {
  CONSUME_LOGIN_ATTEMPT, REFUND_LOGIN_ATTEMPT, DEFAULT_LOGIN_RATE_LIMIT,
  clearLoginEmailLimit, consumeLoginAttempt, loginRateLimitConfig, loginRateLimitKey, normalizeLoginIp,
} from '../../src/domain/login-rate-limit.js';
import { inactiveUserKey, passwordResetPendingKey } from '../../src/infrastructure/session-access.js';

const PASSWORD = 'UnaClaveLarga123';
const LIMITS = { ipLimit: 5, emailLimit: 3, windowSeconds: 600 };

class FakeRedis {
  isReady = true;
  values = new Map(); // llave → { value, expiresAt }
  failEval = false;
  lockFree = true; // false: el lock del usuario nunca se obtiene (lo tiene otra operación)
  failExec = false; // la transacción que abre la sesión falla
  getHook = null; // (llave) => valor o excepción, antes de leer el mapa

  read(key) {
    const entry = this.values.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) this.values.delete(key);
    return this.values.get(key) ?? null;
  }
  count(key) { return Number(this.read(key)?.value ?? 0); }
  pttl(key) { const e = this.read(key); return !e ? -2 : e.expiresAt === null ? -1 : e.expiresAt - Date.now(); }

  async eval(script, { keys, arguments: args }) {
    if (this.failEval) throw new Error('ECONNRESET');
    if (script === CONSUME_LOGIN_ATTEMPT) {
      let wait = 0;
      let blocked = 0;
      keys.forEach((key, i) => {
        if (this.count(key) >= Number(args[i])) {
          let ttl = this.pttl(key);
          if (ttl < 0) { // contador al límite sin TTL: se repara con la ventana completa
            this.read(key).expiresAt = Date.now() + Number(args[2]) * 1000;
            ttl = Number(args[2]) * 1000;
          }
          wait = Math.max(wait, ttl);
          blocked += i + 1;
        }
      });
      if (blocked > 0) return [wait, blocked];
      for (const key of keys) { // INCR; EXPIRE solo si el resultado es 1 (también tras una devolución a 0)
        const entry = this.read(key) ?? { value: '0', expiresAt: null };
        entry.value = String(Number(entry.value) + 1);
        this.values.set(key, entry);
        if (entry.value === '1') entry.expiresAt = Date.now() + Number(args[2]) * 1000;
      }
      return [0, 0];
    }
    if (script === REFUND_LOGIN_ATTEMPT) {
      for (const key of keys) {
        const entry = this.read(key);
        if (entry && Number(entry.value) > 0) entry.value = String(Number(entry.value) - 1);
      }
      return 1;
    }
    if (script.includes("'NX'")) return this.lockFree ? 1 : 0; // adquirir el lock del usuario
    return 1; // liberar el lock
  }

  async get(key) {
    if (this.getHook) {
      const hooked = this.getHook(key);
      if (hooked !== undefined) return hooked;
    }
    return this.read(key)?.value ?? null;
  }

  async del(key) { return this.values.delete(key) ? 1 : 0; }

  // La transacción del login (sesión y refresh token): se acepta y no se guarda.
  multi() {
    const exec = async () => { if (this.failExec) throw new Error('EXECABORT'); return []; };
    const chain = new Proxy({}, { get: (_, name) => (name === 'exec' ? exec : () => chain) });
    return chain;
  }
}

const account = (email, overrides = {}) => ({ _id: `id-${email}`, email, role: 'CUSTOMER', isActive: true, emailVerified: true, passwordHash: hashPassword(PASSWORD), ...overrides });

// Corre `work` con User.findOne/findById sobre `accounts` y cuenta las búsquedas.
async function withAccounts(accounts, work) {
  const byEmail = new Map(accounts.map(a => [a.email, a]));
  const byId = new Map(accounts.map(a => [a._id, a]));
  const lookups = { count: 0 };
  const { findOne, findById } = User;
  User.findOne = query => { lookups.count += 1; return { select: async () => byEmail.get(query.email) ?? null }; };
  User.findById = id => ({ select: async () => byId.get(id) ?? null });
  try {
    return await work(lookups);
  } finally {
    Object.assign(User, { findOne, findById });
  }
}

function setup(limits = LIMITS) {
  const redis = new FakeRedis();
  const events = [];
  const resolvers = createAuthResolvers(redis, event => events.push(event), { loginRateLimit: limits });
  const login = (email, password, ip = '203.0.113.7') => resolvers.Mutation.login(null, { input: { email, password } }, { ip, userAgent: 'test' });
  return { redis, events, login };
}

const code = c => err => err.extensions?.code === c;
const caught = async promise => { try { await promise; } catch (err) { return err; } assert.fail('se esperaba un error'); };

test('por correo: tras emailLimit intentos fallidos, hasta la contraseña correcta recibe RATE_LIMITED con retryAfterSeconds', async () => {
  const { events, login } = setup();
  await withAccounts([account('ana@demo.mx')], async lookups => {
    for (let i = 0; i < LIMITS.emailLimit; i += 1) await assert.rejects(login('ana@demo.mx', 'OtraClave12345'), code('INVALID_CREDENTIALS'));
    const before = lookups.count;
    const err = await caught(login('Ana@Demo.mx ', PASSWORD)); // mismo correo normalizado
    assert.equal(err.extensions.code, 'RATE_LIMITED');
    assert.ok(err.extensions.retryAfterSeconds >= 1 && err.extensions.retryAfterSeconds <= LIMITS.windowSeconds);
    assert.equal(lookups.count, before, 'el rechazo llega antes de buscar la cuenta y de verificar la contraseña');
  });
  const limited = events.filter(e => e.type === 'LOGIN_RATE_LIMITED');
  assert.equal(limited.length, 1);
  assert.deepEqual(limited[0].metadata, { scope: ['email'] });
  assert.equal(limited[0].success, false);
  assert.ok(!JSON.stringify(limited[0]).toLowerCase().includes('ana@demo.mx'), 'el evento no lleva el correo');
});

test('por IP: tras ipLimit intentos fallidos con correos distintos, esa IP queda bloqueada y otra IP no', async () => {
  const { events, login } = setup();
  await withAccounts([account('ana@demo.mx')], async () => {
    for (let i = 0; i < LIMITS.ipLimit; i += 1) await assert.rejects(login(`nadie${i}@demo.mx`, 'OtraClave12345'), code('INVALID_CREDENTIALS'));
    await assert.rejects(login('ana@demo.mx', PASSWORD), code('RATE_LIMITED'));
    const payload = await login('ana@demo.mx', PASSWORD, '198.51.100.9');
    assert.ok(payload.token, 'desde otra IP el login correcto funciona');
  });
  assert.deepEqual(events.find(e => e.type === 'LOGIN_RATE_LIMITED').metadata, { scope: ['ip'] });
});

test('un correo inexistente cuenta y se bloquea igual que uno registrado, con la misma respuesta', async () => {
  const { login } = setup();
  await withAccounts([account('ana@demo.mx')], async () => {
    const outcome = async email => {
      const codes = [];
      for (let i = 0; i <= LIMITS.emailLimit; i += 1) {
        const err = await caught(login(email, 'OtraClave12345', `192.0.2.${email.length}`));
        codes.push(err.extensions.code);
      }
      const last = await caught(login(email, 'OtraClave12345', `192.0.2.${email.length}`));
      return { codes, message: last.message, extensions: { ...last.extensions, retryAfterSeconds: typeof last.extensions.retryAfterSeconds } };
    };
    const registered = await outcome('ana@demo.mx');
    const unknown = await outcome('nadie-aqui@demo.mx');
    assert.deepEqual(registered.codes, ['INVALID_CREDENTIALS', 'INVALID_CREDENTIALS', 'INVALID_CREDENTIALS', 'RATE_LIMITED']);
    assert.deepEqual(unknown, registered);
  });
});

test('un login correcto no cuenta: los fallos previos por debajo del límite no lo bloquean', async () => {
  const { redis, login } = setup();
  const emailKey = loginRateLimitKey('email', 'ana@demo.mx');
  await withAccounts([account('ana@demo.mx')], async () => {
    for (let i = 0; i < LIMITS.emailLimit - 1; i += 1) await assert.rejects(login('ana@demo.mx', 'OtraClave12345'), code('INVALID_CREDENTIALS'));
    for (let i = 0; i < 5; i += 1) assert.ok((await login('ana@demo.mx', PASSWORD)).token);
    assert.equal(redis.count(emailKey), LIMITS.emailLimit - 1, 'los logins correctos devuelven su intento');
    await assert.rejects(login('ana@demo.mx', 'OtraClave12345'), code('INVALID_CREDENTIALS'));
    await assert.rejects(login('ana@demo.mx', PASSWORD), code('RATE_LIMITED'));
  });
});

test('la contraseña correcta de una cuenta sin verificar (EMAIL_NOT_VERIFIED) sí cuenta como intento fallido', async () => {
  const { login } = setup();
  await withAccounts([account('nuevo@demo.mx', { emailVerified: false })], async () => {
    for (let i = 0; i < LIMITS.emailLimit; i += 1) await assert.rejects(login('nuevo@demo.mx', PASSWORD), code('EMAIL_NOT_VERIFIED'));
    await assert.rejects(login('nuevo@demo.mx', PASSWORD), code('RATE_LIMITED'));
  });
});

test('Redis con error en el límite: SERVICE_UNAVAILABLE (RATE_LIMIT), sin buscar la cuenta (falla cerrado)', async () => {
  const { redis, login } = setup();
  redis.failEval = true;
  await withAccounts([account('ana@demo.mx')], async lookups => {
    const err = await caught(login('ana@demo.mx', PASSWORD));
    assert.equal(err.extensions.code, 'SERVICE_UNAVAILABLE');
    assert.equal(err.extensions.service, 'RATE_LIMIT');
    assert.equal(lookups.count, 0);
  });
});

test('Redis sin conexión: SERVICE_UNAVAILABLE (SESSIONS) como antes', async () => {
  const { redis, login } = setup();
  redis.isReady = false;
  await assert.rejects(login('ana@demo.mx', PASSWORD), err => err.extensions?.code === 'SERVICE_UNAVAILABLE');
});

test('una respuesta inesperada del script es SERVICE_UNAVAILABLE (RATE_LIMIT)', async () => {
  await assert.rejects(
    consumeLoginAttempt({ eval: async () => 1 }, { ip: '1.1.1.1', email: 'ana@demo.mx' }),
    err => err.extensions?.code === 'SERVICE_UNAVAILABLE' && err.extensions?.service === 'RATE_LIMIT',
  );
});

test('consumeLoginAttempt manda los límites al script y redondea retryAfterSeconds hacia arriba', async () => {
  const calls = [];
  const redis = { eval: async (script, options) => { calls.push(options); return [1_500, 3]; } };
  const result = await consumeLoginAttempt(redis, { ip: '1.1.1.1', email: 'ana@demo.mx' }, { ipLimit: 20, emailLimit: 8, windowSeconds: 600 });
  assert.deepEqual(result, { allowed: false, retryAfterSeconds: 2, scope: ['ip', 'email'] });
  assert.deepEqual(calls[0].arguments, ['20', '8', '600']);
  assert.deepEqual(calls[0].keys, [loginRateLimitKey('ip', '1.1.1.1'), loginRateLimitKey('email', 'ana@demo.mx')]);
});

test('las llaves llevan solo el SHA-256 del correo o la IP', () => {
  const key = loginRateLimitKey('email', 'ana@demo.mx');
  assert.match(key, /^auth-login:email:[0-9a-f]{64}$/);
  assert.ok(!key.includes('ana'));
});

test('configuración: 20 por IP, 8 por correo y 600 s por omisión; LOGIN_RATE_LIMIT_* la cambian', () => {
  assert.deepEqual(loginRateLimitConfig({}), { ipLimit: 20, emailLimit: 8, windowSeconds: 600 });
  assert.deepEqual(loginRateLimitConfig({}), { ...DEFAULT_LOGIN_RATE_LIMIT });
  assert.deepEqual(
    loginRateLimitConfig({ LOGIN_RATE_LIMIT_IP_MAX: '50', LOGIN_RATE_LIMIT_EMAIL_MAX: ' 3 ', LOGIN_RATE_LIMIT_WINDOW_SECONDS: '900' }),
    { ipLimit: 50, emailLimit: 3, windowSeconds: 900 },
  );
  for (const bad of ['0', '-5', 'abc', '']) {
    assert.deepEqual(
      loginRateLimitConfig({ LOGIN_RATE_LIMIT_IP_MAX: bad, LOGIN_RATE_LIMIT_EMAIL_MAX: bad, LOGIN_RATE_LIMIT_WINDOW_SECONDS: bad }),
      { ipLimit: 20, emailLimit: 8, windowSeconds: 600 },
    );
  }
});

// ---------- Errores del servidor: el intento se devuelve si aún no se decidió nada de la contraseña ----------
const IP = '203.0.113.7';
const counters = redis => [redis.count(loginRateLimitKey('ip', IP)), redis.count(loginRateLimitKey('email', 'ana@demo.mx'))];

test('el lock del usuario ocupado (SERVICE_UNAVAILABLE) devuelve el intento', async () => {
  const { redis, login } = setup();
  redis.lockFree = false;
  await withAccounts([account('ana@demo.mx')], async () => {
    await assert.rejects(login('ana@demo.mx', PASSWORD, IP), code('SERVICE_UNAVAILABLE'));
  });
  assert.deepEqual(counters(redis), [0, 0]);
});

test('una recuperación de contraseña en curso (SERVICE_UNAVAILABLE) devuelve el intento', async () => {
  const { redis, login } = setup();
  redis.getHook = key => (key === passwordResetPendingKey('id-ana@demo.mx') ? 'nonce' : undefined);
  await withAccounts([account('ana@demo.mx')], async () => {
    await assert.rejects(login('ana@demo.mx', 'OtraClave12345', IP), code('SERVICE_UNAVAILABLE'));
  });
  assert.deepEqual(counters(redis), [0, 0]);
});

test('Redis con error al leer la marca de cuenta desactivada devuelve el intento (con contraseña correcta o no)', async () => {
  for (const password of [PASSWORD, 'OtraClave12345']) {
    const { redis, login } = setup();
    redis.getHook = key => { if (key === inactiveUserKey('id-ana@demo.mx')) throw new Error('ECONNRESET'); };
    await withAccounts([account('ana@demo.mx')], async () => {
      await assert.rejects(login('ana@demo.mx', password, IP), code('SERVICE_UNAVAILABLE'));
    });
    assert.deepEqual(counters(redis), [0, 0]);
  }
});

test('MongoDB con error al buscar la cuenta devuelve el intento', async () => {
  const { redis, login } = setup();
  const { findOne } = User;
  User.findOne = () => ({ select: async () => { throw new Error('MongoNetworkError'); } });
  try {
    await assert.rejects(login('ana@demo.mx', PASSWORD, IP), /MongoNetworkError/);
  } finally {
    User.findOne = findOne;
  }
  assert.deepEqual(counters(redis), [0, 0]);
});

test('un error al abrir la sesión, ya con la contraseña correcta, deja el intento contado', async () => {
  const { redis, login } = setup();
  redis.failExec = true;
  await withAccounts([account('ana@demo.mx')], async () => {
    await assert.rejects(login('ana@demo.mx', PASSWORD, IP));
  });
  assert.deepEqual(counters(redis), [1, 1]);
});

test('los fallos de credenciales siguen contados: incorrecta, inexistente, desactivada y sin verificar', async () => {
  const { redis, login } = setup({ ipLimit: 100, emailLimit: 100, windowSeconds: 600 });
  await withAccounts([account('ana@demo.mx'), account('off@demo.mx', { isActive: false }), account('new@demo.mx', { emailVerified: false })], async () => {
    await assert.rejects(login('ana@demo.mx', 'OtraClave12345', IP), code('INVALID_CREDENTIALS'));
    await assert.rejects(login('nadie@demo.mx', PASSWORD, IP), code('INVALID_CREDENTIALS'));
    await assert.rejects(login('off@demo.mx', PASSWORD, IP), code('INVALID_CREDENTIALS'));
    await assert.rejects(login('new@demo.mx', PASSWORD, IP), code('EMAIL_NOT_VERIFIED'));
  });
  assert.equal(redis.count(loginRateLimitKey('ip', IP)), 4);
  for (const email of ['ana@demo.mx', 'nadie@demo.mx', 'off@demo.mx', 'new@demo.mx']) assert.equal(redis.count(loginRateLimitKey('email', email)), 1);
});

test('tras devolver un intento a 0, el siguiente fallo vuelve a poner el TTL completo (como el script)', async () => {
  const redis = new FakeRedis();
  const first = await consumeLoginAttempt(redis, { ip: IP, email: 'ana@demo.mx' }, LIMITS);
  redis.values.get(first.keys[1]).expiresAt = Date.now() + 1_000; // ventana casi vencida
  await redis.eval(REFUND_LOGIN_ATTEMPT, { keys: first.keys });
  await consumeLoginAttempt(redis, { ip: IP, email: 'ana@demo.mx' }, LIMITS);
  assert.ok(redis.pttl(first.keys[1]) > 590_000);
});

// ---------- IP del cliente, recuperación y verificación ----------
test('normalizeLoginIp: ::ffff:IPv4 es la IPv4, una IPv6 cuenta por su /64', () => {
  assert.equal(normalizeLoginIp('203.0.113.7'), '203.0.113.7');
  assert.equal(normalizeLoginIp('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(normalizeLoginIp('::FFFF:cb00:7107'), '203.0.113.7');
  assert.equal(normalizeLoginIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeLoginIp('2001:DB8:1:2::9'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeLoginIp('[2001:db8:1:2::1]'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeLoginIp('fe80::1%eth0'), 'fe80:0000:0000:0000::/64');
  assert.notEqual(normalizeLoginIp('2001:db8:1:3::1'), normalizeLoginIp('2001:db8:1:2::1'));
});

test('la misma IPv4 escrita como IPv6 y dos direcciones del mismo /64 comparten el contador de IP', async () => {
  const { login } = setup();
  await withAccounts([], async () => {
    const ips = ['203.0.113.7', '::ffff:203.0.113.7'];
    for (let i = 0; i < LIMITS.ipLimit; i += 1) await assert.rejects(login(`a${i}@demo.mx`, 'x1234567890', ips[i % 2]), code('INVALID_CREDENTIALS'));
    await assert.rejects(login('otro@demo.mx', 'x1234567890', '203.0.113.7'), code('RATE_LIMITED'));
    for (let i = 0; i < LIMITS.ipLimit; i += 1) await assert.rejects(login(`b${i}@demo.mx`, 'x1234567890', `2001:db8:1:2::${i + 1}`), code('INVALID_CREDENTIALS'));
    await assert.rejects(login('otro2@demo.mx', 'x1234567890', '2001:db8:1:2:ffff::1'), code('RATE_LIMITED'));
  });
});

test('sin IP de cliente se usa un contador compartido y se avisa una sola vez, sin datos personales', async () => {
  const { redis, login } = setup();
  const warnings = [];
  const { warn } = console;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await withAccounts([], async () => {
      await assert.rejects(login('ana@demo.mx', 'x1234567890', ''), code('INVALID_CREDENTIALS'));
      await assert.rejects(login('ana@demo.mx', 'x1234567890', 'unknown'), code('INVALID_CREDENTIALS'));
    });
  } finally {
    console.warn = warn;
  }
  assert.equal(redis.count(loginRateLimitKey('ip', 'unknown')), 2);
  const ipWarnings = warnings.filter(w => w.includes('IP de cliente'));
  assert.equal(ipWarnings.length, 1, 'un solo aviso para los dos intentos (las pruebas anteriores llevan IP)');
  assert.ok(!warnings.join(' ').includes('ana@demo.mx'));
});

test('clearLoginEmailLimit borra el contador del correo normalizado y desbloquea el login', async () => {
  const { redis, login } = setup();
  await withAccounts([account('ana@demo.mx')], async () => {
    for (let i = 0; i < LIMITS.emailLimit; i += 1) await assert.rejects(login('ana@demo.mx', 'OtraClave12345', `192.0.2.${i}`), code('INVALID_CREDENTIALS'));
    await assert.rejects(login('ana@demo.mx', PASSWORD, '192.0.2.99'), code('RATE_LIMITED'));
    await clearLoginEmailLimit(redis, ' Ana@Demo.MX ');
    assert.ok((await login('ana@demo.mx', PASSWORD, '192.0.2.99')).token);
  });
});
