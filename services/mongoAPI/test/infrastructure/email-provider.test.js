import test from 'node:test';
import assert from 'node:assert/strict';
import { sendTransactionalEmail } from '../../src/infrastructure/email-provider.js';

test('Resend adapter authenticates with the private key and sends a plain-text transactional email', async t => {
  const previous = { key: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM_EMAIL, fetch: globalThis.fetch };
  t.after(() => { process.env.RESEND_API_KEY = previous.key; process.env.MAIL_FROM_EMAIL = previous.from; globalThis.fetch = previous.fetch; });
  process.env.RESEND_API_KEY = 'test-secret';
  process.env.MAIL_FROM_EMAIL = 'Pickaroo <noreply@example.test>';
  let request;
  globalThis.fetch = async (url, options) => { request = { url, options }; return new Response('{}', { status: 200 }); };
  await sendTransactionalEmail({ to: 'customer@example.test', subject: 'Verify', text: 'Open the link', idempotencyKey: 'verify:abc' });
  assert.equal(request.url, 'https://api.resend.com/emails');
  assert.equal(request.options.headers.authorization, 'Bearer test-secret');
  assert.equal(request.options.headers['idempotency-key'], 'verify:abc');
  assert.deepEqual(JSON.parse(request.options.body), { from: process.env.MAIL_FROM_EMAIL, to: ['customer@example.test'], subject: 'Verify', text: 'Open the link' });
});

test('Resend adapter includes accessible HTML when a branded email template is provided', async t => {
  const previous = { key: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM_EMAIL, fetch: globalThis.fetch };
  t.after(() => { process.env.RESEND_API_KEY = previous.key; process.env.MAIL_FROM_EMAIL = previous.from; globalThis.fetch = previous.fetch; });
  process.env.RESEND_API_KEY = 'test-secret';
  process.env.MAIL_FROM_EMAIL = 'Pickaroo <noreply@example.test>';
  let request;
  globalThis.fetch = async (_url, options) => { request = options; return new Response('{}', { status: 200 }); };
  await sendTransactionalEmail({ to: 'customer@example.test', subject: 'Verify', text: 'Open the link', html: '<p>Pickaroo</p>' });
  assert.deepEqual(JSON.parse(request.body), {
    from: process.env.MAIL_FROM_EMAIL,
    to: ['customer@example.test'],
    subject: 'Verify',
    text: 'Open the link',
    html: '<p>Pickaroo</p>',
  });
});

test('Resend adapter returns a catalogued error when delivery is not configured', async t => {
  const previous = { key: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM_EMAIL };
  t.after(() => { process.env.RESEND_API_KEY = previous.key; process.env.MAIL_FROM_EMAIL = previous.from; });
  delete process.env.RESEND_API_KEY;
  delete process.env.MAIL_FROM_EMAIL;
  await assert.rejects(sendTransactionalEmail({ to: 'a@b.test', subject: 'Verify', text: 'Link' }), error => error.extensions?.code === 'EMAIL_DELIVERY_UNAVAILABLE');
});
