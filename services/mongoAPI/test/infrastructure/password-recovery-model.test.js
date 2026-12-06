import test from 'node:test';
import assert from 'node:assert/strict';
import { User } from '../../src/infrastructure/models/user.js';

test('password reset credential fields are hidden from normal user queries', () => {
  assert.equal(User.schema.path('passwordResetTokenHash').options.select, false);
  assert.equal(User.schema.path('passwordResetExpiresAt').options.select, false);
  const index = User.schema.indexes().find(([fields]) => fields.passwordResetTokenHash === 1);
  assert.deepEqual(index, [{ passwordResetTokenHash: 1 }, { unique: true, sparse: true, background: true }]);
});
