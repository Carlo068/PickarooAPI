import assert from 'node:assert/strict';
import test from 'node:test';
import { requirePermission } from '../../src/auth.js';

test('account management requires an authenticated user with users:manage', () => {
  const administrator = { id: 'admin-1', permissions: ['users:manage'] };
  assert.equal(requirePermission({ currentUser: administrator }, 'users:manage'), administrator);
  assert.throws(() => requirePermission({ currentUser: { id: 'customer-1', permissions: [] } }, 'users:manage'), error =>
    error.extensions?.code === 'FORBIDDEN' && error.extensions?.permission === 'users:manage' && error.extensions?.reason === 'PERMISSION_REQUIRED');
  assert.throws(() => requirePermission({ currentUser: null }, 'users:manage'), error =>
    error.extensions?.code === 'UNAUTHENTICATED');
});
