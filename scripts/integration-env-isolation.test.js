import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { childEnv, loadConfig } from '../test/integration/stack.js';

test('integration child processes explicitly avoid the shared root .env', () => {
  const config = loadConfig();
  const env = childEnv(config, {});
  const dotEnvPath = resolve(env.DOTENV_CONFIG_PATH);
  assert.equal(dotEnvPath, resolve(tmpdir(), 'pickaroo-it-no-dotenv'));
  assert.equal(existsSync(dotEnvPath), false);
});

test('integration child processes never receive Cloudinary credentials', () => {
  const previous = process.env.CLOUDINARY_API_SECRET;
  process.env.CLOUDINARY_API_SECRET = 'real-secret';
  try {
    assert.equal(childEnv(loadConfig(), {}).CLOUDINARY_API_SECRET, undefined);
  } finally {
    if (previous === undefined) delete process.env.CLOUDINARY_API_SECRET;
    else process.env.CLOUDINARY_API_SECRET = previous;
  }
});

test('integration child processes never receive Stripe keys and forward webhooks to their own port', () => {
  const names = ['SECRET_STRIPE_KEY', 'PUBLISHABLE_STRIPE_KEY', 'STRIPE_ACCOUNTS_WEBHOOK_SECRET', 'WEBHOOKS_MONGO_URL', 'PORT_WEBHOOKS'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.SECRET_STRIPE_KEY = 'sk_test_real';
  process.env.PUBLISHABLE_STRIPE_KEY = 'pk_test_real';
  process.env.STRIPE_ACCOUNTS_WEBHOOK_SECRET = 'whsec_real';
  process.env.WEBHOOKS_MONGO_URL = 'http://127.0.0.1:4002';
  process.env.PORT_WEBHOOKS = '4002';
  try {
    const config = loadConfig();
    const env = childEnv(config, {});
    for (const name of names.slice(0, 4)) assert.equal(env[name], undefined, name);
    assert.equal(env.PORT_WEBHOOKS, String(config.ports.webhooks));
    assert.notEqual(env.PORT_WEBHOOKS, '4002');
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
