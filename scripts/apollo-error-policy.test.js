import { test } from 'node:test';
import assert from 'node:assert/strict';
import { includeApolloStacktraces } from './apollo-error-policy.mjs';

test('Apollo hides stack traces in production across gateway and subgraphs', () => {
  assert.equal(includeApolloStacktraces({ NODE_ENV: 'production' }), false);
  assert.equal(includeApolloStacktraces({ NODE_ENV: 'development' }), true);
  assert.equal(includeApolloStacktraces({}), true);
});
