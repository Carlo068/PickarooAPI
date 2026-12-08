import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forwardClientHeaders } from '../request-headers.js';

test('forwards only the canonical resolved client address to subgraphs', () => {
  const headers = new Map();
  const request = { http: { headers } };

  forwardClientHeaders(request, {
    authorization: 'Bearer session-token',
    clientIp: '198.51.100.24',
    userAgent: 'Pickaroo/1.0',
  });

  assert.equal(headers.get('authorization'), 'Bearer session-token');
  assert.equal(headers.get('x-forwarded-for'), '198.51.100.24');
  assert.equal(headers.get('user-agent'), 'Pickaroo/1.0');
  assert.equal(headers.get('x-forwarded-for').includes(','), false);
});

test('does not fabricate an IP when the request context has no resolved address', () => {
  const headers = new Map();
  forwardClientHeaders({ http: { headers } }, { clientIp: undefined });
  assert.equal(headers.has('x-forwarded-for'), false);
});
