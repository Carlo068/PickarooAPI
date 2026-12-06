import test from 'node:test';
import assert from 'node:assert/strict';
import { mongoConnection, neo4jConnection, rabbitMqConnectionUrl, redisConnectionUrl } from './hosted-env.mjs';

test('MongoDB connection supports URI plus hosted database and credential fields', () => {
  assert.deepEqual(mongoConnection({
    MONGODB_URI: 'mongodb+srv://cluster.example/pickaroo',
    MONGODB_DATABASE: 'catalog',
    MONGODB_USER: 'app-user',
    MONGODB_PASSWORD: 'p@ss word',
  }), {
    uri: 'mongodb+srv://cluster.example/pickaroo',
    options: { dbName: 'catalog', user: 'app-user', pass: 'p@ss word' },
  });
});

test('Neo4j prefers USERNAME and retains legacy USER support', () => {
  assert.equal(neo4jConnection({ NEO4J_USERNAME: 'modern', NEO4J_USER: 'legacy' }).user, 'modern');
  assert.equal(neo4jConnection({ NEO4J_USER: 'legacy' }).user, 'legacy');
});

test('a complete Redis URL takes precedence over host components', () => {
  assert.equal(redisConnectionUrl({ REDIS_URL: 'rediss://url-user:url-pass@cache.example:6380', REDIS_HOST: 'ignored.example' }), 'rediss://url-user:url-pass@cache.example:6380');
});

test('Redis can be assembled from host, port, and TLS fields', () => {
  const url = new URL(redisConnectionUrl({ REDIS_HOST: 'cache.example', REDIS_PORT: '6380', REDIS_TLS: 'true', REDIS_USERNAME: 'default', REDIS_PASSWORD: 'p@ss' }));
  assert.equal(url.protocol, 'rediss:');
  assert.equal(url.hostname, 'cache.example');
  assert.equal(url.port, '6380');
  assert.equal(decodeURIComponent(url.username), 'default');
  assert.equal(decodeURIComponent(url.password), 'p@ss');
});

test('a complete RabbitMQ URL takes precedence over host components', () => {
  assert.equal(rabbitMqConnectionUrl({ RABBITMQ_URL: 'amqps://url-user:url-pass@broker.example/vhost', RABBITMQ_HOST: 'ignored.example' }), 'amqps://url-user:url-pass@broker.example/vhost');
});

test('RabbitMQ can be assembled from host fields with TLS and an escaped vhost', () => {
  const url = new URL(rabbitMqConnectionUrl({
    RABBITMQ_HOST: 'broker.example', RABBITMQ_PORT: '5671', RABBITMQ_USERNAME: 'app user',
    RABBITMQ_PASSWORD: 'p@ss', RABBITMQ_VHOST: 'pickaroo/events', RABBITMQ_TLS: 'yes',
  }));
  assert.equal(url.protocol, 'amqps:');
  assert.equal(url.hostname, 'broker.example');
  assert.equal(url.port, '5671');
  assert.equal(decodeURIComponent(url.username), 'app user');
  assert.equal(decodeURIComponent(url.password), 'p@ss');
  assert.equal(url.pathname, '/pickaroo%2Fevents');
});
