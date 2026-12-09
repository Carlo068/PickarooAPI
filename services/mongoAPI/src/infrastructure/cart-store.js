// CARRITO EN REDIS
//
// cart:<userId>  HASH  { "p:<productId>" | "k:<packageId>" → cantidad }
//
// Solo ids y cantidades: los precios y la disponibilidad se calculan al leer
// contra el catálogo (ver reconcileCart en el dominio). Así un cambio de
// precio o un producto desactivado se refleja al instante sin recorrer los
// carritos. El TTL se renueva con cada cambio: un carrito abandonado expira solo.

import { DomainError } from '../domain/errors.js';
import { redisClient, isRedisReady } from './redis-om.js';

const CART_TTL = parseInt(process.env.CART_TTL_SECONDS) || 7 * 24 * 3600; // 7 días
export const CART_MAX_LINES = 50;
export const CART_MAX_QUANTITY = 999;

const cartKey = userId => `cart:${userId}`;
const field = ({ productId, packageId }) => (packageId ? `k:${packageId}` : `p:${productId}`);
const parseField = f => (f.startsWith('k:') ? { packageId: f.slice(2) } : { productId: f.slice(2) });

// El carrito vive solo en Redis: sin Redis no hay carrito (error claro, no un cuelgue).
function assertReady() {
  if (!isRedisReady()) throw new DomainError('El carrito no está disponible en este momento. Intenta de nuevo.', 'SERVICE_UNAVAILABLE', { service: 'CART' });
}

function assertQuantity(quantity) {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > CART_MAX_QUANTITY) {
    throw new DomainError(`La cantidad debe ser un entero entre 1 y ${CART_MAX_QUANTITY}.`, 'INVALID_QUANTITY', { context: 'CART', min: 1, max: CART_MAX_QUANTITY });
  }
}

export async function getCart(userId) {
  assertReady();
  const raw = await redisClient.hGetAll(cartKey(userId));
  return Object.entries(raw).map(([f, qty]) => ({ ...parseField(f), quantity: Number(qty) }));
}

export async function addToCart(userId, ref, quantity) {
  assertReady();
  assertQuantity(quantity);
  if (quantity === 0) throw new DomainError('La cantidad a agregar debe ser al menos 1.', 'INVALID_QUANTITY', { context: 'CART', min: 1, max: CART_MAX_QUANTITY });
  const key = cartKey(userId);
  const current = Number((await redisClient.hGet(key, field(ref))) ?? 0);
  if (!current && (await redisClient.hLen(key)) >= CART_MAX_LINES) {
    throw new DomainError(`El carrito admite hasta ${CART_MAX_LINES} partidas.`, 'CART_FULL', { maxLines: CART_MAX_LINES });
  }
  assertQuantity(current + quantity);
  await redisClient.multi().hIncrBy(key, field(ref), quantity).expire(key, CART_TTL).exec();
}

// Apply a prepared set of lines as one Redis transaction. Callers must validate
// ownership, store scope, and item availability before invoking this function.
export async function addManyToCart(userId, lines) {
  assertReady();
  const additions = new Map();
  for (const { ref, quantity } of lines) {
    assertQuantity(quantity);
    if (quantity === 0) throw new DomainError('La cantidad a agregar debe ser al menos 1.', 'INVALID_QUANTITY', { context: 'CART', min: 1, max: CART_MAX_QUANTITY });
    const key = field(ref);
    additions.set(key, (additions.get(key) ?? 0) + quantity);
  }
  if (!additions.size) return;

  const key = cartKey(userId);
  const current = await redisClient.hGetAll(key);
  const newKeys = [...additions.keys()].filter(itemKey => current[itemKey] == null);
  if (Object.keys(current).length + newKeys.length > CART_MAX_LINES) {
    throw new DomainError(`El carrito admite hasta ${CART_MAX_LINES} partidas.`, 'CART_FULL', { maxLines: CART_MAX_LINES });
  }
  for (const [itemKey, quantity] of additions) {
    assertQuantity(Number(current[itemKey] ?? 0) + quantity);
  }

  const transaction = redisClient.multi();
  for (const [itemKey, quantity] of additions) transaction.hIncrBy(key, itemKey, quantity);
  transaction.expire(key, CART_TTL);
  await transaction.exec();
}

// Fija la cantidad exacta; 0 quita la partida.
export async function setCartQuantity(userId, ref, quantity) {
  assertReady();
  assertQuantity(quantity);
  const key = cartKey(userId);
  if (quantity === 0) return removeFromCart(userId, ref);
  if (!(await redisClient.hExists(key, field(ref))) && (await redisClient.hLen(key)) >= CART_MAX_LINES) {
    throw new DomainError(`El carrito admite hasta ${CART_MAX_LINES} partidas.`, 'CART_FULL', { maxLines: CART_MAX_LINES });
  }
  await redisClient.multi().hSet(key, field(ref), quantity).expire(key, CART_TTL).exec();
}

export async function removeFromCart(userId, ref) {
  assertReady();
  await redisClient.hDel(cartKey(userId), field(ref));
}

// Fija varias partidas en una transacción; cantidad 0 quita la partida (pago con tarjeta
// autorizado: sale del carrito solo lo que compró la orden, ver cartLinesAfterOrder).
export async function setCartQuantities(userId, lines) {
  assertReady();
  if (!lines.length) return;
  const key = cartKey(userId);
  const transaction = redisClient.multi();
  for (const { ref, quantity } of lines) {
    if (quantity > 0) transaction.hSet(key, field(ref), quantity);
    else transaction.hDel(key, field(ref));
  }
  transaction.expire(key, CART_TTL);
  await transaction.exec();
}

export async function clearCart(userId) {
  assertReady();
  await redisClient.del(cartKey(userId));
}
