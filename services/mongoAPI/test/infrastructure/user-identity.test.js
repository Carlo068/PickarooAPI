import test from 'node:test';
import assert from 'node:assert/strict';
import { User } from '../../src/infrastructure/models/user.js';

test('customer identity keeps canonical email and username indexed uniquely', () => {
  const indexes = User.schema.indexes();
  assert.ok(indexes.some(([fields, options]) => fields.email === 1 && options.unique));
  assert.ok(indexes.some(([fields, options]) => fields.username === 1 && options.unique && options.sparse));
  assert.equal(User.schema.path('username').options.lowercase, true);
  assert.equal(User.schema.path('emailVerified').defaultValue, true, 'existing accounts remain usable after migration');
});
