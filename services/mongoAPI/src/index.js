import 'dotenv/config';
import fs from 'fs';
import { createHash, randomBytes } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { ApolloServer } from '@apollo/server';
import { startStandaloneServer } from '@apollo/server/standalone';
import { buildSubgraphSchema } from '@apollo/subgraph';
import { GraphQLScalarType, Kind, parse } from 'graphql';
import mongoose from 'mongoose';
import { mongoConnection } from '../../../scripts/hosted-env.mjs';
import { includeApolloStacktraces } from '../../../scripts/apollo-error-policy.mjs';
import { uploadCatalogImage } from './infrastructure/cloudinary.js';
import { isInWindow, validateWindow, validateBannerTarget, sortByOrder, activeCatalogGroups, catalogGroupView } from './domain/promotion-content.js';

import { User, Category, Product, Package, Store, Order, ShoppingList, CommercialCollection, Portfolio, HomeBanner, PickupSlot, StoreApplication, StoreApplicationVerification, StoreInvitation, models } from './infrastructure/models/index.js';
import { ONE_ACTIVE_DELIVERY_INDEX } from './infrastructure/models/order.js';
import {
  Product as ProductEntity,
  Package as PackageEntity,
  priceOrder,
  stockDemand,
  isDiscountActive,
  bestDiscountPercent,
  applyDiscount,
  lineDiscount,
  orderSubtotal,
  orderDiscountTotal,
  assertTransition,
  statusChangeEntry,
  STATUS_HISTORY_MAX,
  ACTIVE_DELIVERY_STATUSES,
  deliveryUnavailableReason,
  orderNotAvailableError,
  assertPackagePersistable,
  assertPackageSameStore,
  assertQuoteStillValid,
  reconcileCart,
  linesStoreId,
  cartStoreId,
  assertCartAccepts,
  buildOrderNumber,
  round2,
} from './domain/entities.js';
import { DomainError, notFoundError } from './domain/errors.js';
import { assertValidNewPassword } from './domain/password-policy.js';
import { clearLoginEmailLimit } from './domain/login-rate-limit.js';
import { generatePickupSlots, validatePickupConfig } from './domain/pickup-slots.js';
import { assertValidLocation, assertTrackable, isTrackable, newLocationRecord, locationView, locationTtlSeconds } from './domain/driver-location.js';
import { buildOrderNotificationPipeline, decodeOrderNotificationCursor, encodeOrderNotificationCursor } from './domain/order-notifications.js';
import { addUserAddress, updateUserAddress, setDefaultUserAddress, removeUserAddress } from './domain/user-addresses.js';
import { formatApiError } from './infrastructure/format-error.js';
import { redisClient, initRedis } from './infrastructure/redis-om.js';
import { getProduct, invalidateProducts, getUser, cacheUser, userView } from './infrastructure/entity-cache.js';
import { hashPassword, verifyPassword } from './infrastructure/passwords.js';
import * as cartStore from './infrastructure/cart-store.js';
import { withRedisLeaseLock } from './infrastructure/redis-lease-lock.js';
import { saveQuote, getQuote, deleteQuote } from './infrastructure/quote-store.js';
import { createLocationStore } from './infrastructure/location-store.js';
import { RECENT_ORDERS, pushRecentOrder, getRecentOrderIds, setRecentOrders } from './infrastructure/recent-orders.js';
import { initNeo4j, isNeo4jReady } from './infrastructure/neo4j.js';
import * as rbac from './infrastructure/rbac-graph.js';
import { initEvents, emitEvent, diff, auditPlugin, CATEGORIES } from './infrastructure/events.js';
import { userRegisteredEvent } from './infrastructure/security-events.js';
import { sendTransactionalEmail } from './infrastructure/email-provider.js';
import { buildCustomerVerificationEmail } from './infrastructure/email-template.js';
import { buildPasswordResetEmail } from './infrastructure/password-reset-email-template.js';
import { createPasswordRecoveryResolvers } from './infrastructure/password-recovery-resolvers.js';
import { createStoreApplicationResolvers } from './infrastructure/store-application-resolvers.js';
import { createStoreApplicationCipher, resolveStoreApplicationKey } from './infrastructure/store-application-crypto.js';
import { buildStoreApplicationCodeEmail } from './infrastructure/store-application-email-template.js';
import { createStoreApplicationStorage } from './infrastructure/store-application-storage.js';
import { createStoreApplicationDocumentAccess } from './infrastructure/store-application-document-access.js';
import { createStoreApplicationReviewResolvers } from './infrastructure/store-application-review-resolvers.js';
import { createStoreApplicationProvisioning } from './infrastructure/store-application-provisioning.js';
import { createStoreInvitationDelivery } from './infrastructure/store-application-invitations.js';
import { createStoreInvitationResolvers } from './infrastructure/store-invitation-resolvers.js';
import { buildChangesRequestedEmail, buildInvitationEmail, buildRejectedEmail } from './infrastructure/store-application-review-email-templates.js';
import { createTransactionRunner } from './infrastructure/mongo-transaction.js';
import { assertRbacReady } from './infrastructure/rbac.service.js';
import { runMigrations } from './infrastructure/migrations.js';
import { setupPayments } from './infrastructure/payments-setup.js';
import { SYSTEM_CTX } from './infrastructure/order-payments.js';
import { CARD_PAYMENT_WINDOW_MS, assertCardAmount, toCentavos } from './domain/order-payment.js';
import { createAuthContext, createAuthResolvers, requireAuth, requirePermission, requireSelfOrPermission, forbidden, revokeUserSessions, withUserLifecycleLock, openUserSession, sessionGates } from './auth.js';
import {
  PERMISSIONS, DEFAULT_ROLE, hasPermission, inStoreScope, canViewOrder, orderStatusDenial, canSeeStatusActor,
  acceptDeliveryDenial, releaseDeliveryDenial, reportLocationDenial,
  storeItemDenial, managesStoreItems, seesStoreItems, categoryDenial, reportStoreScope, storeManagementDenial,
  HIDDEN_PAYMENT_STATUSES,
} from './domain/access.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const typeDefs = parse(fs.readFileSync(path.join(__dirname, 'schema.graphql'), 'utf8'));

// Llave de cifrado de las solicitudes de alta de tienda (CLABE, identificación). Sin llave
// válida mongoAPI arranca igual, pero el alta de tiendas responde SERVICE_UNAVAILABLE.
const storeApplicationKey = resolveStoreApplicationKey();
if (storeApplicationKey.error) console.error(`🚨 ${storeApplicationKey.error}`);
if (storeApplicationKey.warning) console.warn(`⚠️  ${storeApplicationKey.warning}`);
// Documentos privados de las solicitudes (Cloudinary "authenticated"); null sin credenciales: carga desactivada.
const storeApplicationStorage = createStoreApplicationStorage();
if (!storeApplicationStorage) console.warn('⚠️  Cloudinary no está configurado: la carga de documentos del alta de tiendas responde SERVICE_UNAVAILABLE.');

// ------------------------------------------------------------
// Infraestructura: MongoDB
// ------------------------------------------------------------
const mongo = mongoConnection();
await mongoose.connect(mongo.uri, mongo.options);
console.log('✅ MongoDB (pickaroodb) conectado.');
await Promise.all(models.map(m => m.syncIndexes().catch(err => console.warn(`Índices de ${m.modelName}:`, err.message))));
// Una entrega activa por repartidor depende de este índice (models/order.js). Si no
// se pudo crear (p. ej. datos que ya lo violan), la API sigue, pero hay que verlo:
// acceptDelivery conserva una comprobación previa, que no protege ante aceptaciones simultáneas.
if (!(await Order.collection.indexExists(ONE_ACTIVE_DELIVERY_INDEX).catch(() => false))) {
  console.error([
    '',
    `🚨🚨🚨 ÍNDICE AUSENTE: orders.${ONE_ACTIVE_DELIVERY_INDEX} 🚨🚨🚨`,
    'No se pudo crear el índice único que garantiza UNA entrega activa por repartidor.',
    'Dos aceptaciones simultáneas del mismo repartidor podrían quedar escritas.',
    'Revisa el aviso "Índices de Order" de arriba, corrige los pedidos READY / IN_DELIVERY',
    'con el mismo driverId y reinicia mongoAPI.',
    '',
  ].join('\n'));
}
// Migraciones de datos (idempotentes), antes del seed. También: npm run migrate.
await runMigrations().catch(err => console.error('⚠️  Migración de datos fallida:', err.message));

// ------------------------------------------------------------
// Infraestructura: Redis (caché de lectura + sesiones JWT)
// ------------------------------------------------------------
await initRedis();

// ------------------------------------------------------------
// Infraestructura: Neo4j (roles y permisos) y RabbitMQ (eventos de auditoría)
// ------------------------------------------------------------
// Al conectar (y al reconectar) se crea/actualiza el catálogo RBAC y las sucursales.
await initNeo4j(async () => rbac.bootstrapRbac(await Store.find().select('name isActive')));
await initEvents();

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------
const notFound = notFoundError; // (ENTITY, id) -> NOT_FOUND { entity, id }
const oid = v => new mongoose.Types.ObjectId(String(v));
const uniq = xs => [...new Set(xs.map(String))];
const sameId = (a, b) => a != null && b != null && String(a) === String(b);
const inWindowFilter = now => ({ isActive: true, $and: [
  { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
  { $or: [{ endsAt: null }, { endsAt: { $gt: now } }] },
] });

// Una partida referencia un producto O un paquete.
function itemRef({ productId, packageId }) {
  if (Boolean(productId) === Boolean(packageId)) throw new DomainError('Cada partida debe indicar productId o packageId (solo uno).', 'INVALID_CART_LINE');
  return productId ? { productId: String(productId) } : { packageId: String(packageId) };
}
const itemType = i => (i.packageId ? 'PACKAGE' : 'PRODUCT');

function locationFrom(input) {
  if (!input) return null;
  const { street, city, state, zipCode, lat, lng } = input;
  return { street, city, state, zipCode, lat, lng };
}

function resolveDeliveryAddress(input, addressId, user) {
  if (input) return locationFrom(input);
  const id = addressId ?? user.defaultAddressId;
  const found = id ? user.addresses.id(id) : user.addresses[0];
  if (addressId && !found) throw notFound('ADDRESS', addressId);
  return found ? locationFrom(found) : null;
}

// Lista guardada: solo su dueño (o quien administra usuarios).
function ownedOrNull(ctx, doc) {
  requireAuth(ctx);
  if (!doc) return null;
  requireSelfOrPermission(ctx, doc.userId);
  return doc;
}

// Orden: su dueño o el personal de esa sucursal (según su permiso).
function viewableOrder(ctx, order) {
  const me = requireAuth(ctx);
  if (!order) return null;
  if (!canViewOrder(me, order)) throw forbidden('No tienes permiso para ver esta orden.', 'ORDER_VIEW_DENIED');
  return order;
}

// Qué órdenes ve quien consulta: un cliente las suyas; el personal de mostrador
// las de sus sucursales; el repartidor las disponibles para aceptar de sus
// sucursales más las asignadas a él; scope:all_stores todas. Las órdenes con tarjeta
// que nunca se autorizaron solo las ve su cliente (HIDDEN_PAYMENT_STATUSES).
const visibleToStore = { paymentStatus: { $nin: HIDDEN_PAYMENT_STATUSES } };
function ordersFilter(me, { userId, storeId }) {
  if (userId && String(userId) === String(me.id)) return { userId: oid(me.id), ...(storeId ? { storeId: oid(storeId) } : {}) };

  if (hasPermission(me, PERMISSIONS.ALL_STORES)) {
    return { ...(userId ? { userId: oid(userId) } : {}), ...(storeId ? { storeId: oid(storeId) } : {}), ...visibleToStore };
  }

  const prepares = hasPermission(me, PERMISSIONS.ORDERS_PREPARE);
  const delivers = hasPermission(me, PERMISSIONS.ORDERS_DELIVER);
  if (prepares || delivers) {
    if (storeId && !inStoreScope(me, storeId)) throw forbidden('Esa sucursal no está asignada a tu usuario.', 'STORE_NOT_ASSIGNED', { storeId: String(storeId) });
    const stores = storeId ? oid(storeId) : { $in: me.storeIds.map(oid) };
    const customer = userId ? { userId: oid(userId) } : {};
    if (prepares) return { storeId: stores, ...customer, ...visibleToStore };
    return {
      ...customer,
      ...visibleToStore,
      $or: [
        { storeId: stores, mode: 'DELIVERY', status: 'READY', driverId: null },
        { driverId: oid(me.id), ...(storeId ? { storeId: oid(storeId) } : {}) },
      ],
    };
  }

  if (userId) throw forbidden('Solo puedes ver tus propias órdenes.', 'OWN_ORDERS_ONLY');
  return { userId: oid(me.id), ...(storeId ? { storeId: oid(storeId) } : {}) };
}

// Evento de catálogo con el documento afectado como objetivo. Productos y
// paquetes llevan su sucursal en metadata (las categorías son globales).
function catalogEvent(ctx, type, targetType, doc, reason, metadata = {}) {
  const store = doc.storeId != null ? { storeId: String(doc.storeId) } : {};
  emitEvent({ type, category: CATEGORIES.CATALOG, targetType, targetId: doc._id, reason, metadata: { ...store, ...metadata } }, ctx);
}

// ---------- Marketplace: alcance por sucursal ----------
// FORBIDDEN a partir de una denegación de domain/access.js ({ reason, permission? | storeId? }).
function deny(denial) {
  if (denial.reason === 'STORE_NOT_ASSIGNED') throw forbidden('Esa sucursal no está asignada a tu usuario.', 'STORE_NOT_ASSIGNED', { storeId: denial.storeId });
  throw forbidden(`Se requiere el permiso "${denial.permission}".`, 'PERMISSION_REQUIRED', { permission: denial.permission });
}

// FORBIDDEN de un cambio de estado o de una entrega (orderStatusDenial,
// acceptDeliveryDenial, releaseDeliveryDenial). `cancel`: la denegación genérica es ORDER_CANCEL_DENIED.
function denyOrder(denial, { cancel = false } = {}) {
  const status = denial.status ? { status: denial.status } : {};
  if (denial.reason === 'NOT_ASSIGNED_DRIVER') throw forbidden('La orden tiene otro repartidor asignado.', 'NOT_ASSIGNED_DRIVER', status);
  if (denial.reason === 'NO_DRIVER_ASSIGNED') throw forbidden('La orden aún no tiene repartidor: primero hay que aceptarla.', 'NO_DRIVER_ASSIGNED', status);
  if (denial.reason === 'OWN_ORDER') throw forbidden('No puedes repartir una orden tuya.', 'OWN_ORDER');
  if (denial.reason === 'ORDER_STATUS_CHANGE_DENIED') {
    if (cancel) throw forbidden('No tienes permiso para cancelar esta orden.', 'ORDER_CANCEL_DENIED');
    throw forbidden(`No tienes permiso para pasar esta orden a ${denial.status}.`, 'ORDER_STATUS_CHANGE_DENIED', status);
  }
  deny(denial); // PERMISSION_REQUIRED, STORE_NOT_ASSIGNED
}

// catalog:manage o stock:manage sobre los artículos de la sucursal `storeId`.
function requireStoreItemPermission(ctx, permission, storeId) {
  const me = requireAuth(ctx);
  const denial = storeItemDenial(me, permission, storeId);
  if (denial) deny(denial);
  return me;
}

// Alta de un producto o paquete: la sucursal del input debe estar en el alcance y existir.
async function requireCatalogStore(ctx, storeId) {
  requireStoreItemPermission(ctx, PERMISSIONS.CATALOG_MANAGE, storeId);
  if (!mongoose.isValidObjectId(storeId) || !(await Store.exists({ _id: oid(storeId) }))) throw notFound('STORE', storeId);
}

async function requirePromotionScope(ctx, storeId) {
  const me = requirePermission(ctx, PERMISSIONS.CATALOG_MANAGE);
  if (storeId == null) {
    requirePermission(ctx, PERMISSIONS.ALL_STORES);
    return me;
  }
  await requireCatalogStore(ctx, storeId);
  return me;
}

async function assertPromotionWindow(input) {
  validateWindow(input.startsAt, input.endsAt);
  if (input.sortOrder != null && (!Number.isInteger(input.sortOrder) || input.sortOrder < 0)) throw new DomainError('El orden de presentación debe ser un entero no negativo.', 'INVALID_PROMOTION_ORDER');
  if (input.priority != null && !Number.isInteger(input.priority)) throw new DomainError('La prioridad debe ser un número entero.', 'INVALID_PROMOTION_ORDER');
  if (input.rule === 'CATEGORY' && !input.categoryId) throw new DomainError('Selecciona una categoría para esta colección.', 'PROMOTION_CATEGORY_REQUIRED');
  if (input.rule === 'CURATED' && !(input.productIds?.length)) throw new DomainError('Agrega al menos un producto a la colección.', 'PROMOTION_PRODUCTS_REQUIRED');
  if ((input.productIds?.length ?? 0) > 100) throw new DomainError('Una colección admite hasta 100 productos seleccionados.', 'PROMOTION_PRODUCT_LIMIT');
  if (new Set((input.productIds ?? []).map(String)).size !== (input.productIds ?? []).length) throw new DomainError('La colección repite productos.', 'PROMOTION_DUPLICATE_PRODUCT');
  if (input.categoryId && !(await Category.exists({ _id: oid(input.categoryId) }))) throw notFound('CATEGORY', input.categoryId);
  if (input.productIds?.length) {
    const docs = await Product.find({ _id: { $in: input.productIds.map(oid) } }).select('_id storeId');
    if (docs.length !== new Set(input.productIds.map(String)).size) throw notFound('PRODUCT', input.productIds.join(','));
    if (input.storeId && docs.some(p => String(p.storeId) !== String(input.storeId))) throw new DomainError('Todos los productos deben pertenecer a la sucursal de la colección.', 'PROMOTION_STORE_MISMATCH');
  }
}

async function assertCollectionReference(collectionId, storeId) {
  const collection = await CommercialCollection.findById(collectionId);
  if (!collection) throw notFound('COMMERCIAL_COLLECTION', collectionId);
  if (collection.storeId && String(collection.storeId) !== String(storeId ?? '')) throw new DomainError('La colección pertenece a otra sucursal.', 'PROMOTION_STORE_MISMATCH');
  return collection;
}

async function assertBannerReferences(input) {
  validateBannerTarget(input);
  validateWindow(input.startsAt, input.endsAt);
  if (input.slot < 1 || input.slot > 5) throw new DomainError('El banner debe usar una posición del 1 al 5.', 'INVALID_BANNER_SLOT');
  if (input.productId) {
    if (!input.storeId) throw new DomainError('Un banner que apunta a un producto debe pertenecer a una sucursal.', 'PROMOTION_STORE_REQUIRED');
    const product = await Product.findById(input.productId).select('storeId isActive');
    if (!product || !product.isActive) throw new DomainError('El producto destino no existe o está inactivo.', 'INVALID_BANNER_DESTINATION');
    if (input.storeId && String(product.storeId) !== String(input.storeId)) throw new DomainError('El producto destino pertenece a otra sucursal.', 'PROMOTION_STORE_MISMATCH');
  }
  if (input.collectionId) {
    const collection = await assertCollectionReference(input.collectionId, input.storeId);
    if (!collection.isActive) throw new DomainError('La colección destino está inactiva.', 'INVALID_BANNER_DESTINATION');
  }
}

// Producto o paquete que se va a editar: primero el permiso, luego que exista
// y por último que su sucursal esté en el alcance.
async function managedItem(ctx, permission, Model, entity, id) {
  requirePermission(ctx, permission);
  const doc = mongoose.isValidObjectId(id) ? await Model.findById(id) : null;
  if (!doc) throw notFound(entity, id);
  requireStoreItemPermission(ctx, permission, doc.storeId);
  return doc;
}
const managedProduct = (ctx, permission, id) => managedItem(ctx, permission, Product, 'PRODUCT', id);
const managedPackage = (ctx, id) => managedItem(ctx, PERMISSIONS.CATALOG_MANAGE, Package, 'PACKAGE', id);

// Los artículos de una sucursal inactiva no se listan al público; quien
// administra su catálogo o su inventario sí los ve.
const activeStoreIds = () => Store.find({ isActive: true }).distinct('_id');
const storeVisible = (ctx, store) => store.isActive || seesStoreItems(ctx.currentUser, store._id);

// Límite por hora de `action`. Cuenta por IP o, con `subject` (p. ej. un correo), por ese valor;
// la llave de Redis lleva solo su hash.
async function enforceAuthRateLimit(action, ctx, limit = 5, subject = ctx.ip || 'unknown') {
  if (!redisClient.isReady) throw new DomainError('El servicio de registro no está disponible temporalmente.', 'SERVICE_UNAVAILABLE', { service: 'RATE_LIMIT' });
  const subjectHash = createHash('sha256').update(String(subject)).digest('hex').slice(0, 24);
  const key = `auth-rate:${action}:${subjectHash}`;
  try {
    const count = await redisClient.incr(key);
    if (count === 1) await redisClient.expire(key, 3600);
    if (count > limit) throw new DomainError('Intenta de nuevo más tarde.', 'RATE_LIMITED', { retryAfterSeconds: 3600 });
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError('El servicio de registro no está disponible temporalmente.', 'SERVICE_UNAVAILABLE', { service: 'RATE_LIMIT' });
  }
}

// Un producto o paquete que se resuelve por id para mostrarlo: null si es de
// una sucursal inactiva (o sin sucursal) y quien consulta no administra sus
// artículos ni tiene scope:all_stores. Igual que los listados.
async function visibleItem(ctx, doc) {
  if (!doc) return null;
  const store = doc.storeId != null && mongoose.isValidObjectId(doc.storeId) ? await Store.findById(doc.storeId).select('isActive') : null;
  return store?.isActive || seesStoreItems(ctx.currentUser, doc.storeId) ? doc : null;
}

// Filtro de los listados de productos y paquetes (null = nada que listar).
// activeOnly: false solo se respeta en las sucursales cuyos artículos ve quien
// consulta; para los demás se trata como true, sin error. Sin storeId: todas
// las sucursales activas (búsqueda del marketplace).
async function listingFilter(ctx, storeId, activeOnly) {
  const me = ctx.currentUser;
  if (storeId == null) {
    const base = { storeId: { $in: await activeStoreIds() } };
    if (activeOnly || hasPermission(me, PERMISSIONS.ALL_STORES)) return activeOnly ? { ...base, isActive: true } : base;
    const managed = (me?.storeIds ?? []).filter(id => mongoose.isValidObjectId(id) && managesStoreItems(me, id)).map(oid);
    return managed.length ? { ...base, $or: [{ isActive: true }, { storeId: { $in: managed } }] } : { ...base, isActive: true };
  }
  const store = mongoose.isValidObjectId(storeId) ? await Store.findById(storeId).select('isActive') : null;
  return storeFilterOf(ctx, store, activeOnly);
}

// Lo mismo para una sucursal ya cargada (Store.products / Store.packages).
function storeFilterOf(ctx, store, activeOnly) {
  if (!store || !storeVisible(ctx, store)) return null;
  const onlyActive = activeOnly || !seesStoreItems(ctx.currentUser, store._id);
  return { storeId: store._id, ...(onlyActive ? { isActive: true } : {}) };
}

function listProducts(filter, { categoryId, search, limit, offset }) {
  if (!filter) return [];
  const q = { ...filter };
  if (categoryId) q.categoryId = oid(categoryId);
  if (search) q.$text = { $search: search };
  return Product.find(q).sort({ name: 1 }).skip(offset).limit(Math.min(limit, 100)).exec();
}

function listPackages(filter) {
  if (!filter) return [];
  return Package.find(filter).sort({ name: 1 }).exec();
}

// Productos del contenido de un paquete: deben existir y ser de su sucursal.
async function assertPackageProducts(storeId, items) {
  const ids = uniq(items.map(i => i.productId));
  const docs = ids.every(id => mongoose.isValidObjectId(id)) ? await Product.find({ _id: { $in: ids.map(oid) } }).select('storeId') : [];
  if (docs.length !== ids.length) throw new DomainError('Algún producto del paquete no existe en el catálogo.', 'PACKAGE_PRODUCT_NOT_FOUND');
  assertPackageSameStore(storeId, docs);
}

// Reportes: $match de las sucursales del alcance (ADMIN: todas; personal: sus WORKS_AT).
function reportStoreMatch(ctx, storeId) {
  const me = requirePermission(ctx, PERMISSIONS.REPORTS_VIEW);
  const scope = reportStoreScope(me, storeId);
  if (scope.denied) deny(scope.denied);
  if (scope.storeIds == null) return {};
  return { storeId: { $in: scope.storeIds.filter(id => mongoose.isValidObjectId(id)).map(oid) } };
}

async function storeNames(ids) {
  const valid = uniq(ids.filter(Boolean));
  const docs = valid.length ? await Store.find({ _id: { $in: valid.map(oid) } }).select('name') : [];
  return new Map(docs.map(d => [String(d._id), d.name]));
}

async function storefrontContentFor(storeId, now = new Date(), { prioritizeCollections = false } = {}) {
  const store = mongoose.isValidObjectId(storeId) ? await Store.findById(storeId).select('isActive') : null;
  if (!store?.isActive) throw notFound('ACTIVE_STORE', storeId);
  const collectionSort = prioritizeCollections
    ? { priority: -1, sortOrder: 1, _id: 1 }
    : { sortOrder: 1, _id: 1 };
  const [globalBanners, storeBanners, globalCollections, storeCollections, globalPortfolios, storePortfolios] = await Promise.all([
    HomeBanner.find({ storeId: null, ...inWindowFilter(now) }).sort({ slot: 1 }).limit(5).exec(),
    HomeBanner.find({ storeId: oid(storeId), ...inWindowFilter(now) }).sort({ slot: 1 }).limit(5).exec(),
    CommercialCollection.find({ storeId: null, ...inWindowFilter(now) }).sort(collectionSort).limit(50).exec(),
    CommercialCollection.find({ storeId: oid(storeId), ...inWindowFilter(now) }).sort(collectionSort).limit(50).exec(),
    Portfolio.find({ storeId: null, ...inWindowFilter(now) }).sort({ sortOrder: 1, _id: 1 }).limit(50).exec(),
    Portfolio.find({ storeId: oid(storeId), ...inWindowFilter(now) }).sort({ sortOrder: 1, _id: 1 }).limit(50).exec(),
  ]);
  const bannersBySlot = new Map(globalBanners.filter(b => isInWindow(b, now)).map(b => [b.slot, b]));
  for (const banner of storeBanners.filter(item => isInWindow(item, now))) bannersBySlot.set(banner.slot, banner);
  const mergeBySlug = (globalItems, localItems) => {
    const merged = new Map(globalItems.filter(item => isInWindow(item, now)).map(item => [item.slug, item]));
    for (const item of localItems.filter(entry => isInWindow(entry, now))) merged.set(item.slug, item);
    return [...merged.values()];
  };
  const collections = mergeBySlug(globalCollections, storeCollections);
  if (prioritizeCollections) {
    collections.sort((a, b) =>
      (Number(b.priority) || 0) - (Number(a.priority) || 0) || a.sortOrder - b.sortOrder || String(a._id).localeCompare(String(b._id))
    );
  } else {
    collections.splice(0, collections.length, ...sortByOrder(collections));
  }
  const collectionIds = new Set(collections.map(item => String(item._id)));
  const portfolios = sortByOrder(mergeBySlug(globalPortfolios, storePortfolios)
    .filter(item => collectionIds.has(String(item.collectionId)))).slice(0, 12);
  const productTargetIds = [...bannersBySlot.values()].filter(item => item.productId).map(item => item.productId);
  const availableProductTargets = new Set((productTargetIds.length
    ? await Product.find({ _id: { $in: productTargetIds }, storeId: oid(storeId), isActive: true, stock: { $gt: 0 } }).select('_id').lean()
    : []).map(item => String(item._id)));
  const banners = [];
  for (const banner of bannersBySlot.values()) {
    if (banner.collectionId && !collectionIds.has(String(banner.collectionId))) continue;
    if (banner.productId && !availableProductTargets.has(String(banner.productId))) continue;
    banners.push(banner);
  }
  return { banners: banners.sort((a, b) => a.slot - b.slot).slice(0, 5), collections: collections.slice(0, 12), portfolios };
}

// Refleja la sucursal en Neo4j (el alcance del personal se define con WORKS_AT).
async function syncStoreNode(store) {
  if (!isNeo4jReady()) return;
  await rbac.syncStores([store]).catch(err => console.warn('⚠️  Sucursal sin sincronizar en Neo4j:', err.message));
}

// Producto que ya no existe en el catálogo: cuenta como no disponible.
const missingProduct = id => new ProductEntity({ _id: id, name: 'Producto eliminado', price: 0, stock: 0, isActive: false });

async function loadProducts(ids) {
  const docs = ids.length ? await Product.find({ _id: { $in: uniq(ids).map(oid) } }) : [];
  return new Map(docs.map(d => [String(d._id), new ProductEntity(d)]));
}

// Convierte documentos de paquete en entidades de dominio con sus productos cargados (una sola consulta).
async function toDomainPackages(docs) {
  const products = await loadProducts(docs.flatMap(d => d.items.map(i => i.productId)));
  return new Map(docs.map(d => [String(d._id), new PackageEntity(d, d.items.map(i => ({
    product: products.get(String(i.productId)) ?? missingProduct(i.productId),
    quantity: i.quantity,
  })))]));
}

// Memoiza la entidad por documento para que availableStock/alaCarteTotal/savings no recarguen productos.
const packageEntities = new WeakMap();
function packageEntity(doc) {
  if (!packageEntities.has(doc)) packageEntities.set(doc, toDomainPackages([doc]).then(m => m.get(String(doc._id))));
  return packageEntities.get(doc);
}

// Carga el catálogo actual (Mongo, nunca el caché) para unas partidas.
// Lo que ya no existe queda en null en lugar de lanzar.
async function loadLines(refs) {
  const packageIds = refs.filter(r => r.packageId).map(r => r.packageId);
  const pkgDocs = packageIds.length ? await Package.find({ _id: { $in: uniq(packageIds).map(oid) } }) : [];
  const [packages, products] = await Promise.all([
    toDomainPackages(pkgDocs),
    loadProducts(refs.filter(r => r.productId).map(r => r.productId)),
  ]);
  return refs.map(r => (r.packageId
    ? { ...r, package: packages.get(r.packageId) ?? null }
    : { ...r, product: products.get(r.productId) ?? null }));
}

// Carga productos y paquetes de un carrito y arma las líneas para el dominio.
async function buildLines(items) {
  if (!items?.length) throw new DomainError('El carrito está vacío.', 'CART_EMPTY');
  const lines = await loadLines(items.map(i => ({ ...itemRef(i), quantity: i.quantity })));
  for (const l of lines) {
    if (l.packageId && !l.package) throw notFound('PACKAGE', l.packageId);
    if (l.productId && !l.product) throw notFound('PRODUCT', l.productId);
  }
  return lines;
}

// ---------- Cotizaciones (Redis, 15 min) ----------
// Lo que se guarda y se compara al comprar: partidas con precio, envío y total.
function quoteRecord({ mode, store }, priced) {
  return {
    mode,
    storeId: store ? String(store._id) : null,
    items: priced.items.map(i => ({
      productId: i.productId ?? null, packageId: i.packageId ?? null, quantity: i.quantity,
      unitPrice: i.unitPrice, discountPercent: i.discountPercent, lineTotal: i.lineTotal,
    })),
    deliveryFee: priced.deliveryFee,
    total: priced.total,
  };
}

async function issueQuote({ mode, store }, priced) {
  const { quoteId, expiresAt } = await saveQuote(quoteRecord({ mode, store }, priced));
  const { stockDemand: _demand, ...amounts } = priced;
  return { mode, ...amounts, quoteId, expiresAt };
}

// Resumen serializable que viaja en extensions.newQuote cuando hay que reconfirmar.
const quoteSummary = q => ({
  quoteId: q.quoteId, expiresAt: q.expiresAt, subtotal: q.subtotal, discountTotal: q.discountTotal,
  deliveryFee: q.deliveryFee, total: q.total,
  items: q.items.map(({ productId, packageId, name, quantity, unitPrice, discountPercent, lineTotal }) => ({
    productId: productId ?? null, packageId: packageId ?? null, name, quantity, unitPrice, discountPercent, lineTotal,
  })),
});

// Si el cliente confirmó una cotización, el cobro debe coincidir con ella.
async function assertMatchesQuote(quoteId, { mode, store }, priced) {
  const quoted = await getQuote(quoteId);
  try {
    if (!quoted) throw new DomainError('La cotización expiró o no existe. Revisa el total y confirma de nuevo.', 'QUOTE_EXPIRED');
    assertQuoteStillValid(quoted, quoteRecord({ mode, store }, priced));
  } catch (err) {
    if (err instanceof DomainError) err.extensions.newQuote = quoteSummary(await issueQuote({ mode, store }, priced));
    throw err;
  }
}

async function listPickupSlots(storeId, days = 3) {
  const store = mongoose.isValidObjectId(storeId) ? await Store.findById(storeId).exec() : null;
  if (!store?.isActive) throw notFound('ACTIVE_STORE', storeId);
  const config = store.pickupConfig;
  if (!config?.enabled) return { configured: false, timeZone: config?.timeZone ?? 'America/Chihuahua', slots: [] };
  const slots = generatePickupSlots(config, { now: new Date(), days });
  if (!slots.length) return { configured: true, timeZone: config.timeZone, slots: [] };
  const starts = slots.map(slot => slot.startsAt);
  const reservations = await PickupSlot.find({ storeId: store._id, startsAt: { $in: starts } }).lean();
  const byStart = new Map(reservations.map(slot => [slot.startsAt.toISOString(), slot]));
  return { configured: true, timeZone: config.timeZone, slots: slots.map(slot => {
    const reservation = byStart.get(slot.startsAt.toISOString());
    const capacity = slot.capacity;
    const remaining = Math.max(0, capacity - (reservation?.reserved ?? 0));
    return { ...slot, capacity, remaining, available: remaining > 0 };
  }) };
}

async function reservePickupSlot(store, requestedStart) {
  const config = store.pickupConfig;
  if (!config?.enabled) {
    if (requestedStart) throw new DomainError('La sucursal no tiene turnos de recogida configurados.', 'PICKUP_UNAVAILABLE', { storeId: String(store._id) });
    return null; // compatibilidad con órdenes de tiendas aún no configuradas
  }
  const candidates = generatePickupSlots(config, { now: new Date(), days: 3 });
  let selected = candidates;
  if (requestedStart) {
    const start = new Date(requestedStart);
    if (!Number.isFinite(start.getTime())) {
      throw new DomainError('El turno de recogida seleccionado no es válido.', 'SLOT_FULL', { storeId: String(store._id), startsAt: null });
    }
    selected = candidates.filter(slot => slot.startsAt.getTime() === start.getTime());
    if (!selected.length) throw new DomainError('El turno elegido ya no está disponible. Selecciona otro horario.', 'SLOT_FULL', { storeId: String(store._id), startsAt: start.toISOString() });
  }
  for (const slot of selected) {
    const key = { storeId: store._id, startsAt: slot.startsAt };
    try {
      await PickupSlot.updateOne(key, { $setOnInsert: { ...key, capacity: config.capacityPerSlot, reserved: 0 } }, { upsert: true });
    } catch (error) {
      if (error?.code !== 11000) throw error; // otra solicitud creó el mismo contador
    }
    const reserved = await PickupSlot.findOneAndUpdate(
      { ...key, reserved: { $lt: config.capacityPerSlot } },
      { $set: { capacity: config.capacityPerSlot }, $inc: { reserved: 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (reserved) return slot.startsAt;
  }
  const startsAt = requestedStart ? new Date(requestedStart).toISOString() : null;
  throw new DomainError('El turno de recogida seleccionado ya no tiene cupo.', 'SLOT_FULL', { storeId: String(store._id), startsAt });
}

async function releasePickupSlot(storeId, startsAt) {
  if (!storeId || !startsAt) return;
  await PickupSlot.updateOne({ storeId, startsAt, reserved: { $gt: 0 } }, { $inc: { reserved: -1 } });
}

// ---------- Crear una orden (createOrder y checkoutCart) ----------
// Con tarjeta (PIC-166): antes de apartar nada se exige el mínimo de Stripe y la cuenta lista de
// la sucursal; la orden nace REQUIRES_PAYMENT (oculta a la sucursal) con stock y turno apartados
// y, en la web, con su Checkout Session. Si Stripe falla al crear la sesión, la orden se cancela
// (repone stock y turno) y responde SERVICE_UNAVAILABLE (PAYMENTS).
async function placeOrder({ userId, mode, storeId, address, addressId, items, notes, idempotencyKey, quoteId, pickupSlotStart, paymentMethod = 'CASH', cardFlow = 'HOSTED_CHECKOUT', fromCart = false }, ctx) {
  if (idempotencyKey) {
    const existing = await Order.findOne({ userId: oid(userId), idempotencyKey });
    if (existing) return resumeCardCheckout(existing);
  }

  const user = await User.findById(userId);
  if (!user) throw notFound('USER', userId);
  if (!user.isActive) throw new DomainError('El usuario está desactivado.', 'USER_INACTIVE');

  // Precios y stock salen siempre de Mongo, nunca del caché. La sucursal es la de los artículos.
  const lines = await buildLines(items);
  const store = await purchaseStore(lines, storeId);
  const deliveryAddress = mode === 'DELIVERY' ? resolveDeliveryAddress(address, addressId, user) : null;
  const priced = priceOrder({ mode, store, deliveryAddress, lines, requireAddress: true });
  if (quoteId) await assertMatchesQuote(quoteId, { mode, store }, priced);

  if (mode === 'DELIVERY' && pickupSlotStart) throw new DomainError('Una orden a domicilio no puede elegir un turno de recogida.', 'PICKUP_SLOT_FOR_DELIVERY');
  const card = paymentMethod === 'CARD';
  let destination = null;
  if (card) {
    assertCardAmount(store._id, priced.total);
    destination = await orderPayments.cardDestination(store);
  }
  // Reserva de cupo y stock antes de guardar la orden. Ambos se liberan si la escritura falla.
  let reservedSlot = null;
  let taken = [];
  let order;
  try {
    if (mode === 'PICKUP') reservedSlot = await reservePickupSlot(store, pickupSlotStart);
    taken = await takeStock(priced.stockDemand);
    order = await Order.create({
      number: buildOrderNumber(),
      idempotencyKey: idempotencyKey || null,
      userId: user._id,
      storeId: store._id,
      mode,
      pickupSlotStart: reservedSlot,
      deliveryAddress,
      items: priced.items,
      deliveryFee: priced.deliveryFee,
      total: priced.total,
      notes,
      paymentMethod: card ? 'CARD' : 'CASH',
      paymentStatus: card ? 'REQUIRES_PAYMENT' : 'NOT_REQUIRED',
      payment: card ? {
        flow: cardFlow, livemode: orderPayments.livemode, amountCents: toCentavos(priced.total), destination,
        expiresAt: new Date(Date.now() + CARD_PAYMENT_WINDOW_MS), fromCart,
      } : null,
      // Quien crea la orden: el cliente, o el admin / gestor de usuarios que la crea a su nombre.
      statusHistory: [statusChangeEntry('PENDING', ctx.currentUser?.id ? ctx.currentUser : { id: user._id, role: 'CUSTOMER' })],
    });
  } catch (err) {
    if (taken.length) await releaseStock(taken);
    if (reservedSlot) await releasePickupSlot(store._id, reservedSlot);
    if (err.code === 11000 && idempotencyKey) return resumeCardCheckout(await Order.findOne({ userId: user._id, idempotencyKey }));
    throw err;
  }

  await Promise.all([deleteQuote(quoteId), pushRecentOrder(order.userId, order._id)]);
  emitEvent({
    type: 'ORDER_CREATED', category: CATEGORIES.ORDER, targetType: 'Order', targetId: order._id,
    reason: `Orden ${order.number}`,
    metadata: {
      number: order.number, customerId: String(order.userId), storeId: String(order.storeId), mode: order.mode,
      total: order.total, deliveryFee: order.deliveryFee, itemCount: order.items.length, quoteId: quoteId ?? null,
      paymentMethod: order.paymentMethod,
    },
  }, ctx);
  return card ? resumeCardCheckout(order, store.name) : order;
}

// Orden web con tarjeta sin sesión de pago (recién creada, o un reintento tras un corte):
// crea la Checkout Session (idempotente). Si Stripe no la crea, la orden se cancela.
async function resumeCardCheckout(order, storeName) {
  if (!order || order.paymentMethod !== 'CARD' || order.payment?.flow !== 'HOSTED_CHECKOUT') return order;
  if (order.payment.checkoutSessionId || order.paymentStatus !== 'REQUIRES_PAYMENT' || order.status !== 'PENDING') return order;
  try {
    return await orderPayments.startHostedCheckout(order, storeName ?? (await Store.findById(order.storeId).select('name'))?.name ?? order.number);
  } catch (err) {
    await systemCancelOrder(order._id, SYSTEM_CTX, { paymentStatus: 'ABANDONED' }).catch(cancelErr =>
      console.error(`⚠️  No se pudo cancelar la orden ${order.number} sin sesión de pago (${cancelErr?.name ?? 'error'}); el barrido la abandonará.`));
    throw err;
  }
}

// ---------- Carrito (Redis) ----------
// Lee el carrito, lo contrasta con el catálogo actual y cotiza lo disponible.
// La sucursal del carrito es la de sus partidas (`storeId` es solo una pista);
// las de otra sucursal (carritos anteriores al marketplace) quedan como OTHER_STORE.
async function buildCart(userId, { mode = 'PICKUP', storeId: hintStoreId } = {}) {
  const lines = await loadLines(await cartStore.getCart(userId));
  const storeId = cartStoreId(lines, hintStoreId);
  const { available, unavailable } = reconcileCart(lines, { storeId });
  const unavailableKeys = new Set(unavailable.map(u => u.productId ?? u.packageId));

  let quote = null;
  let quoteError = null;
  if (available.length) {
    try {
      const store = await purchaseStore(available);
      quote = await issueQuote({ mode, store }, priceOrder({ mode, store, lines: available }));
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      quoteError = err.message; // p. ej. el mismo producto suelto y en paquete supera el stock
    }
  }

  return {
    storeId,
    items: lines.map(l => ({
      productId: l.productId ?? null, packageId: l.packageId ?? null, quantity: l.quantity,
      available: !unavailableKeys.has(l.productId ?? l.packageId),
    })),
    unavailable: unavailable.map(u => ({
      productId: u.productId ?? null, packageId: u.packageId ?? null, quantity: u.quantity,
      name: (u.package ?? u.product)?.name ?? (u.packageId ? 'Paquete eliminado' : 'Producto eliminado'),
      reason: u.reason, availableQuantity: u.available,
    })),
    itemCount: lines.reduce((n, l) => n + l.quantity, 0),
    quote,
    quoteError,
  };
}

// Valida la referencia antes de guardarla en el carrito: debe existir, estar
// activa, tener sucursal y ser de la sucursal que ya tiene el carrito
// (CART_STORE_MISMATCH: el cliente ofrece vaciarlo y agregar).
async function assertCartAcceptsRef(userId, ref) {
  const id = ref.productId ?? ref.packageId;
  const Model = ref.productId ? Product : Package;
  const what = ref.productId ? 'PRODUCT' : 'PACKAGE';
  if (!mongoose.isValidObjectId(id)) throw notFound(what, id);
  const doc = await Model.findById(id).select('name isActive storeId');
  if (!doc) throw notFound(what, id);
  const store = doc.storeId ? await Store.findById(doc.storeId).select('name isActive') : null;
  if (store && !store.isActive) throw new DomainError(`La sucursal "${store.name}" no está activa.`, 'STORE_INACTIVE', { storeId: String(store._id), name: store.name });
  if (!doc.isActive) {
    throw new DomainError(`"${doc.name}" no está disponible.`, 'ITEM_UNAVAILABLE', { itemType: what, id: String(id), name: doc.name });
  }
  if (!doc.storeId) throw new DomainError(`"${doc.name}" no pertenece a ninguna sucursal.`, 'ITEM_WITHOUT_STORE', { itemType: what, id: String(id), name: doc.name });
  const lines = await loadLines(await cartStore.getCart(userId));
  assertCartAccepts(cartStoreId(lines), doc.storeId);
}

const cartMutationLockKey = userId => `cart:mutation:${userId}`;

// Descuenta stock solo si alcanza (condición atómica por producto). Si algún
// producto no alcanza, devuelve lo ya descontado y rechaza la compra.
async function takeStock(demand) {
  const taken = [];
  try {
    for (const { productId, quantity } of demand) {
      const res = await Product.updateOne({ _id: oid(productId), stock: { $gte: quantity } }, { $inc: { stock: -quantity } });
      if (res.modifiedCount !== 1) {
        await releaseStock(taken);
        const p = await Product.findById(productId).select('name stock');
        throw new DomainError(`Sin stock suficiente de "${p?.name ?? productId}" (disponible: ${p?.stock ?? 0}).`, 'INSUFFICIENT_STOCK', {
          productId: String(productId), name: p?.name ?? String(productId), requested: quantity, available: p?.stock ?? 0,
        });
      }
      taken.push({ productId, quantity });
    }
  } finally {
    await invalidateProducts(taken.map(t => t.productId)); // el stock cambió: se descarta la copia en Redis
  }
  return taken;
}

async function releaseStock(demand) {
  await Promise.all(demand.map(({ productId, quantity }) =>
    Product.updateOne({ _id: oid(productId) }, { $inc: { stock: quantity } })));
  await invalidateProducts(demand.map(d => d.productId));
}

// Sucursal de una compra: la de sus partidas, que debe existir y estar activa.
// `hintStoreId` (el storeId del cliente) solo se valida: si difiere, STORE_MISMATCH.
async function purchaseStore(lines, hintStoreId = null) {
  const storeId = linesStoreId(lines, hintStoreId);
  const store = storeId ? await Store.findById(storeId) : null;
  if (!store) throw notFound('STORE', storeId);
  if (!store.isActive) throw new DomainError(`La sucursal "${store.name}" no está activa.`, 'STORE_INACTIVE', { storeId: String(store._id), name: store.name });
  return store;
}

// ------------------------------------------------------------
// Scalars
// ------------------------------------------------------------
const DateTime = new GraphQLScalarType({
  name: 'DateTime',
  description: 'Fecha y hora en formato ISO-8601 (UTC).',
  serialize(value) {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) throw new TypeError(`Fecha inválida: ${value}`);
    return d.toISOString();
  },
  parseValue(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) throw new TypeError(`Fecha inválida: ${value}`);
    return d;
  },
  parseLiteral(ast) {
    if (ast.kind !== Kind.STRING) throw new TypeError('DateTime debe ser una cadena ISO-8601.');
    const d = new Date(ast.value);
    if (Number.isNaN(d.getTime())) throw new TypeError(`Fecha inválida: ${ast.value}`);
    return d;
  },
});

// ------------------------------------------------------------
// Resolvers
// ------------------------------------------------------------
const authResolvers = createAuthResolvers(redisClient); // sesión, acceso (Neo4j) y administración de roles
const passwordRecoveryResolvers = createPasswordRecoveryResolvers({
  User, redisClient, sendEmail: sendTransactionalEmail, buildEmail: buildPasswordResetEmail,
  hashPassword, revokeUserSessions, withUserLifecycleLock,
  cacheUser,
  emitEvent,
  securityCategory: CATEGORIES.SECURITY,
});
// Solicitud pública de alta de tienda (sin sesión; el token del borrador es la credencial).
const storeApplicationResolvers = createStoreApplicationResolvers({
  StoreApplication, StoreApplicationVerification,
  cipher: storeApplicationKey.key ? createStoreApplicationCipher(storeApplicationKey.key) : null, // null: desactivada
  enforceRateLimit: enforceAuthRateLimit,
  sendEmail: sendTransactionalEmail, buildEmail: buildStoreApplicationCodeEmail,
  emitEvent,
  storage: storeApplicationStorage,
});
// Revisión de las solicitudes (store_applications:review) y alta de la tienda al aprobar.
const transactions = createTransactionRunner(mongoose.connection);
const storeInvitationDelivery = createStoreInvitationDelivery({ StoreInvitation, sendEmail: sendTransactionalEmail, buildEmail: buildInvitationEmail });
const storeApplicationReviewResolvers = createStoreApplicationReviewResolvers({
  StoreApplication, User,
  authorize: ctx => requirePermission(ctx, PERMISSIONS.STORE_APPLICATIONS_REVIEW),
  documentAccess: createStoreApplicationDocumentAccess({ StoreApplication, storage: storeApplicationStorage, emitEvent }),
  provisioning: createStoreApplicationProvisioning({
    StoreApplication, Store, User, StoreInvitation,
    graph: {
      assertReady: assertRbacReady,
      syncStores: rbac.syncStores, ensureUser: rbac.ensureUser, setStoreOwner: rbac.setStoreOwner, assignStore: rbac.assignStore,
    },
    withTransaction: transactions.withTransaction,
    invitations: storeInvitationDelivery,
    emitEvent,
    newId: () => new mongoose.Types.ObjectId(),
  }),
  sendEmail: sendTransactionalEmail,
  emails: { changesRequested: buildChangesRequestedEmail, rejected: buildRejectedEmail },
  emitEvent,
});
// Invitaciones de la tienda aprobada (PIC-149): vista pública por token, aceptación (con
// contraseña nueva o con la sesión de la cuenta del mismo correo) y reenvío por el OWNER o un ADMIN.
const storeInvitationResolvers = createStoreInvitationResolvers({
  StoreInvitation, Store, User,
  graph: {
    assertReady: assertRbacReady, getAccess: rbac.getAccess, syncStores: rbac.syncStores, ensureUser: rbac.ensureUser,
    storeOwnerIds: rbac.storeOwnerIds, addStoreOwnerIfUnowned: rbac.addStoreOwnerIfUnowned,
    assignStore: rbac.assignStore, assignStoreStaffRole: rbac.assignStoreStaffRole, setRole: rbac.setRole,
  },
  withTransaction: transactions.withTransaction,
  delivery: storeInvitationDelivery,
  enforceRateLimit: enforceAuthRateLimit,
  hashPassword, verifyPassword,
  openSession: (user, ctx) => openUserSession(redisClient, user, ctx),
  revokeSessions: userId => revokeUserSessions(redisClient, userId),
  sessionGates: userId => sessionGates(redisClient, userId),
  withUserLock: (userId, work) => withUserLifecycleLock(redisClient, userId, work),
  requireAuth, forbidden, emitEvent,
  newId: () => new mongoose.Types.ObjectId(),
});
// Cuenta de pagos de cada sucursal y pago de órdenes con tarjeta (Stripe Connect). Sin Stripe
// configurado mongoAPI arranca igual y las mutaciones de pagos responden SERVICE_UNAVAILABLE (PAYMENTS).
const storePaymentResolvers = setupPayments({
  redisClient, withLock: withRedisLeaseLock, emitEvent, category: CATEGORIES.ADMIN, orderCategory: CATEGORIES.ORDER,
  requireAuth, forbidden, deny,
  storeOwnerIds: storeIds => rbac.storeOwnerIds(storeIds),
  cancelOrder: (orderId, ctx) => systemCancelOrder(orderId, ctx),
  clearCart: userId => withRedisLeaseLock(redisClient, cartMutationLockKey(userId), () => cartStore.clearCart(userId), { service: 'CART' }),
});
const { orderPayments } = storePaymentResolvers;

// Cambia el estado de una orden (valida quién puede y la transición, y repone
// stock al cancelar). El cambio y su entrada en statusHistory son UNA escritura
// atómica condicionada al estado y al repartidor que se validaron: si otra
// petición movió la orden, la aceptó o la liberó en medio, no escribe nada, se
// relee y se vuelve a validar contra la orden real, permiso y repartidor
// incluidos (el perdedor recibe ORDER_ALREADY_IN_STATUS, INVALID_STATUS_TRANSITION
// o NOT_ASSIGNED_DRIVER, o se aplica si sigue siendo válido). Así nunca hay una
// transición sin entrada ni una entrada sin transición.
// Actualización con pipeline (Mongoose no castea aquí: ids como ObjectId y fechas como Date).
// Si el historial está vacío, ausente o no empieza en PENDING (la migración no corrió),
// antepone el PENDING inferido; luego agrega la entrada nueva y conserva solo las últimas
// STATUS_HISTORY_MAX (findOneAndUpdate no corre los validadores del esquema).
function statusChangeUpdate(status, actor) {
  const entry = statusChangeEntry(status, actor);
  if (entry.byUserId != null) entry.byUserId = oid(entry.byUserId);
  const history = { $ifNull: ['$statusHistory', []] };
  const firstStatus = { $arrayElemAt: [{ $map: { input: history, as: 'e', in: '$$e.status' } }, 0] };
  const seed = { status: 'PENDING', at: { $ifNull: ['$createdAt', '$updatedAt'] }, byUserId: null, byRole: null, inferred: true };
  return [{
    $set: {
      status: { $literal: status },
      __v: { $add: [{ $ifNull: ['$__v', 0] }, 1] },
      statusHistory: {
        $slice: [{ $concatArrays: [{ $cond: [{ $ne: [firstStatus, 'PENDING'] }, [seed], []] }, history, [{ $literal: entry }]] }, -STATUS_HISTORY_MAX],
      },
    },
  }];
}

// Orden con tarjeta (PIC-166): confirmar cobra la retención y cancelar libera la retención o
// reembolsa, en ese orden. Todo cambio de estado de una orden con tarjeta va bajo el lock de
// pagos de la orden, para que ninguna otra transición caiga entre el dinero y el estado. Si
// Stripe no cobra o no devuelve, el estado no cambia (PAYMENT_CAPTURE_FAILED,
// PAYMENT_REFUND_FAILED o SERVICE_UNAVAILABLE). Los demás cambios no mueven dinero.
async function changeOrderStatus(order, status, ctx, opts = {}) {
  if (order.paymentMethod !== 'CARD') return applyStatusChange(order, status, ctx, opts);
  return orderPayments.withOrderLock(order._id, async () => {
    let current = await loadOrder(order._id);
    if (status === 'CONFIRMED' || status === 'CANCELLED') {
      const denial = orderStatusDenial(ctx.currentUser, current, status);
      if (denial) denyOrder(denial, opts);
      assertTransition(current.status, status, current.mode);
      if (status === 'CONFIRMED') current = await orderPayments.captureForConfirmation(current);
      else current = await orderPayments.releaseForCancellation(current, ctx);
    }
    return applyStatusChange(current, status, ctx, opts);
  });
}

// Cancelación del sistema (pago abandonado, retención vencida): sin permisos de sesión ni autor en
// el historial; repone stock y turno como cualquier cancelación. Ya terminada, la devuelve igual.
async function systemCancelOrder(orderId, ctx, { paymentStatus } = {}) {
  for (;;) {
    const order = await Order.findById(orderId);
    if (!order) return null;
    if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return order;
    const previous = order.status;
    const update = statusChangeUpdate('CANCELLED', null);
    if (paymentStatus) update[0].$set.paymentStatus = { $literal: paymentStatus };
    const updated = await Order.findOneAndUpdate({ _id: order._id, status: previous, driverId: order.driverId ?? null }, update, { returnDocument: 'after' });
    if (updated) return finishStatusChange(updated, previous, 'CANCELLED', ctx);
  }
}

async function applyStatusChange(order, status, ctx, { cancel = false } = {}) {
  const actor = ctx.currentUser;
  // Cada reintento significa que el estado avanzó (las transiciones no regresan)
  // o que cambió el repartidor de una orden READY: termina.
  for (;;) {
    const denial = orderStatusDenial(actor, order, status);
    if (denial) denyOrder(denial, { cancel });
    assertTransition(order.status, status, order.mode);
    const previous = order.status;
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, status: previous, driverId: order.driverId ?? null },
      statusChangeUpdate(status, actor),
      { returnDocument: 'after' },
    );
    if (updated) return finishStatusChange(updated, previous, status, ctx);
    const id = order._id;
    order = await Order.findById(id);
    if (!order) throw notFound('ORDER', id);
  }
}

async function finishStatusChange(order, previous, status, ctx) {
  // Salió de reparto (entregada o cancelada): su última posición ya no se sirve. La escritura de
  // Mongo ya salió bien y esto no la espera: un Redis lento o colgado no retrasa el stock, el evento
  // ni la respuesta. clear nunca lanza ni rechaza; si falla lo registra y el TTL limpia.
  if (previous === 'IN_DELIVERY') void locationStore.clear(order._id);
  // Repone el stock consumido, incluido el contenido de los paquetes.
  if (status === 'CANCELLED') {
    await releaseStock(stockDemand(order.items));
    if (order.mode === 'PICKUP') await releasePickupSlot(order.storeId, order.pickupSlotStart);
  }
  emitEvent({
    type: 'ORDER_STATUS_CHANGED', category: CATEGORIES.ORDER, targetType: 'Order', targetId: order._id,
    reason: `${previous} → ${status}`,
    metadata: { number: order.number, from: previous, to: status, storeId: String(order.storeId), mode: order.mode },
  }, ctx);
  return order;
}

// ---------- Reparto: aceptar y liberar una entrega ----------
// Aceptar no cambia el estado (la orden sigue READY): statusHistory no registra
// nada; la asignación se lee en Order.driver y Order.assignedAt.
async function loadOrder(orderId) {
  const order = mongoose.isValidObjectId(orderId) ? await Order.findById(orderId) : null;
  if (!order) throw notFound('ORDER', orderId);
  return order;
}

// Una entrega activa por repartidor: el índice único parcial
// `one_active_delivery_per_driver` (models/order.js) rechaza con E11000 la
// escritura que le daría una segunda orden READY / IN_DELIVERY.
const isActiveDeliveryClash = err => err?.code === 11000 && Object.hasOwn(err.keyPattern ?? {}, 'driverId');
const activeDeliveryOf = driverId => Order.findOne({ driverId: oid(driverId), status: { $in: ACTIVE_DELIVERY_STATUSES } }).select('_id');
const alreadyDelivering = activeId => new DomainError('Ya tienes una entrega activa: termínala o libérala antes de aceptar otra.', 'ALREADY_DELIVERING', {
  activeOrderId: activeId == null ? null : String(activeId),
});

function deliveryEvent(type, order, driverId, ctx) {
  emitEvent({
    type, category: CATEGORIES.ORDER, targetType: 'Order', targetId: order._id,
    reason: `Orden ${order.number}`,
    metadata: { number: order.number, storeId: String(order.storeId), driverId: String(driverId) },
  }, ctx);
}

// Una sola escritura condicionada a que la orden siga libre ({ READY, DELIVERY,
// driverId: null }): de dos aceptaciones simultáneas solo una la encuentra así.
// Si nada coincide se relee para decir por qué (ORDER_NOT_AVAILABLE + reason).
async function acceptDelivery(orderId, ctx) {
  const me = requirePermission(ctx, PERMISSIONS.ORDERS_DELIVER);
  let order = await loadOrder(orderId);
  const denial = acceptDeliveryDenial(me, order);
  if (denial) denyOrder(denial);
  for (let clashes = 0; ;) {
    // Defensa en profundidad: si el índice único faltara, esto aún impide una
    // segunda entrega activa en serie (ante aceptaciones simultáneas, solo el índice).
    const active = await activeDeliveryOf(me.id);
    if (active && !sameId(active._id, order._id)) throw alreadyDelivering(active._id);
    let updated;
    try {
      updated = await Order.findOneAndUpdate(
        { _id: order._id, mode: 'DELIVERY', status: 'READY', driverId: null },
        { $set: { driverId: oid(me.id), assignedAt: new Date() }, $inc: { __v: 1 } },
        { returnDocument: 'after' },
      );
    } catch (err) {
      if (!isActiveDeliveryClash(err)) throw err;
      const holding = await activeDeliveryOf(me.id);
      // La entrega activa terminó entre el choque y la consulta: se reintenta una vez.
      if (!holding && (clashes += 1) < 2) continue;
      throw alreadyDelivering(holding?._id);
    }
    if (updated) {
      deliveryEvent('DELIVERY_ACCEPTED', updated, me.id, ctx);
      return updated;
    }
    order = await loadOrder(order._id);
    // El mismo repartidor la reintenta (p. ej. tras un corte de red): ya es suya.
    if (order.status === 'READY' && sameId(order.driverId, me.id)) return order;
    const reason = deliveryUnavailableReason(order);
    if (reason) throw orderNotAvailableError(order, reason);
    // Se liberó entre la escritura y la relectura: se intenta de nuevo.
  }
}

// Solo mientras sigue READY. Condicionada al repartidor que se validó: si en medio
// otro la liberó y la tomó, se relee y se vuelve a validar quién puede liberarla.
async function releaseDelivery(orderId, ctx) {
  const me = requireAuth(ctx);
  let order = await loadOrder(orderId);
  for (;;) {
    const denial = releaseDeliveryDenial(me, order);
    if (denial) denyOrder(denial);
    const reason = deliveryUnavailableReason(order);
    if (reason && reason !== 'TAKEN') throw orderNotAvailableError(order, reason);
    if (order.driverId == null) return order; // ya estaba libre
    const { driverId } = order;
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, status: 'READY', driverId },
      { $set: { driverId: null, assignedAt: null }, $inc: { __v: 1 } },
      { returnDocument: 'after' },
    );
    if (updated) {
      deliveryEvent('DELIVERY_RELEASED', updated, driverId, ctx);
      return updated;
    }
    order = await loadOrder(order._id);
  }
}

// ---------- Reparto: ubicación del repartidor (Redis, solo el último punto) ----------
// Se reporta cada ~3 s por repartidor y se lee cada ~2 s por cliente: de la orden se
// carga solo lo que deciden el acceso y el estado (domain/access.js, driver-location.js).
const LOCATION_ORDER_FIELDS = 'status mode driverId storeId userId paymentStatus';
const loadOrderForLocation = orderId =>
  (mongoose.isValidObjectId(orderId) ? Order.findById(orderId).select(LOCATION_ORDER_FIELDS).lean() : null);

// Una sola vez al arrancar: el TTL de cada punto (DRIVER_LOCATION_TTL_SECONDS, 1 a 86400 s; 600 por omisión).
const locationStore = createLocationStore(redisClient, { ttlSeconds: locationTtlSeconds(process.env.DRIVER_LOCATION_TTL_SECONDS) });

// Primero quién (permiso, repartidor asignado) y después el estado, para que la app
// se detenga ante "no es tuya" y ante "ya no está en reparto"; al final, las coordenadas.
// La hora de recepción (at y seq) es la del reloj de Redis y se toma antes de esperar a MongoDB:
// un reporte lento no pisa a uno más nuevo y el reloj de este proceso no interviene.
async function reportDriverLocation(orderId, lat, lng, ctx) {
  const me = requirePermission(ctx, PERMISSIONS.ORDERS_DELIVER);
  const receivedMs = await locationStore.now();
  const order = await loadOrderForLocation(orderId);
  if (!order) throw notFound('ORDER', orderId);
  const denial = reportLocationDenial(me, order);
  if (denial) denyOrder(denial);
  assertTrackable(order);
  assertValidLocation(lat, lng);
  await locationStore.save(order._id, newLocationRecord({ lat, lng, nowMs: receivedMs }));
  return true; // también si se ignoró por el límite de 1 por segundo: un cliente insistente no es un error
}

// El punto vigente de una orden que el solicitante ya puede ver; solo mientras va en camino.
// Solo coordenadas y tiempos: nunca el repartidor. La edad se calcula con la hora de Redis;
// un punto con hora del futuro más allá de la tolerancia se trata como inválido (null).
async function currentDriverLocation(order) {
  if (!isTrackable(order)) return null;
  const { record, nowMs } = await locationStore.get(order._id);
  return record && locationView(record, nowMs);
}

const resolvers = {
  DateTime,

  Access: authResolvers.Access,

  // Los usuarios llegan a GraphQL como vistas planas (ver entity-cache.js): sin passwordHash.
  User: {
    __resolveReference: ref => getUser(ref.id),
  },

  Category: {
    __resolveReference: ref => Category.findById(ref.id).exec(),
    // Categoría global: sus productos activos de todas las sucursales activas.
    products: async cat => Product.find({ categoryId: cat._id, isActive: true, storeId: { $in: await activeStoreIds() } }).sort({ name: 1 }).exec(),
  },

  ProductDiscount: {
    isCurrent: d => isDiscountActive(d),
  },

  Product: {
    __resolveReference: ref => getProduct(ref.id),
    store: p => Store.findById(p.storeId).exec(),
    category: p => Category.findById(p.categoryId).exec(),
    activeDiscountPercent: p => bestDiscountPercent(p.discounts),
    effectivePrice: p => applyDiscount(p.price, bestDiscountPercent(p.discounts)),
    packages: async (p, _, ctx) => {
      const docs = await Package.find({ 'items.productId': p.id, isActive: true }).sort({ name: 1 }).exec();
      return (await Promise.all(docs.map(d => visibleItem(ctx, d)))).filter(Boolean);
    },
  },

  Package: {
    __resolveReference: ref => Package.findById(ref.id).exec(),
    store: doc => Store.findById(doc.storeId).exec(),
    availableStock: async doc => (await packageEntity(doc)).availableStock(),
    alaCarteTotal: async doc => (await packageEntity(doc)).alaCarteTotal(),
    savings: async doc => (await packageEntity(doc)).savings(),
  },

  PackageItem: {
    product: i => getProduct(i.productId),
  },

  // Catálogo de la sucursal (marketplace). Si está inactiva solo lo ve quien lo administra.
  Store: {
    __resolveReference: ref => Store.findById(ref.id).exec(),
    acceptsCardPayments: store => orderPayments.storeAcceptsCards(store._id),
    products: (store, args, ctx) => listProducts(storeFilterOf(ctx, store, args.activeOnly), args),
    packages: (store, { activeOnly }, ctx) => listPackages(storeFilterOf(ctx, store, activeOnly)),
    // Categorías (globales) con al menos un producto activo en esta sucursal.
    categories: async (store, _, ctx) => {
      if (!storeVisible(ctx, store)) return [];
      const ids = await Product.distinct('categoryId', { storeId: store._id, isActive: true });
      return Category.find({ _id: { $in: ids } }).sort({ sortOrder: 1, name: 1 }).exec();
    },
  },

  OrderItem: {
    type: itemType,
    product: i => getProduct(i.productId),
    package: i => (i.packageId ? Package.findById(i.packageId).exec() : null),
    lineDiscount: i => lineDiscount(i),
    contents: i => i.contents ?? [],
  },

  Order: {
    __resolveReference: ref => Order.findById(ref.id).exec(),
    user: o => getUser(o.userId),
    store: o => Store.findById(o.storeId).exec(),
    subtotal: o => orderSubtotal(o.items),
    discountTotal: o => orderDiscountTotal(o.items),
    // Más antiguo primero. `order` viaja con cada entrada para decidir quién ve `by`.
    statusHistory: o => (o.statusHistory ?? []).map(h => ({ ...h.toObject(), order: o })),
    // Solo id y nombre: el cliente no ve el correo ni el rol del repartidor.
    driver: async o => {
      const user = o.driverId ? await getUser(o.driverId) : null;
      return user ? { id: user.id, name: user.name } : null;
    },
    // Mismas reglas que la consulta driverLocation (quien no puede ver la orden, null).
    driverLocation: (o, _, ctx) => (canViewOrder(ctx.currentUser, o) ? currentDriverLocation(o) : null),
    // Pago (PIC-166). Las órdenes anteriores no tienen estos campos: efectivo.
    paymentMethod: o => o.paymentMethod ?? 'CASH',
    paymentStatus: o => o.paymentStatus ?? 'NOT_REQUIRED',
    paymentExpiresAt: o => (o.paymentStatus === 'REQUIRES_PAYMENT' ? o.payment?.expiresAt ?? null : null),
    // La liga de la página de pago, solo para el cliente de la orden y mientras puede pagar.
    checkoutUrl: (o, _, ctx) => (o.paymentStatus === 'REQUIRES_PAYMENT' && o.status === 'PENDING' && sameId(ctx.currentUser?.id, o.userId)
      && o.payment?.checkoutUrl && new Date(o.payment.expiresAt) > new Date() ? o.payment.checkoutUrl : null),
  },

  OrderStatusChange: {
    // El cliente ve el rol, no quién fue; el personal de la sucursal y ADMIN, sí.
    // Solo id y nombre (OrderActor): ni correo ni direcciones del empleado o repartidor.
    by: async (h, _, ctx) => {
      const user = h.byUserId && canSeeStatusActor(ctx.currentUser, h.order) ? await getUser(h.byUserId) : null;
      return user ? { id: user.id, name: user.name } : null;
    },
  },

  ShoppingListItem: {
    type: itemType,
    product: async (i, _, ctx) => visibleItem(ctx, await getProduct(i.productId)),
    package: async (i, _, ctx) => (i.packageId ? visibleItem(ctx, await Package.findById(i.packageId).exec()) : null),
  },

  ShoppingList: {
    user: l => getUser(l.userId),
  },

  CartLine: {
    type: itemType,
    product: i => getProduct(i.productId),
    package: i => (i.packageId ? Package.findById(i.packageId).exec() : null),
  },

  UnavailableCartLine: {
    type: itemType,
  },

  Cart: {
    store: c => (c.storeId ? Store.findById(c.storeId).exec() : null),
  },

  Query: {
    ...authResolvers.Query,
    ...storeApplicationResolvers.Query,
    ...storeApplicationReviewResolvers.Query,
    ...storeInvitationResolvers.Query,
    ...storePaymentResolvers.Query,

    categories: () => Category.find().sort({ sortOrder: 1, name: 1 }).exec(),
    category: (_, { id }) => Category.findById(id).exec(),

    // Sin storeId: el marketplace completo (todas las sucursales activas).
    products: async (_, { storeId, ...args }, ctx) => listProducts(await listingFilter(ctx, storeId, args.activeOnly), args),
    product: async (_, { id }, ctx) => visibleItem(ctx, await getProduct(id)),

    packages: async (_, { storeId, activeOnly }, ctx) => listPackages(await listingFilter(ctx, storeId, activeOnly)),
    package: async (_, { id }, ctx) => visibleItem(ctx, await Package.findById(id).exec()),

    stores: (_, { activeOnly }, ctx) => {
      const filter = activeOnly ? { isActive: true } : {};
      const me = ctx.currentUser;
      if (me?.role === 'OWNER') filter._id = { $in: (me.ownedStoreIds ?? []).map(oid) };
      return Store.find(filter).sort({ name: 1 }).exec();
    },
    store: async (_, { id }, ctx) => {
      const me = ctx.currentUser;
      if (me?.role === 'OWNER' && !(me.ownedStoreIds ?? []).some(storeId => String(storeId) === String(id))) return null;
      return Store.findById(id).exec();
    },
    pickupSlots: (_, { storeId, days }) => listPickupSlots(storeId, days),

    storeCatalog: async (_, { storeId, limit, offset }, ctx) => {
      const store = mongoose.isValidObjectId(storeId) ? await Store.findById(storeId).exec() : null;
      if (!store?.isActive || !storeVisible(ctx, store)) throw notFound('ACTIVE_STORE', storeId);

      const safeLimit = Math.max(1, Math.min(Number(limit) || 48, 100));
      const safeOffset = Math.max(0, Math.min(Number(offset) || 0, 10000));
      const now = new Date();
      const productFilter = storeFilterOf(ctx, store, true);
      const [productDocs, packageDocs, categoryIds, storefrontContent] = await Promise.all([
        Product.find(productFilter ?? { _id: { $in: [] } }).sort({ name: 1 }).skip(safeOffset).limit(safeLimit + 1).exec(),
        Package.find(storeFilterOf(ctx, store, true) ?? { _id: { $in: [] } }).sort({ name: 1 }).limit(100).exec(),
        Product.distinct('categoryId', { storeId: store._id, isActive: true }),
        storefrontContentFor(storeId, now, { prioritizeCollections: true }),
      ]);
      const groups = activeCatalogGroups(storefrontContent.collections.map(catalogGroupView), now).slice(0, 12);
      const hasMoreProducts = productDocs.length > safeLimit;

      return {
        store,
        categories: Category.find({ _id: { $in: categoryIds } }).sort({ sortOrder: 1, name: 1 }).exec(),
        groups,
        products: productDocs.slice(0, safeLimit),
        packages: packageDocs,
        portfolios: storefrontContent.portfolios,
        banners: storefrontContent.banners,
        hasMoreProducts,
      };
    },

    storefrontContent: async (_, { storeId }) => storefrontContentFor(storeId),
    commercialCollections: async (_, { storeId, activeOnly }, ctx) => {
      await requirePromotionScope(ctx, storeId);
      const scope = storeId == null ? { storeId: null } : { storeId: oid(storeId) };
      const docs = await CommercialCollection.find({ ...scope, ...(activeOnly ? { isActive: true } : {}) }).sort({ sortOrder: 1, name: 1 }).limit(100).exec();
      return docs;
    },
    portfolios: async (_, { storeId, activeOnly }, ctx) => {
      await requirePromotionScope(ctx, storeId);
      const scope = storeId == null ? { storeId: null } : { storeId: oid(storeId) };
      return Portfolio.find({ ...scope, ...(activeOnly ? { isActive: true } : {}) }).sort({ sortOrder: 1, name: 1 }).limit(100).exec();
    },
    homeBanners: async (_, { storeId }, ctx) => {
      await requirePromotionScope(ctx, storeId);
      const scope = storeId == null ? { storeId: null } : { storeId: oid(storeId) };
      return HomeBanner.find(scope).sort({ slot: 1 }).exec();
    },
    collectionProducts: async (_, { collectionId, storeId, limit, offset }) => {
      const collection = await CommercialCollection.findById(collectionId);
      if (!collection || (collection.storeId && String(collection.storeId) !== String(storeId)) || !isInWindow(collection)) return [];
      const safeLimit = Math.max(1, Math.min(Number(limit) || 24, 48));
      const safeOffset = Math.max(0, Math.min(Number(offset) || 0, 10000));
      const base = { storeId: oid(storeId), isActive: true };
      let docs;
      if (collection.rule === 'CURATED') {
        docs = await Product.find({ ...base, _id: { $in: collection.productIds } }).exec();
        const position = new Map(collection.productIds.map((id, i) => [String(id), i]));
        docs.sort((a, b) => position.get(String(a._id)) - position.get(String(b._id)));
      } else if (collection.rule === 'CATEGORY') {
        docs = await Product.find({ ...base, categoryId: collection.categoryId }).sort({ name: 1, _id: 1 }).skip(safeOffset).limit(safeLimit).exec();
      } else if (collection.rule === 'ACTIVE_OFFERS') {
        const now = new Date();
        docs = await Product.find({ ...base, discounts: { $elemMatch: { percent: { $gt: 0 }, $or: [{ startsAt: null }, { startsAt: { $lte: now } }], $and: [{ $or: [{ endsAt: null }, { endsAt: { $gt: now } }] }] } } }).sort({ name: 1, _id: 1 }).skip(safeOffset).limit(safeLimit).exec();
      } else {
        const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const sales = await Order.aggregate([
          { $match: { storeId: oid(storeId), status: 'DELIVERED', createdAt: { $gte: since } } },
          { $unwind: '$items' }, { $match: { 'items.productId': { $ne: null } } },
          { $group: { _id: '$items.productId', quantity: { $sum: '$items.quantity' } } },
          { $sort: { quantity: -1, _id: 1 } }, { $skip: safeOffset }, { $limit: safeLimit },
        ]);
        const positions = new Map(sales.map((row, i) => [String(row._id), i]));
        docs = positions.size ? await Product.find({ ...base, _id: { $in: [...positions.keys()].map(oid) } }).exec() : [];
        docs.sort((a, b) => positions.get(String(a._id)) - positions.get(String(b._id)));
      }
      return docs.slice(0, safeLimit);
    },

    users: async (_, { limit, offset }, ctx) => {
      requirePermission(ctx, PERMISSIONS.USERS_MANAGE);
      const docs = await User.find().sort({ createdAt: -1 }).skip(offset).limit(Math.min(limit, 100)).exec();
      return docs.map(userView);
    },
    user: (_, { id }, ctx) => {
      requireSelfOrPermission(ctx, id);
      return getUser(id);
    },

    // Cliente: las suyas. Personal: las de sus sucursales. ADMIN: todas (ver ordersFilter).
    orders: (_, { userId, storeId, status, limit, offset }, ctx) => {
      const q = ordersFilter(requireAuth(ctx), { userId, storeId });
      if (status) q.status = status;
      return Order.find(q).sort({ createdAt: -1 }).skip(offset).limit(Math.min(limit, 100)).exec();
    },
    myOrderNotifications: async (_, { after, since, limit }, ctx) => {
      const me = requireAuth(ctx);
      const cursor = decodeOrderNotificationCursor(after);
      const { pipeline, limit: safeLimit } = buildOrderNotificationPipeline({
        userId: oid(me.id), since,
        after: cursor ? { ...cursor, orderId: oid(cursor.orderId) } : null,
        limit,
      });
      const rows = await Order.aggregate(pipeline).exec();
      const hasMore = rows.length > safeLimit;
      const items = rows.slice(0, safeLimit).map(row => ({
        id: `${row.orderId}:${row.historyIndex}`,
        orderId: row.orderId,
        orderNumber: row.orderNumber,
        storeName: row.storeName,
        mode: row.mode,
        status: row.status,
        occurredAt: row.occurredAt,
      }));
      const last = rows[safeLimit - 1];
      const nextCursor = hasMore && last ? encodeOrderNotificationCursor({
        occurredAt: last.occurredAt,
        orderId: last.orderId,
        historyIndex: last.historyIndex,
      }) : null;
      return { items, nextCursor };
    },
    order: async (_, { id }, ctx) => viewableOrder(ctx, await Order.findById(id).exec()),
    orderByNumber: async (_, { number }, ctx) => viewableOrder(ctx, await Order.findOne({ number }).exec()),

    // ---------- Reparto (orders:deliver) ----------
    // Mismo alcance que los reportes: con storeId esa sucursal (si es del alcance); sin él, las del alcance (ADMIN: todas).
    availableDeliveries: (_, { storeId, limit, offset }, ctx) => {
      const me = requirePermission(ctx, PERMISSIONS.ORDERS_DELIVER);
      const scope = reportStoreScope(me, storeId);
      if (scope.denied) deny(scope.denied);
      const stores = scope.storeIds == null ? {} : { storeId: { $in: scope.storeIds.filter(id => mongoose.isValidObjectId(id)).map(oid) } };
      return Order.find({ ...stores, mode: 'DELIVERY', status: 'READY', driverId: null })
        .sort({ createdAt: 1, _id: 1 }).skip(offset).limit(Math.min(limit, 100)).exec();
    },
    // active: la entrega en curso; si no, el historial (entregadas y canceladas), la más reciente primero.
    myDeliveries: (_, { active, limit, offset }, ctx) => {
      const me = requirePermission(ctx, PERMISSIONS.ORDERS_DELIVER);
      const status = active ? ACTIVE_DELIVERY_STATUSES : ['DELIVERED', 'CANCELLED'];
      return Order.find({ driverId: oid(me.id), status: { $in: status } })
        .sort({ updatedAt: -1, _id: -1 }).skip(offset).limit(Math.min(limit, 100)).exec();
    },
    myDeliveryEarnings: async (_, __, ctx) => {
      const me = requirePermission(ctx, PERMISSIONS.ORDERS_DELIVER);
      const [summary] = await Order.aggregate([
        { $match: { driverId: oid(me.id), mode: 'DELIVERY', status: 'DELIVERED' } },
        { $group: {
          _id: null,
          deliveredCount: { $sum: 1 },
          totalCents: { $sum: { $round: [{ $multiply: ['$deliveryFee', 100] }, 0] } },
        } },
      ]);
      return { deliveredCount: summary?.deliveredCount ?? 0, totalCents: summary?.totalCents ?? 0 };
    },
    currentDelivery: (_, __, ctx) => {
      const me = requirePermission(ctx, PERMISSIONS.ORDERS_DELIVER);
      return Order.findOne({ driverId: oid(me.id), status: { $in: ACTIVE_DELIVERY_STATUSES } }).exec();
    },
    // Quien puede ver la orden (viewableOrder); null si no existe o no va en camino.
    // Sesión primero: sin ella no se consulta MongoDB.
    driverLocation: async (_, { orderId }, ctx) => {
      requireAuth(ctx);
      const order = viewableOrder(ctx, await loadOrderForLocation(orderId));
      return order && currentDriverLocation(order);
    },

    shoppingLists: (_, { userId }, ctx) => {
      requireSelfOrPermission(ctx, userId);
      return ShoppingList.find({ userId: oid(userId) }).sort({ updatedAt: -1 }).exec();
    },
    shoppingList: async (_, { id }, ctx) => ownedOrNull(ctx, await ShoppingList.findById(id).exec()),

    // Cotiza y guarda la cotización 15 min; su quoteId se manda al comprar.
    // La sucursal (y su tarifa de envío) es la de los artículos.
    quoteOrder: async (_, { input }) => {
      const { mode, storeId, items } = input;
      const lines = await buildLines(items);
      const store = await purchaseStore(lines, storeId);
      return issueQuote({ mode, store }, priceOrder({ mode, store, lines }));
    },

    cart: (_, { mode, storeId }, ctx) => buildCart(requireAuth(ctx).id, { mode, storeId }),

    // Ids desde Redis (lista de 20); estado e importes siempre desde Mongo.
    recentOrders: async (_, __, ctx) => {
      const me = requireAuth(ctx);
      const ids = await getRecentOrderIds(me.id);
      if (ids) {
        const docs = await Order.find({ _id: { $in: ids.map(oid) } }).exec();
        const byId = new Map(docs.map(d => [String(d._id), d]));
        return ids.map(id => byId.get(id)).filter(Boolean);
      }
      const docs = await Order.find({ userId: oid(me.id) }).sort({ createdAt: -1 }).limit(RECENT_ORDERS).exec();
      await setRecentOrders(me.id, docs.map(d => d._id));
      return docs;
    },

    // Pipeline de agregación #1: ventas consolidadas por sucursal y por producto o paquete.
    salesReport: async (_, { from, to, storeId }, ctx) => {
      const stores = reportStoreMatch(ctx, storeId);
      const rows = await Order.aggregate([
        { $match: { status: 'DELIVERED', createdAt: { $gte: new Date(from), $lte: new Date(to) }, ...stores } },
        { $unwind: '$items' },
        { $group: {
          _id: { storeId: '$storeId', productId: '$items.productId', packageId: '$items.packageId' },
          name: { $first: '$items.name' },
          quantity: { $sum: '$items.quantity' },
          revenue: { $sum: '$items.lineTotal' },
          orderCount: { $addToSet: '$_id' },
        } },
        { $sort: { revenue: -1 } },
      ]);
      const names = await storeNames(rows.map(r => r._id.storeId));
      return rows.map(r => ({
        storeId: String(r._id.storeId),
        storeName: names.get(String(r._id.storeId)) ?? 'N/D',
        type: r._id.packageId ? 'PACKAGE' : 'PRODUCT',
        itemId: r._id.packageId ?? r._id.productId,
        name: r.name,
        quantity: r.quantity,
        revenue: round2(r.revenue),
        orderCount: r.orderCount.length,
      }));
    },

    // Pipeline de agregación #2: explota los paquetes vendidos en sus productos
    // ($match → $unwind items → $match paquetes → $unwind contents →
    //  $group por sucursal y producto → $lookup nombre → $sort). Sirve para saber cuánta
    // arrachera / chorizo / carbón comprar para surtir los combos del periodo.
    packageComponentDemand: async (_, { from, to, storeId }, ctx) => {
      const stores = reportStoreMatch(ctx, storeId);
      const rows = await Order.aggregate([
        { $match: { status: { $ne: 'CANCELLED' }, createdAt: { $gte: new Date(from), $lte: new Date(to) }, ...stores, ...visibleToStore } },
        { $unwind: '$items' },
        { $match: { 'items.packageId': { $ne: null } } },
        { $unwind: '$items.contents' },
        { $group: {
          _id: { storeId: '$storeId', productId: '$items.contents.productId' },
          quantityNeeded: { $sum: { $multiply: ['$items.contents.quantity', '$items.quantity'] } },
          packagesSold: { $sum: '$items.quantity' },
          inPackages: { $addToSet: '$items.packageId' },
        } },
        { $lookup: { from: 'products', localField: '_id.productId', foreignField: '_id', as: 'product' } },
        { $sort: { quantityNeeded: -1 } },
      ]);
      const names = await storeNames(rows.map(r => r._id.storeId));
      return rows.map(r => ({
        storeId: String(r._id.storeId),
        storeName: names.get(String(r._id.storeId)) ?? 'N/D',
        productId: r._id.productId,
        name: r.product?.[0]?.name ?? 'N/D',
        quantityNeeded: r.quantityNeeded,
        packagesSold: r.packagesSold,
        inPackages: r.inPackages.length,
      }));
    },
  },

  Mutation: {
    ...authResolvers.Mutation, // login, refreshToken, logout, logoutAllDevices
    ...passwordRecoveryResolvers,
    ...storeApplicationResolvers.Mutation,
    ...storeApplicationReviewResolvers.Mutation,
    ...storeInvitationResolvers.Mutation,
    ...storePaymentResolvers.Mutation,
    registerCustomer: async (_, { input }, ctx) => {
      await enforceAuthRateLimit('register', ctx, 5);
      const email = input.email.trim().toLowerCase();
      assertValidNewPassword(input.password);
      if (await User.exists({ email })) return { accepted: true };
      const token = randomBytes(32).toString('base64url');
      let user;
      try { user = await User.create({ name: input.name, email, avatarUrl: input.avatarUrl, role: DEFAULT_ROLE,
        emailVerified: false, emailVerificationTokenHash: createHash('sha256').update(token).digest('hex'),
        emailVerificationExpiresAt: new Date(Date.now() + 30 * 60_000), passwordHash: hashPassword(input.password) }); }
      catch (error) { if (error?.code === 11000) return { accepted: true }; throw error; }
      const emailContent = buildCustomerVerificationEmail(token);
      await sendTransactionalEmail({ to: email, subject: 'Verifica tu cuenta Pickaroo', ...emailContent, idempotencyKey: `customer-verify:${user._id}:${createHash('sha256').update(token).digest('hex')}` })
        .catch(() => console.warn('No se pudo entregar un correo de verificación; el cliente puede solicitar un reenvío.'));
      emitEvent(userRegisteredEvent({ user, role: DEFAULT_ROLE, admin: ctx.currentUser }), ctx);
      emitEvent({ type: 'CUSTOMER_REGISTRATION_PENDING', category: CATEGORIES.SECURITY, actorId: user._id, actorRole: DEFAULT_ROLE, targetType: 'USER', targetId: user._id }, ctx);
      cacheUser(user);
      return { accepted: true };
    },
    resendCustomerVerification: async (_, { email }, ctx) => {
      await enforceAuthRateLimit('verify-resend', ctx, 3);
      const user = await User.findOne({ email: email.trim().toLowerCase(), role: DEFAULT_ROLE, emailVerified: false });
      if (!user) return true;
      const token = randomBytes(32).toString('base64url');
      user.emailVerificationTokenHash = createHash('sha256').update(token).digest('hex');
      user.emailVerificationExpiresAt = new Date(Date.now() + 30 * 60_000);
      await user.save();
      const emailContent = buildCustomerVerificationEmail(token);
      await sendTransactionalEmail({ to: user.email, subject: 'Verifica tu cuenta Pickaroo', ...emailContent, idempotencyKey: `customer-verify:${user._id}:${createHash('sha256').update(token).digest('hex')}` })
        .catch(() => console.warn('No se pudo entregar un reenvío de verificación.'));
      return true;
    },
    verifyCustomerEmail: async (_, { token }, ctx) => {
      await enforceAuthRateLimit('verify-email', ctx, 20);
      if (!token || token.length > 128) return false;
      const hash = createHash('sha256').update(token).digest('hex');
      const user = await User.findOne({ emailVerificationTokenHash: hash, emailVerificationExpiresAt: { $gt: new Date() } }).select('+emailVerificationTokenHash +emailVerificationExpiresAt');
      if (!user) return false;
      const emailChange = Boolean(user.pendingEmail);
      if (user.pendingEmail) {
        if (await User.exists({ email: user.pendingEmail, _id: { $ne: user._id } })) return false;
        user.email = user.pendingEmail;
        user.pendingEmail = undefined;
      }
      user.emailVerified = true;
      user.emailVerificationTokenHash = undefined;
      user.emailVerificationExpiresAt = undefined;
      await user.save();
      // Verificar el correo también libera su límite de intentos de login (PIC-156).
      await clearLoginEmailLimit(redisClient, user.email).catch(() => console.warn('No se pudo borrar el límite de intentos de login tras verificar un correo.'));
      emitEvent({ type: emailChange ? 'CUSTOMER_EMAIL_CHANGED' : 'CUSTOMER_EMAIL_VERIFIED', category: CATEGORIES.SECURITY, actorId: user._id, actorRole: user.role, targetType: 'USER', targetId: user._id }, ctx);
      return true;
    },
    updateCustomerProfile: async (_, { name }, ctx) => {
      const userId = requireAuth(ctx).id;
      const user = await User.findById(userId);
      if (!user) throw notFound('USER', userId);
      user.name = name.trim();
      await user.save();
      emitEvent({ type: 'CUSTOMER_PROFILE_UPDATED', category: CATEGORIES.SECURITY, actorId: user._id, actorRole: user.role, targetType: 'USER', targetId: user._id }, ctx);
      return cacheUser(user);
    },
    changeCustomerPassword: async (_, { currentPassword, newPassword }, ctx) => {
      if (currentPassword.length > 1024) throw new DomainError('Credenciales inválidas.', 'INVALID_CREDENTIALS');
      assertValidNewPassword(newPassword);
      const userId = requireAuth(ctx).id;
      const user = await User.findById(userId).select('+passwordHash');
      if (!user || !verifyPassword(currentPassword, user.passwordHash)) throw new DomainError('Credenciales inválidas.', 'INVALID_CREDENTIALS');
      await authResolvers.Mutation.logoutAllDevices(null, {}, ctx);
      user.passwordHash = hashPassword(newPassword);
      await user.save();
      emitEvent({ type: 'CUSTOMER_PASSWORD_CHANGED', category: CATEGORIES.SECURITY, actorId: user._id, actorRole: user.role, targetType: 'USER', targetId: user._id }, ctx);
      return true;
    },
    requestCustomerEmailChange: async (_, { email }, ctx) => {
      await enforceAuthRateLimit('email-change', ctx, 5);
      const user = await User.findById(requireAuth(ctx).id);
      if (!user) throw notFound('USER', ctx.currentUser.id);
      const normalized = email.trim().toLowerCase();
      if (await User.exists({ email: normalized, _id: { $ne: user._id } })) throw new DomainError('Ese correo ya está registrado.', 'EMAIL_ALREADY_REGISTERED');
      const token = randomBytes(32).toString('base64url');
      user.pendingEmail = normalized;
      user.emailVerificationTokenHash = createHash('sha256').update(token).digest('hex');
      user.emailVerificationExpiresAt = new Date(Date.now() + 30 * 60_000);
      await user.save();
      const emailContent = buildCustomerVerificationEmail(token, { emailChange: true });
      await sendTransactionalEmail({ to: normalized, subject: 'Confirma tu nuevo correo Pickaroo', ...emailContent, idempotencyKey: `customer-email:${user._id}:${createHash('sha256').update(token).digest('hex')}` });
      emitEvent({ type: 'CUSTOMER_EMAIL_CHANGE_REQUESTED', category: CATEGORIES.SECURITY, actorId: user._id, actorRole: user.role, targetType: 'USER', targetId: user._id }, ctx);
      return true;
    },
    uploadCatalogImage: async (_, { storeId, dataUrl }, ctx) => {
      await requireCatalogStore(ctx, storeId);
      return uploadCatalogImage(dataUrl);
    },
    createCommercialCollection: async (_, { input }, ctx) => {
      await requirePromotionScope(ctx, input.storeId);
      await assertPromotionWindow(input);
      const collection = await CommercialCollection.create({ ...input, storeId: input.storeId ? oid(input.storeId) : null });
      catalogEvent(ctx, 'COMMERCIAL_COLLECTION_CREATED', 'CommercialCollection', collection, collection.name);
      return collection;
    },
    updateCommercialCollection: async (_, { id, input }, ctx) => {
      const collection = await CommercialCollection.findById(id);
      if (!collection) throw notFound('COMMERCIAL_COLLECTION', id);
      await requirePromotionScope(ctx, collection.storeId);
      if (input.storeId != null && String(input.storeId) !== String(collection.storeId ?? '')) throw new DomainError('No se puede cambiar la sucursal de una colección existente.', 'PROMOTION_SCOPE_IMMUTABLE');
      await assertPromotionWindow({ ...input, storeId: collection.storeId });
      Object.assign(collection, { ...input, storeId: collection.storeId });
      await collection.save();
      catalogEvent(ctx, 'COMMERCIAL_COLLECTION_UPDATED', 'CommercialCollection', collection, collection.name);
      return collection;
    },
    setCommercialCollectionActive: async (_, { id, active }, ctx) => {
      const collection = await CommercialCollection.findById(id);
      if (!collection) throw notFound('COMMERCIAL_COLLECTION', id);
      await requirePromotionScope(ctx, collection.storeId);
      collection.isActive = active; await collection.save();
      catalogEvent(ctx, 'COMMERCIAL_COLLECTION_ACTIVE_CHANGED', 'CommercialCollection', collection, active ? 'Activada' : 'Retirada');
      return collection;
    },
    createPortfolio: async (_, { input }, ctx) => {
      await requirePromotionScope(ctx, input.storeId);
      await assertPromotionWindow(input);
      await assertCollectionReference(input.collectionId, input.storeId);
      const portfolio = await Portfolio.create({ ...input, storeId: input.storeId ? oid(input.storeId) : null });
      catalogEvent(ctx, 'PORTFOLIO_CREATED', 'Portfolio', portfolio, portfolio.name);
      return portfolio;
    },
    updatePortfolio: async (_, { id, input }, ctx) => {
      const portfolio = await Portfolio.findById(id);
      if (!portfolio) throw notFound('PORTFOLIO', id);
      await requirePromotionScope(ctx, portfolio.storeId);
      if (input.storeId != null && String(input.storeId) !== String(portfolio.storeId ?? '')) throw new DomainError('No se puede cambiar la sucursal de un portafolio existente.', 'PROMOTION_SCOPE_IMMUTABLE');
      await assertPromotionWindow(input);
      await assertCollectionReference(input.collectionId, portfolio.storeId);
      Object.assign(portfolio, { ...input, storeId: portfolio.storeId }); await portfolio.save();
      catalogEvent(ctx, 'PORTFOLIO_UPDATED', 'Portfolio', portfolio, portfolio.name);
      return portfolio;
    },
    setPortfolioActive: async (_, { id, active }, ctx) => {
      const portfolio = await Portfolio.findById(id);
      if (!portfolio) throw notFound('PORTFOLIO', id);
      await requirePromotionScope(ctx, portfolio.storeId);
      portfolio.isActive = active; await portfolio.save();
      catalogEvent(ctx, 'PORTFOLIO_ACTIVE_CHANGED', 'Portfolio', portfolio, active ? 'Activado' : 'Retirado');
      return portfolio;
    },
    saveHomeBanner: async (_, { input }, ctx) => {
      await requirePromotionScope(ctx, input.storeId);
      await assertBannerReferences(input);
      const scope = input.storeId ? oid(input.storeId) : null;
      const banner = await HomeBanner.findOneAndUpdate({ storeId: scope, slot: input.slot }, { ...input, storeId: scope }, { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true });
      catalogEvent(ctx, 'HOME_BANNER_SAVED', 'HomeBanner', banner, `Posición ${banner.slot}`);
      return banner;
    },
    setHomeBannerActive: async (_, { id, active }, ctx) => {
      const banner = await HomeBanner.findById(id);
      if (!banner) throw notFound('HOME_BANNER', id);
      await requirePromotionScope(ctx, banner.storeId);
      banner.isActive = active; await banner.save();
      catalogEvent(ctx, 'HOME_BANNER_ACTIVE_CHANGED', 'HomeBanner', banner, active ? 'Activado' : 'Retirado');
      return banner;
    },

    // ---------- Usuarios ----------
    // Administrative provisioning only. Customer self-registration must verify email.
    createUser: async (_, { input }, ctx) => {
      const { password, role = DEFAULT_ROLE, ...rest } = input;
      requirePermission(ctx, PERMISSIONS.USERS_MANAGE);
      assertValidNewPassword(password);
      const user = await User.create({ ...rest, role, passwordHash: hashPassword(password) });
      // El nodo en Neo4j se crea ya; si el grafo no responde, se crea en su primer login.
      if (isNeo4jReady()) {
        await rbac.ensureUser({ id: user._id, email: user.email, name: user.name }, role)
          .catch(err => console.warn('⚠️  Usuario sin nodo en Neo4j (se creará al iniciar sesión):', err.message));
      }
      emitEvent(userRegisteredEvent({ user, role, admin: ctx.currentUser }), ctx);
      return cacheUser(user);
    },
    addUserAddress: async (_, { userId, address }, ctx) => {
      requireSelfOrPermission(ctx, userId);
      const user = await User.findById(userId);
      if (!user) throw notFound('USER', userId);
      addUserAddress(user, address);
      await user.save();
      return cacheUser(user);
    },
    updateUserAddress: async (_, { userId, addressId, address }, ctx) => {
      requireSelfOrPermission(ctx, userId);
      const user = await User.findById(userId);
      if (!user) throw notFound('USER', userId);
      updateUserAddress(user, addressId, address);
      await user.save();
      emitEvent({ type: 'CUSTOMER_ADDRESS_UPDATED', category: CATEGORIES.SECURITY, actorId: user._id, actorRole: ctx.currentUser?.role, targetType: 'USER', targetId: user._id }, ctx);
      return cacheUser(user);
    },
    setDefaultAddress: async (_, { userId, addressId }, ctx) => {
      requireSelfOrPermission(ctx, userId);
      const user = await User.findById(userId);
      if (!user) throw notFound('USER', userId);
      setDefaultUserAddress(user, addressId);
      await user.save();
      return cacheUser(user);
    },
    removeUserAddress: async (_, { userId, addressId }, ctx) => {
      requireSelfOrPermission(ctx, userId);
      const user = await User.findById(userId);
      if (!user) throw notFound('USER', userId);
      removeUserAddress(user, addressId);
      await user.save();
      return cacheUser(user);
    },

    // ---------- Catálogo (catalog:manage; inventario: stock:manage) ----------
    // Marketplace: los dos permisos aplican solo a los artículos de las
    // sucursales del alcance (WORKS_AT; ADMIN: todas). Las categorías son
    // globales: crearlas exige además scope:all_stores.
    createCategory: async (_, { input }, ctx) => {
      const denial = categoryDenial(requireAuth(ctx));
      if (denial) deny(denial);
      const category = await Category.create(input);
      catalogEvent(ctx, 'CATEGORY_CREATED', 'Category', category, category.name);
      return category;
    },

    createProduct: async (_, { input }, ctx) => {
      await requireCatalogStore(ctx, input.storeId);
      if (!(await Category.exists({ _id: oid(input.categoryId) }))) throw notFound('CATEGORY', input.categoryId);
      const product = await Product.create(input);
      catalogEvent(ctx, 'PRODUCT_CREATED', 'Product', product, product.name, { price: product.price, stock: product.stock, unit: product.unit });
      return product;
    },
    // La sucursal no cambia: ProductUpdateInput no la trae y el campo es inmutable.
    updateProduct: async (_, { id, input }, ctx) => {
      const product = await managedProduct(ctx, PERMISSIONS.CATALOG_MANAGE, id);
      if (input.categoryId && !(await Category.exists({ _id: oid(input.categoryId) }))) throw notFound('CATEGORY', input.categoryId);
      const changes = diff(product.toObject(), input);
      Object.assign(product, input);
      await product.save();
      await invalidateProducts(id);
      if (Object.keys(changes).length) {
        const reason = changes.price ? `Precio $${changes.price.from} → $${changes.price.to}` : `Cambios: ${Object.keys(changes).join(', ')}`;
        catalogEvent(ctx, 'PRODUCT_UPDATED', 'Product', product, reason, { name: product.name, changes });
      }
      return product;
    },
    // Desactivar un producto deja sin disponibilidad a los paquetes que lo
    // contienen automáticamente (su stock es derivado): no hay que tocarlos.
    setProductActive: async (_, { id, active }, ctx) => {
      await managedProduct(ctx, PERMISSIONS.CATALOG_MANAGE, id);
      const before = await Product.findByIdAndUpdate(id, { isActive: active }, { new: false });
      if (!before) throw notFound('PRODUCT', id);
      await invalidateProducts(id);
      if (before.isActive !== active) {
        catalogEvent(ctx, 'PRODUCT_ACTIVE_CHANGED', 'Product', before, active ? 'Activado' : 'Desactivado', { name: before.name, from: before.isActive, to: active });
      }
      return Product.findById(id).exec();
    },
    // El stock es de la sucursal del producto.
    setProductStock: async (_, { id, stock }, ctx) => {
      requirePermission(ctx, PERMISSIONS.STOCK_MANAGE);
      if (!Number.isInteger(stock) || stock < 0) throw new DomainError('El stock debe ser un entero >= 0.', 'INVALID_STOCK');
      await managedProduct(ctx, PERMISSIONS.STOCK_MANAGE, id);
      const before = await Product.findByIdAndUpdate(id, { stock }, { new: false });
      if (!before) throw notFound('PRODUCT', id);
      await invalidateProducts(id);
      catalogEvent(ctx, 'STOCK_SET', 'Product', before, `Stock ${before.stock} → ${stock}`, { name: before.name, from: before.stock, to: stock });
      return Product.findById(id).exec();
    },
    addProductDiscount: async (_, { productId, input }, ctx) => {
      const product = await managedProduct(ctx, PERMISSIONS.CATALOG_MANAGE, productId);
      product.discounts.push(input);
      await product.save();
      await invalidateProducts(productId);
      const added = product.discounts[product.discounts.length - 1];
      catalogEvent(ctx, 'DISCOUNT_ADDED', 'Product', product, `${added.percent}% ${added.label ?? ''}`.trim(), {
        name: product.name, discountId: String(added._id), percent: added.percent, label: added.label, startsAt: added.startsAt, endsAt: added.endsAt,
      });
      return product;
    },
    removeProductDiscount: async (_, { productId, discountId }, ctx) => {
      const product = await managedProduct(ctx, PERMISSIONS.CATALOG_MANAGE, productId);
      const discount = product.discounts.id(discountId);
      if (!discount) throw notFound('DISCOUNT', discountId);
      const { percent, label } = discount;
      discount.deleteOne();
      await product.save();
      await invalidateProducts(productId);
      catalogEvent(ctx, 'DISCOUNT_REMOVED', 'Product', product, `${percent}% ${label ?? ''}`.trim(), { name: product.name, discountId: String(discountId), percent, label });
      return product;
    },

    // ---------- Paquetes (catalog:manage) ----------
    // Un paquete solo contiene productos de su propia sucursal (PACKAGE_STORE_MISMATCH).
    createPackage: async (_, { input }, ctx) => {
      await requireCatalogStore(ctx, input.storeId);
      assertPackagePersistable(input); // valida la composición antes de tocar la BD
      await assertPackageProducts(input.storeId, input.items);
      const pkg = await Package.create(input);
      catalogEvent(ctx, 'PACKAGE_CREATED', 'Package', pkg, pkg.name, { price: pkg.price, items: pkg.items.length });
      return pkg;
    },
    updatePackage: async (_, { id, input }, ctx) => {
      const pkg = await managedPackage(ctx, id);
      if (input.items) {
        assertPackagePersistable({ ...pkg.toObject(), ...input });
        await assertPackageProducts(pkg.storeId, input.items);
      }
      const { items, ...fields } = input;
      const changes = diff(pkg.toObject(), fields);
      Object.assign(pkg, input);
      await pkg.save();
      const reason = changes.price ? `Precio $${changes.price.from} → $${changes.price.to}` : 'Paquete editado';
      catalogEvent(ctx, 'PACKAGE_UPDATED', 'Package', pkg, reason, { name: pkg.name, changes, itemsChanged: Boolean(items), items: pkg.items.length });
      return pkg;
    },
    setPackageActive: async (_, { id, active }, ctx) => {
      await managedPackage(ctx, id);
      const before = await Package.findByIdAndUpdate(id, { isActive: active }, { new: false });
      if (!before) throw notFound('PACKAGE', id);
      if (before.isActive !== active) {
        catalogEvent(ctx, 'PACKAGE_ACTIVE_CHANGED', 'Package', before, active ? 'Activado' : 'Desactivado', { name: before.name, from: before.isActive, to: active });
      }
      return Package.findById(id).exec();
    },

    // ---------- Sucursales (stores:manage) ----------
    createStore: async (_, { input }, ctx) => {
      requirePermission(ctx, PERMISSIONS.STORES_MANAGE);
      if (input.pickupConfig) validatePickupConfig(input.pickupConfig);
      const store = await Store.create(input);
      await syncStoreNode(store);
      emitEvent({ type: 'STORE_CREATED', category: CATEGORIES.ADMIN, targetType: 'Store', targetId: store._id, reason: store.name, metadata: { city: store.address?.city } }, ctx);
      return store;
    },
    updateStore: async (_, { id, input }, ctx) => {
      const me = requireAuth(ctx);
      const denial = storeManagementDenial(me, id);
      if (denial) deny(denial);
      const before = await Store.findById(id);
      if (!before) throw notFound('STORE', id);
      if (input.pickupConfig) validatePickupConfig(input.pickupConfig);
      const changes = diff(before.toObject(), input);
      const store = await Store.findByIdAndUpdate(id, input, { new: true, runValidators: true });
      await syncStoreNode(store);
      emitEvent({ type: 'STORE_UPDATED', category: CATEGORIES.ADMIN, targetType: 'Store', targetId: store._id, reason: store.name, metadata: { changes } }, ctx);
      return store;
    },

    // ---------- Órdenes ----------
    createOrder: (_, { input }, ctx) => {
      requireSelfOrPermission(ctx, input.userId);
      return placeOrder(input, ctx);
    },

    // ---------- Carrito (Redis: solo ids y cantidades) ----------
    addToCart: async (_, { productId, packageId, quantity }, ctx) => {
      const me = requireAuth(ctx);
      const ref = itemRef({ productId, packageId });
      return withRedisLeaseLock(redisClient, cartMutationLockKey(me.id), async () => {
        await assertCartAcceptsRef(me.id, ref);
        await cartStore.addToCart(me.id, ref, quantity);
        return buildCart(me.id);
      }, { service: 'CART' });
    },
    setCartItemQuantity: async (_, { productId, packageId, quantity }, ctx) => {
      const me = requireAuth(ctx);
      const ref = itemRef({ productId, packageId });
      return withRedisLeaseLock(redisClient, cartMutationLockKey(me.id), async () => {
        if (quantity > 0) await assertCartAcceptsRef(me.id, ref);
        await cartStore.setCartQuantity(me.id, ref, quantity);
        return buildCart(me.id);
      }, { service: 'CART' });
    },
    removeFromCart: async (_, { productId, packageId }, ctx) => {
      const me = requireAuth(ctx);
      return withRedisLeaseLock(redisClient, cartMutationLockKey(me.id), async () => {
        await cartStore.removeFromCart(me.id, itemRef({ productId, packageId }));
        return buildCart(me.id);
      }, { service: 'CART' });
    },
    clearCart: async (_, __, ctx) => {
      const me = requireAuth(ctx);
      return withRedisLeaseLock(redisClient, cartMutationLockKey(me.id), async () => {
        await cartStore.clearCart(me.id);
        return true;
      }, { service: 'CART' });
    },

    // Compra el carrito del usuario autenticado. Si alguna partida ya no se
    // puede comprar, se rechaza con la lista; el carrito se vacía solo si la
    // orden se creó (en efectivo) o cuando se autoriza la tarjeta (PIC-166).
    checkoutCart: async (_, { input }, ctx) => {
      const me = requireAuth(ctx);
      return withRedisLeaseLock(redisClient, cartMutationLockKey(me.id), async () => {
        if (input.idempotencyKey) {
          const existing = await Order.findOne({ userId: oid(me.id), idempotencyKey: input.idempotencyKey });
          if (existing) return resumeCardCheckout(existing);
        }

        const refs = await cartStore.getCart(me.id);
        if (!refs.length) throw new DomainError('El carrito está vacío.', 'CART_EMPTY');
        const lines = await loadLines(refs);
        const { unavailable } = reconcileCart(lines, { storeId: cartStoreId(lines, input.storeId) });
        if (unavailable.length) {
          const names = unavailable.map(u => (u.package ?? u.product)?.name ?? 'producto eliminado').join(', ');
          throw new DomainError(`Hay partidas no disponibles en el carrito: ${names}.`, 'CART_HAS_UNAVAILABLE_ITEMS', {
            unavailable: unavailable.map(u => ({ productId: u.productId ?? null, packageId: u.packageId ?? null, reason: u.reason, availableQuantity: u.available })),
          });
        }

        const order = await placeOrder({ ...input, userId: me.id, items: refs, fromCart: true }, ctx);
        if (order.paymentMethod !== 'CARD') await cartStore.clearCart(me.id);
        return order;
      }, { service: 'CART' });
    },

    // El personal mueve las órdenes de SUS sucursales: orders:prepare (confirmar,
    // preparar, lista, entregar en mostrador, cancelar) u orders:deliver (reparto:
    // solo el repartidor asignado, o ADMIN). El permiso se valida en changeOrderStatus.
    updateOrderStatus: async (_, { id, status }, ctx) => {
      requireAuth(ctx);
      const order = await Order.findById(id);
      if (!order) throw notFound('ORDER', id);
      return changeOrderStatus(order, status, ctx);
    },

    // El cliente cancela la suya (si el estado lo permite); el personal, las de su
    // sucursal. Cancelar una orden asignada conserva su driverId como historia.
    cancelOrder: async (_, { id }, ctx) => {
      requireAuth(ctx);
      const order = await Order.findById(id);
      if (!order) throw notFound('ORDER', id);
      return changeOrderStatus(order, 'CANCELLED', ctx, { cancel: true });
    },

    // PaymentSheet (Android) de una orden con tarjeta sin pagar: solo su cliente (PIC-166).
    createOrderPaymentSheet: (_, { orderId }, ctx) => orderPayments.createPaymentSheet(orderId, ctx),

    // ---------- Reparto ----------
    acceptDelivery: (_, { orderId }, ctx) => acceptDelivery(orderId, ctx),
    releaseDelivery: (_, { orderId }, ctx) => releaseDelivery(orderId, ctx),
    reportDriverLocation: (_, { orderId, lat, lng }, ctx) => reportDriverLocation(orderId, lat, lng, ctx),

    // ---------- Listas guardadas ----------
    createShoppingList: async (_, { input }, ctx) => {
      requireSelfOrPermission(ctx, input.userId);
      if (!(await User.exists({ _id: oid(input.userId) }))) throw notFound('USER', input.userId);
      return ShoppingList.create(input);
    },
    addItemToShoppingList: async (_, { listId, productId, packageId, quantity }, ctx) => {
      const ref = itemRef({ productId, packageId });
      const list = await ShoppingList.findById(listId);
      if (!list) throw notFound('SHOPPING_LIST', listId);
      requireSelfOrPermission(ctx, list.userId);
      const exists = ref.productId
        ? await Product.exists({ _id: oid(ref.productId) })
        : await Package.exists({ _id: oid(ref.packageId) });
      if (!exists) throw notFound(ref.productId ? 'PRODUCT' : 'PACKAGE', ref.productId ?? ref.packageId);
      const item = list.items.find(i => sameId(i.productId, ref.productId) || sameId(i.packageId, ref.packageId));
      if (item) item.quantity += quantity;
      else list.items.push({ ...ref, quantity });
      await list.save();
      return list;
    },
    removeItemFromShoppingList: async (_, { listId, productId, packageId }, ctx) => {
      const ref = itemRef({ productId, packageId });
      const list = await ShoppingList.findById(listId);
      if (!list) throw notFound('SHOPPING_LIST', listId);
      requireSelfOrPermission(ctx, list.userId);
      list.items = list.items.filter(i => !(sameId(i.productId, ref.productId) || sameId(i.packageId, ref.packageId)));
      await list.save();
      return list;
    },
    deleteShoppingList: async (_, { id }, ctx) => {
      requireAuth(ctx);
      const list = await ShoppingList.findById(id);
      if (!list) return false;
      requireSelfOrPermission(ctx, list.userId);
      await list.deleteOne();
      return true;
    },
    addShoppingListToCart: async (_, { listId, storeId }, ctx) => {
      const me = requireAuth(ctx);
      const list = await ShoppingList.findById(listId).exec();
      if (!list) throw notFound('SHOPPING_LIST', listId);
      requireSelfOrPermission(ctx, list.userId);

      if (!mongoose.isValidObjectId(storeId)) throw notFound('STORE', storeId);
      const store = await Store.findById(storeId).select('name isActive').exec();
      if (!store) throw notFound('STORE', storeId);
      if (!store.isActive) throw new DomainError(`La sucursal "${store.name}" no está activa.`, 'STORE_INACTIVE', { storeId, name: store.name });

      const additions = [];
      for (const item of list.items) {
        const ref = item.productId ? { productId: String(item.productId) } : { packageId: String(item.packageId) };
        const Model = ref.productId ? Product : Package;
        const doc = await Model.findById(ref.productId ?? ref.packageId).select('name storeId isActive').exec();
        if (!doc) throw notFound(ref.productId ? 'PRODUCT' : 'PACKAGE', ref.productId ?? ref.packageId);
        if (String(doc.storeId) !== String(storeId)) continue;
        if (!doc.isActive) throw new DomainError(`"${doc.name}" no está disponible.`, 'ITEM_UNAVAILABLE', { itemType: ref.productId ? 'PRODUCT' : 'PACKAGE', id: String(doc._id), name: doc.name });
        additions.push({ ref, quantity: item.quantity });
      }
      if (!additions.length) {
        throw new DomainError('La lista no contiene artículos disponibles de esta sucursal.', 'SHOPPING_LIST_EMPTY_FOR_STORE', { listId, storeId });
      }

      return withRedisLeaseLock(redisClient, cartMutationLockKey(me.id), async () => {
        const existingLines = await loadLines(await cartStore.getCart(me.id));
        assertCartAccepts(cartStoreId(existingLines), storeId);
        await cartStore.addManyToCart(me.id, additions);
        return buildCart(me.id);
      }, { service: 'CART' });
    },
  },
};

// ------------------------------------------------------------
// Arranque del subgrafo
// ------------------------------------------------------------
const server = new ApolloServer({
  schema: buildSubgraphSchema([{ typeDefs, resolvers }]),
  plugins: [auditPlugin], // ACCESS_DENIED y ORDER_REJECTED → bitácora
  // Errores de dominio, validación de Mongoose y claves duplicadas -> extensions.code estable.
  formatError: formatApiError,
  // En producción las respuestas de error no llevan stacktrace.
  includeStacktraceInErrorResponses: includeApolloStacktraces(),
});

const port = parseInt(process.env.PORT_CAMPAMENTOS) || 4001;
const { url } = await startStandaloneServer(server, {
  listen: { port },
  // Se ejecuta en CADA petición: valida el JWT y que su sesión siga activa en Redis.
  context: createAuthContext(redisClient),
});
console.log(`🛒 Subgrafo Pickaroo (catálogo + órdenes) listo en: ${url}`);

if (process.env.SEED === 'true') {
  const { seed } = await import('./infrastructure/seed.js');
  await seed({ User, Category, Product, Package, Store, Order, locationStore });
}
