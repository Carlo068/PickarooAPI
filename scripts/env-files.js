// Qué archivos .env lee cada proceso (gateway, mongoAPI, auditAPI) y en qué orden. Lo usan los
// cargadores de cada paquete (gateway/load-env.js, services/*/src/load-env.js), que le pasan su dotenv.
//
//   1. el .env de la RAÍZ del repo (servicios alojados: Render, Atlas, Aura...), resuelto desde
//      este archivo y no desde el directorio actual;
//   2. el .env del paquete (JWT_SECRET, SEED, puertos...; auditAPI también el de mongoAPI).
// dotenv no pisa variables ya definidas: gana el entorno del proceso, luego el primer archivo que
// define la variable. Sin archivos (Render) no hace nada.
//   DOTENV_CONFIG_PATH=<ruta>  solo ese archivo (lo usan las pruebas de integración).
//   PICKAROO_SKIP_DOTENV=1     ningún archivo.
// Si el .env de la raíz apunta a servicios fuera de esta máquina, se avisa con una línea al arrancar.
import fs from 'node:fs';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const skipDotenv = value => ['1', 'true'].includes(String(value ?? '').trim().toLowerCase());

// Rutas absolutas a intentar, en orden. `packageFiles` son relativas a la raíz del repo.
export function envFiles(packageFiles, env = process.env, root = REPO_ROOT) {
  if (skipDotenv(env.PICKAROO_SKIP_DOTENV)) return [];
  const only = String(env.DOTENV_CONFIG_PATH ?? '').trim();
  if (only) return [path.resolve(only)]; // relativa al directorio actual, como dotenv/config
  return ['.env', ...packageFiles].map(file => path.join(root, file));
}

// ---------- ¿Local o en la nube? (también lo usan las pruebas de integración) ----------
export const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

// "host[:puerto]" o "[ipv6][:puerto]" → host.
const hostOf = entry => {
  const e = entry.trim();
  if (e.startsWith('[')) return e.slice(1, e.indexOf(']'));
  return e.split(':')[0];
};

// Hosts de un URL (también mongodb://u:p@h1:1,h2:2/db) o de una lista "h1,h2:9042".
export function hostsOf(value, { url = true } = {}) {
  let authority = String(value).trim();
  if (url) {
    const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(authority);
    authority = scheme ? authority.slice(scheme[0].length) : authority;
    const query = authority.indexOf('?');
    const at = (query < 0 ? authority : authority.slice(0, query)).lastIndexOf('@');
    authority = authority.slice(at + 1).split(/[/?#]/)[0];
  }
  return authority.split(',').map(hostOf).filter(Boolean).map(h => h.toLowerCase());
}

// true si el valor apunta solo a esta máquina (mongodb+srv nunca: siempre resuelve por DNS).
export function isLocalValue(value, { url = true } = {}) {
  const hosts = hostsOf(value, { url });
  return hosts.length > 0 && hosts.every(h => LOCAL_HOSTS.has(h)) && !/^mongodb\+srv:/i.test(String(value).trim());
}

// Variables de conexión de cada servicio: [servicio, variable, ¿es un URL?].
export const CONNECTION_VARS = [
  ['MongoDB', 'MONGODB_URI', true], ['Neo4j', 'NEO4J_URI', true],
  ['ScyllaDB', 'SCYLLA_HOST', false], ['ScyllaDB', 'SCYLLADB_CONTACT_POINTS', false],
  ['RabbitMQ', 'RABBITMQ_URL', true], ['RabbitMQ', 'RABBITMQ_HOST', false],
  ['Redis', 'REDIS_URL', true], ['Redis', 'REDIS_HOST', false],
];

// Servicios que esas variables mandan fuera de esta máquina, sin repetir y en orden.
export function remoteServices(vars = {}) {
  const names = CONNECTION_VARS
    .filter(([, name, url]) => String(vars[name] ?? '').trim() && !isLocalValue(vars[name], { url }))
    .map(([service]) => service);
  return [...new Set(names)];
}

// Ruta para el log: relativa al repo si está dentro (nunca se registran valores).
export function envFileLabel(file, root = REPO_ROOT) {
  const relative = path.relative(root, file);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep).join('/') : file;
}

// Carga los archivos que existan y registra UNA línea con cuáles (y otra de aviso si el .env de la
// raíz apunta a servicios en la nube). Devuelve sus rutas.
export function loadEnvFiles({ name, packageFiles = [], config, env = process.env, root = REPO_ROOT, exists = fs.existsSync, log = console.log, warn = console.warn }) {
  const loaded = envFiles(packageFiles, env, root).filter(file => exists(file));
  const rootFile = path.join(root, '.env');
  let remote = [];
  for (const file of loaded) {
    const result = config({ path: file, processEnv: env, quiet: true });
    if (file === rootFile) remote = remoteServices(result?.parsed);
  }
  const detail = loaded.length
    ? `variables de ${loaded.map(file => envFileLabel(file, root)).join(', ')}`
    : `sin archivos .env${skipDotenv(env.PICKAROO_SKIP_DOTENV) ? ' (PICKAROO_SKIP_DOTENV)' : ''}: solo el entorno del proceso`;
  log(`🔧 ${name}: ${detail}.`);
  if (remote.length) warn(`⚠️  ${name}: usando el .env de la raíz: servicios en la nube (${remote.join(', ')}), no el Docker local.`);
  return loaded;
}
