// Quién abre el onboarding y el panel de la cuenta de pagos de una sucursal
// (storePaymentOwnerDenial) y quién consulta su estado (storeManagementDenial).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PERMISSIONS, ROLE_CATALOG, storeManagementDenial, storePaymentOwnerDenial } from '../../src/domain/access.js';

const effectivePermissions = name => {
  const role = ROLE_CATALOG.find(r => r.name === name);
  return [...new Set([...role.permissions, ...role.inherits.flatMap(effectivePermissions)])];
};
const accessOf = (role, { storeIds = ['S1'], ownedStoreIds = role === 'OWNER' ? storeIds : [] } = {}) => ({
  id: 'u1', role, permissions: effectivePermissions(role), storeIds, ownedStoreIds,
});

describe('storePaymentOwnerDenial (onboarding y panel)', () => {
  test('solo el OWNER de esa sucursal', () => {
    assert.equal(storePaymentOwnerDenial(accessOf('OWNER'), 'S1'), null);
  });

  test('el OWNER de otra sucursal: STORE_NOT_ASSIGNED', () => {
    assert.deepEqual(storePaymentOwnerDenial(accessOf('OWNER'), 'S2'), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S2' });
  });

  test('ADMIN (stores:manage y scope:all_stores) tampoco: son datos de identidad y bancarios del negocio', () => {
    const admin = accessOf('ADMIN', { storeIds: [] });
    assert.ok(admin.permissions.includes(PERMISSIONS.ALL_STORES));
    assert.deepEqual(storePaymentOwnerDenial(admin, 'S1'), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S1' });
  });

  test('ni el personal de la sucursal, ni un cliente, ni un anónimo', () => {
    for (const role of ['MANAGER', 'STAFF', 'DELIVERY', 'CUSTOMER']) {
      assert.deepEqual(storePaymentOwnerDenial(accessOf(role), 'S1'), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S1' }, role);
    }
    assert.deepEqual(storePaymentOwnerDenial(null, 'S1'), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S1' });
  });

  test('un rol que no es OWNER no gana acceso aunque traiga ownedStoreIds; sin storeId, denegado', () => {
    assert.deepEqual(storePaymentOwnerDenial(accessOf('MANAGER', { ownedStoreIds: ['S1'] }), 'S1'), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S1' });
    assert.deepEqual(storePaymentOwnerDenial(accessOf('OWNER'), null), { reason: 'STORE_NOT_ASSIGNED', storeId: null });
  });
});

describe('estado de la cuenta de pagos (storeManagementDenial)', () => {
  test('el OWNER de la sucursal y quien tiene stores:manage', () => {
    assert.equal(storeManagementDenial(accessOf('OWNER'), 'S1'), null);
    assert.equal(storeManagementDenial(accessOf('ADMIN', { storeIds: [] }), 'S1'), null);
  });
  test('el OWNER de otra sucursal: STORE_NOT_ASSIGNED; el personal: PERMISSION_REQUIRED', () => {
    assert.deepEqual(storeManagementDenial(accessOf('OWNER'), 'S2'), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S2' });
    for (const role of ['MANAGER', 'STAFF', 'CUSTOMER']) {
      assert.deepEqual(storeManagementDenial(accessOf(role), 'S1'), { reason: 'PERMISSION_REQUIRED', permission: PERMISSIONS.STORES_MANAGE }, role);
    }
  });
});
