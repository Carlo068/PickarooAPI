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
