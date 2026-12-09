import { randomUUID } from 'node:crypto';
import { DomainError } from '../domain/errors.js';

const ACQUIRE = `return redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) and 1 or 0`;
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_WAIT_MS = 5_000;

/** Redis-backed lease lock; release is token-checked so an expired lease cannot release its successor. */
// `unavailableService`: el servicio que se reporta si Redis no está listo (por omisión SESSIONS;
// los pagos y el carrito reportan el suyo).
export async function withRedisLeaseLock(redisClient, key, work, { ttlMs = DEFAULT_TTL_MS, waitMs = DEFAULT_WAIT_MS, service = 'USER_ACCESS', unavailableService = 'SESSIONS' } = {}) {
  if (!redisClient.isReady) {
    const message = unavailableService === 'SESSIONS' ? 'El servicio de sesiones no está disponible.' : 'El servicio no está disponible temporalmente.';
    throw new DomainError(message, 'SERVICE_UNAVAILABLE', { service: unavailableService });
  }
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  let acquired = 0;
  do {
    acquired = await redisClient.eval(ACQUIRE, { keys: [key], arguments: [token, String(ttlMs)] });
    if (Number(acquired) === 1) break;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 20 + Math.floor(Math.random() * 20)));
  } while (Date.now() < deadline);
  if (Number(acquired) !== 1) {
    throw new DomainError('Otra operación está actualizando la cuenta. Intenta de nuevo.', 'SERVICE_UNAVAILABLE', { service });
  }
  try {
    return await work();
  } finally {
    try {
      await redisClient.eval(RELEASE, { keys: [key], arguments: [token] });
    } catch {
      console.warn('No se pudo liberar el lock de administración de cuentas; expirará automáticamente.');
    }
  }
}
