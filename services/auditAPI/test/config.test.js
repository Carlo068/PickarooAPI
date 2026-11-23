// RabbitMQ y Redis de auditAPI (src/config.js). La equivalencia completa con mongoAPI la comprueba
// scripts/service-config.test.js. Hosts y contraseñas inventados.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rabbitUrl, redisUrl, DEFAULT_RABBITMQ_URL, DEFAULT_REDIS_URL } from '../src/config.js';

test('rabbitUrl: por defecto el local; RABBITMQ_URL manda; si no, se arma con las partes codificadas', () => {
  assert.equal(rabbitUrl({}), DEFAULT_RABBITMQ_URL);
  assert.equal(rabbitUrl({ RABBITMQ_URL: ' amqps://u:p@broker.example.com/vh ', RABBITMQ_HOST: 'otro' }), 'amqps://u:p@broker.example.com/vh');
  assert.equal(rabbitUrl({ RABBITMQ_HOST: 'broker.example.com', RABBITMQ_USERNAME: 'u', RABBITMQ_PASSWORD: 'p@s/s', RABBITMQ_VHOST: 'v/h', RABBITMQ_TLS: 'true' }),
    'amqps://u:p%40s%2Fs@broker.example.com:5671/v%2Fh');
});

test('redisUrl: por defecto el local; REDIS_URL manda; si no, se arma con REDIS_HOST/PORT/TLS/PASSWORD', () => {
  assert.equal(redisUrl({}), DEFAULT_REDIS_URL);
  assert.equal(redisUrl({ REDIS_URL: ' rediss://default:t@cache.example.com:6379 ' }), 'rediss://default:t@cache.example.com:6379');
  assert.equal(redisUrl({ REDIS_HOST: 'cache.example.com', REDIS_TLS: 'true', REDIS_PASSWORD: 'p:w' }), 'rediss://default:p%3Aw@cache.example.com:6379');
});
