// ============================================================
// Límite de intentos de login (PIC-156), en Redis, por IP y por correo normalizado.
//
// Cada intento que pasa las validaciones baratas reserva un lugar en los dos contadores ANTES de
// buscar la cuenta o verificar la contraseña; un login correcto lo devuelve. Así solo cuentan los
// intentos fallidos (contraseña incorrecta, correo inexistente, cuenta sin verificar o desactivada)
// y los logins correctos de otros no bloquean a nadie. Reservar en el mismo script que revisa evita
// que muchas peticiones simultáneas pasen la revisión antes de que la primera cuente.
//
// Correo existente o no: mismo contador, mismo error (RATE_LIMITED con retryAfterSeconds) y el
// rechazo llega antes de la búsqueda, así que tampoco hay diferencia de tiempo. Las llaves llevan
// solo el SHA-256 del correo o de la IP. Ventana fija: el contador vence `windowSeconds` después
// de su primer intento fallido.
// ============================================================

import { createHash } from 'node:crypto';
import { DomainError } from './errors.js';

export const DEFAULT_LOGIN_RATE_LIMIT = Object.freeze({ ipLimit: 20, emailLimit: 8, windowSeconds: 600 });

const positiveInt = (value, fallback) => {
  const n = parseInt(value, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

// LOGIN_RATE_LIMIT_IP_MAX, LOGIN_RATE_LIMIT_EMAIL_MAX y LOGIN_RATE_LIMIT_WINDOW_SECONDS; un valor
// ausente o inválido usa el de omisión (20 por IP, 8 por correo, 600 s).
export function loginRateLimitConfig(env = process.env) {
  return {
    ipLimit: positiveInt(env.LOGIN_RATE_LIMIT_IP_MAX, DEFAULT_LOGIN_RATE_LIMIT.ipLimit),
    emailLimit: positiveInt(env.LOGIN_RATE_LIMIT_EMAIL_MAX, DEFAULT_LOGIN_RATE_LIMIT.emailLimit),
    windowSeconds: positiveInt(env.LOGIN_RATE_LIMIT_WINDOW_SECONDS, DEFAULT_LOGIN_RATE_LIMIT.windowSeconds),
  };
}

export const loginRateLimitKey = (kind, value) => `auth-login:${kind}:${createHash('sha256').update(String(value)).digest('hex')}`;

// KEYS: IP, correo. ARGV: límite por IP, límite por correo, ventana (s).
// Si algún contador ya llegó a su límite no reserva nada y devuelve { ms restantes, bloqueados }
// (bloqueados: 1 = IP, 2 = correo, 3 = ambos). Si no, suma uno a cada contador y devuelve { 0, 0 }.
export const CONSUME_LOGIN_ATTEMPT = `
local wait, blocked = 0, 0
for i = 1, 2 do
  local count = tonumber(redis.call('GET', KEYS[i]) or '0')
  if count >= tonumber(ARGV[i]) then
    local ttl = redis.call('PTTL', KEYS[i])
    if ttl < 0 then
      redis.call('EXPIRE', KEYS[i], ARGV[3])
      ttl = tonumber(ARGV[3]) * 1000
    end
    if ttl > wait then wait = ttl end
    blocked = blocked + i
  end
end
if blocked > 0 then return { wait, blocked } end
for i = 1, 2 do
  if redis.call('INCR', KEYS[i]) == 1 then redis.call('EXPIRE', KEYS[i], ARGV[3]) end
end
return { 0, 0 }`;

// Devuelve el lugar que reservó un login correcto (sin bajar de 0 ni crear llaves sin TTL).
export const REFUND_LOGIN_ATTEMPT = `
for i = 1, #KEYS do
  local count = tonumber(redis.call('GET', KEYS[i]) or '0')
  if count > 0 then redis.call('DECR', KEYS[i]) end
end
return 1`;

// Redis caído o con una respuesta inesperada: el login falla cerrado, como los demás límites de autenticación.
export const rateLimitUnavailable = () => new DomainError('El inicio de sesión no está disponible temporalmente.', 'SERVICE_UNAVAILABLE', { service: 'RATE_LIMIT' });

const SCOPES = { 1: ['ip'], 2: ['email'], 3: ['ip', 'email'] };

/**
 * Reserva un intento de login para `ip` y `email` (ya normalizado).
 * → { allowed: true, keys } o { allowed: false, retryAfterSeconds, scope: ['ip'|'email', ...] }.
 * Una respuesta inesperada de Redis es SERVICE_UNAVAILABLE (RATE_LIMIT); un error de Redis se propaga.
 */
export async function consumeLoginAttempt(redisClient, { ip, email }, limits = DEFAULT_LOGIN_RATE_LIMIT) {
  const keys = [loginRateLimitKey('ip', ip), loginRateLimitKey('email', email)];
  const reply = await redisClient.eval(CONSUME_LOGIN_ATTEMPT, {
    keys, arguments: [String(limits.ipLimit), String(limits.emailLimit), String(limits.windowSeconds)],
  });
  if (!Array.isArray(reply) || reply.length !== 2) throw rateLimitUnavailable();
  const [waitMs, blocked] = reply.map(Number);
  if (blocked === 0) return { allowed: true, keys };
  return {
    allowed: false,
    retryAfterSeconds: Math.max(Math.ceil((waitMs || 0) / 1000), 1),
    scope: SCOPES[blocked] ?? ['ip', 'email'],
  };
}

export async function refundLoginAttempt(redisClient, keys) {
  await redisClient.eval(REFUND_LOGIN_ATTEMPT, { keys, arguments: [] });
}
