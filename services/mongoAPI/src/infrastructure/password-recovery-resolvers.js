import { randomBytes } from 'node:crypto';
import { DomainError } from '../domain/errors.js';
import { assertValidNewPassword } from '../domain/password-policy.js';
import {
  consumePasswordRecoveryLimit, createPasswordRecoveryToken, hashPasswordRecoveryToken,
  isWellFormedPasswordRecoveryToken, isWellFormedRecoveryEmail,
  normalizeRecoveryEmail, passwordRecoveryLimitKey, PASSWORD_RECOVERY_EMAIL_LIMIT,
  PASSWORD_RECOVERY_IP_LIMIT, PASSWORD_RECOVERY_TTL_MS, PASSWORD_RESET_IP_LIMIT,
  PASSWORD_RESET_TOKEN_LIMIT,
} from '../domain/password-recovery.js';
import { clearLoginEmailLimit } from '../domain/login-rate-limit.js';
import { passwordResetPendingKey } from './session-access.js';
import { passwordRecoveryCompletedEvent, passwordRecoveryFailedEvent, passwordRecoveryRequestedEvent } from './security-events.js';

const RELEASE_GATE = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

/** Builds the shared GraphQL recovery operations with explicit infrastructure dependencies. */
export function createPasswordRecoveryResolvers({
  User,
  redisClient,
  sendEmail,
  buildEmail,
  hashPassword,
  revokeUserSessions,
  withUserLifecycleLock,
  cacheUser,
  emitEvent,
  securityCategory,
}) {
  async function allowAttempt(kind, value, limit) {
    if (!redisClient.isReady) throw new DomainError('El servicio de recuperación no está disponible temporalmente.', 'SERVICE_UNAVAILABLE', { service: 'PASSWORD_RECOVERY' });
    try {
      return await consumePasswordRecoveryLimit(redisClient, passwordRecoveryLimitKey(kind, value), limit);
    } catch {
      throw new DomainError('El servicio de recuperación no está disponible temporalmente.', 'SERVICE_UNAVAILABLE', { service: 'PASSWORD_RECOVERY' });
    }
  }

  const record = (event, ctx) => emitEvent({ ...event, category: securityCategory }, ctx);

  async function releaseGate(userId, nonce) {
    await redisClient.eval(RELEASE_GATE, { keys: [passwordResetPendingKey(userId)], arguments: [nonce] });
  }

  return {
    requestPasswordRecovery: async (_, { email }, ctx) => {
      const normalized = normalizeRecoveryEmail(email).slice(0, 320);
      const ip = String(ctx.ip || 'unknown').slice(0, 256);
      const [ipAllowed, emailAllowed] = await Promise.all([
        allowAttempt('ip', ip, PASSWORD_RECOVERY_IP_LIMIT),
        allowAttempt('email', normalized, PASSWORD_RECOVERY_EMAIL_LIMIT),
      ]);
      record(passwordRecoveryRequestedEvent(), ctx);
      if (!ipAllowed || !emailAllowed || !isWellFormedRecoveryEmail(normalized)) return { accepted: true };

      // Account lookup and mail delivery happen outside the response path, so
      // neither provider latency nor account eligibility changes the response.
      void new Promise(resolve => setImmediate(resolve)).then(async () => {
        const user = await User.findOne({ email: normalized, isActive: true }).select('_id email role');
        if (!user) return;
        const token = createPasswordRecoveryToken();
        const tokenHash = hashPasswordRecoveryToken(token);
        const expiresAt = new Date(Date.now() + PASSWORD_RECOVERY_TTL_MS);
        const stored = await User.updateOne(
          { _id: user._id, isActive: true },
          { $set: { passwordResetTokenHash: tokenHash, passwordResetExpiresAt: expiresAt } },
        );
        if (!stored.matchedCount) return;
        const content = buildEmail(token);
        void sendEmail({
          to: user.email,
          subject: 'Restablece tu contraseña de Pickaroo',
          ...content,
          idempotencyKey: `customer-password-reset:${user._id}:${tokenHash}`,
        }).catch(() => console.warn('No se pudo entregar un correo de recuperación de contraseña.'));
      }).catch(() => console.warn('No se pudo procesar una solicitud de recuperación de contraseña.'));
      return { accepted: true };
    },

    resetPassword: async (_, { token, newPassword }, ctx) => {
      assertValidNewPassword(newPassword);
      const tokenHash = hashPasswordRecoveryToken(typeof token === 'string' ? token.slice(0, 256) : '');
      const ip = String(ctx.ip || 'unknown').slice(0, 256);
      const [ipAllowed, tokenAllowed] = await Promise.all([
        allowAttempt('reset-ip', ip, PASSWORD_RESET_IP_LIMIT),
        allowAttempt('reset-token', tokenHash, PASSWORD_RESET_TOKEN_LIMIT),
      ]);
      if (!ipAllowed || !tokenAllowed || !isWellFormedPasswordRecoveryToken(token)) {
        record(passwordRecoveryFailedEvent(), ctx);
        return false;
      }

      const candidate = await User.findOne({
        passwordResetTokenHash: tokenHash,
        passwordResetExpiresAt: { $gt: new Date() },
        isActive: true,
      }).select('_id role +passwordResetTokenHash +passwordResetExpiresAt');
      if (!candidate) {
        record(passwordRecoveryFailedEvent(), ctx);
        return false;
      }

      return withUserLifecycleLock(redisClient, candidate._id, async () => {
        const current = await User.findOne({
          _id: candidate._id,
          passwordResetTokenHash: tokenHash,
          passwordResetExpiresAt: { $gt: new Date() },
          isActive: true,
        }).select('_id role email +passwordResetTokenHash +passwordResetExpiresAt');
        if (!current) {
          record(passwordRecoveryFailedEvent(), ctx);
          return false;
        }

        const gateNonce = randomBytes(24).toString('hex');
        // The per-user lifecycle lock serializes recovery, login, and refresh.
        // Replacing an existing gate lets a retry finish a prior partial failure.
        const gate = await redisClient.set(passwordResetPendingKey(current._id), gateNonce, { PX: PASSWORD_RECOVERY_TTL_MS + 60_000 });
        if (!gate) throw new DomainError('El servicio de sesiones no está disponible temporalmente.', 'SERVICE_UNAVAILABLE', { service: 'SESSIONS' });
        let credentialChanged = false;
        try {
          await revokeUserSessions(redisClient, current._id);
          const result = await User.updateOne(
            { _id: current._id, passwordResetTokenHash: tokenHash, passwordResetExpiresAt: { $gt: new Date() }, isActive: true },
            {
              $set: { passwordHash: hashPassword(newPassword) },
              $unset: { passwordResetTokenHash: 1, passwordResetExpiresAt: 1 },
            },
          );
          if (!result.modifiedCount) {
            record(passwordRecoveryFailedEvent(), ctx);
            return false;
          }
          credentialChanged = true;
          // La recuperación es la salida de una cuenta bloqueada por intentos de login (PIC-156).
          await clearLoginEmailLimit(redisClient, current.email).catch(() => {
            console.warn('No se pudo borrar el límite de intentos de login tras recuperar una contraseña.');
          });
          const refreshedUser = await User.findById(current._id);
          if (refreshedUser) await cacheUser(refreshedUser);
          record(passwordRecoveryCompletedEvent({ user: current }), ctx);
          return true;
        } catch (error) {
          record(passwordRecoveryFailedEvent(), ctx);
          throw error;
        } finally {
          if (credentialChanged) {
            await releaseGate(current._id, gateNonce).catch(() => {
              console.warn('No se pudo liberar la protección temporal de una recuperación de contraseña.');
            });
          } else {
            // A partial revocation must never reopen old sessions. A later
            // recovery attempt takes over the gate under the same account lock.
            console.warn('La protección de sesiones permanece activa mientras se reintenta la recuperación de contraseña.');
          }
        }
      }, { ttlMs: 120_000, waitMs: 5_000, service: 'PASSWORD_RECOVERY' });
    },
  };
}
