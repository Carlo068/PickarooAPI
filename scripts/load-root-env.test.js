import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRootEnv, ROOT_ENV_PATH } from './load-root-env.js';

test('the shared environment file is resolved from the repository root', () => {
  assert.equal(ROOT_ENV_PATH, join(dirname(fileURLToPath(new URL('../package.json', import.meta.url))), '.env'));
});

test('root .env fills unset values without replacing Render or shell variables', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pickaroo-env-'));
  const filePath = join(directory, '.env');
  const env = { PICKAROO_SHELL_SETTING: 'from-shell' };
  writeFileSync(filePath, 'PICKAROO_FILE_SETTING=from-file\nPICKAROO_SHELL_SETTING=from-file\n');
  try {
    assert.equal(loadRootEnv({ env, filePath }), true);
    assert.equal(env.PICKAROO_FILE_SETTING, 'from-file');
    assert.equal(env.PICKAROO_SHELL_SETTING, 'from-shell');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('missing root .env is optional for Render environments', () => {
  assert.equal(loadRootEnv({ env: {}, filePath: join(tmpdir(), 'pickaroo-env-file-does-not-exist') }), false);
});
