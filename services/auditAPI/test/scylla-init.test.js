// Arranque de ScyllaDB (initScylla en src/scylla.js) con un driver simulado: si algo falla después de
// conectar, los clientes se cierran y se reintenta; un error de onReady no repite la conexión.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initScylla, isScyllaReady, closeScylla } from '../src/scylla.js';

// Driver falso: responde system.local/system.peers y registra cada cliente y sus cierres.
function fakeDriver({ failDdl = false } = {}) {
  const clients = [];
  class Client {
    constructor(options) { this.options = options; this.shutdowns = 0; this.hosts = new Map(); clients.push(this); }
    async connect() {}
    async execute(query) {
      if (failDdl && /CREATE TABLE/.test(query)) throw new Error('ddl falló');
      if (query.includes('system.local')) return { rows: [{ data_center: 'dc1' }], info: { queriedHost: '10.0.0.1:9042' } };
      return { rows: [] };
    }
    async shutdown() { this.shutdowns += 1; }
  }
  return { Client, clients };
}

const harness = driver => {
  const timers = [];
  const out = { warn: [], error: [] };
  const deps = { Client: driver.Client, setTimer: (fn, ms) => timers.push(ms), log: () => {}, warn: m => out.warn.push(m), error: m => out.error.push(m) };
  return { deps, timers, out };
};

test('una tabla que no se puede crear: cierra el cliente de la bitácora, no queda listo y se reintenta', async () => {
  const driver = fakeDriver({ failDdl: true });
  const { deps, timers, out } = harness(driver);
  let readyCalls = 0;
  await initScylla(() => { readyCalls += 1; }, deps);
  const audit = driver.clients.find(c => c.options.keyspace);
  assert.ok(audit, 'se abrió el cliente de la bitácora');
  assert.equal(audit.shutdowns, 1);
  assert.ok(driver.clients.every(c => c.shutdowns >= 1), 'también el cliente de arranque');
  assert.equal(isScyllaReady(), false);
  assert.equal(readyCalls, 0);
  assert.equal(timers.length, 1);
  assert.match(out.warn[0], /ddl falló/);
});

test('un error de onReady se registra sin repetir la conexión ni cerrar el cliente', async () => {
  const driver = fakeDriver();
  const { deps, timers, out } = harness(driver);
  let readyCalls = 0;
  await initScylla(async () => { readyCalls += 1; throw new Error('el consumidor no arrancó'); }, deps);
  const audit = driver.clients.find(c => c.options.keyspace);
  assert.equal(isScyllaReady(), true);
  assert.equal(audit.shutdowns, 0);
  assert.equal(readyCalls, 1);
  assert.equal(timers.length, 0, 'no se reprograma la conexión');
  assert.match(out.error[0], /el consumidor no arrancó/);
  await closeScylla();
  assert.equal(audit.shutdowns, 1);
});
