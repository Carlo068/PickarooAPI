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
