// Conexiones de mongoAPI derivadas del entorno (src/config.js). No abre ninguna conexión.
// Hosts y contraseñas inventados.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  mongoConfig, stripUserinfo, databaseFromUri, neo4jConfig, rabbitUrl, redisUrl, redisSocketOptions,
  DEFAULT_MONGODB_URI, DEFAULT_RABBITMQ_URL, DEFAULT_REDIS_URL,
} from '../src/config.js';

describe('mongoConfig', () => {
  test('por defecto: el MongoDB local, sin opciones', () => {
    assert.deepEqual(mongoConfig({}), { uri: DEFAULT_MONGODB_URI, options: {}, dbName: 'pickaroodb' });
  });

  test('solo MONGODB_URI (como lo pasan las pruebas de integración): el URI tal cual', () => {
    const uri = 'mongodb://admin:p%40ss@localhost:27017/pickaroodb_it?authSource=admin';
    assert.deepEqual(mongoConfig({ MONGODB_URI: uri }), { uri, options: {}, dbName: 'pickaroodb_it' });
  });

  test('MONGODB_DATABASE elige la base; si no, la del path del URI', () => {
    const c = mongoConfig({ MONGODB_URI: 'mongodb+srv://cluster0.example.net/otra?retryWrites=true', MONGODB_DATABASE: 'pickaroodb' });
    assert.equal(c.options.dbName, 'pickaroodb');
    assert.equal(c.dbName, 'pickaroodb');
    const sinBase = mongoConfig({ MONGODB_URI: 'mongodb+srv://cluster0.example.net/?retryWrites=true' });
    assert.equal(sinBase.options.dbName, undefined);
    assert.equal(sinBase.dbName, undefined);
  });

  test('MONGODB_USER y MONGODB_PASSWORD van como opciones del driver, sin codificar, y se quitan del URI', () => {
    const c = mongoConfig({
      MONGODB_URI: 'mongodb+srv://viejo:viejaClave@cluster0.example.net/?retryWrites=true&w=majority',
      MONGODB_USER: 'pickaroo_api', MONGODB_PASSWORD: 'p@ss:w/rd?#%&',
    });
    assert.equal(c.uri, 'mongodb+srv://cluster0.example.net/?retryWrites=true&w=majority');
    assert.deepEqual(c.options.auth, { username: 'pickaroo_api', password: 'p@ss:w/rd?#%&' });
    assert.ok(!c.uri.includes('viejaClave'));
  });

  test('credenciales por variables: authSource admin si el URI no lo indica (si no, el driver usaría dbName)', () => {
    const auth = { MONGODB_USER: 'u', MONGODB_PASSWORD: 'p', MONGODB_DATABASE: 'pickaroodb' };
    // URI sin SRV (Atlas estándar) y usuario del Compose: los dos viven en admin.
    assert.equal(mongoConfig({ ...auth, MONGODB_URI: 'mongodb://h1.example.net:27017,h2.example.net:27017/?replicaSet=rs0&tls=true' }).options.authSource, 'admin');
    assert.equal(mongoConfig({ ...auth, MONGODB_URI: 'mongodb://localhost:27017/pickaroodb' }).options.authSource, 'admin');
    // El authSource del URI se respeta (también en otra capitalización).
    assert.equal(mongoConfig({ ...auth, MONGODB_URI: 'mongodb://u:p@localhost:27017/db?authSource=otra' }).options.authSource, undefined);
    assert.equal(mongoConfig({ ...auth, MONGODB_URI: 'mongodb://localhost:27017/db?w=1&AUTHSOURCE=otra' }).options.authSource, undefined);
  });

  test('MONGODB_AUTH_SOURCE manda; sin credenciales por variables no se agrega authSource', () => {
    assert.equal(mongoConfig({ MONGODB_USER: 'u', MONGODB_PASSWORD: 'p', MONGODB_AUTH_SOURCE: ' pickaroodb ', MONGODB_URI: 'mongodb://h/db?authSource=admin' }).options.authSource, 'pickaroodb');
    assert.equal(mongoConfig({ MONGODB_AUTH_SOURCE: 'admin' }).options.authSource, 'admin');
    assert.equal(mongoConfig({ MONGODB_URI: 'mongodb://admin:x@localhost:27017/pickaroodb_it' }).options.authSource, undefined);
  });

  test('con solo usuario o solo contraseña no se tocan ni el URI ni las credenciales', () => {
    const uri = 'mongodb://u:p@localhost:27017/db';
    assert.deepEqual(mongoConfig({ MONGODB_URI: uri, MONGODB_USER: 'x' }), { uri, options: {}, dbName: 'db' });
    assert.deepEqual(mongoConfig({ MONGODB_URI: uri, MONGODB_PASSWORD: 'x' }), { uri, options: {}, dbName: 'db' });
  });

  test('quita los espacios alrededor de cada valor; un valor en blanco cuenta como no definido', () => {
    const c = mongoConfig({ MONGODB_URI: '  mongodb://localhost:27017/a  ', MONGODB_DATABASE: ' b ', MONGODB_USER: ' u ', MONGODB_PASSWORD: ' p ' });
    assert.equal(c.uri, 'mongodb://localhost:27017/a');
    assert.deepEqual(c.options, { dbName: 'b', auth: { username: 'u', password: 'p' }, authSource: 'admin' });
    assert.deepEqual(mongoConfig({ MONGODB_URI: '   ', MONGODB_DATABASE: '', MONGODB_USER: '', MONGODB_PASSWORD: '' }), mongoConfig({}));
  });
});

describe('stripUserinfo y databaseFromUri', () => {
  test('quita las credenciales hasta el último @ antes de las opciones', () => {
    assert.equal(stripUserinfo('mongodb://u:p@h:27017/db'), 'mongodb://h:27017/db');
    assert.equal(stripUserinfo('mongodb://u:p@ss@h1:1,h2:2/db?x=1'), 'mongodb://h1:1,h2:2/db?x=1');
    assert.equal(stripUserinfo('mongodb+srv://solo-usuario@c.example.net'), 'mongodb+srv://c.example.net');
    // Un @ en las opciones no es parte de las credenciales.
    assert.equal(stripUserinfo('mongodb://h/db?appName=a@b'), 'mongodb://h/db?appName=a@b');
    assert.equal(stripUserinfo('mongodb://u:p@h/db?appName=a@b'), 'mongodb://h/db?appName=a@b');
    assert.equal(stripUserinfo('mongodb://h:27017/db'), 'mongodb://h:27017/db');
    assert.equal(stripUserinfo('no-es-un-uri'), 'no-es-un-uri');
  });

  test('la base es el path del URI (decodificado), sin opciones', () => {
    assert.equal(databaseFromUri('mongodb://u:p@h:27017/pickaroodb?authSource=admin'), 'pickaroodb');
    assert.equal(databaseFromUri('mongodb+srv://c.example.net/?retryWrites=true'), '');
    assert.equal(databaseFromUri('mongodb+srv://c.example.net'), '');
    assert.equal(databaseFromUri('mongodb://h/mi%20base'), 'mi base');
  });
});

describe('neo4jConfig', () => {
  test('por defecto: el Neo4j de docker-compose y la base por omisión del servidor', () => {
    assert.deepEqual(neo4jConfig({}), { uri: 'bolt://localhost:7687', user: 'neo4j', password: 'pickaroo123', database: undefined });
  });

  test('NEO4J_USERNAME tiene prioridad sobre NEO4J_USER, que sigue funcionando', () => {
    assert.equal(neo4jConfig({ NEO4J_USERNAME: 'nuevo', NEO4J_USER: 'viejo' }).user, 'nuevo');
    assert.equal(neo4jConfig({ NEO4J_USER: 'viejo' }).user, 'viejo');
    assert.equal(neo4jConfig({ NEO4J_USERNAME: ' ', NEO4J_USER: 'viejo' }).user, 'viejo');
  });

  test('URI, contraseña y NEO4J_DATABASE, sin espacios alrededor', () => {
    const c = neo4jConfig({ NEO4J_URI: ' neo4j+s://abc.databases.example.io ', NEO4J_PASSWORD: ' s3cr:t@ ', NEO4J_DATABASE: ' neo4j ' });
    assert.deepEqual(c, { uri: 'neo4j+s://abc.databases.example.io', user: 'neo4j', password: 's3cr:t@', database: 'neo4j' });
    assert.equal(neo4jConfig({ NEO4J_DATABASE: '' }).database, undefined);
  });
});

describe('rabbitUrl', () => {
  test('por defecto el RabbitMQ local; RABBITMQ_URL tal cual (sin espacios) tiene prioridad', () => {
    assert.equal(rabbitUrl({}), DEFAULT_RABBITMQ_URL);
    assert.equal(rabbitUrl({ RABBITMQ_URL: ' amqps://u:p@broker.example.com/vh ', RABBITMQ_HOST: 'otro.example.com' }), 'amqps://u:p@broker.example.com/vh');
  });

  test('sin RABBITMQ_URL se arma con las partes, codificando usuario, contraseña y vhost', () => {
    assert.equal(rabbitUrl({
      RABBITMQ_HOST: 'broker.example.com', RABBITMQ_PORT: '5671', RABBITMQ_USERNAME: 'us er', RABBITMQ_PASSWORD: 'p@ss:w/rd?#',
      RABBITMQ_VHOST: 'mi/vhost', RABBITMQ_TLS: 'true',
    }), 'amqps://us%20er:p%40ss%3Aw%2Frd%3F%23@broker.example.com:5671/mi%2Fvhost');
  });

  test('puerto por omisión según TLS; sin usuario ni vhost no se agregan', () => {
    assert.equal(rabbitUrl({ RABBITMQ_HOST: 'h.example.com', RABBITMQ_TLS: 'true' }), 'amqps://h.example.com:5671');
    assert.equal(rabbitUrl({ RABBITMQ_HOST: 'localhost' }), 'amqp://localhost:5672');
    assert.equal(rabbitUrl({ RABBITMQ_HOST: 'localhost', RABBITMQ_USERNAME: 'guest' }), 'amqp://guest:@localhost:5672');
    assert.equal(rabbitUrl({ RABBITMQ_HOST: 'localhost', RABBITMQ_VHOST: '/' }), 'amqp://localhost:5672/%2F');
  });

  test('el URL armado se lee de vuelta con las mismas partes', () => {
    const url = new URL(rabbitUrl({ RABBITMQ_HOST: 'broker.example.com', RABBITMQ_USERNAME: 'u', RABBITMQ_PASSWORD: 'a b@c', RABBITMQ_VHOST: 'v h', RABBITMQ_TLS: 'true' }));
    assert.equal(url.protocol, 'amqps:');
    assert.equal(url.hostname, 'broker.example.com');
    assert.equal(decodeURIComponent(url.password), 'a b@c');
    assert.equal(decodeURIComponent(url.pathname.slice(1)), 'v h');
  });
});

describe('redisUrl', () => {
  test('por defecto el Redis Stack local; REDIS_URL tal cual (sin espacios) tiene prioridad', () => {
    assert.equal(redisUrl({}), DEFAULT_REDIS_URL);
    assert.equal(redisUrl({ REDIS_URL: ' rediss://default:t0k@cache.example.com:6379 ', REDIS_HOST: 'otro' }), 'rediss://default:t0k@cache.example.com:6379');
  });

  test('sin REDIS_URL se arma con REDIS_HOST/PORT/TLS/USERNAME/PASSWORD (usuario por omisión default)', () => {
    assert.equal(redisUrl({ REDIS_HOST: 'cache.example.com', REDIS_PORT: '6380', REDIS_TLS: 'true', REDIS_PASSWORD: 'p@ss/w:rd' }), 'rediss://default:p%40ss%2Fw%3Ard@cache.example.com:6380');
    assert.equal(redisUrl({ REDIS_HOST: 'cache.example.com', REDIS_USERNAME: 'app', REDIS_PASSWORD: 'x' }), 'redis://app:x@cache.example.com:6379');
    assert.equal(redisUrl({ REDIS_HOST: 'localhost' }), 'redis://localhost:6379');
  });

  test('UPSTASH_REDIS_REST_* (REST) no se usan: la app necesita Redis por TCP', () => {
    assert.equal(redisUrl({ UPSTASH_REDIS_REST_URL: 'https://cache.example.com', UPSTASH_REDIS_REST_TOKEN: 't' }), DEFAULT_REDIS_URL);
  });

  test('redisSocketOptions: con rediss el host va como SNI (servername); con redis, una IP o un URL inválido, nada', () => {
    assert.deepEqual(redisSocketOptions('rediss://default:t@cache.example.com:6379'), { servername: 'cache.example.com' });
    assert.deepEqual(redisSocketOptions('redis://default:pickaroo123@localhost:6379'), {});
    assert.deepEqual(redisSocketOptions('rediss://127.0.0.1:6379'), {});
    assert.deepEqual(redisSocketOptions('no es un url'), {});
  });
});
