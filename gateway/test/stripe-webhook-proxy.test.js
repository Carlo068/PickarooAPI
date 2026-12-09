// Reenvío de los webhooks de Stripe del gateway a mongoAPI (stripe-webhook-proxy.js): los
// bytes llegan intactos con content-type y stripe-signature, el estado vuelve tal cual y, si
// mongoAPI no responde o tarda, 503. Con servidores HTTP locales en puertos libres.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  STRIPE_ACCOUNTS_WEBHOOK_PATH, STRIPE_PAYMENTS_WEBHOOK_PATH, STRIPE_WEBHOOK_PATHS, MAX_WEBHOOK_BODY, webhookTargetUrl, createStripeWebhookProxy,
} from '../stripe-webhook-proxy.js';

const quiet = { warn: () => {}, error: () => {}, log: () => {} };
const servers = [];
after(() => Promise.all(servers.map(s => new Promise(resolve => { s.closeAllConnections?.(); s.close(resolve); }))));

async function listen(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise(resolve => server.listen({ port: 0, host: '127.0.0.1' }, resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

// Gateway mínimo: la misma ruta y el mismo parser que gateway/index.js.
async function gateway(targetUrl, timeoutMs) {
  const app = express();
  app.post(STRIPE_ACCOUNTS_WEBHOOK_PATH, express.raw({ type: () => true, limit: MAX_WEBHOOK_BODY }), createStripeWebhookProxy({ targetUrl, timeoutMs, logger: quiet }));
  app.use(express.json(), (_req, res) => res.status(418).end());
  return listen(app);
}

describe('webhookTargetUrl', () => {
  test('por omisión 127.0.0.1:4002; PORT_WEBHOOKS y WEBHOOKS_MONGO_URL lo cambian', () => {
    assert.equal(webhookTargetUrl({}), 'http://127.0.0.1:4002/webhooks/stripe/accounts');
    assert.equal(webhookTargetUrl({ PORT_WEBHOOKS: '5002' }), 'http://127.0.0.1:5002/webhooks/stripe/accounts');
    assert.equal(webhookTargetUrl({ WEBHOOKS_MONGO_URL: ' http://api.internal:9000/ ', PORT_WEBHOOKS: '5002' }), 'http://api.internal:9000/webhooks/stripe/accounts');
  });

  test('pagos (PIC-166): la misma base con la ruta de pagos; el gateway publica las dos rutas', () => {
    assert.equal(webhookTargetUrl({}, STRIPE_PAYMENTS_WEBHOOK_PATH), 'http://127.0.0.1:4002/webhooks/stripe/payments');
    assert.equal(webhookTargetUrl({ WEBHOOKS_MONGO_URL: 'http://api.internal:9000' }, STRIPE_PAYMENTS_WEBHOOK_PATH), 'http://api.internal:9000/webhooks/stripe/payments');
    assert.deepEqual([...STRIPE_WEBHOOK_PATHS], ['/webhooks/stripe/accounts', '/webhooks/stripe/payments']);
  });
});

describe('reenvío', () => {
  test('los bytes exactos (también no UTF-8), content-type y stripe-signature llegan a mongoAPI; el estado y el cuerpo vuelven', async () => {
    let received = null;
    const upstream = await listen((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        received = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"received":false}');
      });
    });
    const base = await gateway(`${upstream}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`);
    const body = Buffer.concat([Buffer.from('{"id":"evt_1","texto":"ñandú"}\r\n  '), Buffer.from([0xff, 0x00, 0xfe])]);
    const res = await fetch(`${base}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`, {
      method: 'POST', body,
      headers: { 'content-type': 'application/json; charset=utf-8', 'stripe-signature': 't=123,v1=abc', authorization: 'Bearer x', cookie: 'a=b' },
    });
    assert.equal(res.status, 400);
    assert.equal(await res.text(), '{"received":false}');
    assert.equal(received.method, 'POST');
    assert.equal(received.url, STRIPE_ACCOUNTS_WEBHOOK_PATH);
    assert.ok(received.body.equals(body), 'el cuerpo cambió en el reenvío');
    assert.equal(received.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(received.headers['stripe-signature'], 't=123,v1=abc');
    assert.equal(received.headers.authorization, undefined);
    assert.equal(received.headers.cookie, undefined);
  });

  test('200 y 500 de mongoAPI vuelven tal cual', async () => {
    for (const status of [200, 500]) {
      const upstream = await listen((req, res) => { req.resume(); req.on('end', () => { res.writeHead(status); res.end(); }); });
      const base = await gateway(`${upstream}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`);
      assert.equal((await fetch(`${base}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`, { method: 'POST', body: '{}' })).status, status);
    }
  });

  test('mongoAPI no escucha: 503 para que Stripe reintente', async () => {
    const closed = http.createServer();
    await new Promise(resolve => closed.listen({ port: 0, host: '127.0.0.1' }, resolve));
    const port = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    const base = await gateway(`http://127.0.0.1:${port}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`);
    assert.equal((await fetch(`${base}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`, { method: 'POST', body: '{}' })).status, 503);
  });

  test('mongoAPI tarda más que el timeout: 503', async () => {
    const upstream = await listen(() => { /* nunca responde */ });
    const base = await gateway(`${upstream}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`, 100);
    assert.equal((await fetch(`${base}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`, { method: 'POST', body: '{}' })).status, 503);
  });

  test('la ruta del webhook no pasa por GraphQL ni por express.json', async () => {
    const upstream = await listen((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200); res.end(); }); });
    const base = await gateway(`${upstream}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`);
    assert.equal((await fetch(`${base}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'no es json' })).status, 200);
    assert.equal((await fetch(`${base}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 418);
  });
});
