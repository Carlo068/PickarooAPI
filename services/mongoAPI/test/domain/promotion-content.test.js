import test from 'node:test';
import assert from 'node:assert/strict';
import { isInWindow, validateBannerTarget, validateWindow, sortByOrder, activeCatalogGroups, catalogGroupView } from '../../src/domain/promotion-content.js';

test('promotion window includes its start and excludes its end', () => {
  const now = new Date('2026-12-04T12:00:00Z');
  assert.equal(isInWindow({ isActive: true, startsAt: now, endsAt: new Date(now.getTime() + 1) }, now), true);
  assert.equal(isInWindow({ isActive: true, startsAt: new Date(now.getTime() - 1), endsAt: now }, now), false);
  assert.equal(isInWindow({ isActive: false }, now), false);
});

test('banner target requires exactly one internal destination', () => {
  assert.doesNotThrow(() => validateBannerTarget({ productId: 'p1', collectionId: null }));
  assert.doesNotThrow(() => validateBannerTarget({ productId: null, collectionId: 'c1' }));
  assert.throws(() => validateBannerTarget({ productId: null, collectionId: null }), { code: 'INVALID_BANNER_DESTINATION' });
  assert.throws(() => validateBannerTarget({ productId: 'p1', collectionId: 'c1' }), { code: 'INVALID_BANNER_DESTINATION' });
});

test('promotion end must follow its start', () => {
  assert.doesNotThrow(() => validateWindow('2026-12-04T00:00:00Z', '2026-12-05T00:00:00Z'));
  assert.throws(() => validateWindow('2026-12-05T00:00:00Z', '2026-12-04T00:00:00Z'), { code: 'INVALID_PROMOTION_WINDOW' });
});

test('promotion ordering is deterministic for tied positions', () => {
  const items = [{ _id: 'b', sortOrder: 1 }, { _id: 'a', sortOrder: 1 }, { _id: 'c', sortOrder: 0 }];
  assert.deepEqual(sortByOrder(items).map(item => item._id), ['c', 'a', 'b']);
});

test('catalog groups exclude scheduled-out entries and sort by priority then position', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const groups = [
    { id: 'later-position', priority: 10, position: 3, startsAt: null, endsAt: null },
    { id: 'higher-priority', priority: 20, position: 8, startsAt: null, endsAt: null },
    { id: 'earlier-position', priority: 10, position: 1, startsAt: null, endsAt: null },
    { id: 'not-started', priority: 99, position: 0, startsAt: '2026-12-06T00:00:00Z', endsAt: null },
    { id: 'expired', priority: 99, position: 0, startsAt: null, endsAt: now },
  ];

  assert.deepEqual(activeCatalogGroups(groups, now).map(group => group.id), [
    'higher-priority', 'earlier-position', 'later-position',
  ]);
});

test('catalog group view exposes Mongo identifiers as GraphQL ids', () => {
  const id = { toString: () => 'catalog-collection-id' };
  assert.deepEqual(catalogGroupView({ _id: id, sortOrder: 3 }), {
    _id: id,
    id: 'catalog-collection-id',
    sortOrder: 3,
    position: 3,
    priority: 0,
  });
});
