// mongoAPI (productor de eventos, caché y sesiones) y auditAPI (consumidor, verificación de sesiones)
// deben llegar al MISMO RabbitMQ y al MISMO Redis con las mismas variables: cada uno tiene su copia
// de rabbitUrl, redisUrl y redisSocketOptions (services/*/src/config.js) y aquí se comprueba que dan lo mismo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mongoApi from '../services/mongoAPI/src/config.js';
import * as auditApi from '../services/auditAPI/src/config.js';

const SAMPLES = [
  {},
  { RABBITMQ_URL: ' amqps://u:p@broker.example.com/vh ', REDIS_URL: ' rediss://default:t@cache.example.com:6379 ' },
  { RABBITMQ_URL: '', RABBITMQ_HOST: 'broker.example.com', RABBITMQ_USERNAME: 'u s', RABBITMQ_PASSWORD: 'p@s/s:?#', RABBITMQ_VHOST: 'v/h', RABBITMQ_TLS: 'true' },
  { RABBITMQ_HOST: 'localhost', RABBITMQ_PORT: '5673', RABBITMQ_TLS: 'false' },
  { REDIS_URL: '  ', REDIS_HOST: 'cache.example.com', REDIS_PORT: '6380', REDIS_TLS: 'true', REDIS_USERNAME: 'app', REDIS_PASSWORD: 'p@ss/w:rd' },
  { REDIS_HOST: 'localhost' },
];

test('rabbitUrl, redisUrl y redisSocketOptions dan lo mismo en mongoAPI y auditAPI', () => {
  for (const env of SAMPLES) {
    assert.equal(auditApi.rabbitUrl(env), mongoApi.rabbitUrl(env), JSON.stringify(env));
    assert.equal(auditApi.redisUrl(env), mongoApi.redisUrl(env), JSON.stringify(env));
    assert.deepEqual(auditApi.redisSocketOptions(mongoApi.redisUrl(env)), mongoApi.redisSocketOptions(mongoApi.redisUrl(env)), JSON.stringify(env));
  }
  assert.equal(auditApi.DEFAULT_RABBITMQ_URL, mongoApi.DEFAULT_RABBITMQ_URL);
  assert.equal(auditApi.DEFAULT_REDIS_URL, mongoApi.DEFAULT_REDIS_URL);
});
