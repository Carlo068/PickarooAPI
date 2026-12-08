// Regla de contraseñas nuevas (10..1024), compartida por registerCustomer, createUser,
// changeCustomerPassword y resetPassword. El login no la usa.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertValidNewPassword } from '../../src/domain/password-policy.js';

const codeOf = fn => { try { fn(); } catch (e) { return e; } return null; };

test('menos de 10 caracteres: PASSWORD_TOO_SHORT con minLength 10', () => {
  for (const p of ['', 'x'.repeat(8), 'x'.repeat(9), undefined, null, 12345678901]) {
    const err = codeOf(() => assertValidNewPassword(p));
    assert.equal(err?.extensions?.code, 'PASSWORD_TOO_SHORT');
    assert.equal(err.extensions.minLength, 10);
  }
});

test('más de 1024 caracteres: PASSWORD_TOO_LONG con maxLength 1024', () => {
  const err = codeOf(() => assertValidNewPassword('x'.repeat(1025)));
  assert.equal(err?.extensions?.code, 'PASSWORD_TOO_LONG');
  assert.equal(err.extensions.maxLength, 1024);
});

test('de 10 a 1024 caracteres es válida', () => {
  assert.equal(codeOf(() => assertValidNewPassword('x'.repeat(10))), null);
  assert.equal(codeOf(() => assertValidNewPassword('x'.repeat(1024))), null);
});
