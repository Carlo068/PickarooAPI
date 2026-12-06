import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCustomerVerificationEmail } from '../../src/infrastructure/email-template.js';

test('verification email uses the deployed storefront wordmark and keeps a plain-text fallback', () => {
  const previous = process.env.CUSTOMER_WEB_URL;
  process.env.CUSTOMER_WEB_URL = 'https://pickaroo-web.onrender.com/';
  try {
    const email = buildCustomerVerificationEmail('test-token');
    assert.equal(email.verificationUrl, 'https://pickaroo-web.onrender.com/verify-email?token=test-token');
    assert.match(email.html, /src="https:\/\/pickaroo-web\.onrender\.com\/pickaroo-wordmark\.png" alt="Pickaroo"/);
    assert.match(email.html, /Confirmar correo/);
    assert.match(email.text, /https:\/\/pickaroo-web\.onrender\.com\/verify-email\?token=test-token/);
  } finally {
    if (previous === undefined) delete process.env.CUSTOMER_WEB_URL;
    else process.env.CUSTOMER_WEB_URL = previous;
  }
});

test('verification email escapes dynamic HTML and chooses the change-email copy', () => {
  const previous = process.env.CUSTOMER_WEB_URL;
  process.env.CUSTOMER_WEB_URL = 'https://pickaroo-web.onrender.com';
  try {
    const email = buildCustomerVerificationEmail('token&<unsafe>', { emailChange: true });
    assert.match(email.html, /Confirma tu nuevo correo/);
    assert.match(email.html, /token%26%3Cunsafe%3E/);
    assert.doesNotMatch(email.html, /token&amp;&lt;unsafe&gt;/);
  } finally {
    if (previous === undefined) delete process.env.CUSTOMER_WEB_URL;
    else process.env.CUSTOMER_WEB_URL = previous;
  }
});
