// login (src/auth.js): EMAIL_NOT_VERIFIED solo con contraseña correcta; con contraseña incorrecta (o cuenta
// desactivada) sigue siendo INVALID_CREDENTIALS. Redis y MongoDB se simulan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthResolvers } from '../../src/auth.js';
import { User } from '../../src/infrastructure/models/index.js';
import { hashPassword } from '../../src/infrastructure/passwords.js';
import { loginFailedEvent } from '../../src/infrastructure/security-events.js';

// eval: el límite de intentos (llaves auth-login:*) siempre permite; el lock siempre se obtiene.
const redisWith = flagged => ({ isReady: true, eval: async (_, { keys }) => (String(keys[0]).startsWith('auth-login:') ? [0, 0] : 1), get: async key => (flagged && String(key).endsWith(':inactive') ? '1' : null) });
const PASSWORD = 'UnaClaveLarga123';
const record = overrides => ({ _id: 'u1', role: 'CUSTOMER', isActive: true, emailVerified: false, passwordHash: hashPassword(PASSWORD), ...overrides });

async function loginWith(user, password, { disabledInRedis = false, events = [] } = {}) {
  const { findOne, findById } = User;
  User.findOne = () => ({ select: async () => user });
  User.findById = () => ({ select: async () => user });
  try {
    return await createAuthResolvers(redisWith(disabledInRedis), event => events.push(event)).Mutation.login(null, { input: { email: 'ana@demo.mx', password } }, { ip: '1.1.1.1' });
  } finally {
    Object.assign(User, { findOne, findById });
  }
}
const code = c => err => err.extensions?.code === c;

test('contraseña correcta y correo sin verificar: EMAIL_NOT_VERIFIED', async () => {
  await assert.rejects(loginWith(record(), PASSWORD), code('EMAIL_NOT_VERIFIED'));
});

test('contraseña incorrecta y correo sin verificar: INVALID_CREDENTIALS (sin enumeración)', async () => {
  await assert.rejects(loginWith(record(), 'OtraClave12345'), code('INVALID_CREDENTIALS'));
});

test('cuenta desactivada y sin verificar con contraseña correcta: INVALID_CREDENTIALS', async () => {
  await assert.rejects(loginWith(record({ isActive: false }), PASSWORD), code('INVALID_CREDENTIALS'));
});

test('cuenta marcada como desactivada en Redis, sin verificar y con contraseña correcta: INVALID_CREDENTIALS', async () => {
  const events = [];
  await assert.rejects(loginWith(record(), PASSWORD, { disabledInRedis: true, events }), code('INVALID_CREDENTIALS'));
  assert.equal(events[0].reason, 'Cuenta desactivada');
});

test('el login real emite LOGIN_FAILED con el motivo correcto en cada caso', async () => {
  const cases = [
    [record(), PASSWORD, 'Correo sin verificar'],
    [record(), 'OtraClave12345', 'Contraseña incorrecta'],
    [record({ isActive: false }), PASSWORD, 'Cuenta desactivada'],
  ];
  for (const [user, password, reason] of cases) {
    const events = [];
    await assert.rejects(loginWith(user, password, { events }));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'LOGIN_FAILED');
    assert.equal(events[0].reason, reason);
    assert.ok(!JSON.stringify(events[0]).includes(password), 'el evento no lleva la contraseña');
  }
});

test('LOGIN_FAILED distingue el motivo sin datos personales', () => {
  const user = { _id: 'u1', role: 'CUSTOMER' };
  assert.equal(loginFailedEvent({ user, valid: true, email: 'ana@demo.mx', unverified: true }).reason, 'Correo sin verificar');
  assert.equal(loginFailedEvent({ user, valid: true, email: 'ana@demo.mx' }).reason, 'Cuenta desactivada');
  assert.equal(loginFailedEvent({ user, valid: false, email: 'ana@demo.mx', unverified: false }).reason, 'Contraseña incorrecta');
});
