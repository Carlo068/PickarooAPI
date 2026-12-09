// ============================================================
// Telemetría de seguridad de la cola "eventos-seguridad" (login, cuentas,
// cambios de rol y recuperación de contraseña).
//
// Cada fábrica recibe solo lo que el evento necesita y devuelve el argumento de
// emitEvent. Ninguna recibe la contraseña, el hash, el JWT ni el refresh token
// (CWE-532): lo que no entra aquí no puede acabar en la cola ni en los logs.
// auth.js e index.js emiten con estas fábricas; las pruebas arman los mismos eventos.
// ============================================================

import { CATEGORIES } from './events.js';

// Largo máximo de un correo (RFC 5321). El login rechaza lo más largo antes de buscarlo (auth.js).
export const MAX_EMAIL_LENGTH = 320;

// El correo que quedó escrito en el intento de login. Un valor sin '@' no es un correo (suele ser una
// contraseña escrita en el campo equivocado): no se guarda. Los correos normales van tal cual.
const loggedEmail = email => {
  const text = String(email ?? '').slice(0, MAX_EMAIL_LENGTH);
  return text.includes('@') ? text : '[invalid-email]';
};

// Intento de login rechazado. Mismo error para el cliente salvo la cuenta sin verificar (EMAIL_NOT_VERIFIED); el motivo real queda
// en la bitácora. `reason` es un texto fijo: nunca incluye lo que el usuario escribió.
export function loginFailedEvent({ user, valid, email, unverified = false }) {
  return {
    type: 'LOGIN_FAILED', category: CATEGORIES.SECURITY, success: false,
    actorId: user?._id ?? 'ANONYMOUS', actorRole: user?.role ?? null,
    reason: !user ? 'Correo no registrado' : !valid ? 'Contraseña incorrecta' : unverified ? 'Correo sin verificar' : 'Cuenta desactivada',
    metadata: { email: loggedEmail(email) },
  };
}

// Login rechazado por el límite de intentos (PIC-156). Sin el correo ni su hash: mismo evento para un
// correo registrado o no. `scope` dice qué contador se agotó ('ip', 'email' o ambos).
export function loginRateLimitedEvent({ scope }) {
  return {
    type: 'LOGIN_RATE_LIMITED', category: CATEGORIES.SECURITY, success: false,
    reason: 'Demasiados intentos de inicio de sesión',
    metadata: { scope: [...scope] },
  };
}

export function loginSuccessEvent({ userId, access, jti, familyId }) {
  return {
    type: 'LOGIN_SUCCESS', category: CATEGORIES.SECURITY, actorId: userId, actorRole: access.role,
    reason: access.degraded ? 'Sesión sin permisos (Neo4j no disponible)' : 'Autenticación correcta',
    metadata: { jti, familyId, permissions: access.permissions.length, stores: access.storeIds.length },
  };
}

// `admin` es el usuario autenticado que hizo el alta (null en el registro abierto).
export function userRegisteredEvent({ user, role, admin = null }) {
  return {
    type: 'USER_REGISTERED', category: CATEGORIES.ADMIN,
    actorId: admin?.id ?? user._id, actorRole: admin?.role ?? role,
    targetType: 'User', targetId: user._id,
    reason: admin ? 'Alta hecha por un administrador' : 'Registro abierto',
    metadata: { email: user.email, role },
  };
}

// Lo completa afterAccessChange (auth.js) con el objetivo (targetType 'User', targetId).
export function roleChangedEvent({ previous, role }) {
  return {
    type: 'ROLE_CHANGED', category: CATEGORIES.ADMIN,
    reason: `Rol ${previous ?? '—'} → ${role}`, metadata: { from: previous, to: role },
  };
}

// Recovery requests intentionally have no account identifier or email in the
// event: the same event shape is emitted for known, unknown and throttled input.
export function passwordRecoveryRequestedEvent() {
  return {
    type: 'PASSWORD_RECOVERY_REQUESTED', category: CATEGORIES.SECURITY,
    reason: 'Solicitud de recuperación procesada.',
  };
}

export function passwordRecoveryFailedEvent() {
  return {
    type: 'PASSWORD_RECOVERY_FAILED', category: CATEGORIES.SECURITY, success: false,
    reason: 'Solicitud de cambio de credencial no completada.',
  };
}

export function passwordRecoveryCompletedEvent({ user }) {
  return {
    type: 'PASSWORD_RECOVERY_COMPLETED', category: CATEGORIES.SECURITY,
    actorId: user._id, actorRole: user.role, targetType: 'USER', targetId: user._id,
    reason: 'Contraseña recuperada; sesiones anteriores revocadas.',
  };
}

// Solicitud de alta de tienda enviada. Solo el id: ni correo, ni RFC, ni CURP, ni datos bancarios.
// El solicitante no tiene cuenta (actorId ANONYMOUS).
export function storeApplicationSubmittedEvent({ applicationId }) {
  return {
    type: 'STORE_APPLICATION_SUBMITTED', category: CATEGORIES.ADMIN,
    targetType: 'StoreApplication', targetId: applicationId,
    reason: 'Solicitud de alta de tienda enviada',
    metadata: { applicationId: String(applicationId) },
  };
}

// Un revisor pidió la URL firmada de un documento de una solicitud (PIC-146). Quién, qué
// documento y de qué solicitud; nunca la URL ni el public_id.
export function storeApplicationDocumentAccessedEvent({ applicationId, actorId, actorRole = null, kind, branchIndex = null }) {
  return {
    type: 'STORE_APPLICATION_DOCUMENT_ACCESSED', category: CATEGORIES.ADMIN,
    actorId, actorRole,
    targetType: 'StoreApplication', targetId: applicationId,
    reason: 'Documento de solicitud de alta de tienda consultado',
    metadata: { applicationId: String(applicationId), kind, branchIndex: branchIndex ?? null },
  };
}

// Revisión de una solicitud de alta de tienda (PIC-146). Solo ids: ni motivos, ni correos, ni
// RFC. El revisor llega como actor desde la sesión (ctx.currentUser).
const reviewEvent = (type, reason) => ({ applicationId }) => ({
  type, category: CATEGORIES.ADMIN,
  targetType: 'StoreApplication', targetId: applicationId,
  reason,
  metadata: { applicationId: String(applicationId) },
});
export const storeApplicationReviewStartedEvent = reviewEvent('STORE_APPLICATION_REVIEW_STARTED', 'Revisión de solicitud de alta de tienda iniciada');
export const storeApplicationChangesRequestedEvent = reviewEvent('STORE_APPLICATION_CHANGES_REQUESTED', 'Cambios pedidos a una solicitud de alta de tienda');
export const storeApplicationRejectedEvent = reviewEvent('STORE_APPLICATION_REJECTED', 'Solicitud de alta de tienda rechazada');
export const storeApplicationApprovedEvent = reviewEvent('STORE_APPLICATION_APPROVED', 'Solicitud de alta de tienda aprobada');

// El alta de una solicitud aprobada terminó (sucursales, OWNER e invitaciones). Solo ids.
export function storeProvisionedEvent({ applicationId, storeIds = [], ownerUserId = null }) {
  return {
    type: 'STORE_PROVISIONED', category: CATEGORIES.ADMIN,
    targetType: 'StoreApplication', targetId: applicationId,
    reason: 'Tienda dada de alta a partir de una solicitud aprobada',
    metadata: { applicationId: String(applicationId), storeIds: storeIds.map(String), ownerUserId: ownerUserId == null ? null : String(ownerUserId) },
  };
}

// Invitación de tienda aceptada (PIC-149). Solo ids, rol y sucursales: ni correo ni nombre.
// `newAccount`: la aceptación eligió la contraseña (cuenta nueva o sin contraseña).
export function storeInvitationAcceptedEvent({ invitationId, applicationId, userId, role, storeIds = [], newAccount }) {
  return {
    type: 'STORE_INVITATION_ACCEPTED', category: CATEGORIES.SECURITY,
    actorId: userId, actorRole: role,
    targetType: 'StoreInvitation', targetId: invitationId,
    reason: 'Invitación de tienda aceptada',
    metadata: { invitationId: String(invitationId), applicationId: String(applicationId), role, storeIds: storeIds.map(String), newAccount: Boolean(newAccount) },
  };
}

// Intento de aceptar una invitación rechazado. Solo el código del error: el token no viaja.
export function storeInvitationAcceptFailedEvent({ code }) {
  return {
    type: 'STORE_INVITATION_ACCEPT_FAILED', category: CATEGORIES.SECURITY, success: false,
    reason: 'Aceptación de invitación de tienda rechazada',
    metadata: { code },
  };
}

// Invitación reenviada con un token nuevo por el OWNER o un ADMIN (el actor sale de la sesión).
export function storeInvitationReissuedEvent({ invitationId, applicationId }) {
  return {
    type: 'STORE_INVITATION_REISSUED', category: CATEGORIES.ADMIN,
    targetType: 'StoreInvitation', targetId: invitationId,
    reason: 'Invitación de tienda reenviada',
    metadata: { invitationId: String(invitationId), applicationId: String(applicationId) },
  };
}

export function storeOwnerChangedEvent({ storeId, storeName, userId, previousOwnerIds = [] }) {
  return {
    type: 'STORE_OWNER_CHANGED', category: CATEGORIES.ADMIN,
    targetType: 'Store', targetId: storeId,
    reason: `Propietario de ${storeName} actualizado`,
    metadata: { storeId: String(storeId), store: storeName, userId: String(userId), previousOwnerIds: previousOwnerIds.map(String) },
  };
}
