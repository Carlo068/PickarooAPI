// Entorno de los procesos que lanzan las pruebas de integración (test/integration/child-env.js):
// nunca leen un .env ni heredan del shell una conexión, y todo debe apuntar a localhost.
// Hosts y claves inventados.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isolatedEnv, assertLocalOnly, hostsOf, BLANKED, NO_DOTENV } from '../test/integration/child-env.js';

const LOCAL = {
  MONGODB_URI: 'mongodb://admin:x@localhost:27017/pickaroodb_it?authSource=admin',
  REDIS_URL: 'redis://default:pickaroo123@localhost:6379/1',
  RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
  NEO4J_URI: 'bolt://localhost:7687',
  SCYLLADB_CONTACT_POINTS: '127.0.0.1',
};

describe('isolatedEnv', () => {
  test('no hereda conexiones, secretos ni la carga de .env del shell; conserva el resto', () => {
    const parent = {
      PATH: '/usr/bin', SystemRoot: 'C:\\Windows', IT_GATEWAY_URL: 'http://localhost:5000/',
      MONGODB_URI: 'mongodb+srv://u:p@cluster0.example.net/db', SCYLLA_HOST: 'node-0.example.cloud', SCYLLADB_CONTACT_POINTS: 'node-1.example.cloud',
      NEO4J_URI: 'neo4j+s://abc.example.io', REDIS_URL: 'rediss://default:t@cache.example.com:6379', RABBITMQ_URL: 'amqps://u:p@broker.example.com/v',
      UPSTASH_REDIS_REST_TOKEN: 't', JWT_SECRET: 's', DOTENV_CONFIG_PATH: '/repo/.env', PICKAROO_SKIP_DOTENV: '0', SUBGRAPH_MONGO_URL: 'https://api.example.com/graphql',
    };
    const env = isolatedEnv(parent, LOCAL);
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.SystemRoot, 'C:\\Windows');
    assert.equal(env.IT_GATEWAY_URL, 'http://localhost:5000/');
    for (const [k, v] of Object.entries(LOCAL)) assert.equal(env[k], v, k);
    for (const k of ['JWT_SECRET', 'SUBGRAPH_MONGO_URL']) assert.equal(env[k], undefined, k);
    assert.equal(env.DOTENV_CONFIG_PATH, NO_DOTENV);
    assert.equal(env.PICKAROO_SKIP_DOTENV, '1');
  });

  test('sin `extra`, ninguna conexión del shell llega al hijo', () => {
    const env = isolatedEnv({ MONGODB_URI: 'mongodb+srv://u:p@cluster0.example.net/db', NEO4J_URI: 'neo4j+s://abc.example.io', REDIS_URL: 'rediss://x@cache.example.com' });
    for (const k of ['MONGODB_URI', 'NEO4J_URI', 'REDIS_URL']) assert.equal(env[k], undefined, k);
  });

  test('los nombres de los servicios alojados quedan en blanco (dotenv no los rellena desde un .env)', () => {
    const env = isolatedEnv({ SCYLLA_HOST: 'node-0.example.cloud', REDIS_HOST: 'cache.example.com' }, LOCAL);
    for (const name of BLANKED) assert.equal(env[name], '', name);
    for (const name of ['SCYLLA_HOST', 'SCYLLA_USERNAME', 'SCYLLA_TLS', 'NEO4J_USERNAME', 'NEO4J_DATABASE', 'MONGODB_USER', 'MONGODB_PASSWORD', 'MONGODB_DATABASE', 'RABBITMQ_HOST', 'REDIS_HOST', 'UPSTASH_REDIS_REST_URL']) {
      assert.ok(BLANKED.includes(name), name);
    }
  });

  test('lo que pasa la herramienta (`extra`) tiene la última palabra, y también se vigila', () => {
    assert.throws(() => isolatedEnv({}, { ...LOCAL, MONGODB_URI: 'mongodb+srv://u:p@cluster0.example.net/db' }), /MONGODB_URI/);
    assert.throws(() => isolatedEnv({}, { SCYLLA_HOST: 'node-0.example.cloud' }), /SCYLLA_HOST/);
  });
});

describe('assertLocalOnly', () => {
  test('acepta localhost, 127.0.0.1 y ::1, y variables vacías', () => {
    assert.doesNotThrow(() => assertLocalOnly({ ...LOCAL, REDIS_HOST: '', SCYLLA_HOST: 'localhost,127.0.0.1:9042', RABBITMQ_URL: 'amqp://[::1]:5672' }));
  });

  test('rechaza cualquier host alojado (también mongodb+srv y listas con un host de fuera) sin mostrar el valor', () => {
    const cases = {
      MONGODB_URI: 'mongodb://u:secreto@localhost:27017,cluster0.example.net:27017/db',
      REDIS_URL: 'rediss://default:secreto@cache.example.com:6379',
      RABBITMQ_URL: 'amqps://u:secreto@broker.example.com/vh',
      NEO4J_URI: 'neo4j+s://abc.example.io',
      SCYLLADB_CONTACT_POINTS: '127.0.0.1,node-0.example.cloud',
      REDIS_HOST: 'cache.example.com',
      RABBITMQ_HOST: 'broker.example.com',
      SUBGRAPH_AUDIT_URL: 'https://audit.example.com/graphql',
      UPSTASH_REDIS_REST_URL: 'https://cache.example.com',
    };
    for (const [name, value] of Object.entries(cases)) {
      assert.throws(() => assertLocalOnly({ [name]: value }), err => err.message.includes(name) && !err.message.includes('secreto') && !err.message.includes('example'), name);
    }
    assert.throws(() => assertLocalOnly({ MONGODB_URI: 'mongodb+srv://localhost/db' }), /MONGODB_URI/);
  });
});

test('hostsOf: hosts de un URL (con credenciales, varios hosts, IPv6) o de una lista', () => {
  assert.deepEqual(hostsOf('mongodb://u:p@ss@Localhost:27017,127.0.0.1:27018/db?x=a@b'), ['localhost', '127.0.0.1']);
  assert.deepEqual(hostsOf('amqp://[::1]:5672/vh'), ['::1']);
  assert.deepEqual(hostsOf('node-0.example.cloud, 127.0.0.1:9042', { url: false }), ['node-0.example.cloud', '127.0.0.1']);
});
