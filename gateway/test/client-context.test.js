import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { clientContext } from '../client-context.js';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test('uses Express req.ip and ignores a forged leftmost address appended before the trusted ingress IP', async t => {
  let ingressObservedIp;
  const gateway = express();
  gateway.set('trust proxy', 1);
  gateway.get('/ip', async (req, res) => res.json(await clientContext({ req })));
  const gatewayServer = http.createServer(gateway);
  const gatewayPort = await listen(gatewayServer);
  t.after(() => close(gatewayServer));

  const ingress = http.createServer((req, res) => {
    ingressObservedIp = req.socket.remoteAddress;
    const supplied = String(req.headers['x-forwarded-for'] ?? '').trim();
    const forwarded = supplied ? `${supplied}, ${ingressObservedIp}` : ingressObservedIp;
    const upstream = http.request({
      hostname: '127.0.0.1',
      port: gatewayPort,
      path: req.url,
      method: req.method,
      headers: { 'x-forwarded-for': forwarded },
    }, response => {
      res.writeHead(response.statusCode ?? 500, response.headers);
      response.pipe(res);
    });
    upstream.on('error', error => {
      res.writeHead(502);
      res.end(error.message);
    });
    req.pipe(upstream);
  });
  const ingressPort = await listen(ingress);
  t.after(() => close(ingress));

  const response = await fetch(`http://127.0.0.1:${ingressPort}/ip`, {
    headers: { 'x-forwarded-for': '203.0.113.77, 198.51.100.44' },
  });
  assert.equal(response.status, 200);
  const context = await response.json();
  assert.equal(context.clientIp, ingressObservedIp);
  assert.notEqual(context.clientIp, '203.0.113.77');
  assert.notEqual(context.clientIp, '198.51.100.44');
});

test('with zero trusted hops, ignores a forged forwarding header and uses the socket peer', async t => {
  let socketAddress;
  const gateway = express();
  gateway.set('trust proxy', 0);
  gateway.get('/ip', async (req, res) => {
    socketAddress = req.socket.remoteAddress;
    res.json(await clientContext({ req }));
  });
  const server = http.createServer(gateway);
  const port = await listen(server);
  t.after(() => close(server));

  const response = await fetch(`http://127.0.0.1:${port}/ip`, {
    headers: { 'x-forwarded-for': '203.0.113.77' },
  });
  assert.equal(response.status, 200);
  const context = await response.json();
  assert.equal(context.clientIp, socketAddress);
  assert.notEqual(context.clientIp, '203.0.113.77');
});
