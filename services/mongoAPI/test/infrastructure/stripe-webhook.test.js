// Receptor de webhooks de Stripe (src/infrastructure/stripe-webhook.js): firma de eventos
// "thin" v2 con el SDK real (sin red), tipos que se procesan, cuenta desconocida, duplicados,
// fallos y el listener HTTP (ruta, método y tamaño del cuerpo). PIC-166: el destino de pagos
// (eventos "snapshot" v1) y el listener con una ruta por destino.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Stripe from 'stripe';
import { DomainError } from '../../src/domain/errors.js';
import {
  STRIPE_ACCOUNTS_WEBHOOK_PATH, STRIPE_PAYMENTS_WEBHOOK_PATH,
  createAccountsWebhookHandler, createPaymentsWebhookHandler, createWebhookRequestListener, startWebhookServer,
} from '../../src/infrastructure/stripe-webhook.js';

const SECRET = 'whsec_test_secret_for_unit_tests';
const stripe = new Stripe('sk_test_unit_tests_no_network');
const quiet = { error: () => {}, warn: () => {}, log: () => {} };

const thinEvent = (type, accountId = 'acct_1', id = 'evt_1') => JSON.stringify({
  id, object: 'v2.core.event', type, livemode: false, created: '2026-12-08T10:00:00.000Z',
  related_object: { id: accountId, type: 'v2.core.account', url: `/v2/core/accounts/${accountId}` },
});
const sign = (payload, secret = SECRET) => stripe.webhooks.generateTestHeaderString({ payload, secret });

function handlerWith(onAccountEvent) {
  const seen = [];
  const handle = createAccountsWebhookHandler({
    stripe, webhookSecret: SECRET, logger: quiet,
    onAccountEvent: async (accountId, notification) => { seen.push({ accountId, type: notification.type }); return onAccountEvent?.(accountId); },
  });
  return { handle, seen };
}

describe('firma y tipos', () => {
  test('firma válida de un evento de cuenta: relee esa cuenta y responde 200', async () => {
    const { handle, seen } = handlerWith();
    const payload = thinEvent('v2.core.account[configuration.recipient].capability_status_updated');
    assert.deepEqual(await handle({ rawBody: Buffer.from(payload), signature: sign(payload) }), { status: 200 });
    assert.deepEqual(seen, [{ accountId: 'acct_1', type: 'v2.core.account[configuration.recipient].capability_status_updated' }]);
  });

  test('los cinco tipos de cuenta se procesan', async () => {
    const { handle, seen } = handlerWith();
    const types = [
      'v2.core.account[requirements].updated', 'v2.core.account[configuration.recipient].capability_status_updated',
      'v2.core.account[configuration.recipient].updated', 'v2.core.account.updated', 'v2.core.account.closed',
    ];
    for (const type of types) {
      const payload = thinEvent(type);
      assert.equal((await handle({ rawBody: Buffer.from(payload), signature: sign(payload) })).status, 200, type);
    }
    assert.deepEqual(seen.map(s => s.type), types);
  });

  test('firma inválida, de otro secreto, ausente o cuerpo alterado: 400 sin procesar', async () => {
    const { handle, seen } = handlerWith();
    const payload = thinEvent('v2.core.account.updated');
    assert.equal((await handle({ rawBody: Buffer.from(payload), signature: sign(payload, 'whsec_other') })).status, 400);
    assert.equal((await handle({ rawBody: Buffer.from(payload), signature: 't=1,v1=deadbeef' })).status, 400);
    assert.equal((await handle({ rawBody: Buffer.from(payload), signature: undefined })).status, 400);
    assert.equal((await handle({ rawBody: Buffer.from(payload.replace('acct_1', 'acct_2')), signature: sign(payload) })).status, 400);
    assert.equal(seen.length, 0);
  });

  test('un evento v1 firmado (no thin) también es 400', async () => {
    const { handle, seen } = handlerWith();
    const payload = JSON.stringify({ id: 'evt_v1', object: 'event', type: 'account.updated', data: { object: {} } });
    assert.equal((await handle({ rawBody: Buffer.from(payload), signature: sign(payload) })).status, 400);
    assert.equal(seen.length, 0);
  });

  test('otro tipo de evento: 200 sin procesar', async () => {
    const { handle, seen } = handlerWith();
    for (const type of ['v2.core.account.created', 'v2.core.account[identity].updated', 'v2.core.account_link.returned']) {
      const payload = thinEvent(type);
      assert.equal((await handle({ rawBody: Buffer.from(payload), signature: sign(payload) })).status, 200, type);
    }
    assert.equal(seen.length, 0);
  });

  test('cuenta desconocida: 200 (onAccountEvent no encuentra registro)', async () => {
    const { handle } = handlerWith(async () => false);
    const payload = thinEvent('v2.core.account.updated', 'acct_unknown');
    assert.equal((await handle({ rawBody: Buffer.from(payload), signature: sign(payload) })).status, 200);
  });

  test('duplicado: cada entrega relee la cuenta y responde 200', async () => {
    const { handle, seen } = handlerWith(async () => true);
    const payload = thinEvent('v2.core.account.updated');
    const signature = sign(payload);
    for (let i = 0; i < 2; i += 1) assert.equal((await handle({ rawBody: Buffer.from(payload), signature })).status, 200);
    assert.equal(seen.length, 2);
  });

  test('fallo al procesar (Stripe o la base): 500 para que Stripe reintente', async () => {
    for (const error of [new DomainError('x', 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' }), Object.assign(new Error('Mongo'), { name: 'MongoNetworkError' })]) {
      const { handle } = handlerWith(async () => { throw error; });
      const payload = thinEvent('v2.core.account.updated');
      assert.equal((await handle({ rawBody: Buffer.from(payload), signature: sign(payload) })).status, 500);
    }
  });
});

describe('destino de pagos (PIC-166, eventos snapshot)', () => {
  const PAYMENTS_SECRET = 'whsec_test_payments_secret';
  const snapshot = (type, object, id = 'evt_p1') => JSON.stringify({ id, object: 'event', type, livemode: false, created: 1765281600, data: { object } });
  const signPayments = payload => sign(payload, PAYMENTS_SECRET);
  function paymentsHandler(onPaymentEvent) {
    const seen = [];
    const handle = createPaymentsWebhookHandler({
      stripe, webhookSecret: PAYMENTS_SECRET, logger: quiet,
      onPaymentEvent: async event => { seen.push(event.type); return onPaymentEvent?.(event); },
    });
    return { handle, seen };
  }

  test('los siete tipos de pago se procesan con el evento verificado; otros tipos 200 sin procesar', async () => {
    const { handle, seen } = paymentsHandler();
    const types = [
      'checkout.session.completed', 'checkout.session.expired', 'payment_intent.amount_capturable_updated',
      'payment_intent.canceled', 'payment_intent.payment_failed', 'charge.refunded', 'charge.dispute.created',
    ];
    for (const type of types) {
      const payload = snapshot(type, { id: 'obj_1', metadata: { orderId: 'o1' } });
      assert.equal((await handle({ rawBody: Buffer.from(payload), signature: signPayments(payload) })).status, 200, type);
    }
    const other = snapshot('payment_intent.created', { id: 'pi_1' });
    assert.equal((await handle({ rawBody: Buffer.from(other), signature: signPayments(other) })).status, 200);
    assert.deepEqual(seen, types);
  });

  test('firmado con el secreto de cuentas, alterado o sin firma: 400 sin procesar', async () => {
    const { handle, seen } = paymentsHandler();
    const payload = snapshot('checkout.session.completed', { id: 'cs_1' });
    assert.equal((await handle({ rawBody: Buffer.from(payload), signature: sign(payload) })).status, 400);
    assert.equal((await handle({ rawBody: Buffer.from(payload.replace('cs_1', 'cs_2')), signature: signPayments(payload) })).status, 400);
    assert.equal((await handle({ rawBody: Buffer.from(payload), signature: undefined })).status, 400);
    assert.equal(seen.length, 0);
  });

  test('fallo al procesar: 500 para que Stripe reintente (también con Stripe caído)', async () => {
    const payload = snapshot('charge.dispute.created', { id: 'dp_1' });
    for (const error of [new Error('mongo caído'), new DomainError('Pagos no disponibles.', 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' })]) {
      const { handle } = paymentsHandler(async () => { throw error; });
      assert.equal((await handle({ rawBody: Buffer.from(payload), signature: signPayments(payload) })).status, 500);
    }
  });
});

describe('listener HTTP', () => {
  const servers = [];
  after(() => Promise.all(servers.map(s => new Promise(resolve => s.close(resolve)))));

  async function listen(handle, maxBytes) {
    const server = http.createServer(createWebhookRequestListener({ handle, maxBytes, logger: quiet }));
    servers.push(server);
    await new Promise(resolve => server.listen({ port: 0, host: '127.0.0.1' }, resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }

  test('POST a la ruta: pasa los bytes exactos y la firma; responde el estado del manejador', async () => {
    let received = null;
    const base = await listen(async input => { received = input; return { status: 200 }; });
    const body = Buffer.from('{"a":"ñ","b":[1,2]}\n', 'utf8');
    const res = await fetch(`${base}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=abc' }, body });
    assert.equal(res.status, 200);
    assert.ok(received.rawBody.equals(body));
    assert.equal(received.signature, 't=1,v1=abc');
  });

  test('una ruta por destino (cuentas y pagos); una ruta sin destino configurado: 404', async () => {
    const hits = [];
    const routes = {
      [STRIPE_ACCOUNTS_WEBHOOK_PATH]: async () => { hits.push('accounts'); return { status: 200 }; },
      [STRIPE_PAYMENTS_WEBHOOK_PATH]: async () => { hits.push('payments'); return { status: 202 }; },
    };
    const server = http.createServer(createWebhookRequestListener({ routes, logger: quiet }));
    servers.push(server);
    await new Promise(resolve => server.listen({ port: 0, host: '127.0.0.1' }, resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${base}${STRIPE_PAYMENTS_WEBHOOK_PATH}`, { method: 'POST', body: '{}' })).status, 202);
    assert.equal((await fetch(`${base}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`, { method: 'POST', body: '{}' })).status, 200);
    assert.deepEqual(hits, ['payments', 'accounts']);

    const onlyAccounts = await listen(async () => ({ status: 200 }));
    assert.equal((await fetch(`${onlyAccounts}${STRIPE_PAYMENTS_WEBHOOK_PATH}`, { method: 'POST', body: '{}' })).status, 404);
  });

  test('otra ruta 404, otro método 405', async () => {
    const base = await listen(async () => ({ status: 200 }));
    assert.equal((await fetch(`${base}/graphql`, { method: 'POST', body: '{}' })).status, 404);
    const res = await fetch(`${base}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
  });

  test('rutas raras (//, ///, //a:b) responden 404 sin tumbar el proceso; la query no cambia la ruta', async () => {
    let calls = 0;
    const base = await listen(async () => { calls += 1; return { status: 200 }; });
    const { port } = new URL(base);
    // fetch normaliza la ruta: se escribe la petición cruda para que llegue tal cual.
    const raw = path => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-length': 2 } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end('{}');
    });
    for (const path of ['//', '///', '//a:b']) assert.equal(await raw(path), 404, path);
    assert.equal(await raw(`${STRIPE_ACCOUNTS_WEBHOOK_PATH}?x=1`), 200);
    assert.equal(calls, 1);
  });

  test('cuerpo demasiado grande: 413 sin llamar al manejador', async () => {
    let called = false;
    const base = await listen(async () => { called = true; return { status: 200 }; }, 1024);
    const res = await fetch(`${base}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`, { method: 'POST', body: Buffer.alloc(4096, 'a') });
    assert.equal(res.status, 413);
    assert.equal(called, false);
  });

  test('un error inesperado del manejador: 500', async () => {
    const base = await listen(async () => { throw new Error('boom'); });
    assert.equal((await fetch(`${base}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`, { method: 'POST', body: '{}' })).status, 500);
  });

  test('puerto ocupado: se registra el error y el proceso sigue', async () => {
    const occupied = http.createServer();
    servers.push(occupied);
    await new Promise(resolve => occupied.listen({ port: 0, host: '127.0.0.1' }, resolve));
    const errors = [];
    const server = startWebhookServer({ port: occupied.address().port, listener: () => {}, logger: { ...quiet, error: line => errors.push(line) } });
    await new Promise(resolve => server.once('error', () => setImmediate(resolve)));
    assert.equal(errors.length, 1);
    assert.match(errors[0], /EADDRINUSE/);
  });
});
