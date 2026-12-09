// Reglas puras de la aceptación y el reenvío de invitaciones de tienda (PIC-149): estado de la
// invitación, estado de la cuenta del correo invitado, choque de roles, datos de la aceptación
// (contraseña con las reglas del registro, nombre, aviso de privacidad para empleados), quién
// ve y reenvía, y las vistas. Sin bases de datos.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ERROR_CODES } from '../../src/domain/errors.js';
import { EMPLOYEE_PRIVACY_NOTICE } from '../../src/domain/legal-documents.js';
import { PERMISSIONS } from '../../src/domain/access.js';
import {
  accountStateOf, acceptedPrivacyFields, foreignOwnedStore, isAcceptanceRepeatable, isAcceptanceStalled, visibleStoreIdsFor, assertPrivacyAccepted, invitationManagementDenial, invitationPreview, invitationRoleConflict,
  invitationStateError, invitationSummary, isAcceptancePending, needsPassword, normalizeAcceptance, storeInvitationsDenial,
} from '../../src/domain/store-invitations.js';

const NOW = new Date('2026-12-08T12:00:00.000Z');
const LATER = new Date(NOW.getTime() + 60_000);
const EARLIER = new Date(NOW.getTime() - 60_000);
const S1 = 'a'.repeat(24);
const S2 = 'b'.repeat(24);
const employee = (over = {}) => ({ _id: 'c'.repeat(24), kind: 'EMPLOYEE', role: 'STAFF', email: 'e@x.test', name: 'Eva', storeIds: [S1, S2], status: 'PENDING', expiresAt: LATER, emailStatus: 'SENT', createdAt: EARLIER, ...over });
const owner = (over = {}) => employee({ kind: 'OWNER', role: 'OWNER', ...over });
const code = fn => { try { fn(); } catch (e) { return e.extensions; } return null; };

describe('estado de la invitación', () => {
  test('inexistente o revocada: INVITATION_NOT_FOUND; aceptada: INVITATION_USED; vencida: INVITATION_EXPIRED con expiresAt', () => {
    assert.equal(invitationStateError(null, NOW).extensions.code, 'INVITATION_NOT_FOUND');
    assert.equal(invitationStateError(employee({ status: 'REVOKED' }), NOW).extensions.code, 'INVITATION_NOT_FOUND');
    assert.equal(invitationStateError(employee({ status: 'ACCEPTED', expiresAt: EARLIER }), NOW).extensions.code, 'INVITATION_USED');
    assert.deepEqual(invitationStateError(employee({ expiresAt: EARLIER }), NOW).extensions, { code: 'INVITATION_EXPIRED', expiresAt: EARLIER.toISOString() });
    assert.equal(invitationStateError(employee({ expiresAt: NOW }), NOW).extensions.code, 'INVITATION_EXPIRED', 'vence justo en expiresAt');
    assert.equal(invitationStateError(employee(), NOW), null);
  });

  test('aceptación a medias: ACCEPTED sin completedAt', () => {
    assert.equal(isAcceptancePending(employee({ status: 'ACCEPTED', completedAt: null })), true);
    assert.equal(isAcceptancePending(employee({ status: 'ACCEPTED', completedAt: NOW })), false);
    assert.equal(isAcceptancePending(employee()), false);
    assert.equal(isAcceptancePending(null), false);
  });

  test('repetible: sin terminar, o terminada hace menos de 10 min; abandonada: sin terminar hace 10 min o más', () => {
    const MIN = 60_000;
    assert.equal(isAcceptanceRepeatable(employee({ status: 'ACCEPTED', completedAt: null }), NOW), true);
    assert.equal(isAcceptanceRepeatable(employee({ status: 'ACCEPTED', completedAt: new Date(NOW - 9 * MIN) }), NOW), true);
    assert.equal(isAcceptanceRepeatable(employee({ status: 'ACCEPTED', completedAt: new Date(NOW - 10 * MIN) }), NOW), false);
    assert.equal(isAcceptanceRepeatable(employee(), NOW), false);
    assert.equal(isAcceptanceStalled(employee({ status: 'ACCEPTED', completedAt: null, acceptedAt: new Date(NOW - 10 * MIN) }), NOW), true);
    assert.equal(isAcceptanceStalled(employee({ status: 'ACCEPTED', completedAt: null, acceptedAt: new Date(NOW - 9 * MIN) }), NOW), false);
    assert.equal(isAcceptanceStalled(employee({ status: 'ACCEPTED', completedAt: NOW, acceptedAt: new Date(NOW - 60 * MIN) }), NOW), false);
  });

  test('OWNER: la primera sucursal con otro dueño; el mismo usuario o un empleado no chocan', () => {
    const owners = new Map([[S2, ['u-otro']], [S1, ['u1']]]);
    assert.equal(foreignOwnedStore(owner(), 'u1', owners), S2);
    assert.equal(foreignOwnedStore(owner(), 'u1', new Map([[S1, ['u1']]])), null);
    assert.equal(foreignOwnedStore(employee(), 'u1', owners), null);
    assert.equal(foreignOwnedStore(owner(), 'u1', new Map()), null);
  });

  test('los códigos nuevos están en el catálogo con sus campos', () => {
    assert.deepEqual(ERROR_CODES.INVITATION_EXPIRED.fields, ['expiresAt']);
    assert.deepEqual(ERROR_CODES.INVITATION_ROLE_CONFLICT.fields, ['currentRole', 'role']);
    assert.deepEqual(ERROR_CODES.INVITATION_STORE_OWNER_CHANGED.fields, ['storeId']);
    for (const c of ['INVITATION_NOT_FOUND', 'INVITATION_USED', 'INVITATION_ACCOUNT_EXISTS', 'INVITATION_EMAIL_MISMATCH']) assert.deepEqual(ERROR_CODES[c].fields, [], c);
  });
});

describe('cuenta del correo invitado', () => {
  test('sin cuenta, sin verificar, sin contraseña, con contraseña, desactivada', () => {
    assert.equal(accountStateOf(null), 'NONE');
    assert.equal(accountStateOf({ emailVerified: false, passwordHash: 'scrypt$x$y' }), 'UNVERIFIED');
    assert.equal(accountStateOf({ emailVerified: true }), 'PASSWORDLESS');
    assert.equal(accountStateOf({}), 'PASSWORDLESS', 'sin el campo vale el valor por omisión (verificada)');
    assert.equal(accountStateOf({ emailVerified: true, passwordHash: 'scrypt$x$y' }), 'ACTIVE');
    assert.equal(accountStateOf({ isActive: false }), 'INACTIVE');
    assert.equal(accountStateOf({ isActive: false, emailVerified: false }), 'INACTIVE', 'desactivada gana sobre sin verificar');
  });

  test('eligen contraseña: sin cuenta, sin verificar y sin contraseña', () => {
    assert.deepEqual(['NONE', 'UNVERIFIED', 'PASSWORDLESS', 'ACTIVE', 'INACTIVE'].map(needsPassword), [true, true, true, false, false]);
  });

  test('choque de roles: solo cliente (o sin rol) o el mismo rol aceptan', () => {
    assert.equal(invitationRoleConflict(null, 'STAFF'), null);
    assert.equal(invitationRoleConflict('CUSTOMER', 'OWNER'), null);
    assert.equal(invitationRoleConflict('OWNER', 'OWNER'), null);
    assert.equal(invitationRoleConflict('MANAGER', 'MANAGER'), null);
    assert.equal(invitationRoleConflict('ADMIN', 'OWNER'), 'ADMIN');
    assert.equal(invitationRoleConflict('STAFF', 'MANAGER'), 'STAFF');
    assert.equal(invitationRoleConflict('OWNER', 'STAFF'), 'OWNER');
  });
});

describe('datos de la aceptación', () => {
  const privacy = { accepted: true, version: EMPLOYEE_PRIVACY_NOTICE.version };

  test('contraseña con las reglas del registro: mínimo 10, máximo 1024', () => {
    assert.deepEqual(code(() => normalizeAcceptance(owner(), { name: 'Ana', password: '123456789' })), { code: 'PASSWORD_TOO_SHORT', minLength: 10 });
    assert.equal(code(() => normalizeAcceptance(owner(), { name: 'Ana', password: 'x'.repeat(1025) })).code, 'PASSWORD_TOO_LONG');
    assert.equal(code(() => normalizeAcceptance(owner(), { name: 'Ana' })).code, 'PASSWORD_TOO_SHORT');
  });

  test('nombre obligatorio (espacios normalizados) y de hasta 120 caracteres', () => {
    assert.deepEqual(normalizeAcceptance(owner(), { name: '  Ana   María ', password: 'Segura12345' }), { name: 'Ana María' });
    assert.deepEqual(code(() => normalizeAcceptance(owner(), { name: '   ', password: 'Segura12345' })).violations, [{ field: 'name', rule: 'REQUIRED' }]);
    assert.deepEqual(code(() => normalizeAcceptance(owner(), { name: 'x'.repeat(121), password: 'Segura12345' })).violations, [{ field: 'name', rule: 'TOO_LONG' }]);
  });

  test('empleados: el aviso de privacidad vigente es obligatorio; el OWNER no lo pide', () => {
    const missing = code(() => normalizeAcceptance(employee(), { name: 'Eva', password: 'Segura12345' }));
    assert.equal(missing.code, 'VALIDATION_ERROR');
    assert.deepEqual(missing.violations, [{ field: 'privacyNotice', rule: 'REQUIRED' }]);
    assert.deepEqual(code(() => normalizeAcceptance(employee(), { name: 'Eva', password: 'Segura12345', privacyNotice: { accepted: false, version: EMPLOYEE_PRIVACY_NOTICE.version } })).violations, [{ field: 'privacyNotice', rule: 'REQUIRED' }]);
    assert.deepEqual(code(() => normalizeAcceptance(employee(), { name: 'Eva', password: 'Segura12345', privacyNotice: { accepted: true, version: 'old' } })).violations, [{ field: 'privacyNotice', rule: 'LEGAL_VERSION_MISMATCH' }]);
    assert.deepEqual(normalizeAcceptance(employee(), { name: 'Eva', password: 'Segura12345', privacyNotice: privacy }), { name: 'Eva' });
    assert.deepEqual(normalizeAcceptance(owner(), { name: 'Ana', password: 'Segura12345' }), { name: 'Ana' });
    assert.equal(code(() => assertPrivacyAccepted(employee(), null)).code, 'VALIDATION_ERROR');
    assert.equal(code(() => assertPrivacyAccepted(owner(), null)), null);
  });

  test('lo que se guarda del aviso: versión y fecha, solo en empleados', () => {
    assert.deepEqual(acceptedPrivacyFields(employee(), NOW), { privacyNoticeVersion: EMPLOYEE_PRIVACY_NOTICE.version, privacyNoticeAcceptedAt: NOW });
    assert.deepEqual(acceptedPrivacyFields(owner(), NOW), {});
  });
});

describe('quién ve y reenvía', () => {
  const admin = { role: 'ADMIN', permissions: [PERMISSIONS.STORE_APPLICATIONS_REVIEW], ownedStoreIds: [] };
  const ownerOf = (...ids) => ({ role: 'OWNER', permissions: [PERMISSIONS.STAFF_MANAGE], ownedStoreIds: ids });

  test('ADMIN: cualquiera; OWNER: las de empleados de todas sus sucursales; la del OWNER solo ADMIN', () => {
    assert.equal(invitationManagementDenial(admin, owner()), null);
    assert.equal(invitationManagementDenial(ownerOf(S1, S2), employee()), null);
    assert.deepEqual(invitationManagementDenial(ownerOf(S1), employee()), { reason: 'STORE_NOT_ASSIGNED', storeId: S2 });
    assert.deepEqual(invitationManagementDenial(ownerOf(S1, S2), owner()), { reason: 'PERMISSION_REQUIRED', permission: 'store_applications:review' });
    assert.deepEqual(invitationManagementDenial(ownerOf(S1), employee({ storeIds: [] })), { reason: 'STORE_NOT_ASSIGNED', storeId: null });
    assert.deepEqual(invitationManagementDenial({ role: 'MANAGER', permissions: [] }, employee()), { reason: 'STORE_NOT_ASSIGNED', storeId: S1 });
  });

  test('listado: ADMIN o el OWNER de esa sucursal', () => {
    assert.equal(storeInvitationsDenial(admin, S1), null);
    assert.equal(storeInvitationsDenial(ownerOf(S1), S1), null);
    assert.deepEqual(storeInvitationsDenial(ownerOf(S1), S2), { reason: 'STORE_NOT_ASSIGNED', storeId: S2 });
  });
});

describe('vistas', () => {
  test('vista pública: sucursales en el orden de la invitación, cuenta existente y aviso de privacidad', () => {
    const stores = [{ _id: S2, name: 'Frutas - Norte' }, { _id: S1, name: 'Frutas - Centro' }];
    const view = invitationPreview(employee({ tradeName: 'Frutas' }), { stores, accountState: 'PASSWORDLESS' });
    assert.deepEqual(view.stores, [{ id: S1, name: 'Frutas - Centro' }, { id: S2, name: 'Frutas - Norte' }]);
    assert.equal(view.accountExists, false);
    assert.equal(view.privacyNoticeRequired, true);
    assert.equal(view.privacyNoticeVersion, EMPLOYEE_PRIVACY_NOTICE.version);
    assert.equal(view.email, 'e@x.test');
    assert.equal(view.name, 'Eva');
    const mine = invitationPreview(owner(), { stores: [stores[1]], accountState: 'ACTIVE' });
    assert.equal(mine.accountExists, true);
    assert.equal(mine.privacyNoticeRequired, false);
    assert.equal(mine.privacyNoticeVersion, null);
    assert.deepEqual(mine.stores, [{ id: S1, name: 'Frutas - Centro' }], 'una sucursal que ya no existe no aparece');
    assert.ok(!('tokenHash' in view) && !('userId' in view));
  });

  test('resumen: vencida solo si sigue PENDING; sin token', () => {
    assert.equal(invitationSummary(employee({ expiresAt: EARLIER, tokenHash: 'h' }), NOW).expired, true);
    assert.equal(invitationSummary(employee({ expiresAt: EARLIER, status: 'ACCEPTED' }), NOW).expired, false);
    const summary = invitationSummary(employee({ tokenHash: 'h' }), NOW);
    assert.equal(summary.expired, false);
    assert.deepEqual(summary.storeIds, [S1, S2]);
    assert.ok(!('tokenHash' in summary));
    assert.deepEqual(invitationSummary(employee(), NOW, { visibleStoreIds: new Set([S2]) }).storeIds, [S2], 'el OWNER solo ve sus sucursales');
    assert.equal(visibleStoreIdsFor({ permissions: [PERMISSIONS.STORE_APPLICATIONS_REVIEW] }), null);
    assert.deepEqual([...visibleStoreIdsFor({ permissions: [], ownedStoreIds: [S1] })], [S1]);
  });
});
