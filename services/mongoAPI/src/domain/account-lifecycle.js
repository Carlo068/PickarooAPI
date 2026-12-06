import { DomainError } from './errors.js';

/** Keep at least one active administrator able to recover administrative access. */
export function assertAnotherActiveAdminRemains({ active, role, otherActiveAdmins }) {
  if (!active || role !== 'ADMIN' || otherActiveAdmins > 0) return;
  throw new DomainError('No se puede retirar el último administrador activo.', 'LAST_ACTIVE_ADMIN');
}

export function assertMayDeactivateAccount({ actorId, targetId, active }) {
  if (!active && String(actorId) === String(targetId)) {
    throw new DomainError('No puedes desactivar tu propia cuenta.', 'FORBIDDEN', { reason: 'CANNOT_DEACTIVATE_OWN_ACCOUNT' });
  }
}

/**
 * Reversible account lifecycle. `markInactive` is an immediate Redis deny marker;
 * the Mongo user record remains authoritative and historical documents are untouched.
 */
export async function transitionAccountActive({
  user,
  active,
  markInactive,
  clearInactive,
  revokeSessions,
  saveUser,
  cacheUser,
  emit,
}) {
  const changed = user.isActive !== active;

  if (!active) {
    // Fail closed before revoking so an interrupted cleanup cannot leave a usable session.
    await markInactive();
    const revoked = await revokeSessions();
    if (changed) {
      user.isActive = false;
      await saveUser(user);
      await cacheUser(user);
      emit({
        type: 'USER_DEACTIVATED',
        reason: 'Cuenta desactivada por administración.',
        metadata: { revokedSessions: revoked.sessions, revokedRefreshFamilies: revoked.families },
      });
    }
    if (revoked.sessions || revoked.families) {
      emit({
        type: 'SESSIONS_REVOKED',
        reason: 'Cuenta desactivada: se revocaron todas las sesiones y los refresh tokens.',
        metadata: { revoked: revoked.sessions, refreshFamilies: revoked.families },
      });
    }
    return { user, changed, revoked };
  }

  // Even a repeated activation request revokes any sessions left by an interrupted
  // earlier attempt before lifting the deny marker. Reactivation never restores tokens.
  const revoked = await revokeSessions();
  if (changed) {
    user.isActive = true;
    await saveUser(user);
    await cacheUser(user);
  }
  await clearInactive();
  if (changed) emit({
    type: 'USER_REACTIVATED',
    reason: 'Cuenta reactivada por administración; se requiere iniciar sesión de nuevo.',
  });
  return { user, changed, revoked };
}
