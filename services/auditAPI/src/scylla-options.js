// Opciones de conexión a ScyllaDB derivadas del entorno. Funciones puras (reciben `env`, o una
// función que ejecuta CQL) para poder probarlas sin una base de datos. Por defecto: el ScyllaDB
// local de docker-compose.yml, sin autenticación ni TLS.
//
// Los nombres nuevos (.env de la raíz, Render) tienen prioridad; los anteriores siguen funcionando:
//   puntos de contacto  SCYLLA_HOST (lista con comas)  o SCYLLADB_CONTACT_POINTS
//   puerto              SCYLLA_PORT                    o SCYLLADB_PORT
//   usuario/contraseña  SCYLLA_USERNAME/PASSWORD       o SCYLLADB_USERNAME/PASSWORD
//   keyspace            SCYLLA_KEYSPACE                o SCYLLADB_KEYSPACE (por defecto auditoria)
//   TLS                 SCYLLA_TLS                     o SCYLLADB_SSL
//   centro de datos     SCYLLADB_DATACENTER            o SCYLLA_DATACENTER; sin ninguno se detecta al conectar.

import net from 'node:net';
import cassandra from 'cassandra-driver';

const clean = value => (value == null ? '' : String(value).trim());
const first = (env, ...names) => names.map(name => clean(env[name])).find(Boolean) ?? '';
const flag = (value, fallback) => (clean(value) === '' ? fallback : clean(value).toLowerCase() === 'true');
// Error de configuración (arranque), no de una petición GraphQL.
class ScyllaConfigError extends Error {}
ScyllaConfigError.prototype.name = 'ScyllaConfigError';
// Keyspace: identificador CQL sin comillas. Centro de datos: admite también "." y "-" (AWS_US_EAST_1, dc-1).
const KEYSPACE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DATACENTER_NAME = /^[A-Za-z0-9_.-]+$/;
const STRATEGIES = ['SimpleStrategy', 'NetworkTopologyStrategy'];

// Clústeres alojados (ScyllaDB Cloud): la primera conexión TLS tarda más que la local.
export const HOSTED_SOCKET_OPTIONS = { connectTimeout: 15_000, readTimeout: 20_000 };
// Réplicas por centro de datos de un clúster alojado si no se fija SCYLLADB_REPLICATION_FACTOR.
export const MAX_HOSTED_REPLICAS = 3;

function assertDataCenter(name, source) {
  if (!DATACENTER_NAME.test(name ?? '')) {
    throw new ScyllaConfigError(`${source} solo admite letras, números, "_", "." y "-".`);
  }
  return name;
}

// "host", "host:puerto", "[ipv6]:puerto" o una IPv6 sin corchetes → { host, port|null }.
export function splitHostPort(entry) {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
  if (bracketed) return { host: bracketed[1], port: bracketed[2] ? Number(bracketed[2]) : null };
  const hostPort = /^([^:]+):(\d+)$/.exec(entry);
  return hostPort ? { host: hostPort[1], port: Number(hostPort[2]) } : { host: entry, port: null };
}

// Puntos de contacto: si todos traen el mismo puerto, el puerto pasa a protocolOptions y quedan
// solo los hosts; si no, se dejan tal cual (el driver acepta "host:puerto").
function contactPointsOf(list, configuredPort) {
  const entries = list.split(',').map(s => s.trim()).filter(Boolean);
  const parsed = entries.map(splitHostPort);
  const ports = new Set(parsed.map(p => p.port));
  if (ports.size === 1 && !ports.has(null)) return { contactPoints: parsed.map(p => p.host), port: parsed[0].port, firstHost: parsed[0].host };
  return { contactPoints: entries, port: configuredPort, firstHost: parsed[0]?.host ?? '' };
}

export function scyllaConfig(env = process.env) {
  const { contactPoints, port, firstHost } = contactPointsOf(
    first(env, 'SCYLLA_HOST', 'SCYLLADB_CONTACT_POINTS') || '127.0.0.1',
    parseInt(first(env, 'SCYLLA_PORT', 'SCYLLADB_PORT')) || 9042,
  );
  // null: se detecta al conectar (clusterTopology).
  const localDataCenter = first(env, 'SCYLLADB_DATACENTER', 'SCYLLA_DATACENTER') || null;
  const keyspace = first(env, 'SCYLLA_KEYSPACE', 'SCYLLADB_KEYSPACE') || 'auditoria';
  const username = first(env, 'SCYLLA_USERNAME', 'SCYLLADB_USERNAME');
  const password = first(env, 'SCYLLA_PASSWORD', 'SCYLLADB_PASSWORD');
  const tls = flag(first(env, 'SCYLLA_TLS', 'SCYLLADB_SSL'), false);
  // Con TLS o credenciales se trata como clúster alojado (réplicas por centro de datos, tiempos mayores).
  const hosted = tls || Boolean(username);

  const base = { contactPoints, protocolOptions: { port } };
  if (localDataCenter) base.localDataCenter = localDataCenter;
  if (username) base.authProvider = new cassandra.auth.PlainTextAuthProvider(username, password);
  if (tls) {
    // El driver conecta por IP: sin servername no habría SNI ni se podría validar el certificado por nombre.
    // Es el host del primer punto de contacto, sin puerto (con una IP no hay SNI).
    base.sslOptions = { rejectUnauthorized: flag(env.SCYLLADB_SSL_REJECT_UNAUTHORIZED, true) };
    if (firstHost && !net.isIP(firstHost)) base.sslOptions.servername = firstHost;
  }
  if (hosted) base.socketOptions = { ...HOSTED_SOCKET_OPTIONS };

  const explicitClass = clean(env.SCYLLADB_REPLICATION_CLASS);
  const rawFactor = clean(env.SCYLLADB_REPLICATION_FACTOR);
  const factor = rawFactor === '' ? null : Number(rawFactor);
  if (factor !== null && (!Number.isInteger(factor) || factor < 1)) {
    throw new ScyllaConfigError(`SCYLLADB_REPLICATION_FACTOR inválido: "${rawFactor}" (entero de 1 en adelante).`);
  }
  if (explicitClass && !STRATEGIES.includes(explicitClass)) {
    throw new ScyllaConfigError(`SCYLLADB_REPLICATION_CLASS inválido: "${explicitClass}" (SimpleStrategy o NetworkTopologyStrategy).`);
  }
  if (!KEYSPACE_NAME.test(keyspace)) {
    throw new ScyllaConfigError('SCYLLA_KEYSPACE / SCYLLADB_KEYSPACE debe empezar con una letra o "_" y solo admite letras, números y "_".');
  }
  if (localDataCenter) assertDataCenter(localDataCenter, 'SCYLLADB_DATACENTER / SCYLLA_DATACENTER');

  return {
    keyspace,
    localDataCenter,
    hosted,
    // Sin SCYLLADB_REPLICATION_CLASS: NetworkTopologyStrategy en un clúster alojado, SimpleStrategy en el local.
    replication: { strategy: explicitClass || (hosted ? 'NetworkTopologyStrategy' : 'SimpleStrategy'), factor },
    // Los clústeres alojados pueden no permitir CREATE KEYSPACE: SCYLLADB_CREATE_KEYSPACE=false lo omite
    // (el keyspace debe existir ya).
    createKeyspace: flag(env.SCYLLADB_CREATE_KEYSPACE, true),
    clientOptions: base,
  };
}

// CREATE KEYSPACE con el centro de datos (configurado o detectado) y los nodos que tiene.
// NetworkTopologyStrategy replica por centro de datos: SCYLLADB_REPLICATION_FACTOR o min(3, nodos).
// SimpleStrategy replica por clúster: SCYLLADB_REPLICATION_FACTOR o 1 (el ScyllaDB local).
export function createKeyspaceCql(config, { dataCenter = config.localDataCenter, nodesInDc = 1 } = {}) {
  const { strategy, factor } = config.replication;
  const replication = strategy === 'NetworkTopologyStrategy'
    ? `{'class': 'NetworkTopologyStrategy', '${assertDataCenter(dataCenter, 'El centro de datos')}': ${factor ?? Math.max(1, Math.min(MAX_HOSTED_REPLICAS, nodesInDc))}}`
    : `{'class': 'SimpleStrategy', 'replication_factor': ${factor ?? 1}}`;
  return `CREATE KEYSPACE IF NOT EXISTS ${config.keyspace} WITH replication = ${replication}`;
}

// Cliente de arranque (detecta el centro de datos y crea el keyspace). Sin centro de datos configurado
// usa RoundRobinPolicy, que no necesita localDataCenter (la política por omisión sí).
export function bootstrapOptions(config) {
  if (config.localDataCenter) return { ...config.clientOptions };
  return { ...config.clientOptions, policies: { loadBalancing: new cassandra.policies.loadBalancing.RoundRobinPolicy() } };
}

// Opciones del cliente de la bitácora, con el centro de datos ya resuelto.
export const auditClientOptions = (config, dataCenter, keyspace = config.keyspace) => ({ ...config.clientOptions, localDataCenter: dataCenter, keyspace });

// Centro de datos y nodos que tiene, leídos de system.local y system.peers del MISMO nodo
// (system.peers no incluye al nodo que responde). `execute(query, pinnedHost)` devuelve el
// resultado del driver; `pinnedHost` es el queriedHost de la primera consulta.
export async function clusterTopology(execute, configuredDataCenter = null) {
  const local = await execute('SELECT data_center FROM system.local');
  const localDc = local.rows?.[0]?.data_center;
  const dataCenter = configuredDataCenter || localDc;
  if (!dataCenter) throw new ScyllaConfigError('No se pudo leer el centro de datos de system.local: define SCYLLADB_DATACENTER.');
  assertDataCenter(dataCenter, 'El centro de datos detectado');
  const peers = await execute('SELECT data_center FROM system.peers', local.info?.queriedHost);
  const nodesInDc = (localDc === dataCenter ? 1 : 0) + (peers.rows ?? []).filter(row => row.data_center === dataCenter).length;
  return { dataCenter, nodesInDc, detected: !configuredDataCenter };
}
