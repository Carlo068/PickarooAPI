// ============================================================
// ACEPTACIÓN Y REENVÍO DE LAS INVITACIONES DE TIENDA (PIC-149) — reglas puras
//
// La aprobación de una solicitud (PIC-146) crea una invitación por correo: la del OWNER y una
// por empleado. Aquí viven:
//   · el estado de una invitación para aceptarla (INVITATION_NOT_FOUND, INVITATION_EXPIRED,
//     INVITATION_USED);
//   · el estado de la cuenta del correo invitado (sin cuenta, sin verificar, sin contraseña,
//     con contraseña, desactivada) y qué camino de aceptación le toca;
//   · el choque de roles (INVITATION_ROLE_CONFLICT): el rol de una cuenta es global, así que
//     una invitación solo se acepta si no cambia el rol que ya usa en otras sucursales;
//   · los datos de la aceptación (nombre, contraseña con las reglas del registro, aviso de
//     privacidad para empleados) y las vistas para GraphQL.
// El token es el mismo mecanismo que la recuperación de contraseña (PIC-141): 32 bytes
// aleatorios en base64url, solo su SHA-256 guardado (domain/store-application-review.js).
// Sin MongoDB, Neo4j ni correo: eso está en infrastructure/store-invitation-resolvers.js.
// ============================================================

import { DomainError } from './errors.js';
import { assertValidNewPassword } from './password-policy.js';
import { EMPLOYEE_PRIVACY_NOTICE } from './legal-documents.js';
import { PERMISSIONS } from './access.js';

// Límites por hora (enforceAuthRateLimit): la vista previa y la aceptación por IP; la
// aceptación también por token; el reenvío por usuario.
export const INVITATION_VIEW_IP_LIMIT = 30;
export const INVITATION_ACCEPT_IP_LIMIT = 10;
export const INVITATION_ACCEPT_TOKEN_LIMIT = 5;
export const INVITATION_REISSUE_LIMIT = 30;
// Reenvíos de una misma invitación por hora (aparte del límite por usuario).
export const INVITATION_REISSUE_ID_LIMIT = 3;
// Una aceptación ya completada responde otra vez (doble envío del formulario) durante este
// tiempo a la misma cuenta; una reclamada sin completar desde hace más que esto se da por
// abandonada y un ADMIN puede reenviarla.
export const INVITATION_RESUME_WINDOW_MS = 10 * 60_000;
export const INVITATION_NAME_MAX = 120;

// ---------- Errores ----------
export const invitationNotFoundError = () => new DomainError('La invitación no existe o ya no es válida.', 'INVITATION_NOT_FOUND');
export const invitationExpiredError = expiresAt => new DomainError('La invitación venció.', 'INVITATION_EXPIRED', { expiresAt: new Date(expiresAt).toISOString() });
export const invitationUsedError = () => new DomainError('La invitación ya se aceptó.', 'INVITATION_USED');
export const invitationAccountExistsError = () => new DomainError('Ese correo ya tiene cuenta: inicia sesión para aceptar la invitación.', 'INVITATION_ACCOUNT_EXISTS');
export const invitationEmailMismatchError = () => new DomainError('La invitación es para otro correo.', 'INVITATION_EMAIL_MISMATCH');
export const invitationStoreOwnerChangedError = storeId => new DomainError(
  'La sucursal ya tiene otro dueño.',
  'INVITATION_STORE_OWNER_CHANGED',
  { storeId: String(storeId) },
);
export const invitationRoleConflictError = (currentRole, role) => new DomainError(
  'La cuenta ya tiene otro rol que la invitación no puede cambiar.',
  'INVITATION_ROLE_CONFLICT',
  { currentRole: String(currentRole), role: String(role) },
);

// Códigos que la aceptación registra como intento fallido en la bitácora.
export const INVITATION_FAILURE_CODES = Object.freeze([
  'INVITATION_NOT_FOUND', 'INVITATION_EXPIRED', 'INVITATION_USED', 'INVITATION_ACCOUNT_EXISTS', 'INVITATION_EMAIL_MISMATCH', 'INVITATION_ROLE_CONFLICT',
  'INVITATION_STORE_OWNER_CHANGED',
]);

export const isObjectIdString = id => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id);

// ---------- Estado de la invitación ----------
export const isInvitationExpired = (invitation, now = new Date()) => new Date(invitation.expiresAt).getTime() <= now.getTime();

// El error que impide aceptar la invitación, o null si se puede. Una revocada cuenta como
// inexistente; una ya aceptada es USED aunque además haya vencido.
export function invitationStateError(invitation, now = new Date()) {
  if (!invitation || invitation.status === 'REVOKED') return invitationNotFoundError();
  if (invitation.status === 'ACCEPTED') return invitationUsedError();
  if (isInvitationExpired(invitation, now)) return invitationExpiredError(invitation.expiresAt);
  return null;
}

export function assertInvitationUsable(invitation, now = new Date()) {
  const error = invitationStateError(invitation, now);
  if (error) throw error;
}

// Aceptada pero sin terminar (Neo4j no respondió tras guardarla): la misma cuenta puede retomarla.
export const isAcceptancePending = invitation => invitation?.status === 'ACCEPTED' && !invitation.completedAt;

// La misma cuenta puede repetir la aceptación: sin terminar, o terminada hace menos de
// INVITATION_RESUME_WINDOW_MS (doble envío del formulario).
export const isAcceptanceRepeatable = (invitation, now = new Date()) => invitation?.status === 'ACCEPTED'
  && (!invitation.completedAt || now.getTime() - new Date(invitation.completedAt).getTime() < INVITATION_RESUME_WINDOW_MS);

// Reclamada y sin terminar desde hace más de INVITATION_RESUME_WINDOW_MS (el proceso cayó entre
// el reclamo y la cuenta): un ADMIN puede reenviarla con un token nuevo.
export const isAcceptanceStalled = (invitation, now = new Date()) => isAcceptancePending(invitation)
  && now.getTime() - new Date(invitation.acceptedAt ?? 0).getTime() >= INVITATION_RESUME_WINDOW_MS;

// Una invitación de OWNER solo se acepta si ninguna de sus sucursales tiene otro dueño.
// `owners`: Map storeId → [userId]. Devuelve la primera sucursal ajena, o null.
export function foreignOwnedStore(invitation, userId, owners = new Map()) {
  if (invitation.role !== 'OWNER') return null;
  for (const storeId of (invitation.storeIds ?? []).map(String)) {
    if ((owners.get(storeId) ?? []).some(id => String(id) !== String(userId))) return storeId;
  }
  return null;
}

// ---------- Cuenta del correo invitado ----------
// NONE: sin cuenta. UNVERIFIED: un registro sin verificar (nunca pudo iniciar sesión; la
// aceptación lo reemplaza: la liga del correo prueba que es de quien acepta). PASSWORDLESS:
// el OWNER que creó la aprobación. ACTIVE: cuenta con contraseña (inicia sesión y acepta).
// INACTIVE: desactivada (no se acepta por ningún camino).
// Desactivada gana sobre sin verificar: una cuenta desactivada nunca se reactiva con una liga.
export function accountStateOf(user) {
  if (!user) return 'NONE';
  if (user.isActive === false) return 'INACTIVE';
  if (user.emailVerified === false) return 'UNVERIFIED';
  return user.passwordHash ? 'ACTIVE' : 'PASSWORDLESS';
}

// Los estados en que la aceptación elige la contraseña (acceptStoreInvitation).
export const PASSWORD_STATES = Object.freeze(['NONE', 'UNVERIFIED', 'PASSWORDLESS']);
export const needsPassword = state => PASSWORD_STATES.includes(state);

// El rol de una cuenta es global (Neo4j: un solo HAS_ROLE). La invitación solo se acepta si la
// cuenta es cliente (o nueva) o ya tiene ese mismo rol: un ADMIN no se degrada y el personal de
// otra tienda no cambia de rol en sucursales cuyo dueño no lo decidió. Devuelve el rol actual
// que choca, o null.
export function invitationRoleConflict(currentRole, role) {
  if (!currentRole || currentRole === 'CUSTOMER' || currentRole === role) return null;
  return currentRole;
}

export function assertNoRoleConflict(currentRole, role) {
  const conflict = invitationRoleConflict(currentRole, role);
  if (conflict) throw invitationRoleConflictError(conflict, role);
}

// ---------- Datos de la aceptación ----------
export const privacyNoticeRequired = invitation => invitation.kind === 'EMPLOYEE';

function privacyViolations(invitation, consent) {
  if (!privacyNoticeRequired(invitation)) return [];
  if (consent?.accepted !== true) return [{ field: 'privacyNotice', rule: 'REQUIRED' }];
  if (consent.version !== EMPLOYEE_PRIVACY_NOTICE.version) return [{ field: 'privacyNotice', rule: 'LEGAL_VERSION_MISMATCH' }];
  return [];
}

function throwViolations(violations) {
  if (!violations.length) return;
  throw new DomainError('Hay datos de la aceptación que no son válidos.', 'VALIDATION_ERROR', { field: violations[0].field, violations });
}

// Aceptación con contraseña: la contraseña con las reglas del registro (PASSWORD_TOO_SHORT,
// PASSWORD_TOO_LONG), el nombre (1 a 120 caracteres) y, en empleados, el aviso de privacidad
// vigente (VALIDATION_ERROR con violations).
export function normalizeAcceptance(invitation, { name, password, privacyNotice } = {}) {
  assertValidNewPassword(password);
  const clean = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
  const violations = [];
  if (!clean) violations.push({ field: 'name', rule: 'REQUIRED' });
  else if (clean.length > INVITATION_NAME_MAX) violations.push({ field: 'name', rule: 'TOO_LONG' });
  violations.push(...privacyViolations(invitation, privacyNotice));
  throwViolations(violations);
  return { name: clean };
}

// Aceptación con una cuenta que ya existe: solo el aviso de privacidad (empleados).
export function assertPrivacyAccepted(invitation, privacyNotice) {
  throwViolations(privacyViolations(invitation, privacyNotice));
}

// Lo que la aceptación guarda en la invitación sobre el aviso de privacidad.
export const acceptedPrivacyFields = (invitation, now) => (privacyNoticeRequired(invitation)
  ? { privacyNoticeVersion: EMPLOYEE_PRIVACY_NOTICE.version, privacyNoticeAcceptedAt: now }
  : {});

// ---------- Quién ve y reenvía ----------
// Un ADMIN (store_applications:review) todas; el OWNER, las de empleados de sucursales que son
// suyas (todas las de la invitación). La del OWNER solo la reenvía un ADMIN. Devuelve null si
// puede, o la regla de FORBIDDEN ({ reason, permission?, storeId? }).
const isReviewer = actor => Boolean(actor?.permissions?.includes(PERMISSIONS.STORE_APPLICATIONS_REVIEW));
const ownedBy = actor => new Set((actor?.ownedStoreIds ?? []).map(String));

export function invitationManagementDenial(actor, invitation) {
  if (isReviewer(actor)) return null;
  if (invitation.kind !== 'EMPLOYEE') return { reason: 'PERMISSION_REQUIRED', permission: PERMISSIONS.STORE_APPLICATIONS_REVIEW };
  const owned = ownedBy(actor);
  const storeIds = (invitation.storeIds ?? []).map(String);
  const foreign = storeIds.find(id => !owned.has(id));
  if (!storeIds.length || foreign) return { reason: 'STORE_NOT_ASSIGNED', storeId: foreign ?? null };
  return null;
}

// Sucursales que ve quien consulta: null (todas) para un ADMIN; si no, las suyas.
export const visibleStoreIdsFor = actor => (isReviewer(actor) ? null : ownedBy(actor));
export const isInvitationAdmin = isReviewer;

export function storeInvitationsDenial(actor, storeId) {
  if (isReviewer(actor) || ownedBy(actor).has(String(storeId))) return null;
  return { reason: 'STORE_NOT_ASSIGNED', storeId: String(storeId) };
}

// ---------- Vistas ----------
// Vista pública de la invitación (storeInvitation(token)): la tienda, sus sucursales, el rol y
// qué pedir. `stores`: las sucursales encontradas, en el orden de la invitación.
export function invitationPreview(invitation, { stores = [], accountState = 'NONE' } = {}) {
  const byId = new Map(stores.map(s => [String(s._id), s]));
  const required = privacyNoticeRequired(invitation);
  return {
    kind: invitation.kind,
    role: invitation.role,
    email: invitation.email,
    name: invitation.name ?? null,
    tradeName: invitation.tradeName ?? null,
    stores: (invitation.storeIds ?? []).map(String).filter(id => byId.has(id)).map(id => ({ id, name: byId.get(id).name })),
    accountExists: !needsPassword(accountState),
    privacyNoticeRequired: required,
    privacyNoticeVersion: required ? EMPLOYEE_PRIVACY_NOTICE.version : null,
    expiresAt: invitation.expiresAt,
  };
}

// Vista para el OWNER o un ADMIN (storeInvitations, reissueStoreInvitation). Sin token.
// `visibleStoreIds` (Set, o null para todas): el OWNER solo ve sus sucursales.
export function invitationSummary(invitation, now = new Date(), { visibleStoreIds = null } = {}) {
  return {
    id: String(invitation._id),
    kind: invitation.kind,
    role: invitation.role,
    email: invitation.email,
    name: invitation.name ?? null,
    storeIds: (invitation.storeIds ?? []).map(String).filter(id => !visibleStoreIds || visibleStoreIds.has(id)),
    status: invitation.status,
    expired: invitation.status === 'PENDING' && isInvitationExpired(invitation, now),
    expiresAt: invitation.expiresAt,
    emailStatus: invitation.emailStatus,
    acceptedAt: invitation.acceptedAt ?? null,
    createdAt: invitation.createdAt,
  };
}
