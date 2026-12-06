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
