// Conexiones de mongoAPI derivadas del entorno: el único lugar con los nombres de las variables.
// Los nombres nuevos (.env de la raíz, Render) tienen prioridad; los anteriores siguen funcionando.
// Sin nada definido: los servicios de docker-compose.yml. Cada valor se usa sin espacios alrededor.
// Funciones puras (reciben `env`): se prueban sin bases de datos (test/config.test.js).
// auditAPI tiene su copia de rabbitUrl y redisUrl (services/auditAPI/src/config.js);
// scripts/service-config.test.js comprueba que dan lo mismo.

import { isIP } from 'node:net';

const clean = value => (value == null ? '' : String(value).trim());
// El primer valor no vacío de esas variables, o ''.
const first = (env, ...names) => names.map(name => clean(env[name])).find(Boolean) ?? '';
const flag = value => clean(value).toLowerCase() === 'true';
const enc = encodeURIComponent;

// ---------- MongoDB ----------
export const DEFAULT_MONGODB_URI = 'mongodb://localhost:27017/pickaroodb';

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

// Quita "usuario:contraseña@" del URI. Las credenciales llegan hasta el último "@" antes de las
// opciones ("?..."); los hosts nunca llevan "@".
export function stripUserinfo(uri) {
  const scheme = SCHEME.exec(uri)?.[0];
  if (!scheme) return uri;
  const rest = uri.slice(scheme.length);
  const query = rest.indexOf('?');
  const at = (query < 0 ? rest : rest.slice(0, query)).lastIndexOf('@');
  return at < 0 ? uri : scheme + rest.slice(at + 1);
}

// Base del path del URI (mongodb://host/<base>?...), o ''.
export function databaseFromUri(uri) {
  const scheme = SCHEME.exec(uri)?.[0];
  if (!scheme) return '';
  const rest = stripUserinfo(uri).slice(scheme.length).split(/[?#]/)[0];
  const slash = rest.indexOf('/');
  if (slash < 0) return '';
  try { return decodeURIComponent(rest.slice(slash + 1)); } catch { return rest.slice(slash + 1); }
}

// ¿El URI trae authSource en sus opciones? (sin distinguir mayúsculas, como el driver)
const uriHasAuthSource = uri => {
  const query = uri.indexOf('?');
  return query >= 0 && uri.slice(query + 1).split('&').some(pair => pair.split('=')[0].trim().toLowerCase() === 'authsource');
};

// URI y opciones de mongoose.connect. MONGODB_DATABASE elige la base (si no, la del path del URI).
// Con MONGODB_USER y MONGODB_PASSWORD las credenciales van como opciones del driver (sin
// codificarlas en el URI) y se quitan las que el URI traiga.
// Base de autenticación: MONGODB_AUTH_SOURCE; si no, el authSource del URI; si las credenciales
// vienen de las variables y el URI no lo indica, admin (donde Atlas y el Compose crean los usuarios;
// sin esto el driver autenticaría contra dbName).
export function mongoConfig(env = process.env) {
  const rawUri = first(env, 'MONGODB_URI') || DEFAULT_MONGODB_URI;
  const database = first(env, 'MONGODB_DATABASE');
  const user = first(env, 'MONGODB_USER');
  const password = clean(env.MONGODB_PASSWORD);
  const authSource = first(env, 'MONGODB_AUTH_SOURCE');
  const options = {};
  if (database) options.dbName = database;
  const withAuth = Boolean(user && password);
  if (withAuth) options.auth = { username: user, password };
  if (authSource) options.authSource = authSource;
  else if (withAuth && !uriHasAuthSource(rawUri)) options.authSource = 'admin';
  return {
    uri: withAuth ? stripUserinfo(rawUri) : rawUri,
    options,
    dbName: database || databaseFromUri(rawUri) || undefined,
  };
}

// ---------- Neo4j ----------
// `database` undefined: la base por omisión del servidor (neo4j en el Compose y en Aura).
export function neo4jConfig(env = process.env) {
  return {
    uri: first(env, 'NEO4J_URI') || 'bolt://localhost:7687',
    user: first(env, 'NEO4J_USERNAME', 'NEO4J_USER') || 'neo4j',
    password: clean(env.NEO4J_PASSWORD) || 'pickaroo123', // el de docker-compose.yml
    database: first(env, 'NEO4J_DATABASE') || undefined,
  };
}

// ---------- RabbitMQ ----------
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

// ---------- Redis ----------
export const DEFAULT_REDIS_URL = 'redis://default:pickaroo123@localhost:6379';

// REDIS_URL tal cual; si no, se arma con REDIS_HOST/PORT/TLS/USERNAME (default)/PASSWORD.
// La app necesita Redis por TCP: UPSTASH_REDIS_REST_URL/TOKEN (REST) no se usan.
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
