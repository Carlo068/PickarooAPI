import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export const ROOT_ENV_PATH = fileURLToPath(new URL('../.env', import.meta.url));

export function loadRootEnv({ env = process.env, filePath = ROOT_ENV_PATH, load = dotenv.config } = {}) {
  if (!existsSync(filePath)) return false;
  const result = load({ path: filePath, processEnv: env });
  if (result.error) throw result.error;
  return true;
}
