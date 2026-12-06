// Opciones de conexión a ScyllaDB derivadas del entorno. Funciones puras (reciben
// `env`) para poder probarlas sin una base de datos. Por defecto: el ScyllaDB local
// de docker-compose.yml, sin autenticación ni TLS.

import cassandra from 'cassandra-driver';

const flag = (value, fallback) => (value == null || value === '' ? fallback : ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase()));
const firstSet = (...values) => values.find(value => value != null && String(value).trim() !== '');
// Error de configuración (arranque), no de una petición GraphQL.
class ScyllaConfigError extends Error {}
// Keyspace: identificador CQL sin comillas. Centro de datos: admite también "." y "-" (AWS_US_EAST_1, dc-1).
const KEYSPACE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DATACENTER_NAME = /^[A-Za-z0-9_.-]+$/;

export function scyllaConfig(env = process.env) {
  const configuredHost = String(env.SCYLLA_HOST ?? '').trim();
  const legacyHosts = String(env.SCYLLADB_CONTACT_POINTS ?? '').trim();
  const hosts = configuredHost || legacyHosts || '127.0.0.1';
  const contactPoints = hosts.split(',').map(s => s.trim()).filter(Boolean);
  const explicitDataCenter = String(firstSet(env.SCYLLA_DATACENTER, env.SCYLLADB_DATACENTER) ?? '').trim();
  // Keep the local Compose default. Hosted endpoints auto-detect their DC unless one is supplied.
  const localDataCenter = explicitDataCenter || (configuredHost || legacyHosts ? undefined : 'datacenter1');
  const keyspace = String(firstSet(env.SCYLLA_KEYSPACE, env.SCYLLADB_KEYSPACE) ?? '').trim() || 'auditoria';

  const base = { contactPoints, protocolOptions: { port: parseInt(firstSet(env.SCYLLA_PORT, env.SCYLLADB_PORT)) || 9042 } };
  if (localDataCenter) base.localDataCenter = localDataCenter;
  // Clústeres alojados (p. ej. ScyllaDB Cloud): usuario/contraseña y TLS.
  const username = firstSet(env.SCYLLA_USERNAME, env.SCYLLADB_USERNAME);
  const password = firstSet(env.SCYLLA_PASSWORD, env.SCYLLADB_PASSWORD);
  if (username) {
    base.authProvider = new cassandra.auth.PlainTextAuthProvider(username, password ?? '');
  }
  if (flag(firstSet(env.SCYLLA_TLS, env.SCYLLADB_SSL), false)) {
    base.sslOptions = { rejectUnauthorized: flag(env.SCYLLADB_SSL_REJECT_UNAUTHORIZED, true) };
    if (env.SCYLLADB_CA_PEM) base.sslOptions.ca = env.SCYLLADB_CA_PEM.replace(/\\n/g, '\n');
  }

  const strategy = firstSet(env.SCYLLA_REPLICATION_CLASS, env.SCYLLADB_REPLICATION_CLASS) || 'SimpleStrategy';
  const rawFactor = firstSet(env.SCYLLA_REPLICATION_FACTOR, env.SCYLLADB_REPLICATION_FACTOR);
  const factor = rawFactor == null || rawFactor === '' ? 1 : Number(rawFactor);
  if (!Number.isInteger(factor) || factor < 1) {
    throw new ScyllaConfigError(`SCYLLADB_REPLICATION_FACTOR inválido: "${rawFactor}" (entero de 1 en adelante).`);
  }
  if (!['SimpleStrategy', 'NetworkTopologyStrategy'].includes(strategy)) {
    throw new ScyllaConfigError(`SCYLLADB_REPLICATION_CLASS inválido: "${strategy}" (SimpleStrategy o NetworkTopologyStrategy).`);
  }
  if (!KEYSPACE_NAME.test(keyspace)) {
    throw new ScyllaConfigError('SCYLLADB_KEYSPACE debe empezar con una letra o "_" y solo admite letras, números y "_".');
  }
  if (localDataCenter && !DATACENTER_NAME.test(localDataCenter)) {
    throw new ScyllaConfigError('SCYLLADB_DATACENTER solo admite letras, números, "_", "." y "-".');
  }
  // NetworkTopologyStrategy replica por centro de datos; SimpleStrategy por clúster.
  return {
    keyspace,
    localDataCenter,
    strategy,
    factor,
    // Los clústeres alojados pueden no permitir CREATE KEYSPACE: SCYLLADB_CREATE_KEYSPACE=false lo omite
    // (el keyspace debe existir ya).
    createKeyspace: flag(firstSet(env.SCYLLA_CREATE_KEYSPACE, env.SCYLLADB_CREATE_KEYSPACE), true),
    createKeyspaceCql: localDataCenter ? createKeyspaceCql(keyspace, strategy, factor, localDataCenter) : null,
    clientOptions: base,
  };
}

function createKeyspaceCql(keyspace, strategy, factor, localDataCenter) {
  const replication = strategy === 'NetworkTopologyStrategy'
    ? `{'class': 'NetworkTopologyStrategy', '${localDataCenter}': ${factor}}`
    : `{'class': 'SimpleStrategy', 'replication_factor': ${factor}}`;
  return `CREATE KEYSPACE IF NOT EXISTS ${keyspace} WITH replication = ${replication}`;
}

export function scyllaConfigForDataCenter(config, localDataCenter) {
  if (!DATACENTER_NAME.test(localDataCenter)) {
    throw new ScyllaConfigError('El centro de datos detectado de ScyllaDB no es válido.');
  }
  return {
    ...config,
    localDataCenter,
    createKeyspaceCql: createKeyspaceCql(config.keyspace, config.strategy, config.factor, localDataCenter),
    clientOptions: { ...config.clientOptions, localDataCenter },
  };
}

// The driver needs a local DC to initialize its normal policy. A one-shot RoundRobin
// connection lets the server identify its own DC before the steady-state client starts.
export async function detectScyllaDataCenter(config, { createClient = options => new cassandra.Client(options) } = {}) {
  const probe = createClient({
    ...config.clientOptions,
    policies: {
      ...config.clientOptions.policies,
      loadBalancing: new cassandra.policies.loadBalancing.RoundRobinPolicy(),
    },
  });
  try {
    await probe.connect();
    const result = await probe.execute('SELECT data_center FROM system.local');
    const localDataCenter = result.rows?.[0]?.data_center;
    if (!localDataCenter) throw new ScyllaConfigError('ScyllaDB no devolvió el centro de datos para la conexión.');
    return String(localDataCenter);
  } finally {
    await probe.shutdown().catch(() => {});
  }
}
