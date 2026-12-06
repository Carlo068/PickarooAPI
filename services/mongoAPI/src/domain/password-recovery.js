import { createHash, randomBytes } from 'node:crypto';

export const PASSWORD_RECOVERY_TTL_MS = 30 * 60_000;
export const PASSWORD_RECOVERY_RATE_WINDOW_SECONDS = 60 * 60;
export const PASSWORD_RECOVERY_IP_LIMIT = 3;
export const PASSWORD_RECOVERY_EMAIL_LIMIT = 3;
export const PASSWORD_RESET_IP_LIMIT = 10;
export const PASSWORD_RESET_TOKEN_LIMIT = 5;

const sha256 = value => createHash('sha256').update(String(value)).digest('hex');

export function normalizeRecoveryEmail(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function isWellFormedRecoveryEmail(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 320
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function createPasswordRecoveryToken() {
  return randomBytes(32).toString('base64url');
}

export function hashPasswordRecoveryToken(token) {
  return sha256(token);
}

export function isWellFormedPasswordRecoveryToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
}

export function passwordRecoveryLimitKey(kind, value) {
  return `auth-password-recovery:${kind}:${sha256(value)}`;
}

export function isValidResetPassword(password) {
  return typeof password === 'string' && password.length >= 10 && password.length <= 1024;
}

/** Atomically increments a fixed-window counter and sets its TTL on first use. */
export async function consumePasswordRecoveryLimit(redisClient, key, limit) {
  const count = Number(await redisClient.eval(
    "local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; return count",
    { keys: [key], arguments: [String(PASSWORD_RECOVERY_RATE_WINDOW_SECONDS)] },
  ));
  return count <= limit;
}
