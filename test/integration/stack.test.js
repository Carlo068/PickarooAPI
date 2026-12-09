import { readFileSync } from 'node:fs';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { childEnv, composeEnvironmentValue, createLineBuffer, integrationRequired, loadConfig, redactor, streamingRedactor } from './stack.js';

const compose = readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8');

describe('integration harness configuration and redaction', () => {
  test('reads service credentials and arguments from the Compose environment', () => {
    assert.equal(composeEnvironmentValue(compose, 'mongodb', 'MONGO_INITDB_ROOT_USERNAME'), 'admin');
    assert.equal(composeEnvironmentValue(compose, 'rabbitmq', 'RABBITMQ_DEFAULT_PASS'), 'guest');
    assert.match(composeEnvironmentValue(compose, 'redis', 'REDIS_ARGS'), /--requirepass/);
    assert.equal(composeEnvironmentValue(compose, 'missing', 'MONGO_INITDB_ROOT_PASSWORD'), undefined);
  });

  test('uses an isolated test queue and Scylla keyspace', () => {
    const config = loadConfig();
    assert.equal(config.queue, 'pickaroo.events.it');
    assert.equal(config.scyllaKeyspace, 'pickaroo_audit_it');
    assert.ok(!config.rabbitUrl.includes('eventos-seguridad'));
  });

  test('fails required integration checks when dependencies are absent in CI', () => {
    assert.equal(integrationRequired({}), false);
    assert.equal(integrationRequired({ CI: 'true' }), true);
    assert.equal(integrationRequired({ IT_REQUIRE: '1' }), true);
    assert.equal(integrationRequired({ CI: 'false' }), false);
  });

  test('redacts every configured secret and encoded form', () => {
    const hide = redactor({ secrets: ['mongo-secret', 'p@ss word'] });
    assert.equal(hide('mongo-secret p%40ss%20word'), '*** ***');
  });

  test('redacts credentials split across output chunks', () => {
    const hide = streamingRedactor({ secrets: ['mongo-secret'] });
    const output = hide.write('prefix mongo-') + hide.write('secret suffix') + hide.end();
    assert.equal(output, 'prefix *** suffix');
  });

  test('releases complete log lines immediately while holding only a partial tail', () => {
    const hide = streamingRedactor({ secrets: ['a-long-secret-that-needs-a-streaming-overlap'] });
    assert.equal(hide.write('🌱 Seed OK: ready.\n'), '🌱 Seed OK: ready.\n');
    assert.equal(hide.end(), '');
  });

  test('preserves full log lines when redaction splits an output chunk', () => {
    const lines = [];
    const buffer = createLineBuffer(line => lines.push(line));
    buffer.write('📥 Consu');
    buffer.write('miendo la cola "pickaroo.events.it"');
    buffer.write(' hacia ScyllaDB.\n');
    buffer.flush();
    assert.deepEqual(lines, ['📥 Consumiendo la cola "pickaroo.events.it" hacia ScyllaDB.']);
  });

  test('pins the login rate limits of the test API over the developer environment', () => {
    const previous = process.env.LOGIN_RATE_LIMIT_EMAIL_MAX;
    process.env.LOGIN_RATE_LIMIT_EMAIL_MAX = '1';
    try {
      const env = childEnv(loadConfig());
      assert.equal(env.LOGIN_RATE_LIMIT_EMAIL_MAX, '3');
      assert.equal(env.LOGIN_RATE_LIMIT_IP_MAX, '1000');
    } finally {
      if (previous === undefined) delete process.env.LOGIN_RATE_LIMIT_EMAIL_MAX;
      else process.env.LOGIN_RATE_LIMIT_EMAIL_MAX = previous;
    }
  });
});
