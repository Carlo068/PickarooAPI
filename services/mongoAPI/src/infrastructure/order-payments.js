// ============================================================
// PAGO DE ÓRDENES CON TARJETA (Stripe, cargos de destino) — infraestructura (PIC-166)
//
//   cardDestination(store)           cuenta conectada lista de la sucursal (o CARD_PAYMENTS_UNAVAILABLE)
//   checkoutOrder(order, storeName)  al crear (o repetir) la compra: Checkout Session de la orden
//                                    web; una orden ya muerta sin pagar → ORDER_NOT_AWAITING_PAYMENT
//   startHostedCheckout(order, name) Checkout Session de la orden (web), idempotente
//   createPaymentSheet(orderId, ctx) PaymentIntent para PaymentSheet (Android), idempotente
//   changeStatus(orderId, status,…)  cambio de estado de una orden con tarjeta: dinero y luego estado
//   captureForConfirmation(order)    cobra la retención al confirmar (PENDING → CONFIRMED)
//   releaseForCancellation(order)    vence la sesión, libera la retención o reembolsa al cancelar
//   handleEvent(event)               webhook de pagos: concilia la orden con Stripe
//   sweepExpired()                   abandona las órdenes sin pagar pasado su plazo y termina las
//                                    cancelaciones que se cortaron a la mitad
//   withOrderLock(orderId, work)     lock de Redis por orden para todo lo que mueve dinero
//
// Regla: el dinero se mueve primero y el estado de la orden después. Cada operación con Stripe
// lleva una llave de idempotencia por orden y operación; cada evento solo avisa, se relee el
// PaymentIntent (y la sesión) y la máquina de estados (domain/order-payment.js) decide. Así, un
// evento repetido, en desorden o perdido (lo recupera el barrido) no hace daño.
// Ningún error de Stripe llega al cliente: SERVICE_UNAVAILABLE (PAYMENTS) si es de red o de
// Stripe, o un código propio si Stripe rechazó la operación. Dependencias explícitas para probar
// sin bases ni red.
// ============================================================

import mongoose from 'mongoose';
import { DomainError, notFoundError } from '../domain/errors.js';
import { cardPaymentsEnabled, isDefinitiveStripeRejection } from '../domain/payment-account.js';
import {
  CARD_PAYMENT_WINDOW_MS, CHECKOUT_MIN_REMAINING_MS, PAYMENT_STATUS_TIMESTAMP, PAYMENT_SWEEP_GRACE_MS,
  assertCapturable, cancellationPlan, captureFailed, cardPaymentsUnavailable, checkoutSessionParams,
  idempotencyKey, isCancelableIntent, notAwaitingPayment, paymentIntentParams, reconcilePayment,
  refundFailed, refundParams, stripeId,
} from '../domain/order-payment.js';
import { logStripeError } from './store-payments.js';

// Una operación bajo el lock hace a lo más ~5 llamadas a Stripe de 15 s con un reintento
// (stripe-client.js): el lock dura más que eso para no vencer a la mitad.
const LOCK_TTL_MS = 180_000;
const SWEEP_BATCH = 50;
export const SYSTEM_CTX = Object.freeze({ currentUser: Object.freeze({ id: 'STRIPE', role: 'SYSTEM' }) });

const paymentsUnavailable = () => new DomainError('Los pagos no están disponibles temporalmente.', 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
const sameId = (a, b) => a != null && b != null && String(a) === String(b);

/** Builds the card-payment operations of orders with explicit infrastructure dependencies. */
export function createOrderPayments({
  Order,
  StorePaymentAccount,
  stripe, // null: Stripe no configurado
  config, // resolvePaymentsConfig()
  redisClient,
  withLock,
  storeOwnerIds, // Map storeId → [userId] (Neo4j)
  cancelOrder, // (orderId, ctx) → orden cancelada por el sistema (repone stock y turno)
  removeOrderFromCart, // (userId, items) → quita del carrito lo que compró la orden
  requireAuth,
  forbidden,
  emitEvent,
  category,
  webUrl, // () → CUSTOMER_WEB_URL sin barra final
  now = () => new Date(),
  logger = console,
}) {
  const configured = Boolean(stripe && config?.configured);
  const livemode = Boolean(config?.livemode);

  function requireStripe({ publishable = false } = {}) {
    if (!configured || (publishable && !config.publishableKey)) throw paymentsUnavailable();
  }

  // Red, 5xx, 429 o llave: SERVICE_UNAVAILABLE. Un rechazo definitivo se devuelve al llamador.
  async function callStripe(operation, work, { rejection } = {}) {
    try {
      return await work();
    } catch (error) {
      logStripeError(operation, error, logger);
      if (rejection && isDefinitiveStripeRejection(error)) return rejection(error);
      throw paymentsUnavailable();
    }
  }

  const reachable = order => configured && (order.payment?.livemode ?? livemode) === livemode;

  const withOrderLock = (orderId, work) => withLock(redisClient, `payments:order:${String(orderId)}`, work, {
    service: 'PAYMENTS', unavailableService: 'PAYMENTS', ttlMs: LOCK_TTL_MS,
  });

  function paymentEvent(order, from, to, ctx = SYSTEM_CTX) {
    if (from === to) return;
    emitEvent({
      type: 'ORDER_PAYMENT_STATUS_CHANGED', category, targetType: 'Order', targetId: order._id,
      reason: `${from} → ${to}`,
      metadata: { number: order.number, storeId: String(order.storeId), from, to, livemode },
    }, ctx);
  }

  // Guarda el nuevo estado de pago solo si nadie lo cambió en medio; si no, devuelve la orden actual.
  async function setPaymentStatus(order, to, extra = {}, ctx = SYSTEM_CTX) {
    const from = order.paymentStatus;
    const set = { ...extra };
    if (to && to !== from) {
      set.paymentStatus = to;
      if (PAYMENT_STATUS_TIMESTAMP[to]) set[PAYMENT_STATUS_TIMESTAMP[to]] = now();
    }
    if (!Object.keys(set).length) return order;
    const saved = await Order.findOneAndUpdate({ _id: order._id, paymentStatus: from }, { $set: set }, { returnDocument: 'after' });
    if (!saved) return (await Order.findById(order._id)) ?? order;
    if (to) paymentEvent(saved, from, to, ctx);
    return saved;
  }

  // ---------- Al comprar ----------
  // La cuenta conectada de la sucursal, lista para cobrar y abierta por su propietario actual.
  async function cardDestination(store) {
    requireStripe();
    const record = await StorePaymentAccount.findOne({ storeId: store._id, livemode });
    if (!cardPaymentsEnabled(record, { paymentsConfigured: configured })) throw cardPaymentsUnavailable(store._id, 'ACCOUNT_NOT_READY');
    const owners = (await storeOwnerIds([String(store._id)])).get(String(store._id)) ?? [];
    if (!owners.some(id => sameId(id, record.ownerUserId))) throw cardPaymentsUnavailable(store._id, 'OWNER_CHANGED');
    return record.stripeAccountId;
  }

  // Bajo el lock de la orden. Mismos parámetros y misma llave en cada intento mientras el plazo
  // guardado alcance (Stripe pide 30 min desde la llamada): un reintento tras un corte recibe la
  // misma sesión. Si ya no alcanza, se amplía el plazo de la orden (y su apartado) desde ahora y
  // se usa la llave del intento siguiente (los parámetros cambian). Con `abandonOnFailure`, si
  // Stripe no crea la sesión la orden se abandona y se cancela (repone stock y turno) antes de
  // responder el error; si la cancelación falla, el barrido la termina. Un lock ocupado (otra
  // petición creando la sesión) no abandona nada. `storeName`: texto o () → texto.
  async function startHostedCheckout(order, storeName, { abandonOnFailure = false } = {}) {
    return withOrderLock(order._id, async () => {
      let current = (await Order.findById(order._id)) ?? order;
      if (current.payment?.checkoutSessionId || current.paymentStatus !== 'REQUIRES_PAYMENT' || current.status !== 'PENDING') return current;
      try {
        requireStripe();
        if (new Date(current.payment.expiresAt).getTime() - now().getTime() < CHECKOUT_MIN_REMAINING_MS) {
          current = (await Order.findOneAndUpdate(
            { _id: current._id, paymentStatus: 'REQUIRES_PAYMENT', 'payment.checkoutSessionId': null },
            { $set: { 'payment.expiresAt': new Date(now().getTime() + CARD_PAYMENT_WINDOW_MS) }, $inc: { 'payment.sessionAttempt': 1 } },
            { returnDocument: 'after' },
          )) ?? current;
        }
        const attempt = current.payment.sessionAttempt ?? 0;
        const name = typeof storeName === 'function' ? await storeName() : storeName;
        const params = checkoutSessionParams({ order: current, storeName: name, destination: current.payment.destination, webUrl: webUrl() });
        const session = await callStripe('checkout.sessions.create', () => stripe.checkout.sessions.create(params, {
          idempotencyKey: idempotencyKey(current, 'checkout-session', attempt),
        }));
        return (await Order.findOneAndUpdate(
          { _id: current._id },
          { $set: { 'payment.checkoutSessionId': session.id, 'payment.checkoutUrl': session.url } },
          { returnDocument: 'after' },
        )) ?? current;
      } catch (error) {
        if (abandonOnFailure) await abandonWithoutSession(current);
        throw error;
      }
    });
  }

  async function abandonWithoutSession(order) {
    try {
      const abandoned = await setPaymentStatus(order, 'ABANDONED');
      if (abandoned.paymentStatus === 'ABANDONED') await cancelOrder(order._id, SYSTEM_CTX);
    } catch (cancelError) {
      logger.error(`⚠️  No se pudo cancelar la orden ${order.number} sin sesión de pago (${cancelError?.extensions?.code ?? cancelError?.name ?? 'error'}); el barrido la termina.`);
    }
  }

  // Una orden con tarjeta que ya no se puede pagar (abandonada, cancelada antes de pagar o fuera de
  // plazo): repetir su compra con la misma idempotencyKey no la devuelve como si nada.
  const deadUnpaid = order => order.paymentStatus === 'ABANDONED'
    || (order.paymentStatus === 'REQUIRES_PAYMENT' && (order.status !== 'PENDING' || now() >= new Date(order.payment?.expiresAt ?? 0)));

  // Al crear la orden con tarjeta o al repetir su compra (misma idempotencyKey). Web sin sesión
  // (recién creada o tras un corte): la crea, y si Stripe no la crea la orden se abandona y se
  // cancela (SERVICE_UNAVAILABLE PAYMENTS). Muerta sin pagar: ORDER_NOT_AWAITING_PAYMENT, para que
  // el cliente compre con otra llave.
  async function checkoutOrder(order, storeName) {
    if (!order || order.paymentMethod !== 'CARD') return order;
    if (deadUnpaid(order)) throw notAwaitingPayment(order);
    if (order.payment?.flow !== 'HOSTED_CHECKOUT' || order.payment.checkoutSessionId || order.paymentStatus !== 'REQUIRES_PAYMENT') return order;
    return startHostedCheckout(order, storeName, { abandonOnFailure: true });
  }

  // PaymentSheet: solo el cliente de la orden, mientras siga sin pagar y en plazo.
  async function createPaymentSheet(orderId, ctx) {
    const me = requireAuth(ctx);
    const order = mongoose.isValidObjectId(orderId) ? await Order.findById(orderId) : null;
    if (!order) throw notFoundError('ORDER', orderId);
    if (!sameId(order.userId, me.id)) throw forbidden('Solo el cliente de la orden puede pagarla.', 'NOT_RESOURCE_OWNER');
    const awaiting = () => order.paymentMethod === 'CARD' && order.payment?.flow === 'PAYMENT_SHEET'
      && order.paymentStatus === 'REQUIRES_PAYMENT' && order.status === 'PENDING' && now() < new Date(order.payment.expiresAt);
    if (!awaiting()) throw notAwaitingPayment(order);
    requireStripe({ publishable: true });
    return withOrderLock(order._id, async () => {
      const current = await Order.findById(order._id);
      if (current.paymentStatus !== 'REQUIRES_PAYMENT') throw notAwaitingPayment(current);
      let intent;
      if (current.payment.paymentIntentId) {
        intent = await callStripe('paymentIntents.retrieve', () => stripe.paymentIntents.retrieve(current.payment.paymentIntentId));
      } else {
        const params = paymentIntentParams({ order: current, destination: current.payment.destination });
        intent = await callStripe('paymentIntents.create', () => stripe.paymentIntents.create(params, { idempotencyKey: idempotencyKey(current, 'payment-intent') }));
        await Order.updateOne({ _id: current._id, 'payment.paymentIntentId': null }, { $set: { 'payment.paymentIntentId': intent.id } });
      }
      return { clientSecret: intent.client_secret, publishableKey: config.publishableKey, expiresAt: current.payment.expiresAt };
    });
  }

  // ---------- Conciliar con Stripe (dentro del lock de la orden) ----------
  async function retrieveSession(sessionId) {
    return callStripe('checkout.sessions.retrieve', () => stripe.checkout.sessions.retrieve(sessionId));
  }

  async function expireSession(sessionId) {
    // Rechazo definitivo: ya no estaba abierta (se completó o venció); la relectura decide.
    await callStripe('checkout.sessions.expire', () => stripe.checkout.sessions.expire(sessionId), { rejection: () => null });
  }

  async function cancelIntent(order, intentId) {
    await callStripe('paymentIntents.cancel', () => stripe.paymentIntents.cancel(intentId, {}, { idempotencyKey: idempotencyKey(order, `cancel-${intentId}`) }), { rejection: () => null });
  }

  async function reconcileLocked(orderId, { windowCheck = true } = {}) {
    let order = await Order.findById(orderId);
    if (!order || order.paymentMethod !== 'CARD') return order;
    const payment = order.payment ?? {};
    let session = null;
    let intent = null;
    // De otro modo de Stripe (prueba/producción) no se puede leer: se concilia solo por el plazo.
    if (reachable(order)) {
      let intentId = payment.paymentIntentId ?? null;
      if (payment.checkoutSessionId && (!intentId || order.paymentStatus === 'REQUIRES_PAYMENT')) {
        session = await retrieveSession(payment.checkoutSessionId);
        intentId ??= stripeId(session.payment_intent);
      }
      if (intentId) intent = await callStripe('paymentIntents.retrieve', () => stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] }));
    }
    const charge = intent?.latest_charge && typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
    const deadline = payment.expiresAt ? new Date(payment.expiresAt).getTime() + PAYMENT_SWEEP_GRACE_MS : Infinity;
    const decision = reconcilePayment({
      order,
      intentStatus: intent?.status ?? null,
      sessionStatus: session?.status ?? null,
      windowClosed: windowCheck && now().getTime() >= deadline,
      charge: charge && { refunded: charge.refunded === true, disputed: charge.disputed === true },
    });

    if (decision.expireSession && payment.checkoutSessionId) await expireSession(payment.checkoutSessionId);
    if (decision.cancelIntent && intent) await cancelIntent(order, intent.id);

    const extra = {};
    if (intent && !payment.paymentIntentId) extra['payment.paymentIntentId'] = intent.id;
    if (charge && payment.chargeId !== charge.id) extra['payment.chargeId'] = charge.id;
    order = await setPaymentStatus(order, decision.paymentStatus, extra);
    if (decision.cancelOrder) order = (await cancelOrder(order._id, SYSTEM_CTX)) ?? order;

    // Autorizada: la orden ya es visible a la sucursal y sus artículos salen del carrito, una sola
    // vez: primero se marca (condicional) y luego se quitan; si eso falla, quedan en el carrito
    // (nunca se quitan dos veces).
    if (['AUTHORIZED', 'CAPTURED'].includes(order.paymentStatus) && order.payment?.fromCart && !order.payment.cartClearedAt) {
      const claimed = await Order.findOneAndUpdate(
        { _id: order._id, 'payment.cartClearedAt': null },
        { $set: { 'payment.cartClearedAt': now() } },
        { returnDocument: 'after' },
      );
      if (claimed) {
        order = claimed;
        try {
          await removeOrderFromCart(order.userId, order.items);
        } catch (error) {
          logger.warn(`⚠️  La orden ${order.number} se autorizó pero sus artículos no se quitaron del carrito (${error?.extensions?.code ?? error?.name ?? 'error'}).`);
        }
      }
    }
    return order;
  }

  // Disputa: la orden se marca y se recupera de la sucursal lo disputado (reversa de la
  // transferencia; la plataforma asume las pérdidas, así que Stripe no lo hace solo). Una entrada
  // por disputa en payment.disputes; el monto se guarda antes de llamar a Stripe, así que un
  // reintento envía la misma petición con la misma llave. Una disputa ganada NO se vuelve a
  // transferir a la sucursal: es un paso manual.
  async function handleDisputeLocked(order, dispute) {
    const plain = d => (typeof d?.toObject === 'function' ? d.toObject() : { ...d });
    const disputes = (order.payment?.disputes ?? []).map(plain);
    let current = order;
    let entry = disputes.find(d => d.disputeId === dispute.id);
    if (entry?.transferReversalId) return order;
    if (!entry) {
      if (disputes.length) logger.warn(`⚠️  Otra disputa (${disputes.length + 1}) en la orden ${order.number}: se revierte solo lo que queda de la transferencia.`);
      const charge = await callStripe('charges.retrieve', () => stripe.charges.retrieve(stripeId(dispute.charge)));
      const transferId = stripeId(charge.transfer);
      let amount = 0;
      if (transferId) {
        const transfer = await callStripe('transfers.retrieve', () => stripe.transfers.retrieve(transferId));
        amount = Math.max(0, Math.min(dispute.amount, transfer.amount - (transfer.amount_reversed ?? 0)));
      }
      entry = { disputeId: dispute.id, transferId, reversalAmountCents: amount, transferReversalId: null, createdAt: now() };
      current = (await Order.findOneAndUpdate(
        { _id: current._id },
        { $set: { 'payment.disputes': [...disputes, entry] } },
        { returnDocument: 'after' },
      )) ?? current;
    }
    let reversalId = null;
    if (entry.transferId && entry.reversalAmountCents > 0) {
      const reversal = await callStripe('transfers.createReversal', () => stripe.transfers.createReversal(
        entry.transferId,
        { amount: entry.reversalAmountCents, metadata: { orderId: String(current._id), disputeId: dispute.id } },
        { idempotencyKey: idempotencyKey(current, `dispute-${dispute.id}-reversal`) },
      ));
      reversalId = reversal.id;
    }
    const updated = (current.payment?.disputes ?? []).map(plain)
      .map(d => (d.disputeId === dispute.id ? { ...d, transferReversalId: reversalId ?? 'NONE' } : d));
    return setPaymentStatus(current, 'DISPUTED', { 'payment.disputes': updated });
  }

  // ---------- Webhook ----------
  async function orderForEvent(event) {
    const object = event?.data?.object ?? {};
    const byId = id => (mongoose.isValidObjectId(id) ? Order.findById(id) : null);
    const byIntent = id => (id ? Order.findOne({ 'payment.paymentIntentId': String(id) }) : null);
    if (event.type.startsWith('checkout.session.')) return byId(object.metadata?.orderId ?? object.client_reference_id);
    if (event.type.startsWith('payment_intent.')) return (await byId(object.metadata?.orderId)) ?? byIntent(object.id);
    return byIntent(stripeId(object.payment_intent));
  }

  // true si el evento era de una orden de este modo; false si se ignoró (200 igual).
  async function handleEvent(event) {
    if (!configured) return false;
    const order = await orderForEvent(event);
    if (!order || order.paymentMethod !== 'CARD' || Boolean(order.payment?.livemode) !== livemode) return false;
    await withOrderLock(order._id, async () => {
      if (event.type === 'charge.dispute.created') await handleDisputeLocked(await Order.findById(order._id), event.data.object);
      await reconcileLocked(order._id);
    });
    return true;
  }

  // ---------- Cambios de estado de la orden (dentro del lock, antes de escribir el estado) ----------
  async function captureForConfirmation(order) {
    assertCapturable(order);
    if (order.paymentStatus === 'CAPTURED') return order;
    requireStripe();
    const intentId = order.payment?.paymentIntentId;
    if (!intentId) throw paymentsUnavailable(); // autorizada siempre tiene PaymentIntent
    const attempt = order.payment.captureAttempt ?? 0;
    let intent = await callStripe(
      'paymentIntents.capture',
      () => stripe.paymentIntents.capture(intentId, {}, { idempotencyKey: idempotencyKey(order, 'capture', attempt) }),
      { rejection: () => null },
    );
    // Rechazado: se relee para saber si ya estaba cobrado o si la retención ya no existe.
    const rejected = !intent;
    if (rejected) intent = await callStripe('paymentIntents.retrieve', () => stripe.paymentIntents.retrieve(intentId));
    if (intent.status === 'succeeded') return setPaymentStatus(order, 'CAPTURED', { 'payment.chargeId': stripeId(intent.latest_charge) });
    if (intent.status === 'canceled') {
      await reconcileLocked(order._id, { windowCheck: false }); // cancela la orden y repone el stock
      throw captureFailed(order, 'AUTHORIZATION_EXPIRED');
    }
    // El siguiente intento usa otra llave (Stripe repetiría este rechazo 24 h).
    if (rejected) await Order.updateOne({ _id: order._id }, { $inc: { 'payment.captureAttempt': 1 } });
    throw captureFailed(order, 'DECLINED');
  }

  async function releaseUnpaid(order) {
    if (!reachable(order)) return; // sin Stripe (o de otro modo) no hay qué soltar: la sesión vence sola
    const payment = order.payment ?? {};
    let intentId = payment.paymentIntentId ?? null;
    if (payment.checkoutSessionId) {
      const session = await retrieveSession(payment.checkoutSessionId);
      if (session.status === 'open') await expireSession(payment.checkoutSessionId);
      intentId ??= stripeId(session.payment_intent);
    }
    if (!intentId) return;
    const intent = await callStripe('paymentIntents.retrieve', () => stripe.paymentIntents.retrieve(intentId));
    if (isCancelableIntent(intent.status)) await cancelIntent(order, intentId);
  }

  async function cancelAuthorization(order) {
    requireStripe();
    const intentId = order.payment.paymentIntentId;
    const canceled = await callStripe(
      'paymentIntents.cancel',
      () => stripe.paymentIntents.cancel(intentId, {}, { idempotencyKey: idempotencyKey(order, `cancel-${intentId}`) }),
      { rejection: () => null },
    );
    if (canceled) return 'CANCELED';
    const intent = await callStripe('paymentIntents.retrieve', () => stripe.paymentIntents.retrieve(intentId));
    if (intent.status === 'canceled') return 'CANCELED';
    if (intent.status === 'succeeded') {
      await refund(order);
      return 'REFUNDED';
    }
    throw refundFailed(order);
  }

  // Rechazo definitivo (p. ej. saldo insuficiente en la cuenta de la sucursal): PAYMENT_REFUND_FAILED
  // y el siguiente intento usa otra llave (Stripe repetiría este rechazo 24 h).
  async function refund(order) {
    requireStripe();
    const attempt = order.payment?.refundAttempt ?? 0;
    const refunded = await callStripe(
      'refunds.create',
      () => stripe.refunds.create(refundParams(order), { idempotencyKey: idempotencyKey(order, 'refund', attempt) }),
      { rejection: () => null },
    );
    if (!refunded) {
      await Order.updateOne({ _id: order._id }, { $inc: { 'payment.refundAttempt': 1 } });
      throw refundFailed(order);
    }
    return true;
  }

  // Mueve el dinero de una cancelación y guarda el estado de pago; el llamador escribe CANCELLED.
  async function releaseForCancellation(order, ctx) {
    const plan = cancellationPlan(order.paymentStatus);
    if (!plan.action) return order;
    let next = plan.paymentStatus;
    if (plan.action === 'RELEASE_UNPAID') await releaseUnpaid(order);
    else if (plan.action === 'CANCEL_AUTHORIZATION') next = await cancelAuthorization(order);
    else await refund(order);
    return setPaymentStatus(order, next, {}, ctx);
  }

  // Cambio de estado de una orden con tarjeta, bajo el lock de la orden: relee, valida (check),
  // mueve el dinero (confirmar cobra; cancelar libera o reembolsa) y solo después escribe el
  // estado (apply). Ninguna otra transición cae entre el dinero y el estado; si Stripe falla, el
  // estado no cambia.
  async function changeStatus(orderId, status, ctx, { check, apply }) {
    return withOrderLock(orderId, async () => {
      let current = mongoose.isValidObjectId(orderId) ? await Order.findById(orderId) : null;
      if (!current) throw notFoundError('ORDER', orderId);
      if (status === 'CONFIRMED' || status === 'CANCELLED') {
        check(current);
        current = status === 'CONFIRMED' ? await captureForConfirmation(current) : await releaseForCancellation(current, ctx);
      }
      return apply(current);
    });
  }

  // ---------- Barrido: órdenes con tarjeta sin pagar pasado su plazo (webhook perdido o servicio dormido) ----------
  let sweeping = false;
  async function sweepExpired() {
    if (sweeping) return 0;
    sweeping = true;
    let handled = 0;
    try {
      const cutoff = new Date(now().getTime() - PAYMENT_SWEEP_GRACE_MS);
      const stale = await Order.find({ paymentMethod: 'CARD', paymentStatus: 'REQUIRES_PAYMENT', 'payment.expiresAt': { $lte: cutoff } })
        .select('_id').limit(SWEEP_BATCH).lean();
      // Pago abandonado o liberado con la orden aún abierta: la cancelación se cortó a la mitad.
      const stuck = await Order.find({ paymentMethod: 'CARD', paymentStatus: { $in: ['ABANDONED', 'CANCELED'] }, status: { $nin: ['CANCELLED', 'DELIVERED'] } })
        .select('_id').limit(SWEEP_BATCH).lean();
      for (const { _id } of [...stale, ...stuck]) {
        try {
          await withOrderLock(_id, () => reconcileLocked(_id));
          handled += 1;
        } catch (error) {
          logger.warn(`⚠️  Barrido de pagos: la orden ${String(_id)} no se pudo conciliar (${error?.extensions?.code ?? error?.name ?? 'error'}); se reintenta en el siguiente barrido.`);
        }
      }
    } finally {
      sweeping = false;
    }
    return handled;
  }

  // Store.acceptsCardPayments: cuenta lista (sin consultar Neo4j; el cambio de propietario se
  // revisa al comprar, con CARD_PAYMENTS_UNAVAILABLE OWNER_CHANGED).
  async function storeAcceptsCards(storeId) {
    if (!configured) return false;
    return cardPaymentsEnabled(await StorePaymentAccount.findOne({ storeId, livemode }), { paymentsConfigured: configured });
  }

  return {
    configured,
    livemode,
    storeAcceptsCards,
    withOrderLock,
    cardDestination,
    checkoutOrder,
    startHostedCheckout,
    createPaymentSheet,
    changeStatus,
    captureForConfirmation,
    releaseForCancellation,
    handleEvent,
    reconcile: orderId => withOrderLock(orderId, () => reconcileLocked(orderId)),
    sweepExpired,
  };
}
