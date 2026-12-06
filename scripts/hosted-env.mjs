const truthy = value => ['true', '1', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
const firstSet = (...values) => values.find(value => value != null && String(value).trim() !== '');

const withOptionalPort = (host, port) => {
  const value = String(host ?? '').trim();
  if (!value) return '';
  return value.includes(':') && !value.startsWith('[') ? `[${value}]` : value;
};

export function mongoConnection(env = process.env) {
  const uri = String(env.MONGODB_URI ?? '').trim() || 'mongodb://localhost:27017/pickaroodb';
  const options = {};
  if (String(env.MONGODB_DATABASE ?? '').trim()) options.dbName = String(env.MONGODB_DATABASE).trim();
  const user = firstSet(env.MONGODB_USER, env.MONGODB_USERNAME);
  if (user) options.user = String(user).trim();
  if (env.MONGODB_PASSWORD != null && env.MONGODB_PASSWORD !== '') options.pass = String(env.MONGODB_PASSWORD);
  return { uri, options };
}

export function neo4jConnection(env = process.env) {
  return {
    uri: String(env.NEO4J_URI ?? '').trim() || 'bolt://localhost:7687',
    user: String(firstSet(env.NEO4J_USERNAME, env.NEO4J_USER) ?? '').trim() || 'neo4j',
    password: String(env.NEO4J_PASSWORD ?? '') || 'pickaroo123',
    database: String(env.NEO4J_DATABASE ?? '').trim() || 'neo4j',
  };
}

export function redisConnectionUrl(env = process.env, fallback = 'redis://default:pickaroo123@localhost:6379') {
  const configuredUrl = String(env.REDIS_URL ?? '').trim();
  if (configuredUrl) return configuredUrl;
  const host = withOptionalPort(env.REDIS_HOST);
  if (!host) return fallback;

  const url = new URL(`${truthy(env.REDIS_TLS) ? 'rediss' : 'redis'}://${host}`);
  if (String(env.REDIS_PORT ?? '').trim()) url.port = String(env.REDIS_PORT).trim();
  if (String(env.REDIS_USERNAME ?? '').trim()) url.username = String(env.REDIS_USERNAME).trim();
  if (env.REDIS_PASSWORD != null && env.REDIS_PASSWORD !== '') url.password = String(env.REDIS_PASSWORD);
  return url.toString();
}

export function rabbitMqConnectionUrl(env = process.env, fallback = 'amqp://guest:guest@localhost:5672') {
  const configuredUrl = String(env.RABBITMQ_URL ?? '').trim();
  if (configuredUrl) return configuredUrl;
  const host = withOptionalPort(env.RABBITMQ_HOST);
  if (!host) return fallback;

  const secure = truthy(env.RABBITMQ_TLS);
  const url = new URL(`${secure ? 'amqps' : 'amqp'}://${host}`);
  if (String(env.RABBITMQ_PORT ?? '').trim()) url.port = String(env.RABBITMQ_PORT).trim();
  if (String(env.RABBITMQ_USERNAME ?? '').trim()) url.username = String(env.RABBITMQ_USERNAME).trim();
  if (env.RABBITMQ_PASSWORD != null && env.RABBITMQ_PASSWORD !== '') url.password = String(env.RABBITMQ_PASSWORD);

  const vhost = String(env.RABBITMQ_VHOST ?? '/').trim();
  url.pathname = `/${encodeURIComponent(vhost.replace(/^\/+/, '') || '/')}`;
  return url.toString();
}
