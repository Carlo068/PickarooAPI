// Pago de órdenes con tarjeta (src/infrastructure/order-payments.js, PIC-166) con un Stripe y
// una colección de órdenes falsos: cuenta de destino, Checkout Session, PaymentSheet, webhooks
// (autorización, vencimiento, duplicados y desorden, reembolso, disputa), cobro al confirmar,
// cancelación antes y después del cobro y el barrido de órdenes sin pagar. Sin red ni bases.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError } from '../../src/domain/errors.js';
import { createOrderPayments } from '../../src/infrastructure/order-payments.js';
import { memoryCollection, matches, applyUpdate } from '../support/memory-collection.js';

const STORE = '64b000000000000000000001';
const OWNER = '64b0000000000000000000a1';
const CUSTOMER = '64b0000000000000000000c1';
const ORDER = '64b0000000000000000000f1';
const START = new Date('2026-12-09T12:00:00.000Z');
const CONFIG = { configured: true, livemode: false, publishableKey: 'pk_test_1' };
const quiet = { error: () => {}, warn: () => {}, log: () => {} };

const stripeError = (statusCode, type = 'StripeInvalidRequestError') => Object.assign(new Error('mensaje de Stripe'), { statusCode, type, code: 'some_code', requestId: 'req_1' });

// ---------- Órdenes en memoria con lo que usa order-payments ----------
function fakeOrders(clock) {
  const col = memoryCollection({ clock });
  const clone = v => structuredClone(v);
  return {
    docs: col.docs,
    create: doc => col.create(doc),
    findById: id => col.findById(id),
    findOne: filter => col.findOne(filter),
    updateOne: (filter, update) => col.updateOne(filter, update),
    async findOneAndUpdate(filter, update) {
      const doc = col.docs.find(d => matches(d, filter));
      if (!doc) return null;
      applyUpdate(doc, update);
      return clone(doc);
    },
    find(filter) {
      let limit = Infinity;
      const chain = {
        select: () => chain,
        limit: n => { limit = n; return chain; },
        lean: async () => clone(col.docs.filter(d => matches(d, filter)).slice(0, limit)),
      };
      return chain;
    },
  };
}

// ---------- Stripe falso ----------
function fakeStripe() {
  const calls = [];
  const sessions = new Map();
  const intents = new Map();
  const charges = new Map();
  const transfers = new Map();
  const byKey = new Map();
  const state = { captureError: null, refundError: null, cancelError: null, retrieveError: null, onCapture: null };
  let n = 0;
  const record = (op, args) => calls.push({ op, ...args });
  const idem = (options, make) => {
    const key = options?.idempotencyKey;
    if (key && byKey.has(key)) return byKey.get(key);
    const value = make();
    if (key) byKey.set(key, value);
    return value;
  };
  const stripe = {
    calls, sessions, intents, chargeData: charges, transferData: transfers, state,
    checkout: { sessions: {
      async create(params, options) {
        record('sessions.create', { params, options });
        return idem(options, () => {
          const s = { id: `cs_${++n}`, url: `https://checkout.stripe.com/c/pay/cs_${n}`, status: 'open', payment_intent: null, metadata: params.metadata };
          sessions.set(s.id, s);
          return structuredClone(s);
        });
      },
      async retrieve(id) { record('sessions.retrieve', { id }); return structuredClone(sessions.get(id)); },
      async expire(id) {
        record('sessions.expire', { id });
        const s = sessions.get(id);
        if (s.status !== 'open') throw stripeError(400);
        s.status = 'expired';
        return structuredClone(s);
      },
    } },
    paymentIntents: {
      async create(params, options) {
        record('intents.create', { params, options });
        return idem(options, () => {
          const pi = { id: `pi_${++n}`, client_secret: `pi_${n}_secret_x`, status: 'requires_payment_method', amount: params.amount, metadata: params.metadata, latest_charge: null };
          intents.set(pi.id, pi);
          return structuredClone(pi);
        });
      },
      async retrieve(id, params) {
        record('intents.retrieve', { id, params });
        if (state.retrieveError) throw state.retrieveError;
        const pi = structuredClone(intents.get(id));
        if (params?.expand?.includes('latest_charge') && pi.latest_charge) pi.latest_charge = structuredClone(charges.get(pi.latest_charge));
        return pi;
      },
      async capture(id, params, options) {
        record('intents.capture', { id, options });
        state.onCapture?.(intents.get(id));
        if (state.captureError) throw state.captureError;
        const pi = intents.get(id);
        if (pi.status !== 'requires_capture') throw stripeError(400);
        pi.status = 'succeeded';
        return structuredClone(pi);
      },
      async cancel(id, params, options) {
        record('intents.cancel', { id, options });
        if (state.cancelError) throw state.cancelError;
        const pi = intents.get(id);
        if (!['requires_payment_method', 'requires_capture', 'requires_action', 'requires_confirmation'].includes(pi.status)) throw stripeError(400);
        pi.status = 'canceled';
        return structuredClone(pi);
      },
    },
    refunds: {
      async create(params, options) {
        record('refunds.create', { params, options });
        if (state.refundError) throw state.refundError;
        return { id: 're_1', status: 'succeeded' };
      },
    },
    charges: { async retrieve(id) { record('charges.retrieve', { id }); return structuredClone(charges.get(id)); } },
    transfers: {
      async retrieve(id) { record('transfers.retrieve', { id }); return structuredClone(transfers.get(id)); },
      async createReversal(id, params, options) {
        record('transfers.createReversal', { id, params, options });
        return idem(options, () => {
          transfers.get(id).amount_reversed += params.amount;
          return { id: `trr_${++n}`, amount: params.amount };
        });
      },
    },
  };
  // Lo que hace el cliente en la página de pago: Stripe crea el PaymentIntent y lo autoriza.
  stripe.customerPays = sessionId => {
    const s = sessions.get(sessionId);
    const pi = { id: `pi_${++n}`, client_secret: 'x', status: 'requires_capture', amount: 34990, metadata: s.metadata, latest_charge: null };
    intents.set(pi.id, pi);
    s.status = 'complete';
    s.payment_intent = pi.id;
    return pi;
  };
  return stripe;
}

// Mutex por llave, como el lock de Redis (serializa el trabajo de una orden).
function memoryLock() {
  const tails = new Map();
  return async (_redis, key, work) => {
    const previous = tails.get(key) ?? Promise.resolve();
    let release;
    const mine = new Promise(resolve => { release = resolve; });
    tails.set(key, previous.then(() => mine));
    await previous;
    try { return await work(); } finally { release(); }
  };
}

function setup({ stripe = fakeStripe(), config = CONFIG, accounts = null, owners = [OWNER], withLock = memoryLock() } = {}) {
  let clock = START;
  const now = () => clock;
  const Order = fakeOrders(now);
  const events = [];
  const cartCleared = [];
  const cancelled = [];
  const cartItems = [];
  const faults = { cancel: 0, cart: 0 }; // cuántas veces fallan cancelOrder y el carrito
  const StorePaymentAccount = {
    async findOne() { return accounts === null ? { storeId: STORE, livemode: false, ownerUserId: OWNER, stripeAccountId: 'acct_9', transfersStatus: 'ACTIVE', closed: false } : accounts; },
  };
  const payments = createOrderPayments({
    Order, StorePaymentAccount, stripe, config, redisClient: {}, withLock,
    storeOwnerIds: async ids => new Map(ids.map(id => [id, owners])),
    // Lo que hace systemCancelOrder: CANCELLED y repone stock y turno (aquí se registra).
    cancelOrder: async orderId => {
      if (faults.cancel > 0) { faults.cancel -= 1; throw new Error('corte al cancelar'); }
      cancelled.push(String(orderId));
      return Order.findOneAndUpdate({ _id: orderId }, { $set: { status: 'CANCELLED' } });
    },
    removeOrderFromCart: async (userId, items) => {
      if (faults.cart > 0) { faults.cart -= 1; throw new Error('Redis caído'); }
      cartCleared.push(String(userId));
      cartItems.push(items);
    },
    requireAuth: ctx => {
      if (!ctx.currentUser) throw new DomainError('Sin sesión.', 'UNAUTHENTICATED');
      return ctx.currentUser;
    },
    forbidden: (message, reason) => new DomainError(message, 'FORBIDDEN', { reason }),
    emitEvent: event => events.push(event),
    category: 'ORDER',
    webUrl: () => 'https://pickaroo.mx',
    now,
    logger: quiet,
  });
  const newOrder = async ({ flow = 'HOSTED_CHECKOUT', paymentStatus = 'REQUIRES_PAYMENT', status = 'PENDING', fromCart = true, payment = {} } = {}) => {
    await Order.create({
      _id: ORDER, number: 'PK-20261209-ABC123', userId: CUSTOMER, storeId: STORE, status, total: 349.9,
      items: [{ productId: 'prod1', quantity: 2 }, { packageId: 'pack1', quantity: 1 }],
      paymentMethod: 'CARD', paymentStatus,
      payment: {
        flow, livemode: false, amountCents: 34990, destination: 'acct_9', expiresAt: new Date(START.getTime() + 31 * 60_000), fromCart,
        cartClearedAt: null, checkoutSessionId: null, checkoutUrl: null, paymentIntentId: null, chargeId: null,
        sessionAttempt: 0, captureAttempt: 0, refundAttempt: 0, disputes: [], ...payment,
      },
    });
    return Order.findById(ORDER);
  };
  const event = (type, object) => ({ id: `evt_${type}`, object: 'event', type, data: { object } });
  return {
    payments, stripe, Order, events, cartCleared, cartItems, cancelled, faults, newOrder, event,
    advance: ms => { clock = new Date(clock.getTime() + ms); },
    order: () => Order.findById(ORDER),
  };
}

const rejects = async (promise, code) => {
  try { await promise; } catch (error) { assert.equal(error.extensions?.code, code, error.message); return error.extensions; }
  return assert.fail(`no lanzó ${code}`);
};
const opsOf = stripe => stripe.calls.map(c => c.op);

describe('al comprar con tarjeta', () => {
  test('cuenta de destino: lista y del propietario actual; si no, CARD_PAYMENTS_UNAVAILABLE con su motivo', async () => {
    assert.equal(await setup().payments.cardDestination({ _id: STORE }), 'acct_9');
    for (const accounts of [{ stripeAccountId: null }, { stripeAccountId: 'acct_9', transfersStatus: 'PENDING' }, { stripeAccountId: 'acct_9', transfersStatus: 'ACTIVE', closed: true }]) {
      assert.deepEqual(await rejects(setup({ accounts }).payments.cardDestination({ _id: STORE }), 'CARD_PAYMENTS_UNAVAILABLE'), { storeId: STORE, reason: 'ACCOUNT_NOT_READY', code: 'CARD_PAYMENTS_UNAVAILABLE' });
    }
    assert.equal((await rejects(setup({ owners: ['64b0000000000000000000a2'] }).payments.cardDestination({ _id: STORE }), 'CARD_PAYMENTS_UNAVAILABLE')).reason, 'OWNER_CHANGED');
    assert.equal((await rejects(setup({ config: { configured: false } }).payments.cardDestination({ _id: STORE }), 'SERVICE_UNAVAILABLE')).service, 'PAYMENTS');
  });

  test('Checkout Session: parámetros, llave de idempotencia por orden y la liga guardada; un reintento no crea otra', async () => {
    const t = setup();
    const order = await t.newOrder();
    const saved = await t.payments.startHostedCheckout(order, 'Frutería La Huerta');
    const [create] = t.stripe.calls;
    assert.equal(create.op, 'sessions.create');
    assert.equal(create.options.idempotencyKey, `order-${ORDER}-checkout-session`);
    assert.equal(create.params.payment_intent_data.capture_method, 'manual');
    assert.deepEqual(create.params.payment_intent_data.transfer_data, { destination: 'acct_9' });
    assert.equal(create.params.expires_at, Math.floor((START.getTime() + 31 * 60_000) / 1000));
    assert.equal(create.params.metadata.orderId, ORDER);
    assert.equal(saved.payment.checkoutSessionId, 'cs_1');
    assert.equal(saved.payment.checkoutUrl, 'https://checkout.stripe.com/c/pay/cs_1');
    await t.payments.startHostedCheckout(saved, 'Frutería La Huerta');
    assert.equal(t.stripe.calls.length, 1);
  });

  test('Stripe no responde al crear la sesión: SERVICE_UNAVAILABLE (PAYMENTS), sin el mensaje de Stripe', async () => {
    const stripe = fakeStripe();
    stripe.checkout.sessions.create = async () => { throw stripeError(500, 'StripeAPIError'); };
    const t = setup({ stripe });
    assert.equal((await rejects(t.payments.startHostedCheckout(await t.newOrder(), 'X'), 'SERVICE_UNAVAILABLE')).service, 'PAYMENTS');
  });
});

describe('webhooks: autorización', () => {
  test('checkout.session.completed con la tarjeta retenida: AUTHORIZED, guarda el PaymentIntent y vacía el carrito una vez', async () => {
    const t = setup();
    const order = await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    const pi = t.stripe.customerPays(order.payment.checkoutSessionId);
    const completed = t.event('checkout.session.completed', { id: 'cs_1', metadata: { orderId: ORDER }, client_reference_id: ORDER });
    assert.equal(await t.payments.handleEvent(completed), true);
    let saved = await t.order();
    assert.equal(saved.paymentStatus, 'AUTHORIZED');
    assert.equal(saved.payment.paymentIntentId, pi.id);
    assert.ok(saved.payment.authorizedAt);
    assert.ok(saved.payment.cartClearedAt);
    assert.deepEqual(t.cartCleared, [CUSTOMER]);
    assert.deepEqual(t.events.map(e => [e.type, e.metadata.from, e.metadata.to]), [['ORDER_PAYMENT_STATUS_CHANGED', 'REQUIRES_PAYMENT', 'AUTHORIZED']]);

    // Duplicado y el evento del PaymentIntent después (desorden): nada cambia ni se repite.
    await t.payments.handleEvent(completed);
    await t.payments.handleEvent(t.event('payment_intent.amount_capturable_updated', { id: pi.id, metadata: { orderId: ORDER } }));
    saved = await t.order();
    assert.equal(saved.paymentStatus, 'AUTHORIZED');
    assert.deepEqual(t.cartCleared, [CUSTOMER]);
    assert.equal(t.events.length, 1);
    assert.ok(!opsOf(t.stripe).includes('intents.cancel'));
  });

  test('el evento del PaymentIntent antes que el de la sesión (y simultáneos): una sola autorización', async () => {
    const t = setup();
    const order = await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    const pi = t.stripe.customerPays(order.payment.checkoutSessionId);
    await Promise.all([
      t.payments.handleEvent(t.event('payment_intent.amount_capturable_updated', { id: pi.id, metadata: { orderId: ORDER } })),
      t.payments.handleEvent(t.event('checkout.session.completed', { id: 'cs_1', metadata: { orderId: ORDER } })),
    ]);
    assert.equal((await t.order()).paymentStatus, 'AUTHORIZED');
    assert.equal(t.events.length, 1);
    assert.deepEqual(t.cartCleared, [CUSTOMER]);
  });

  test('createOrder (sin carrito): autoriza sin tocar el carrito', async () => {
    const t = setup();
    const order = await t.payments.startHostedCheckout(await t.newOrder({ fromCart: false }), 'X');
    t.stripe.customerPays(order.payment.checkoutSessionId);
    await t.payments.handleEvent(t.event('checkout.session.completed', { id: 'cs_1', metadata: { orderId: ORDER } }));
    assert.equal((await t.order()).paymentStatus, 'AUTHORIZED');
    assert.deepEqual(t.cartCleared, []);
  });

  test('orden desconocida, de efectivo o sin Stripe configurado: se ignora (false)', async () => {
    const t = setup();
    assert.equal(await t.payments.handleEvent(t.event('checkout.session.completed', { id: 'cs_x', metadata: { orderId: '64b0000000000000000000ff' } })), false);
    assert.equal(await t.payments.handleEvent(t.event('payment_intent.canceled', { id: 'pi_x', metadata: {} })), false);
    assert.equal(await t.payments.handleEvent(t.event('charge.refunded', { id: 'ch_x', payment_intent: null })), false);
    await t.Order.create({ _id: '64b0000000000000000000f2', userId: CUSTOMER, paymentMethod: 'CASH', paymentStatus: 'NOT_REQUIRED' });
    assert.equal(await t.payments.handleEvent(t.event('checkout.session.completed', { id: 'cs_x', metadata: { orderId: '64b0000000000000000000f2' } })), false);
    assert.equal(await setup({ stripe: null, config: { configured: false } }).payments.handleEvent(t.event('checkout.session.completed', { metadata: { orderId: ORDER } })), false);
    assert.equal(t.stripe.calls.length, 0);
  });
});

describe('webhooks: pago abandonado', () => {
  test('checkout.session.expired: ABANDONED, la orden se cancela (repone stock y turno) y el carrito no se toca', async () => {
    const t = setup();
    const order = await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    t.stripe.sessions.get(order.payment.checkoutSessionId).status = 'expired';
    await t.payments.handleEvent(t.event('checkout.session.expired', { id: 'cs_1', metadata: { orderId: ORDER } }));
    const saved = await t.order();
    assert.equal(saved.paymentStatus, 'ABANDONED');
    assert.equal(saved.status, 'CANCELLED');
    assert.deepEqual(t.cancelled, [ORDER]);
    assert.deepEqual(t.cartCleared, []);
    // Repetido: no vuelve a cancelar.
    await t.payments.handleEvent(t.event('checkout.session.expired', { id: 'cs_1', metadata: { orderId: ORDER } }));
    assert.deepEqual(t.cancelled, [ORDER]);
  });

  test('pagó tarde (después de abandonarse): se libera esa retención y la orden sigue cancelada', async () => {
    const t = setup();
    const order = await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    t.stripe.sessions.get('cs_1').status = 'expired';
    await t.payments.handleEvent(t.event('checkout.session.expired', { id: 'cs_1', metadata: { orderId: ORDER } }));
    const pi = t.stripe.customerPays(order.payment.checkoutSessionId);
    await t.Order.updateOne({ _id: ORDER }, { $set: { 'payment.paymentIntentId': pi.id } });
    await t.payments.handleEvent(t.event('payment_intent.amount_capturable_updated', { id: pi.id, metadata: { orderId: ORDER } }));
    const cancel = t.stripe.calls.find(c => c.op === 'intents.cancel');
    assert.equal(cancel.id, pi.id);
    assert.equal(cancel.options.idempotencyKey, `order-${ORDER}-cancel-${pi.id}`);
    assert.equal(t.stripe.intents.get(pi.id).status, 'canceled');
    const saved = await t.order();
    assert.deepEqual([saved.status, saved.paymentStatus], ['CANCELLED', 'ABANDONED']);
  });

  test('payment_intent.payment_failed: la tarjeta se rechazó pero aún puede reintentar; nada cambia', async () => {
    const t = setup();
    const order = await t.newOrder({ flow: 'PAYMENT_SHEET' });
    await t.Order.updateOne({ _id: ORDER }, { $set: { 'payment.paymentIntentId': 'pi_7' } });
    t.stripe.intents.set('pi_7', { id: 'pi_7', status: 'requires_payment_method', metadata: { orderId: ORDER }, latest_charge: null });
    await t.payments.handleEvent(t.event('payment_intent.payment_failed', { id: 'pi_7', metadata: { orderId: ORDER } }));
    assert.equal((await t.order()).paymentStatus, order.paymentStatus);
    assert.deepEqual(t.cancelled, []);
  });
});

async function authorized(t, { flow = 'HOSTED_CHECKOUT' } = {}) {
  const order = await t.payments.startHostedCheckout(await t.newOrder({ flow }), 'X');
  const pi = t.stripe.customerPays(order.payment.checkoutSessionId);
  await t.payments.handleEvent(t.event('checkout.session.completed', { id: 'cs_1', metadata: { orderId: ORDER } }));
  t.stripe.calls.length = 0;
  t.events.length = 0;
  return { order: await t.order(), pi };
}

describe('confirmar: cobrar la retención', () => {
  test('autorizada: captura con su llave y CAPTURED; repetir no vuelve a cobrar', async () => {
    const t = setup();
    const { order, pi } = await authorized(t);
    const captured = await t.payments.withOrderLock(ORDER, () => t.payments.captureForConfirmation(order));
    assert.equal(captured.paymentStatus, 'CAPTURED');
    assert.ok(captured.payment.capturedAt);
    assert.deepEqual(t.stripe.calls.map(c => [c.op, c.options?.idempotencyKey]), [['intents.capture', `order-${ORDER}-capture`]]);
    assert.equal(t.stripe.intents.get(pi.id).status, 'succeeded');
    await t.payments.captureForConfirmation(captured);
    assert.equal(t.stripe.calls.length, 1);
  });

  test('sin autorizar: PAYMENT_NOT_AUTHORIZED sin llamar a Stripe', async () => {
    const t = setup();
    const order = await t.newOrder();
    assert.deepEqual(await rejects(t.payments.captureForConfirmation(order), 'PAYMENT_NOT_AUTHORIZED'), { orderId: ORDER, paymentStatus: 'REQUIRES_PAYMENT', code: 'PAYMENT_NOT_AUTHORIZED' });
    assert.equal(t.stripe.calls.length, 0);
  });

  test('la retención venció: PAYMENT_CAPTURE_FAILED AUTHORIZATION_EXPIRED y la orden se cancela', async () => {
    const t = setup();
    const { order, pi } = await authorized(t);
    t.stripe.intents.get(pi.id).status = 'canceled';
    assert.equal((await rejects(t.payments.captureForConfirmation(order), 'PAYMENT_CAPTURE_FAILED')).reason, 'AUTHORIZATION_EXPIRED');
    const saved = await t.order();
    assert.deepEqual([saved.status, saved.paymentStatus], ['CANCELLED', 'CANCELED']);
    assert.deepEqual(t.cancelled, [ORDER]);
  });

  test('otro rechazo: DECLINED, sigue AUTHORIZED; red o 5xx: SERVICE_UNAVAILABLE, sigue AUTHORIZED', async () => {
    const t = setup();
    const { order } = await authorized(t);
    t.stripe.state.captureError = stripeError(402, 'StripeCardError');
    assert.equal((await rejects(t.payments.captureForConfirmation(order), 'PAYMENT_CAPTURE_FAILED')).reason, 'DECLINED');
    t.stripe.state.captureError = stripeError(503, 'StripeAPIError');
    assert.equal((await rejects(t.payments.captureForConfirmation(order), 'SERVICE_UNAVAILABLE')).service, 'PAYMENTS');
    assert.equal((await t.order()).paymentStatus, 'AUTHORIZED');
    assert.deepEqual(t.cancelled, []);
  });

  test('ya se había cobrado (corte tras capturar): el rechazo se relee como cobrado', async () => {
    const t = setup();
    const { order, pi } = await authorized(t);
    t.stripe.intents.get(pi.id).status = 'succeeded';
    assert.equal((await t.payments.captureForConfirmation(order)).paymentStatus, 'CAPTURED');
  });
});

describe('cancelar: mover el dinero antes que el estado', () => {
  test('sin pagar: vence la sesión abierta y queda ABANDONED (sin cancelar la orden aquí)', async () => {
    const t = setup();
    const order = await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    const saved = await t.payments.releaseForCancellation(order);
    assert.equal(saved.paymentStatus, 'ABANDONED');
    assert.ok(opsOf(t.stripe).includes('sessions.expire'));
    assert.equal(t.stripe.sessions.get('cs_1').status, 'expired');
    assert.deepEqual(t.cancelled, []); // la escritura de CANCELLED es del llamador
  });

  test('sin pagar pero pagó en ese instante: se libera la retención', async () => {
    const t = setup();
    const order = await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    const pi = t.stripe.customerPays(order.payment.checkoutSessionId);
    await t.payments.releaseForCancellation(order);
    assert.equal(t.stripe.intents.get(pi.id).status, 'canceled');
  });

  test('autorizada: cancela el PaymentIntent (libera la retención) → CANCELED', async () => {
    const t = setup();
    const { order, pi } = await authorized(t);
    const saved = await t.payments.releaseForCancellation(order);
    assert.equal(saved.paymentStatus, 'CANCELED');
    assert.deepEqual(t.stripe.calls.map(c => [c.op, c.id]), [['intents.cancel', pi.id]]);
  });

  test('cobrada: reembolso total con reverse_transfer y la comisión devuelta → REFUNDED', async () => {
    const t = setup();
    const { order, pi } = await authorized(t);
    const captured = await t.payments.captureForConfirmation(order);
    const saved = await t.payments.releaseForCancellation(captured);
    assert.equal(saved.paymentStatus, 'REFUNDED');
    const refund = t.stripe.calls.find(c => c.op === 'refunds.create');
    assert.deepEqual(refund.params, {
      payment_intent: pi.id, reverse_transfer: true, refund_application_fee: true,
      metadata: { orderId: ORDER, orderNumber: 'PK-20261209-ABC123', storeId: STORE },
    });
    assert.equal(refund.options.idempotencyKey, `order-${ORDER}-refund`);
  });

  test('Stripe rechaza el reembolso: PAYMENT_REFUND_FAILED y sigue CAPTURED', async () => {
    const t = setup();
    const { order } = await authorized(t);
    const captured = await t.payments.captureForConfirmation(order);
    t.stripe.state.refundError = stripeError(400);
    await rejects(t.payments.releaseForCancellation(captured), 'PAYMENT_REFUND_FAILED');
    assert.equal((await t.order()).paymentStatus, 'CAPTURED');
  });

  test('efectivo, ya reembolsada o en disputa: no mueve dinero', async () => {
    const t = setup();
    for (const paymentStatus of ['NOT_REQUIRED', 'REFUNDED', 'DISPUTED', 'CANCELED']) {
      const order = { _id: ORDER, paymentStatus };
      assert.equal(await t.payments.releaseForCancellation(order), order);
    }
    assert.equal(t.stripe.calls.length, 0);
  });
});

describe('webhooks: después de autorizar', () => {
  test('payment_intent.canceled (la retención venció sin confirmar): CANCELED y la orden se cancela', async () => {
    const t = setup();
    const { pi } = await authorized(t);
    t.stripe.intents.get(pi.id).status = 'canceled';
    await t.payments.handleEvent(t.event('payment_intent.canceled', { id: pi.id, metadata: { orderId: ORDER } }));
    const saved = await t.order();
    assert.deepEqual([saved.status, saved.paymentStatus], ['CANCELLED', 'CANCELED']);
  });

  test('charge.refunded hecho en el Dashboard: REFUNDED', async () => {
    const t = setup();
    const { order, pi } = await authorized(t);
    await t.payments.captureForConfirmation(order);
    t.stripe.chargeData.set('ch_1', { id: 'ch_1', refunded: true, disputed: false, transfer: 'tr_1', payment_intent: pi.id });
    t.stripe.intents.get(pi.id).latest_charge = 'ch_1';
    await t.payments.handleEvent(t.event('charge.refunded', { id: 'ch_1', payment_intent: pi.id }));
    const saved = await t.order();
    assert.equal(saved.paymentStatus, 'REFUNDED');
    assert.equal(saved.payment.chargeId, 'ch_1');
  });

  test('charge.dispute.created: revierte de la transferencia lo disputado (lo que quede), DISPUTED; repetido no revierte dos veces', async () => {
    const t = setup();
    const { order, pi } = await authorized(t);
    await t.payments.captureForConfirmation(order);
    t.stripe.chargeData.set('ch_1', { id: 'ch_1', refunded: false, disputed: true, transfer: 'tr_1', payment_intent: pi.id });
    t.stripe.intents.get(pi.id).latest_charge = 'ch_1';
    t.stripe.transferData.set('tr_1', { id: 'tr_1', amount: 34990, amount_reversed: 990 });
    const dispute = t.event('charge.dispute.created', { id: 'dp_1', charge: 'ch_1', payment_intent: pi.id, amount: 34990 });
    await t.payments.handleEvent(dispute);
    await t.payments.handleEvent(dispute);
    const reversals = t.stripe.calls.filter(c => c.op === 'transfers.createReversal');
    assert.equal(reversals.length, 1);
    assert.equal(reversals[0].id, 'tr_1');
    assert.equal(reversals[0].params.amount, 34000);
    assert.equal(reversals[0].options.idempotencyKey, `order-${ORDER}-dispute-dp_1-reversal`);
    const saved = await t.order();
    assert.equal(saved.paymentStatus, 'DISPUTED');
    assert.equal(saved.payment.disputes.length, 1);
    assert.deepEqual(
      [saved.payment.disputes[0].disputeId, saved.payment.disputes[0].transferId, saved.payment.disputes[0].reversalAmountCents],
      ['dp_1', 'tr_1', 34000],
    );
    assert.match(saved.payment.disputes[0].transferReversalId, /^trr_/);
  });

  test('la reversa falla una vez (Stripe caído): 500 para reintentar, y el reintento usa el mismo monto y la misma llave', async () => {
    const t = setup();
    const { order, pi } = await authorized(t);
    await t.payments.captureForConfirmation(order);
    t.stripe.chargeData.set('ch_1', { id: 'ch_1', transfer: 'tr_1', payment_intent: pi.id, disputed: true });
    t.stripe.transferData.set('tr_1', { id: 'tr_1', amount: 34990, amount_reversed: 0 });
    const original = t.stripe.transfers.createReversal;
    t.stripe.transfers.createReversal = async () => { throw stripeError(500, 'StripeAPIError'); };
    const dispute = t.event('charge.dispute.created', { id: 'dp_1', charge: 'ch_1', payment_intent: pi.id, amount: 20000 });
    await rejects(t.payments.handleEvent(dispute), 'SERVICE_UNAVAILABLE');
    t.stripe.transfers.createReversal = original;
    await t.payments.handleEvent(dispute);
    const reversal = t.stripe.calls.find(c => c.op === 'transfers.createReversal');
    assert.equal(reversal.params.amount, 20000);
    assert.equal((await t.order()).paymentStatus, 'DISPUTED');
  });
});

describe('PaymentSheet (Android)', () => {
  const me = { currentUser: { id: CUSTOMER, role: 'CUSTOMER' } };

  test('crea el PaymentIntent una vez (retención, destino, sin Customer) y devuelve el mismo al repetir', async () => {
    const t = setup();
    await t.newOrder({ flow: 'PAYMENT_SHEET' });
    const first = await t.payments.createPaymentSheet(ORDER, me);
    const second = await t.payments.createPaymentSheet(ORDER, me);
    assert.deepEqual(first, { clientSecret: 'pi_1_secret_x', publishableKey: 'pk_test_1', expiresAt: new Date(START.getTime() + 31 * 60_000) });
    assert.deepEqual(second, first);
    const creates = t.stripe.calls.filter(c => c.op === 'intents.create');
    assert.equal(creates.length, 1);
    assert.equal(creates[0].options.idempotencyKey, `order-${ORDER}-payment-intent`);
    assert.equal(creates[0].params.capture_method, 'manual');
    assert.equal(creates[0].params.amount, 34990);
    assert.ok(!('customer' in creates[0].params));
    assert.equal((await t.order()).payment.paymentIntentId, 'pi_1');
  });

  test('solo su cliente; no para la página web, ni pagada, ni fuera de plazo', async () => {
    const t = setup();
    await t.newOrder({ flow: 'PAYMENT_SHEET' });
    assert.equal((await rejects(t.payments.createPaymentSheet(ORDER, { currentUser: { id: OWNER, role: 'ADMIN' } }), 'FORBIDDEN')).reason, 'NOT_RESOURCE_OWNER');
    await rejects(t.payments.createPaymentSheet(ORDER, {}), 'UNAUTHENTICATED');
    await rejects(t.payments.createPaymentSheet('nope', me), 'NOT_FOUND');
    t.advance(32 * 60_000);
    assert.deepEqual(await rejects(t.payments.createPaymentSheet(ORDER, me), 'ORDER_NOT_AWAITING_PAYMENT'), { orderId: ORDER, paymentStatus: 'REQUIRES_PAYMENT', code: 'ORDER_NOT_AWAITING_PAYMENT' });

    const web = setup();
    await web.newOrder();
    await rejects(web.payments.createPaymentSheet(ORDER, me), 'ORDER_NOT_AWAITING_PAYMENT');
    const paid = setup();
    await paid.newOrder({ flow: 'PAYMENT_SHEET', paymentStatus: 'AUTHORIZED' });
    await rejects(paid.payments.createPaymentSheet(ORDER, me), 'ORDER_NOT_AWAITING_PAYMENT');
    assert.equal(t.stripe.calls.length + web.stripe.calls.length + paid.stripe.calls.length, 0);
  });

  test('sin llave publicable: SERVICE_UNAVAILABLE (PAYMENTS)', async () => {
    const t = setup({ config: { configured: true, livemode: false, publishableKey: null } });
    await t.newOrder({ flow: 'PAYMENT_SHEET' });
    assert.equal((await rejects(t.payments.createPaymentSheet(ORDER, me), 'SERVICE_UNAVAILABLE')).service, 'PAYMENTS');
  });
});

describe('barrido de órdenes sin pagar', () => {
  test('pasado el plazo y la gracia: vence la sesión, ABANDONED y se cancela; antes, no toca nada', async () => {
    const t = setup();
    await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    t.advance(31 * 60_000 + 60_000); // dentro de la gracia
    assert.equal(await t.payments.sweepExpired(), 0);
    assert.equal((await t.order()).paymentStatus, 'REQUIRES_PAYMENT');
    t.advance(2 * 60_000);
    assert.equal(await t.payments.sweepExpired(), 1);
    const saved = await t.order();
    assert.deepEqual([saved.status, saved.paymentStatus], ['CANCELLED', 'ABANDONED']);
    assert.ok(opsOf(t.stripe).includes('sessions.expire'));
    assert.equal(await t.payments.sweepExpired(), 0);
  });

  test('el webhook de autorización se perdió: el barrido la autoriza en lugar de cancelarla', async () => {
    const t = setup();
    const order = await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    t.stripe.customerPays(order.payment.checkoutSessionId);
    t.advance(40 * 60_000);
    await t.payments.sweepExpired();
    const saved = await t.order();
    assert.deepEqual([saved.status, saved.paymentStatus], ['PENDING', 'AUTHORIZED']);
    assert.deepEqual(t.cartCleared, [CUSTOMER]);
  });

  test('PaymentSheet sin pagar: cancela su PaymentIntent; sin Stripe configurado igual abandona la orden', async () => {
    const t = setup();
    await t.newOrder({ flow: 'PAYMENT_SHEET' });
    await t.payments.createPaymentSheet(ORDER, { currentUser: { id: CUSTOMER } });
    t.advance(40 * 60_000);
    await t.payments.sweepExpired();
    assert.equal(t.stripe.intents.get('pi_1').status, 'canceled');
    assert.equal((await t.order()).paymentStatus, 'ABANDONED');

    const off = setup({ stripe: null, config: { configured: false } });
    await off.newOrder();
    off.advance(40 * 60_000);
    await off.payments.sweepExpired();
    assert.deepEqual([(await off.order()).status, (await off.order()).paymentStatus], ['CANCELLED', 'ABANDONED']);
  });

  test('orden del otro modo de Stripe (prueba/producción): se abandona por plazo sin llamar a Stripe', async () => {
    const t = setup();
    await t.newOrder({ payment: { livemode: true, checkoutSessionId: 'cs_live_1' } });
    t.advance(40 * 60_000);
    assert.equal(await t.payments.sweepExpired(), 1);
    assert.deepEqual([(await t.order()).status, (await t.order()).paymentStatus], ['CANCELLED', 'ABANDONED']);
    assert.equal(t.stripe.calls.length, 0);
  });

  test('Stripe caído en el barrido: la orden sigue igual y se reintenta en el siguiente', async () => {
    const t = setup();
    await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    t.stripe.checkout.sessions.retrieve = async () => { throw stripeError(503, 'StripeAPIError'); };
    t.advance(40 * 60_000);
    assert.equal(await t.payments.sweepExpired(), 0);
    assert.equal((await t.order()).paymentStatus, 'REQUIRES_PAYMENT');
  });
});

describe('cancelación cortada a la mitad (estado de pago escrito, la orden no se canceló)', () => {
  test('sesión vencida y cancelOrder falla: el webhook responde error y la orden sigue abierta; el barrido la cancela una vez', async () => {
    const t = setup();
    await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    t.stripe.sessions.get('cs_1').status = 'expired';
    t.faults.cancel = 1;
    await assert.rejects(t.payments.handleEvent(t.event('checkout.session.expired', { id: 'cs_1', metadata: { orderId: ORDER } })));
    let saved = await t.order();
    assert.deepEqual([saved.status, saved.paymentStatus], ['PENDING', 'ABANDONED']); // oculta y con stock apartado
    assert.equal(await t.payments.sweepExpired(), 1);
    saved = await t.order();
    assert.deepEqual([saved.status, saved.paymentStatus], ['CANCELLED', 'ABANDONED']);
    assert.deepEqual(t.cancelled, [ORDER]);
    assert.equal(await t.payments.sweepExpired(), 0);
    assert.deepEqual(t.cancelled, [ORDER]);
  });

  test('el reintento del webhook también la repara', async () => {
    const t = setup();
    await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    t.stripe.sessions.get('cs_1').status = 'expired';
    t.faults.cancel = 1;
    const expired = t.event('checkout.session.expired', { id: 'cs_1', metadata: { orderId: ORDER } });
    await assert.rejects(t.payments.handleEvent(expired));
    await t.payments.handleEvent(expired);
    assert.deepEqual([(await t.order()).status, (await t.order()).paymentStatus], ['CANCELLED', 'ABANDONED']);
  });

  test('la retención venció (AUTHORIZED → CANCELED) y cancelOrder falla: el barrido termina la cancelación', async () => {
    const t = setup();
    const { pi } = await authorized(t);
    t.stripe.intents.get(pi.id).status = 'canceled';
    t.faults.cancel = 1;
    await assert.rejects(t.payments.handleEvent(t.event('payment_intent.canceled', { id: pi.id, metadata: { orderId: ORDER } })));
    assert.deepEqual([(await t.order()).status, (await t.order()).paymentStatus], ['PENDING', 'CANCELED']);
    assert.equal(await t.payments.sweepExpired(), 1);
    assert.deepEqual([(await t.order()).status, (await t.order()).paymentStatus], ['CANCELLED', 'CANCELED']);
  });
});

describe('crear o repetir la compra con tarjeta (checkoutOrder)', () => {
  test('Stripe no crea la sesión: la orden se abandona y se cancela, y responde SERVICE_UNAVAILABLE; repetirla: ORDER_NOT_AWAITING_PAYMENT', async () => {
    const stripe = fakeStripe();
    stripe.checkout.sessions.create = async () => { throw stripeError(500, 'StripeAPIError'); };
    const t = setup({ stripe });
    const order = await t.newOrder();
    assert.equal((await rejects(t.payments.checkoutOrder(order, () => 'X'), 'SERVICE_UNAVAILABLE')).service, 'PAYMENTS');
    const saved = await t.order();
    assert.deepEqual([saved.status, saved.paymentStatus], ['CANCELLED', 'ABANDONED']);
    assert.deepEqual(t.cancelled, [ORDER]);
    assert.deepEqual(await rejects(t.payments.checkoutOrder(saved, () => 'X'), 'ORDER_NOT_AWAITING_PAYMENT'), { orderId: ORDER, paymentStatus: 'ABANDONED', code: 'ORDER_NOT_AWAITING_PAYMENT' });
  });

  test('sin Stripe configurado y además falla la cancelación: el error original, y el barrido la cancela', async () => {
    const t = setup({ stripe: null, config: { configured: false } });
    const order = await t.newOrder();
    t.faults.cancel = 1;
    await rejects(t.payments.checkoutOrder(order, () => 'X'), 'SERVICE_UNAVAILABLE');
    assert.deepEqual([(await t.order()).status, (await t.order()).paymentStatus], ['PENDING', 'ABANDONED']);
    await t.payments.sweepExpired();
    assert.deepEqual([(await t.order()).status, (await t.order()).paymentStatus], ['CANCELLED', 'ABANDONED']);
  });

  test('lock ocupado (otra petición creando la sesión): SERVICE_UNAVAILABLE sin abandonar la orden', async () => {
    const busy = async () => { throw new DomainError('Otra operación.', 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' }); };
    const t = setup({ withLock: busy });
    const order = await t.newOrder();
    await rejects(t.payments.checkoutOrder(order, () => 'X'), 'SERVICE_UNAVAILABLE');
    assert.deepEqual([(await t.order()).status, (await t.order()).paymentStatus], ['PENDING', 'REQUIRES_PAYMENT']);
    assert.deepEqual(t.cancelled, []);
  });

  test('repetida con sesión: la misma orden sin llamar a Stripe; efectivo: tal cual; fuera de plazo o cancelada sin pagar: ORDER_NOT_AWAITING_PAYMENT', async () => {
    const t = setup();
    const order = await t.payments.checkoutOrder(await t.newOrder(), () => 'X');
    assert.equal(order.payment.checkoutSessionId, 'cs_1');
    const calls = t.stripe.calls.length;
    assert.equal((await t.payments.checkoutOrder(await t.order(), () => 'X')).payment.checkoutSessionId, 'cs_1');
    assert.equal(t.stripe.calls.length, calls);
    const cash = { _id: 'c1', paymentMethod: 'CASH', status: 'CANCELLED' };
    assert.equal(await t.payments.checkoutOrder(cash, () => 'X'), cash);
    t.advance(32 * 60_000);
    await rejects(t.payments.checkoutOrder(await t.order(), () => 'X'), 'ORDER_NOT_AWAITING_PAYMENT');
    await rejects(t.payments.checkoutOrder({ ...(await t.order()), status: 'CANCELLED' }, () => 'X'), 'ORDER_NOT_AWAITING_PAYMENT');
  });

  test('retomar la sesión tarde (corte tras crear la orden): el plazo se amplía desde ahora, con la llave del intento siguiente', async () => {
    const t = setup();
    await t.newOrder();
    t.advance(60_000); // quedan 30 min: Stripe no aceptaría ese expires_at
    const order = await t.payments.checkoutOrder(await t.order(), () => 'X');
    const create = t.stripe.calls.find(c => c.op === 'sessions.create');
    const newDeadline = START.getTime() + 60_000 + 31 * 60_000;
    assert.equal(create.params.expires_at, Math.floor(newDeadline / 1000));
    assert.equal(create.options.idempotencyKey, `order-${ORDER}-checkout-session-1`);
    assert.equal(new Date(order.payment.expiresAt).getTime(), newDeadline);
    assert.equal(order.payment.sessionAttempt, 1);
  });
});

describe('cambio de estado de una orden con tarjeta: el dinero y luego el estado, bajo el lock', () => {
  const steps = t => ({
    log: [],
    check(current) { this.log.push(`check:${current.status}`); },
    async apply(current) {
      this.log.push(`apply:${current.paymentStatus}`);
      return t.Order.findOneAndUpdate({ _id: current._id }, { $set: { status: this.to } });
    },
  });

  test('confirmar: valida, cobra y después escribe CONFIRMED (ya CAPTURED)', async () => {
    const t = setup();
    await authorized(t);
    const s = { ...steps(t), to: 'CONFIRMED' };
    const record = t.stripe.state;
    record.onCapture = () => s.log.push('stripe:capture');
    const saved = await t.payments.changeStatus(ORDER, 'CONFIRMED', {}, { check: c => s.check(c), apply: c => s.apply(c) });
    assert.deepEqual(s.log, ['check:PENDING', 'stripe:capture', 'apply:CAPTURED']);
    assert.deepEqual([saved.status, saved.paymentStatus], ['CONFIRMED', 'CAPTURED']);
  });

  test('si no se cobra, el estado no se escribe; si la validación falla, Stripe no se llama', async () => {
    const t = setup();
    await authorized(t);
    t.stripe.state.captureError = stripeError(402, 'StripeCardError');
    const s = { ...steps(t), to: 'CONFIRMED' };
    await rejects(t.payments.changeStatus(ORDER, 'CONFIRMED', {}, { check: c => s.check(c), apply: c => s.apply(c) }), 'PAYMENT_CAPTURE_FAILED');
    assert.deepEqual(s.log, ['check:PENDING']);
    assert.equal((await t.order()).status, 'PENDING');
    t.stripe.calls.length = 0;
    const denied = () => { throw new DomainError('No.', 'FORBIDDEN', { reason: 'ORDER_STATUS_CHANGE_DENIED' }); };
    await rejects(t.payments.changeStatus(ORDER, 'CANCELLED', {}, { check: denied, apply: c => s.apply(c) }), 'FORBIDDEN');
    assert.equal(t.stripe.calls.length, 0);
  });

  test('dos cambios a la vez: el segundo espera a que el primero escriba su estado', async () => {
    const t = setup();
    await authorized(t);
    const log = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const first = t.payments.changeStatus(ORDER, 'CONFIRMED', {}, {
      check: () => {},
      apply: async current => { log.push(`first:${current.status}`); await gate; return t.Order.findOneAndUpdate({ _id: ORDER }, { $set: { status: 'CONFIRMED' } }); },
    });
    const second = t.payments.changeStatus(ORDER, 'PREPARING', {}, {
      check: () => {},
      apply: async current => { log.push(`second:${current.status}`); return current; },
    });
    await new Promise(resolve => setImmediate(resolve));
    release();
    await Promise.all([first, second]);
    assert.deepEqual(log, ['first:PENDING', 'second:CONFIRMED']);
  });

  test('orden inexistente: NOT_FOUND', async () => {
    await rejects(setup().payments.changeStatus('nope', 'CONFIRMED', {}, { check: () => {}, apply: c => c }), 'NOT_FOUND');
  });
});

describe('carrito al autorizar: una sola vez y solo los artículos de la orden', () => {
  test('recibe los artículos de la orden; si quitar falla, queda marcado y no se reintenta (nunca dos veces)', async () => {
    const t = setup();
    const order = await t.payments.startHostedCheckout(await t.newOrder(), 'X');
    t.stripe.customerPays(order.payment.checkoutSessionId);
    t.faults.cart = 1;
    const completed = t.event('checkout.session.completed', { id: 'cs_1', metadata: { orderId: ORDER } });
    await t.payments.handleEvent(completed);
    assert.ok((await t.order()).payment.cartClearedAt);
    await t.payments.handleEvent(completed);
    assert.deepEqual(t.cartCleared, []);

    const ok2 = setup();
    const order2 = await ok2.payments.startHostedCheckout(await ok2.newOrder(), 'X');
    ok2.stripe.customerPays(order2.payment.checkoutSessionId);
    await ok2.payments.handleEvent(completed);
    assert.deepEqual(ok2.cartItems, [[{ productId: 'prod1', quantity: 2 }, { packageId: 'pack1', quantity: 1 }]]);
  });
});

describe('llaves de reintento tras un rechazo definitivo', () => {
  test('cobro rechazado: el siguiente intento usa otra llave; red caída no cuenta intento', async () => {
    const t = setup();
    const { order } = await authorized(t);
    t.stripe.state.captureError = stripeError(402, 'StripeCardError');
    await rejects(t.payments.captureForConfirmation(order), 'PAYMENT_CAPTURE_FAILED');
    t.stripe.state.captureError = stripeError(503, 'StripeAPIError');
    await rejects(t.payments.captureForConfirmation(await t.order()), 'SERVICE_UNAVAILABLE');
    t.stripe.state.captureError = null;
    await t.payments.captureForConfirmation(await t.order());
    assert.deepEqual(t.stripe.calls.filter(c => c.op === 'intents.capture').map(c => c.options.idempotencyKey), [
      `order-${ORDER}-capture`, `order-${ORDER}-capture-1`, `order-${ORDER}-capture-1`,
    ]);
    assert.equal((await t.order()).paymentStatus, 'CAPTURED');
  });

  test('reembolso rechazado (p. ej. saldo insuficiente): PAYMENT_REFUND_FAILED y el reintento usa otra llave', async () => {
    const t = setup();
    const { order } = await authorized(t);
    await t.payments.captureForConfirmation(order);
    t.stripe.state.refundError = stripeError(400);
    await rejects(t.payments.releaseForCancellation(await t.order()), 'PAYMENT_REFUND_FAILED');
    t.stripe.state.refundError = null;
    assert.equal((await t.payments.releaseForCancellation(await t.order())).paymentStatus, 'REFUNDED');
    assert.deepEqual(t.stripe.calls.filter(c => c.op === 'refunds.create').map(c => c.options.idempotencyKey), [
      `order-${ORDER}-refund`, `order-${ORDER}-refund-1`,
    ]);
  });
});

describe('varias disputas en la misma orden', () => {
  test('una entrada por disputa; la segunda revierte solo lo que queda de la transferencia', async () => {
    const t = setup();
    const { order, pi } = await authorized(t);
    await t.payments.captureForConfirmation(order);
    t.stripe.chargeData.set('ch_1', { id: 'ch_1', disputed: true, transfer: 'tr_1', payment_intent: pi.id });
    t.stripe.transferData.set('tr_1', { id: 'tr_1', amount: 34990, amount_reversed: 0 });
    await t.payments.handleEvent(t.event('charge.dispute.created', { id: 'dp_1', charge: 'ch_1', payment_intent: pi.id, amount: 30000 }));
    await t.payments.handleEvent(t.event('charge.dispute.created', { id: 'dp_2', charge: 'ch_1', payment_intent: pi.id, amount: 30000 }));
    await t.payments.handleEvent(t.event('charge.dispute.created', { id: 'dp_1', charge: 'ch_1', payment_intent: pi.id, amount: 30000 }));
    const saved = await t.order();
    assert.deepEqual(saved.payment.disputes.map(d => [d.disputeId, d.reversalAmountCents]), [['dp_1', 30000], ['dp_2', 4990]]);
    assert.ok(saved.payment.disputes.every(d => /^trr_/.test(d.transferReversalId)));
    assert.equal(t.stripe.calls.filter(c => c.op === 'transfers.createReversal').length, 2);
    assert.equal(saved.paymentStatus, 'DISPUTED');
  });
});
