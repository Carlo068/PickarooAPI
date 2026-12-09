/** Build per-request metadata after Express has applied the configured proxy trust. */
export async function clientContext({ req }) {
  const resolvedIp = typeof req.ip === 'string' && req.ip.trim()
    ? req.ip.trim()
    : req.socket?.remoteAddress;

  return {
    authorization: req.headers.authorization,
    clientIp: resolvedIp || undefined,
    userAgent: req.headers['user-agent'],
  };
}
