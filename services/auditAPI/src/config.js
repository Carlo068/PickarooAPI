// RabbitMQ y Redis de auditAPI derivados del entorno (ScyllaDB: scylla-options.js). Misma regla que
// mongoAPI (services/mongoAPI/src/config.js, del que esto es copia): el nombre nuevo tiene prioridad,
// el anterior sigue funcionando y cada valor se usa sin espacios alrededor. scripts/service-config.test.js
// comprueba que las dos copias dan lo mismo. Funciones puras (reciben `env`).

import { isIP } from 'node:net';

const clean = value => (value == null ? '' : String(value).trim());
const first = (env, ...names) => names.map(name => clean(env[name])).find(Boolean) ?? '';
const flag = value => clean(value).toLowerCase() === 'true';
const enc = encodeURIComponent;

export const DEFAULT_RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';

// RABBITMQ_URL tal cual; si no, se arma con RABBITMQ_HOST/PORT/USERNAME/PASSWORD/VHOST/TLS
// (usuario, contraseña y vhost codificados). amqplib ya envía el host como SNI con amqps.
export function rabbitUrl(env = process.env) {
  const url = first(env, 'RABBITMQ_URL');
  if (url) return url;
  const host = first(env, 'RABBITMQ_HOST');
  if (!host) return DEFAULT_RABBITMQ_URL;
  const tls = flag(env.RABBITMQ_TLS);
  const port = first(env, 'RABBITMQ_PORT') || (tls ? '5671' : '5672');
  const user = first(env, 'RABBITMQ_USERNAME');
  const auth = user ? `${enc(user)}:${enc(clean(env.RABBITMQ_PASSWORD))}@` : '';
  const vhost = clean(env.RABBITMQ_VHOST);
  return `${tls ? 'amqps' : 'amqp'}://${auth}${host}:${port}${vhost ? `/${enc(vhost)}` : ''}`;
}

export const DEFAULT_REDIS_URL = 'redis://default:pickaroo123@localhost:6379';

// REDIS_URL tal cual; si no, se arma con REDIS_HOST/PORT/TLS/USERNAME (default)/PASSWORD.
export function redisUrl(env = process.env) {
  const url = first(env, 'REDIS_URL');
  if (url) return url;
  const host = first(env, 'REDIS_HOST');
  if (!host) return DEFAULT_REDIS_URL;
  const password = clean(env.REDIS_PASSWORD);
  const auth = password ? `${enc(first(env, 'REDIS_USERNAME') || 'default')}:${enc(password)}@` : '';
  return `${flag(env.REDIS_TLS) ? 'rediss' : 'redis'}://${auth}${host}:${first(env, 'REDIS_PORT') || '6379'}`;
}

// Opciones de socket para ese URL: con rediss el host va explícito como SNI. Sin él, Upstash a veces
// entrega el certificado sin la cadena intermedia y Node lo rechaza ("unable to verify the first certificate").
export function redisSocketOptions(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'rediss:' && hostname && !isIP(hostname) ? { servername: hostname } : {};
  } catch {
    return {};
  }
}
