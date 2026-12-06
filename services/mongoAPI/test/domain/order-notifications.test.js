import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOrderNotificationPipeline,
  decodeOrderNotificationCursor,
  encodeOrderNotificationCursor,
  ORDER_NOTIFICATION_STATUSES,
} from '../../src/domain/order-notifications.js';
import { DomainError } from '../../src/domain/errors.js';

const owner = '64b000000000000000000001';
const order = '64b000000000000000000002';

test('notification cursors round-trip stable order and history positions', () => {
  const value = { occurredAt: new Date('2026-12-06T18:30:00.000Z'), orderId: order, historyIndex: 4 };
  assert.deepEqual(decodeOrderNotificationCursor(encodeOrderNotificationCursor(value)), value);
});

test('empty cursor is accepted and malformed or foreign cursor shapes are rejected', () => {
  assert.equal(decodeOrderNotificationCursor(null), null);
  for (const cursor of ['bad', Buffer.from(JSON.stringify({ v: 1, at: 'not-a-date', orderId: order, historyIndex: 0 })).toString('base64url')]) {
    assert.throws(() => decodeOrderNotificationCursor(cursor), error => error instanceof DomainError && error.extensions.code === 'BAD_USER_INPUT');
  }
  assert.throws(() => encodeOrderNotificationCursor({ occurredAt: new Date(), orderId: 'other', historyIndex: 0 }), DomainError);
});

test('notification aggregation scopes by authenticated owner and only status changes', () => {
  const since = new Date('2026-12-01T00:00:00.000Z');
  const { pipeline, limit } = buildOrderNotificationPipeline({ userId: owner, since, limit: 15 });
  assert.equal(limit, 15);
  assert.deepEqual(pipeline[0].$match.userId, owner);
  assert.deepEqual(pipeline[0].$match.statusHistory.$elemMatch.status.$in, ORDER_NOTIFICATION_STATUSES);
  assert.deepEqual(pipeline[0].$match.statusHistory.$elemMatch.at, { $gt: since });
  assert.deepEqual(pipeline[2].$match['statusHistory.status'].$in, ORDER_NOTIFICATION_STATUSES);
  assert.deepEqual(pipeline.at(-4), { $sort: { 'statusHistory.at': -1, _id: -1, historyIndex: -1 } });
  assert.deepEqual(pipeline.at(-3), { $limit: 16 });
  assert.equal(ORDER_NOTIFICATION_STATUSES.includes('PENDING'), false);
});

test('notification pages use an exclusive stable cursor and cap result work', () => {
  const after = { occurredAt: new Date('2026-12-06T18:30:00.000Z'), orderId: order, historyIndex: 4 };
  const { pipeline, limit } = buildOrderNotificationPipeline({ userId: owner, after, limit: 500 });
  assert.equal(limit, 100);
  assert.deepEqual(pipeline[3].$match.$or, [
    { 'statusHistory.at': { $lt: after.occurredAt } },
    { 'statusHistory.at': after.occurredAt, _id: { $lt: order } },
    { 'statusHistory.at': after.occurredAt, _id: order, historyIndex: { $lt: 4 } },
  ]);
  assert.deepEqual(pipeline.at(-4), { $sort: { 'statusHistory.at': -1, _id: -1, historyIndex: -1 } });
  assert.deepEqual(pipeline.at(-3), { $limit: 101 });
});
