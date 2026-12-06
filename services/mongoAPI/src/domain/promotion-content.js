export const PROMOTION_RULES = Object.freeze(['CURATED', 'CATEGORY', 'ACTIVE_OFFERS', 'BEST_SELLERS']);
export const PROMOTION_DESTINATIONS = Object.freeze(['PRODUCT', 'COLLECTION']);
export const MAX_BANNERS = 5;

export function isInWindow(item, now = new Date()) {
  return item.isActive !== false && (!item.startsAt || new Date(item.startsAt) <= now) && (!item.endsAt || new Date(item.endsAt) > now);
}

export function validateWindow(startsAt, endsAt) {
  if (startsAt && endsAt && new Date(endsAt) <= new Date(startsAt)) {
    const error = new Error('La fecha de expiración debe ser posterior al inicio.');
    error.code = 'INVALID_PROMOTION_WINDOW';
    throw error;
  }
}

export function validateBannerTarget(input) {
  const product = input.productId != null;
  const collection = input.collectionId != null;
  if (product === collection) {
    const error = new Error('El banner debe tener como destino un producto o una colección.');
    error.code = 'INVALID_BANNER_DESTINATION';
    throw error;
  }
}

export function sortByOrder(items) {
  return [...items].sort((a, b) => a.sortOrder - b.sortOrder || String(a._id ?? a.id).localeCompare(String(b._id ?? b.id)));
}

// Published storefront groups use priority first, then their stable display
// position. The legacy v2 shape used `position`; API collections use
// `sortOrder`, so accept both while the clients move to the shared contract.
export function activeCatalogGroups(groups, now = new Date()) {
  return groups
    .filter(group => isInWindow(group, now))
    .sort((a, b) =>
      (Number(b.priority) || 0) - (Number(a.priority) || 0) ||
      (Number(a.position ?? a.sortOrder) || 0) - (Number(b.position ?? b.sortOrder) || 0) ||
      String(a._id ?? a.id).localeCompare(String(b._id ?? b.id))
    );
}

export function catalogGroupView(collection) {
  const group = typeof collection.toObject === 'function' ? collection.toObject() : { ...collection };
  return {
    ...group,
    id: group.id ?? (group._id == null ? undefined : String(group._id)),
    position: group.position ?? group.sortOrder ?? 0,
    priority: group.priority ?? 0,
  };
}
