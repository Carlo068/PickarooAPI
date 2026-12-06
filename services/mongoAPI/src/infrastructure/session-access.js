export const SESSION_PREFIX = 'session:';
export const sessionKey = jti => `${SESSION_PREFIX}${jti}`;
export const userSessionsKey = userId => `user:${userId}:sessions`;
export const inactiveUserKey = userId => `user:${userId}:inactive`;

export function parseSession(raw) {
  if (!raw?.startsWith('{')) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/** An inactive-account marker denies existing JWTs even during partial session cleanup. */
export async function activeSessionForUser(redisClient, jti, userId) {
  if (!redisClient.isReady) return null;
  const [rawSession, inactive] = await redisClient.mGet([
    sessionKey(jti), inactiveUserKey(userId),
  ]);
  if (inactive) return null;
  const session = parseSession(rawSession);
  return session?.userId === String(userId) ? session : null;
}
