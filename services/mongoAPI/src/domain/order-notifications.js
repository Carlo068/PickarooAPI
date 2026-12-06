import { DomainError } from './errors.js';

export const ORDER_NOTIFICATION_STATUSES = Object.freeze([
  'CONFIRMED', 'PREPARING', 'READY', 'IN_DELIVERY', 'DELIVERED', 'CANCELLED',
]);

const CURSOR_VERSION = 1;
const OBJECT_ID_PATTERN = /^[\da-f]{24}$/i;

export function encodeOrderNotificationCursor({ occurredAt, orderId, historyIndex }) {
  const date = occurredAt instanceof Date ? occurredAt : new Date(occurredAt);
  if (Number.isNaN(date.getTime()) || !OBJECT_ID_PATTERN.test(String(orderId)) ||
      !Number.isInteger(historyIndex) || historyIndex < 0) {
    throw new DomainError('El cursor de notificaciones no es válido.', 'BAD_USER_INPUT');
  }
  return Buffer.from(JSON.stringify({
    v: CURSOR_VERSION,
    at: date.toISOString(),
    orderId: String(orderId),
    historyIndex,
  })).toString('base64url');
}

export function decodeOrderNotificationCursor(cursor) {
  if (cursor == null || cursor === '') return null;
  let value;
  try {
    value = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
  } catch {
    throw new DomainError('El cursor de notificaciones no es válido.', 'BAD_USER_INPUT');
  }
  const date = new Date(value?.at);
  if (value?.v !== CURSOR_VERSION || Number.isNaN(date.getTime()) ||
      !OBJECT_ID_PATTERN.test(String(value?.orderId)) ||
      !Number.isInteger(value?.historyIndex) || value.historyIndex < 0) {
    throw new DomainError('El cursor de notificaciones no es válido.', 'BAD_USER_INPUT');
  }
  return { occurredAt: date, orderId: String(value.orderId), historyIndex: value.historyIndex };
}

export function buildOrderNotificationPipeline({ userId, since = null, after = null, limit = 20 }) {
  const safeLimit = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 20, 100));
  const eventMatch = {
    'statusHistory.status': { $in: ORDER_NOTIFICATION_STATUSES },
    ...(since instanceof Date && !Number.isNaN(since.getTime()) ? { 'statusHistory.at': { $gt: since } } : {}),
  };
  const pipeline = [
    {
      $match: {
        userId,
        statusHistory: {
          $elemMatch: {
            status: { $in: ORDER_NOTIFICATION_STATUSES },
            ...(since instanceof Date && !Number.isNaN(since.getTime()) ? { at: { $gt: since } } : {}),
          },
        },
      },
    },
    { $unwind: { path: '$statusHistory', includeArrayIndex: 'historyIndex' } },
    { $match: eventMatch },
  ];

  if (after) {
    const cursorMatch = {
      $or: [
        { 'statusHistory.at': { $lt: after.occurredAt } },
        { 'statusHistory.at': after.occurredAt, _id: { $lt: after.orderId } },
        { 'statusHistory.at': after.occurredAt, _id: after.orderId, historyIndex: { $lt: after.historyIndex } },
      ],
    };
    pipeline.push({ $match: cursorMatch });
  }

  pipeline.push(
    { $sort: { 'statusHistory.at': -1, _id: -1, historyIndex: -1 } },
    { $limit: safeLimit + 1 },
    {
      $lookup: {
        from: 'stores',
        localField: 'storeId',
        foreignField: '_id',
        as: 'notificationStore',
      },
    },
    {
      $project: {
        _id: 0,
        orderId: { $toString: '$_id' },
        historyIndex: 1,
        orderNumber: '$number',
        storeName: { $ifNull: [{ $arrayElemAt: ['$notificationStore.name', 0] }, null] },
        mode: 1,
        status: '$statusHistory.status',
        occurredAt: '$statusHistory.at',
      },
    },
  );

  return { pipeline, limit: safeLimit };
}
