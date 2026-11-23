// Opciones de conexión a ScyllaDB (src/scylla-options.js). No abre ninguna conexión: la detección
// del centro de datos se prueba con una función `execute` simulada. Hosts y claves inventados.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import cassandra from 'cassandra-driver';
import { scyllaConfig, createKeyspaceCql, bootstrapOptions, auditClientOptions, clusterTopology, HOSTED_SOCKET_OPTIONS } from '../src/scylla-options.js';

const isConfigError = err => err.name === 'ScyllaConfigError';

describe('scyllaConfig', () => {
  test('por defecto: el ScyllaDB local de docker-compose (sin auth ni TLS, centro de datos por detectar)', () => {
    const c = scyllaConfig({});
    assert.deepEqual(c.clientOptions, { contactPoints: ['127.0.0.1'], protocolOptions: { port: 9042 } });
    assert.equal(c.localDataCenter, null);
    assert.equal(c.hosted, false);
    assert.equal(c.keyspace, 'auditoria');
    assert.equal(c.createKeyspace, true);
    assert.equal(createKeyspaceCql(c, { dataCenter: 'datacenter1', nodesInDc: 1 }), "CREATE KEYSPACE IF NOT EXISTS auditoria WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}");
  });

  test('nombres anteriores: puntos de contacto, puerto, datacenter y keyspace configurables', () => {
    const c = scyllaConfig({ SCYLLADB_CONTACT_POINTS: 'a.example, b.example', SCYLLADB_PORT: '19042', SCYLLADB_DATACENTER: 'AWS_US_EAST_1', SCYLLADB_KEYSPACE: 'demo' });
    assert.deepEqual(c.clientOptions.contactPoints, ['a.example', 'b.example']);
    assert.equal(c.clientOptions.protocolOptions.port, 19042);
    assert.equal(c.clientOptions.localDataCenter, 'AWS_US_EAST_1');
    assert.equal(c.localDataCenter, 'AWS_US_EAST_1');
    assert.equal(c.keyspace, 'demo');
  });

  test('nombres nuevos (SCYLLA_*) con prioridad sobre los anteriores, sin espacios alrededor', () => {
    const c = scyllaConfig({
      SCYLLA_HOST: ' node-0.cluster.example ,node-1.cluster.example ', SCYLLADB_CONTACT_POINTS: 'viejo.example',
      SCYLLA_PORT: ' 9142 ', SCYLLADB_PORT: '9042',
      SCYLLA_USERNAME: ' nuevo ', SCYLLADB_USERNAME: 'viejo', SCYLLA_PASSWORD: 'p@ss:w/rd?', SCYLLADB_PASSWORD: 'otra',
      SCYLLA_KEYSPACE: ' pickaroo ', SCYLLADB_KEYSPACE: 'auditoria',
    });
    assert.deepEqual(c.clientOptions.contactPoints, ['node-0.cluster.example', 'node-1.cluster.example']);
    assert.equal(c.clientOptions.protocolOptions.port, 9142);
    assert.equal(c.clientOptions.authProvider.username, 'nuevo');
    assert.equal(c.clientOptions.authProvider.password, 'p@ss:w/rd?');
    assert.equal(c.keyspace, 'pickaroo');
  });

  test('un nombre nuevo vacío no tapa al anterior', () => {
    const c = scyllaConfig({ SCYLLA_HOST: '  ', SCYLLADB_CONTACT_POINTS: 'viejo.example', SCYLLA_KEYSPACE: '', SCYLLADB_KEYSPACE: 'demo' });
    assert.deepEqual(c.clientOptions.contactPoints, ['viejo.example']);
    assert.equal(c.keyspace, 'demo');
  });

  test('centro de datos: SCYLLADB_DATACENTER, si no SCYLLA_DATACENTER, si no se detecta', () => {
    assert.equal(scyllaConfig({ SCYLLADB_DATACENTER: 'dc1', SCYLLA_DATACENTER: 'dc2' }).localDataCenter, 'dc1');
    assert.equal(scyllaConfig({ SCYLLA_DATACENTER: 'dc2' }).localDataCenter, 'dc2');
    assert.equal(scyllaConfig({ SCYLLADB_DATACENTER: ' ' }).localDataCenter, null);
  });

  test('usuario y contraseña: PlainTextAuthProvider; sin usuario no hay autenticación', () => {
    const { authProvider } = scyllaConfig({ SCYLLADB_USERNAME: 'scylla', SCYLLADB_PASSWORD: 'secreto' }).clientOptions;
    assert.ok(authProvider instanceof cassandra.auth.PlainTextAuthProvider);
    assert.equal(authProvider.username, 'scylla');
    assert.equal(authProvider.password, 'secreto');
    assert.equal(scyllaConfig({ SCYLLADB_PASSWORD: 'x' }).clientOptions.authProvider, undefined);
    assert.equal(scyllaConfig({ SCYLLA_USERNAME: 'scylla' }).clientOptions.authProvider.password, '');
  });

  test('TLS (SCYLLA_TLS o SCYLLADB_SSL): verifica el certificado y envía el host como SNI', () => {
    assert.deepEqual(scyllaConfig({ SCYLLA_TLS: 'true', SCYLLA_HOST: 'node-0.cluster.example,node-1.cluster.example' }).clientOptions.sslOptions,
      { rejectUnauthorized: true, servername: 'node-0.cluster.example' });
    // Con una IP no hay SNI (RFC 6066).
    assert.deepEqual(scyllaConfig({ SCYLLADB_SSL: 'true' }).clientOptions.sslOptions, { rejectUnauthorized: true });
    assert.deepEqual(scyllaConfig({ SCYLLADB_SSL: 'true', SCYLLADB_SSL_REJECT_UNAUTHORIZED: 'false' }).clientOptions.sslOptions, { rejectUnauthorized: false });
    assert.equal(scyllaConfig({ SCYLLADB_SSL: 'false' }).clientOptions.sslOptions, undefined);
    assert.equal(scyllaConfig({ SCYLLA_TLS: 'false', SCYLLADB_SSL: 'true' }).clientOptions.sslOptions, undefined, 'SCYLLA_TLS tiene prioridad');
    // El opt-out por sí solo no activa TLS.
    assert.equal(scyllaConfig({ SCYLLADB_SSL_REJECT_UNAUTHORIZED: 'false' }).clientOptions.sslOptions, undefined);
  });

  test('puntos de contacto con puerto: si todos comparten el puerto pasa a protocolOptions; el SNI va sin puerto', () => {
    const shared = scyllaConfig({ SCYLLA_TLS: 'true', SCYLLA_PORT: '9042', SCYLLA_HOST: 'node-0.cluster.example:19142, node-1.cluster.example:19142' });
    assert.deepEqual(shared.clientOptions.contactPoints, ['node-0.cluster.example', 'node-1.cluster.example']);
    assert.equal(shared.clientOptions.protocolOptions.port, 19142);
    assert.equal(shared.clientOptions.sslOptions.servername, 'node-0.cluster.example');
    // Puertos distintos (o mezclados): se dejan como host:puerto para el driver; el resto usa SCYLLA_PORT.
    const mixed = scyllaConfig({ SCYLLA_TLS: 'true', SCYLLA_PORT: '9142', SCYLLA_HOST: 'node-0.cluster.example:19142,node-1.cluster.example:19143,node-2.cluster.example' });
    assert.deepEqual(mixed.clientOptions.contactPoints, ['node-0.cluster.example:19142', 'node-1.cluster.example:19143', 'node-2.cluster.example']);
    assert.equal(mixed.clientOptions.protocolOptions.port, 9142);
    assert.equal(mixed.clientOptions.sslOptions.servername, 'node-0.cluster.example');
  });

  test('con una IP (también con puerto o IPv6) como primer punto de contacto no se envía SNI', () => {
    for (const host of ['10.0.0.1:9042,node-1.cluster.example:9042', '10.0.0.1', '[::1]:9042']) {
      const { sslOptions } = scyllaConfig({ SCYLLA_TLS: 'true', SCYLLA_HOST: host }).clientOptions;
      assert.deepEqual(sslOptions, { rejectUnauthorized: true }, host);
    }
    assert.deepEqual(scyllaConfig({ SCYLLA_HOST: '[::1]:9043' }).clientOptions.contactPoints, ['::1']);
  });

  test('clúster alojado (TLS o credenciales): tiempos de conexión y lectura mayores; el local no cambia', () => {
    assert.equal(scyllaConfig({ SCYLLA_TLS: 'true' }).hosted, true);
    assert.equal(scyllaConfig({ SCYLLA_USERNAME: 'scylla' }).hosted, true);
    assert.deepEqual(scyllaConfig({ SCYLLA_TLS: 'true' }).clientOptions.socketOptions, HOSTED_SOCKET_OPTIONS);
    assert.equal(scyllaConfig({}).clientOptions.socketOptions, undefined);
    assert.ok(HOSTED_SOCKET_OPTIONS.connectTimeout >= 15_000 && HOSTED_SOCKET_OPTIONS.readTimeout >= 20_000);
  });

  test('SCYLLADB_CREATE_KEYSPACE=false omite la creación del keyspace', () => {
    assert.equal(scyllaConfig({ SCYLLADB_CREATE_KEYSPACE: 'false' }).createKeyspace, false);
    assert.equal(scyllaConfig({ SCYLLADB_CREATE_KEYSPACE: 'true' }).createKeyspace, true);
  });

  test('rechaza una estrategia desconocida y nombres con caracteres peligrosos', () => {
    assert.throws(() => scyllaConfig({ SCYLLADB_REPLICATION_CLASS: 'Otra' }), /SCYLLADB_REPLICATION_CLASS/);
    assert.throws(() => scyllaConfig({ SCYLLADB_KEYSPACE: 'x; DROP KEYSPACE y' }), /SCYLLADB_KEYSPACE/);
    assert.throws(() => scyllaConfig({ SCYLLA_KEYSPACE: 'x; DROP KEYSPACE y' }), /SCYLLA_KEYSPACE/);
    assert.throws(() => scyllaConfig({ SCYLLADB_DATACENTER: "dc1'}; DROP" }), /SCYLLADB_DATACENTER/);
    assert.throws(() => scyllaConfig({ SCYLLA_DATACENTER: "dc1'}; DROP" }), /SCYLLA_DATACENTER/);
  });

  test('el keyspace es un identificador CQL (sin punto ni guion, sin empezar con número); el datacenter puede llevar - y .', () => {
    for (const bad of ['1audit', 'pickaroo-audit', 'pickaroo.audit']) assert.throws(() => scyllaConfig({ SCYLLADB_KEYSPACE: bad }), /SCYLLADB_KEYSPACE/, bad);
    assert.equal(scyllaConfig({ SCYLLADB_KEYSPACE: '_audit2' }).keyspace, '_audit2');
    assert.equal(scyllaConfig({ SCYLLADB_DATACENTER: 'dc-1.eu' }).clientOptions.localDataCenter, 'dc-1.eu');
  });

  test('SCYLLADB_REPLICATION_FACTOR no numérico, decimal o menor que 1 lanza ScyllaConfigError', () => {
    for (const bad of ['abc', '0', '-1', '1.5', '2x']) assert.throws(() => scyllaConfig({ SCYLLADB_REPLICATION_FACTOR: bad }), isConfigError, bad);
    assert.equal(scyllaConfig({ SCYLLADB_REPLICATION_FACTOR: '' }).replication.factor, null);
  });
});

describe('createKeyspaceCql', () => {
  const cql = (env, topology) => createKeyspaceCql(scyllaConfig(env), topology);

  test('local (sin TLS ni credenciales): SimpleStrategy con factor 1 o SCYLLADB_REPLICATION_FACTOR', () => {
    assert.match(cql({}, { dataCenter: 'datacenter1', nodesInDc: 3 }), /\{'class': 'SimpleStrategy', 'replication_factor': 1\}$/);
    assert.match(cql({ SCYLLADB_REPLICATION_FACTOR: '3' }, { dataCenter: 'datacenter1', nodesInDc: 1 }), /'replication_factor': 3\}$/);
  });

  test('alojado: NetworkTopologyStrategy en el centro de datos detectado con min(3, nodos)', () => {
    const hosted = { SCYLLA_TLS: 'true', SCYLLA_USERNAME: 'scylla', SCYLLA_KEYSPACE: 'pickaroo' };
    assert.equal(cql(hosted, { dataCenter: 'AWS_US_EAST_1', nodesInDc: 3 }), "CREATE KEYSPACE IF NOT EXISTS pickaroo WITH replication = {'class': 'NetworkTopologyStrategy', 'AWS_US_EAST_1': 3}");
    assert.match(cql(hosted, { dataCenter: 'AWS_US_EAST_1', nodesInDc: 5 }), /'AWS_US_EAST_1': 3\}$/);
    assert.match(cql(hosted, { dataCenter: 'AWS_US_EAST_1', nodesInDc: 1 }), /'AWS_US_EAST_1': 1\}$/);
    assert.match(cql(hosted, { dataCenter: 'AWS_US_EAST_1', nodesInDc: 0 }), /'AWS_US_EAST_1': 1\}$/);
    assert.match(cql({ ...hosted, SCYLLADB_REPLICATION_FACTOR: '2' }, { dataCenter: 'dc1', nodesInDc: 3 }), /'dc1': 2\}$/);
  });

  test('SCYLLADB_REPLICATION_CLASS manda sobre la regla local/alojado', () => {
    assert.match(cql({ SCYLLA_TLS: 'true', SCYLLADB_REPLICATION_CLASS: 'SimpleStrategy' }, { dataCenter: 'dc1', nodesInDc: 3 }), /'SimpleStrategy', 'replication_factor': 1\}$/);
    const c = scyllaConfig({ SCYLLADB_REPLICATION_CLASS: 'NetworkTopologyStrategy', SCYLLADB_REPLICATION_FACTOR: '3', SCYLLADB_DATACENTER: 'dc1' });
    assert.match(createKeyspaceCql(c), /\{'class': 'NetworkTopologyStrategy', 'dc1': 3\}$/);
  });

  test('un centro de datos detectado con caracteres peligrosos no llega al CQL', () => {
    assert.throws(() => cql({ SCYLLA_TLS: 'true' }, { dataCenter: "dc'}; DROP", nodesInDc: 1 }), isConfigError);
  });
});

describe('opciones de los clientes', () => {
  test('sin centro de datos el cliente de arranque usa RoundRobinPolicy (no necesita localDataCenter)', () => {
    const options = bootstrapOptions(scyllaConfig({}));
    assert.ok(options.policies.loadBalancing instanceof cassandra.policies.loadBalancing.RoundRobinPolicy);
    assert.equal(options.localDataCenter, undefined);
  });

  test('con centro de datos configurado, la política por omisión con ese centro de datos', () => {
    const options = bootstrapOptions(scyllaConfig({ SCYLLADB_DATACENTER: 'dc1' }));
    assert.equal(options.policies, undefined);
    assert.equal(options.localDataCenter, 'dc1');
  });

  test('el cliente de la bitácora lleva el centro de datos resuelto y el keyspace', () => {
    const options = auditClientOptions(scyllaConfig({ SCYLLA_KEYSPACE: 'pickaroo' }), 'AWS_US_EAST_1');
    assert.equal(options.localDataCenter, 'AWS_US_EAST_1');
    assert.equal(options.keyspace, 'pickaroo');
    assert.equal(options.policies, undefined);
  });
});

describe('clusterTopology', () => {
  // Respuestas simuladas del driver; registra a qué nodo se fijó cada consulta.
  const fakeExecute = (localDc, peerDcs, calls = []) => async (query, pinnedHost) => {
    calls.push({ query, pinnedHost });
    if (query.includes('system.local')) return { rows: localDc ? [{ data_center: localDc }] : [], info: { queriedHost: '10.0.0.1:9042' } };
    return { rows: peerDcs.map(dc => ({ data_center: dc })), info: { queriedHost: pinnedHost } };
  };

  test('detecta el centro de datos del nodo y cuenta sus nodos (system.local + system.peers)', async () => {
    const calls = [];
    const topology = await clusterTopology(fakeExecute('AWS_US_EAST_1', ['AWS_US_EAST_1', 'AWS_US_EAST_1', 'OTRO'], calls));
    assert.deepEqual(topology, { dataCenter: 'AWS_US_EAST_1', nodesInDc: 3, detected: true });
    // system.peers se consulta en el mismo nodo que respondió system.local (no se lista a sí mismo).
    assert.equal(calls[1].pinnedHost, '10.0.0.1:9042');
  });

  test('el local de docker-compose: un nodo, datacenter1', async () => {
    assert.deepEqual(await clusterTopology(fakeExecute('datacenter1', [])), { dataCenter: 'datacenter1', nodesInDc: 1, detected: true });
  });

  test('con centro de datos configurado cuenta los nodos de ese centro de datos', async () => {
    assert.deepEqual(await clusterTopology(fakeExecute('dc1', ['dc2', 'dc2']), 'dc2'), { dataCenter: 'dc2', nodesInDc: 2, detected: false });
  });

  test('sin centro de datos en system.local, o con uno inválido, lanza ScyllaConfigError', async () => {
    await assert.rejects(clusterTopology(fakeExecute(null, [])), isConfigError);
    await assert.rejects(clusterTopology(fakeExecute("dc'; DROP", [])), isConfigError);
  });
});
