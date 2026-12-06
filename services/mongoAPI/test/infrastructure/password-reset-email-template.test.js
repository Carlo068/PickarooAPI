import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPasswordResetEmail } from '../../src/infrastructure/password-reset-email-template.js';

test('password reset email uses configured trusted web origin and URL-encodes the token', () => {
  const previous = process.env.CUSTOMER_WEB_URL;
  process.env.CUSTOMER_WEB_URL = 'https://pickaroo.space/';
  try {
    const email = buildPasswordResetEmail('abc&<secret>', { language: 'en' });
    assert.equal(email.recoveryUrl, 'https://pickaroo.space/reset-password#token=abc%26%3Csecret%3E');
    assert.match(email.html, /Reset your Pickaroo password/);
    assert.match(email.html, /src="https:\/\/pickaroo\.space\/pickaroo-wordmark\.png" alt="Pickaroo"/);
    assert.match(email.html, /rel="noreferrer"/);
    assert.doesNotMatch(email.html, /abc&<secret>/);
    assert.match(email.text, /expires in 30 minutes/);
  } finally {
    if (previous === undefined) delete process.env.CUSTOMER_WEB_URL;
    else process.env.CUSTOMER_WEB_URL = previous;
  }
});

test('password reset email is localized in Spanish by default', () => {
  const email = buildPasswordResetEmail('simple-token');
  assert.match(email.text, /Restablece tu contraseña/);
  assert.match(email.text, /vence en 30 minutos/);
});
