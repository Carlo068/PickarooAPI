// Qué .env lee cada proceso (scripts/env-files.js): primero el de la raíz, luego los del paquete,
// sin pisar lo ya definido; DOTENV_CONFIG_PATH = solo ese; PICKAROO_SKIP_DOTENV = ninguno.
// Trabaja en una carpeta temporal con archivos inventados (nunca lee los .env reales).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { envFiles, envFileLabel, loadEnvFiles, remoteServices, isLocalValue, REPO_ROOT } from './env-files.js';

// El dotenv que usan los servicios (el de gateway; el de mongoAPI y auditAPI es el mismo paquete).
const dotenv = createRequire(path.join(REPO_ROOT, 'gateway', 'package.json'))('dotenv');

describe('envFiles', () => {
  const root = path.join(os.tmpdir(), 'repo');

  test('por defecto: el .env de la raíz y después los del paquete, en ese orden', () => {
    assert.deepEqual(envFiles(['services/auditAPI/.env', 'services/mongoAPI/.env'], {}, root), [
      path.join(root, '.env'), path.join(root, 'services/auditAPI/.env'), path.join(root, 'services/mongoAPI/.env'),
    ]);
  });

  test('DOTENV_CONFIG_PATH: solo ese archivo (ni la raíz ni el paquete)', () => {
    const only = path.join(os.tmpdir(), 'pickaroo-it-no-dotenv');
    assert.deepEqual(envFiles(['gateway/.env'], { DOTENV_CONFIG_PATH: only }, root), [only]);
    assert.deepEqual(envFiles(['gateway/.env'], { DOTENV_CONFIG_PATH: '  ' }, root), [path.join(root, '.env'), path.join(root, 'gateway/.env')]);
  });

  test('PICKAROO_SKIP_DOTENV=1 (o true): ninguno, aunque haya DOTENV_CONFIG_PATH', () => {
    for (const v of ['1', 'true', ' TRUE ']) assert.deepEqual(envFiles(['gateway/.env'], { PICKAROO_SKIP_DOTENV: v, DOTENV_CONFIG_PATH: '/x/.env' }, root), [], v);
    assert.equal(envFiles(['gateway/.env'], { PICKAROO_SKIP_DOTENV: '0' }, root).length, 2);
  });

  test('la raíz del repo se resuelve desde el archivo, no desde el directorio actual', () => {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'render.yaml')));
    assert.equal(envFiles([], {})[0], path.join(REPO_ROOT, '.env'));
  });

  test('envFileLabel: relativa al repo con "/", o la ruta tal cual fuera de él', () => {
    assert.equal(envFileLabel(path.join(root, 'services', 'mongoAPI', '.env'), root), 'services/mongoAPI/.env');
    const outside = path.join(os.tmpdir(), 'otro.env');
    assert.equal(envFileLabel(outside, root), outside);
  });
});

describe('loadEnvFiles', () => {
  let root;
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pickaroo-env-files-'));
    fs.mkdirSync(path.join(root, 'svc'));
    fs.writeFileSync(path.join(root, '.env'), 'SHARED=raiz\nONLY_ROOT=1\nSECRET_VALUE=no-se-registra\n');
    fs.writeFileSync(path.join(root, 'svc', '.env'), 'SHARED=paquete\nONLY_PKG=2\n');
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  test('el .env de la raíz gana; el del paquete completa; el entorno del proceso gana a los dos', () => {
    const env = { ONLY_PKG: 'del-proceso' };
    const lines = [];
    const warnings = [];
    const loaded = loadEnvFiles({ name: 'svc', packageFiles: ['svc/.env', 'svc/no-existe.env'], config: dotenv.config, env, root, log: l => lines.push(l), warn: w => warnings.push(w) });
    assert.deepEqual(loaded, [path.join(root, '.env'), path.join(root, 'svc', '.env')]);
    assert.equal(env.SHARED, 'raiz');
    assert.equal(env.ONLY_ROOT, '1');
    assert.equal(env.ONLY_PKG, 'del-proceso');
    // Una sola línea, con rutas relativas y sin valores.
    assert.deepEqual(lines, ['🔧 svc: variables de .env, svc/.env.']);
    assert.ok(!lines[0].includes('no-se-registra'));
    assert.deepEqual(warnings, [], 'sin servicios en la nube no hay aviso');
  });

  test('si el .env de la raíz apunta a la nube, una línea de aviso con los servicios (sin valores)', () => {
    const cloud = fs.mkdtempSync(path.join(os.tmpdir(), 'pickaroo-env-cloud-'));
    try {
      fs.writeFileSync(path.join(cloud, '.env'), [
        'MONGODB_URI=mongodb+srv://u:secreto@cluster0.example.net/db', 'SCYLLA_HOST=node-0.example.cloud',
        'REDIS_URL=rediss://default:secreto@cache.example.com:6379', 'RABBITMQ_URL=amqp://guest:guest@localhost:5672',
      ].join('\n'));
      const warnings = [];
      loadEnvFiles({ name: 'mongoAPI', config: dotenv.config, env: {}, root: cloud, log: () => {}, warn: w => warnings.push(w) });
      assert.deepEqual(warnings, ['⚠️  mongoAPI: usando el .env de la raíz: servicios en la nube (MongoDB, ScyllaDB, Redis), no el Docker local.']);
    } finally {
      fs.rmSync(cloud, { recursive: true, force: true });
    }
  });

  test('un .env de paquete con hosts de fuera no avisa (el aviso es solo por el de la raíz)', () => {
    const pkgOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'pickaroo-env-pkg-'));
    try {
      fs.mkdirSync(path.join(pkgOnly, 'svc'));
      fs.writeFileSync(path.join(pkgOnly, 'svc', '.env'), 'NEO4J_URI=neo4j+s://abc.example.io\n');
      const warnings = [];
      loadEnvFiles({ name: 'svc', packageFiles: ['svc/.env'], config: dotenv.config, env: {}, root: pkgOnly, log: () => {}, warn: w => warnings.push(w) });
      assert.deepEqual(warnings, []);
    } finally {
      fs.rmSync(pkgOnly, { recursive: true, force: true });
    }
  });

  test('sin archivos (Render) no hace nada y lo dice', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pickaroo-env-empty-'));
    try {
      const env = {};
      const lines = [];
      assert.deepEqual(loadEnvFiles({ name: 'svc', packageFiles: ['svc/.env'], config: dotenv.config, env, root: empty, log: l => lines.push(l) }), []);
      assert.deepEqual(env, {});
      assert.match(lines[0], /^🔧 svc: sin archivos \.env: solo el entorno del proceso\.$/);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  test('DOTENV_CONFIG_PATH inexistente (pruebas de integración) y PICKAROO_SKIP_DOTENV no leen nada', () => {
    for (const extra of [{ DOTENV_CONFIG_PATH: path.join(root, 'no-existe.env') }, { PICKAROO_SKIP_DOTENV: '1' }]) {
      const env = { ...extra };
      const lines = [];
      assert.deepEqual(loadEnvFiles({ name: 'svc', packageFiles: ['svc/.env'], config: dotenv.config, env, root, log: l => lines.push(l) }), []);
      assert.equal(env.SHARED, undefined);
      assert.equal(lines.length, 1);
    }
  });

  test('DOTENV_CONFIG_PATH existente: solo ese archivo', () => {
    const env = { DOTENV_CONFIG_PATH: path.join(root, 'svc', '.env') };
    loadEnvFiles({ name: 'svc', packageFiles: [], config: dotenv.config, env, root, log: () => {} });
    assert.equal(env.SHARED, 'paquete');
    assert.equal(env.ONLY_ROOT, undefined);
  });
});

test('cada servicio importa su cargador antes que cualquier otra cosa y ya no usa dotenv/config', () => {
  for (const file of ['gateway/index.js', 'services/mongoAPI/src/index.js', 'services/mongoAPI/src/migrate.js', 'services/auditAPI/src/index.js']) {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    const firstImport = text.split(/\r?\n/).find(line => line.startsWith('import '));
    assert.match(firstImport, /^import '\.\/load-env\.js';/, file);
    assert.ok(!text.includes("'dotenv/config'") && !/dotenv\.config\(/.test(text), file);
  }
});

test('remoteServices e isLocalValue: qué servicios salen de esta máquina', () => {
  assert.deepEqual(remoteServices({}), []);
  assert.deepEqual(remoteServices(undefined), []);
  assert.deepEqual(remoteServices({ MONGODB_URI: 'mongodb://admin:x@localhost:27017/db', REDIS_URL: 'redis://127.0.0.1:6379', SCYLLADB_CONTACT_POINTS: '127.0.0.1' }), []);
  assert.deepEqual(remoteServices({ NEO4J_URI: 'neo4j+s://abc.example.io', RABBITMQ_HOST: 'broker.example.com', REDIS_HOST: 'localhost', SCYLLA_HOST: '' }), ['Neo4j', 'RabbitMQ']);
  assert.equal(isLocalValue('mongodb+srv://localhost/db'), false);
  assert.equal(isLocalValue('[::1]:9042,localhost', { url: false }), true);
});
