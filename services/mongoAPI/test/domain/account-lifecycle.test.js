import assert from 'node:assert/strict';
import test from 'node:test';
import { assertAnotherActiveAdminRemains, assertMayDeactivateAccount, transitionAccountActive } from '../../src/domain/account-lifecycle.js';
import { DomainError } from '../../src/domain/entities.js';

test('only blocks removing the last active ADMIN', () => {
  assert.throws(() => assertAnotherActiveAdminRemains({ active: true, role: 'ADMIN', otherActiveAdmins: 0 }),
    error => error instanceof DomainError && error.extensions.code === 'LAST_ACTIVE_ADMIN');
  assert.doesNotThrow(() => assertAnotherActiveAdminRemains({ active: true, role: 'ADMIN', otherActiveAdmins: 1 }));
  assert.doesNotThrow(() => assertAnotherActiveAdminRemains({ active: false, role: 'ADMIN', otherActiveAdmins: 0 }));
  assert.doesNotThrow(() => assertAnotherActiveAdminRemains({ active: true, role: 'CUSTOMER', otherActiveAdmins: 0 }));
});

test('an administrator cannot deactivate their own account', () => {
  assert.throws(() => assertMayDeactivateAccount({ actorId: 'u1', targetId: 'u1', active: false }),
    error => error instanceof DomainError && error.extensions.code === 'FORBIDDEN' && error.extensions.reason === 'CANNOT_DEACTIVATE_OWN_ACCOUNT');
  assert.doesNotThrow(() => assertMayDeactivateAccount({ actorId: 'u1', targetId: 'u1', active: true }));
  assert.doesNotThrow(() => assertMayDeactivateAccount({ actorId: 'u1', targetId: 'u2', active: false }));
});

function lifecycleFixture(isActive = true) {
  const calls = [];
  const events = [];
  const user = { _id: 'user-1', isActive, role: 'CUSTOMER' };
  return {
    calls, events, user,
    run: active => transitionAccountActive({
      user,
      active,
      markInactive: async () => calls.push('mark-inactive'),
      clearInactive: async () => calls.push('clear-inactive'),
      revokeSessions: async () => { calls.push('revoke'); return { sessions: 2, families: 1 }; },
      saveUser: async account => calls.push(`save:${account.isActive}`),
      cacheUser: async account => calls.push(`cache:${account.isActive}`),
      emit: event => events.push(event),
    }),
  };
}

test('deactivation blocks access first, revokes sessions, and preserves the user record', async () => {
  const fixture = lifecycleFixture();
  const result = await fixture.run(false);
  assert.deepEqual(fixture.calls, ['mark-inactive', 'revoke', 'save:false', 'cache:false']);
  assert.equal(fixture.user.isActive, false);
  assert.equal(result.changed, true);
  assert.deepEqual(fixture.events.map(event => event.type), ['USER_DEACTIVATED', 'SESSIONS_REVOKED']);
  assert.deepEqual(fixture.events[0].metadata, { revokedSessions: 2, revokedRefreshFamilies: 1 });
  assert.equal(fixture.events.some(event => 'email' in event.metadata || 'password' in event.metadata), false);
  assert.equal('deleteUser' in fixture, false);
});

test('repeated deactivation is idempotent and still repairs incomplete revocation', async () => {
  const fixture = lifecycleFixture(false);
  const result = await fixture.run(false);
  assert.deepEqual(fixture.calls, ['mark-inactive', 'revoke']);
  assert.equal(result.changed, false);
  assert.equal(fixture.events.length, 1);
  assert.equal(fixture.events[0].type, 'SESSIONS_REVOKED');
});

test('reactivation revokes again before clearing the deny marker and never restores a session', async () => {
  const fixture = lifecycleFixture(false);
  const result = await fixture.run(true);
  assert.deepEqual(fixture.calls, ['revoke', 'save:true', 'cache:true', 'clear-inactive']);
  assert.equal(fixture.user.isActive, true);
  assert.equal(result.changed, true);
  assert.equal(fixture.events.length, 1);
  assert.equal(fixture.events[0].type, 'USER_REACTIVATED');
});

test('reactivation retry clears an interrupted deny marker without changing an active record', async () => {
  const fixture = lifecycleFixture(true);
  const result = await fixture.run(true);
  assert.deepEqual(fixture.calls, ['revoke', 'clear-inactive']);
  assert.equal(result.changed, false);
  assert.equal(fixture.events.length, 0);
});
