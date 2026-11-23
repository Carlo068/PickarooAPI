// Entorno de cada proceso que lanzan las pruebas de integración (la API de pruebas, el runner de
// node:test y migrate.js). Nunca lee un .env (ni el de la raíz, con los servicios alojados, ni los
// de los servicios) y nunca hereda del shell una variable de conexión: solo llegan las que pasa
// la herramienta, y todas deben apuntar a localhost. Funciones puras: scripts/integration-env.test.js.
import os from 'node:os';
import path from 'node:path';
import { hostsOf, isLocalValue } from '../../scripts/env-files.js';

export { hostsOf };

// Archivo inexistente: aunque un proceso ignorara PICKAROO_SKIP_DOTENV, no leería nada.
export const NO_DOTENV = path.join(os.tmpdir(), 'pickaroo-it-no-dotenv');

// Variables del shell que un proceso hijo nunca hereda (conexiones, secretos, puertos, carga de .env).
const NOT_INHERITED = /^(SEED_|CACHE_|MONGODB_|NEO4J_|REDIS_|UPSTASH_|REFRESH_|DRIVER_|RABBITMQ_|SCYLLA|JWT_|PORT_|SUBGRAPH_|DOTENV_CONFIG_|PICKAROO_)/i;

// Nombres de los servicios alojados (.env de la raíz) que se fijan en blanco: dotenv no pisa una
// variable ya definida y la configuración trata el valor vacío como no definido.
export const BLANKED = [
  'MONGODB_DATABASE', 'MONGODB_USER', 'MONGODB_PASSWORD', 'MONGODB_AUTH_SOURCE',
  'NEO4J_USERNAME', 'NEO4J_DATABASE',
  'SCYLLA_HOST', 'SCYLLA_PORT', 'SCYLLA_USERNAME', 'SCYLLA_PASSWORD', 'SCYLLA_KEYSPACE', 'SCYLLA_TLS', 'SCYLLA_DATACENTER',
  'SCYLLADB_USERNAME', 'SCYLLADB_PASSWORD', 'SCYLLADB_SSL', 'SCYLLADB_DATACENTER',
  'RABBITMQ_HOST', 'RABBITMQ_PORT', 'RABBITMQ_USERNAME', 'RABBITMQ_PASSWORD', 'RABBITMQ_VHOST', 'RABBITMQ_TLS',
  'REDIS_HOST', 'REDIS_PORT', 'REDIS_USERNAME', 'REDIS_PASSWORD', 'REDIS_TLS',
  'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN',
];

// Variables con un URL o una lista de hosts: si traen valor, solo pueden apuntar a esta máquina
// (isLocalValue, de scripts/env-files.js).
const URL_VARS = ['MONGODB_URI', 'REDIS_URL', 'RABBITMQ_URL', 'NEO4J_URI', 'SUBGRAPH_MONGO_URL', 'SUBGRAPH_AUDIT_URL', 'UPSTASH_REDIS_REST_URL'];
const HOST_VARS = ['SCYLLA_HOST', 'SCYLLADB_CONTACT_POINTS', 'REDIS_HOST', 'RABBITMQ_HOST'];

// Lanza si alguna conexión del entorno sale de esta máquina. El mensaje nombra la variable, no su valor.
export function assertLocalOnly(env) {
  const offenders = [];
  for (const name of [...URL_VARS, ...HOST_VARS]) {
    const value = String(env[name] ?? '').trim();
    if (!value) continue;
    if (!isLocalValue(value, { url: URL_VARS.includes(name) })) offenders.push(name);
  }
  if (offenders.length) throw new Error(`Pruebas de integración: ${offenders.join(', ')} no apunta a localhost; se cancela para no tocar servicios alojados.`);
  return env;
}

// Entorno de un proceso hijo: el del padre sin variables de conexión, sin .env y con `extra`.
export function isolatedEnv(parent, extra = {}) {
  const base = {};
  for (const [key, value] of Object.entries(parent)) if (!NOT_INHERITED.test(key)) base[key] = value;
  return assertLocalOnly({
    ...base,
    ...Object.fromEntries(BLANKED.map(name => [name, ''])),
    DOTENV_CONFIG_PATH: NO_DOTENV,
    PICKAROO_SKIP_DOTENV: '1',
    ...extra,
  });
}
