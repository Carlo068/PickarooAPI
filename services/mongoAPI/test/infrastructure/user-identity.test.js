import test from 'node:test';
import assert from 'node:assert/strict';
import { User } from '../../src/infrastructure/models/user.js';

test('customer identity uses canonical email as its unique sign-in identifier', () => {
  const indexes = User.schema.indexes();
  assert.ok(indexes.some(([fields, options]) => fields.email === 1 && options.unique));
  assert.equal(User.schema.path('username'), undefined);
  assert.equal(User.schema.path('emailVerified').defaultValue, true, 'existing accounts remain usable after migration');
});
