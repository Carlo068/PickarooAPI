// ============================================================
// CUENTA DE PAGOS DE LA SUCURSAL (Stripe Connect) — resolvers (PIC-165)
//
//   storePaymentAccount(storeId)                    estado guardado (sin llamar a Stripe; funciona sin Stripe)
//   createStorePaymentOnboardingSession(storeId)    asegura la cuenta conectada y abre una sesión incrustada
//   createStorePaymentDashboardLink(storeId)        liga al panel Express de la cuenta
//   refreshStorePaymentAccount(storeId)             relee la cuenta en Stripe y guarda su estado
//
// Quién: la sesión y la liga, SOLO el OWNER de esa sucursal (storePaymentOwnerDenial); el estado
// y su refresco, ese OWNER o stores:manage (storeManagementDenial). La autorización va antes de
// buscar la sucursal, y la sucursal no necesita estar activa.
//
// Una cuenta por sucursal y por modo: bajo un lock de Redis por sucursal se guarda primero un
// registro pendiente con una creationKey aleatoria y los parámetros congelados, y luego se
// llama a Stripe con esa creationKey como idempotencyKey, así que un reintento tras un corte o
// un timeout envía la misma petición y recibe la misma cuenta. Ante un rechazo definitivo (4xx
// salvo 409/429) se borra el registro pendiente; ante red, 5xx o 429 se conserva.
// Ningún error de Stripe llega al cliente: SERVICE_UNAVAILABLE (PAYMENTS), y en el registro solo
// type, code, status y requestId. Las dependencias llegan explícitas para probar sin bases.
// ============================================================

import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { DomainError, notFoundError } from '../domain/errors.js';
import { storeManagementDenial, storePaymentOwnerDenial } from '../domain/access.js';
import {
  ACCOUNT_INCLUDE, accountCreateParams, accountSessionParams, accountState, dashboardLinkParams,
  isDefinitiveStripeRejection, paymentAccountView,
} from '../domain/payment-account.js';

const LOCK_TTL_MS = 120_000;

const paymentsUnavailable = () => new DomainError('Los pagos no están disponibles temporalmente.', 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
const accountRequired = () => new DomainError('La sucursal aún no tiene una cuenta de pagos.', 'PAYMENT_ACCOUNT_REQUIRED');
const ownerChanged = () => new DomainError('La cuenta de pagos la abrió otro propietario de la sucursal.', 'PAYMENT_ACCOUNT_OWNER_CHANGED');

const sameId = (a, b) => a != null && b != null && String(a) === String(b);

// Solo lo que identifica el fallo: el mensaje de Stripe puede repetir datos de la petición.
export function logStripeError(operation, error, logger = console) {
  logger.error(`⚠️  Stripe ${operation} falló: type=${error?.type ?? error?.name ?? 'unknown'} code=${error?.code ?? '-'} status=${error?.statusCode ?? '-'} requestId=${error?.requestId ?? '-'}`);
}

/** Builds the store payment-account operations with explicit infrastructure dependencies. */
export function createStorePayments({
  StorePaymentAccount,
  Store,
  User,
  stripe, // null: Stripe no configurado
  config, // resolvePaymentsConfig()
  redisClient,
  withLock,
  emitEvent,
  category,
  requireAuth,
  deny,
  refreshUrl,
  now = () => new Date(),
  newCreationKey = randomUUID,
  logger = console,
}) {
  const configured = Boolean(stripe && config?.configured);
  const livemode = Boolean(config?.livemode);
  const view = (storeId, record) => paymentAccountView(storeId, record, { paymentsConfigured: configured });

  function requireStripe({ onboarding = false } = {}) {
    if (!configured || (onboarding && !config.publishableKey)) throw paymentsUnavailable();
  }

  async function loadStore(storeId) {
    const store = mongoose.isValidObjectId(storeId) ? await Store.findById(storeId).select('name') : null;
    if (!store) throw notFoundError('STORE', storeId);
    return store;
  }

  const findRecord = storeId => StorePaymentAccount.findOne({ storeId, livemode });

  async function callStripe(operation, work) {
    try {
      return await work();
    } catch (error) {
      logStripeError(operation, error, logger);
      throw paymentsUnavailable();
    }
  }

  // Registro pendiente con los parámetros congelados; si otro lo creó a la vez, el suyo.
  async function pendingRecord(storeId, me) {
    const [store, owner] = await Promise.all([loadStore(storeId), User.findById(me.id).select('email')]);
    if (!owner?.email) throw notFoundError('USER', me.id);
    try {
      return await StorePaymentAccount.create({
        storeId, livemode, ownerUserId: me.id,
        contactEmail: owner.email, displayName: store.name,
        creationKey: newCreationKey(),
      });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const existing = await findRecord(storeId);
      if (!existing) throw error;
      return existing;
    }
  }

  // Exactamente una cuenta por sucursal y modo.
  function ensureAccount(storeId, me, ctx) {
    return withLock(redisClient, `payments:account:${storeId}:${livemode ? 'live' : 'test'}`, async () => {
      let record = await findRecord(storeId);
      // Un pendiente de otro dueño nunca tuvo sesión de onboarding: se descarta y se crea uno nuevo.
      if (record && !record.stripeAccountId && !sameId(record.ownerUserId, me.id)) {
        await StorePaymentAccount.deleteOne({ _id: record._id, stripeAccountId: null });
        record = null;
      }
      if (record && !sameId(record.ownerUserId, me.id)) throw ownerChanged();
      if (record?.stripeAccountId) return record;
      record ??= await pendingRecord(storeId, me);
      if (!sameId(record.ownerUserId, me.id)) throw ownerChanged();
      if (record.stripeAccountId) return record;

      let account;
      try {
        account = await stripe.v2.core.accounts.create(accountCreateParams(record), { idempotencyKey: record.creationKey });
      } catch (error) {
        logStripeError('v2.core.accounts.create', error, logger);
        if (isDefinitiveStripeRejection(error)) await StorePaymentAccount.deleteOne({ _id: record._id, stripeAccountId: null });
        throw paymentsUnavailable();
      }
      const state = accountState(account);
      const saved = await StorePaymentAccount.findOneAndUpdate(
        { _id: record._id },
        { $set: { stripeAccountId: account.id, ...state, syncedAt: now() } },
        { returnDocument: 'after' },
      );
      emitEvent({
        type: 'STORE_PAYMENT_ACCOUNT_CREATED', category, targetType: 'Store', targetId: String(storeId),
        reason: 'Cuenta de pagos creada',
        metadata: { storeId: String(storeId), livemode, transfersStatus: state.transfersStatus, payoutsStatus: state.payoutsStatus },
      }, ctx);
      return saved;
    }, { service: 'PAYMENTS', ttlMs: LOCK_TTL_MS });
  }

  // Relee la cuenta y guarda su estado actual. La escritura exige que nadie haya guardado
  // una lectura que empezó después: duplicados y eventos en desorden no retroceden el estado.
  async function syncAccount(record, ctx = {}) {
    const startedAt = now();
    const account = await callStripe('v2.core.accounts.retrieve', () => stripe.v2.core.accounts.retrieve(record.stripeAccountId, { include: [...ACCOUNT_INCLUDE] }));
    const state = accountState(account);
    const saved = await StorePaymentAccount.findOneAndUpdate(
      { _id: record._id, $or: [{ syncedAt: null }, { syncedAt: { $lte: startedAt } }] },
      { $set: { ...state, syncedAt: startedAt } },
      { returnDocument: 'after' },
    );
    if (!saved) return (await StorePaymentAccount.findOne({ _id: record._id })) ?? record;
    if (record.transfersStatus !== state.transfersStatus || record.payoutsStatus !== state.payoutsStatus) {
      emitEvent({
        type: 'STORE_PAYMENT_CAPABILITY_CHANGED', category, targetType: 'Store', targetId: String(record.storeId),
        reason: 'Estado de la cuenta de pagos actualizado',
        metadata: {
          storeId: String(record.storeId), livemode,
          transfersStatus: { from: record.transfersStatus ?? null, to: state.transfersStatus },
          payoutsStatus: { from: record.payoutsStatus ?? null, to: state.payoutsStatus },
        },
      }, ctx);
    }
    return saved;
  }

  // Webhook: el evento solo avisa; se relee la cuenta. Una cuenta desconocida (o de otro modo) se ignora.
  async function handleAccountEvent(accountId) {
    if (!configured || !accountId) return false;
    const record = await StorePaymentAccount.findOne({ stripeAccountId: String(accountId), livemode });
    if (!record) return false;
    await syncAccount(record, { currentUser: { id: 'STRIPE', role: 'SYSTEM' } });
    return true;
  }

  function requireOwner(ctx, storeId) {
    const me = requireAuth(ctx);
    const denial = storePaymentOwnerDenial(me, storeId);
    if (denial) deny(denial);
    return me;
  }

  function requireStatusAccess(ctx, storeId) {
    const me = requireAuth(ctx);
    const denial = storeManagementDenial(me, storeId);
    if (denial) deny(denial);
    return me;
  }

  return {
    handleAccountEvent,
    syncAccount,

    Query: {
      storePaymentAccount: async (_, { storeId }, ctx) => {
        requireStatusAccess(ctx, storeId);
        await loadStore(storeId);
        return view(storeId, await findRecord(storeId));
      },
    },

    Mutation: {
      createStorePaymentOnboardingSession: async (_, { storeId }, ctx) => {
        const me = requireOwner(ctx, storeId);
        requireStripe({ onboarding: true });
        await loadStore(storeId);
        const record = await ensureAccount(storeId, me, ctx);
        const session = await callStripe('accountSessions.create', () => stripe.accountSessions.create(accountSessionParams(record.stripeAccountId)));
        return { clientSecret: session.client_secret, publishableKey: config.publishableKey, expiresAt: new Date(session.expires_at * 1000) };
      },

      createStorePaymentDashboardLink: async (_, { storeId }, ctx) => {
        const me = requireOwner(ctx, storeId);
        requireStripe();
        await loadStore(storeId);
        const record = await findRecord(storeId);
        if (!record?.stripeAccountId) throw accountRequired();
        if (!sameId(record.ownerUserId, me.id)) throw ownerChanged();
        const link = await callStripe('v2.core.accountLinks.create', () => stripe.v2.core.accountLinks.create(dashboardLinkParams(record.stripeAccountId, refreshUrl)));
        return { url: link.url, expiresAt: new Date(link.expires_at) };
      },

      refreshStorePaymentAccount: async (_, { storeId }, ctx) => {
        requireStatusAccess(ctx, storeId);
        requireStripe();
        await loadStore(storeId);
        const record = await findRecord(storeId);
        if (!record?.stripeAccountId) return view(storeId, record);
        return view(storeId, await syncAccount(record, ctx));
      },
    },
  };
}
