// Pago de órdenes con tarjeta, dominio puro (src/domain/order-payment.js, PIC-166): pesos a
// centavos, la máquina de estados que concilia la orden con Stripe, el plan de cancelación, los
// parámetros que se envían a Stripe y la regla "una orden sin pagar solo la ve su cliente".
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError } from '../../src/domain/errors.js';
import { PERMISSIONS, canViewOrder, orderStatusDenial } from '../../src/domain/access.js';
import {
  PAYMENT_STATUSES, PAYMENT_EVENT_TYPES, CARD_PAYMENT_WINDOW_MS, MIN_CARD_AMOUNT_CENTS,
  toCentavos, reconcilePayment, cancellationPlan, assertCapturable, assertCardAmount, isHiddenFromStore, cartLinesAfterOrder,
  checkoutSessionParams, paymentIntentParams, refundParams, idempotencyKey, stripeId,
} from '../../src/domain/order-payment.js';

const codeOf = fn => {
  try { fn(); } catch (error) { assert.ok(error instanceof DomainError); return error.extensions; }
  return assert.fail('no lanzó');
};

describe('toCentavos: el único punto de conversión', () => {
  test('pesos con dos decimales a centavos enteros, sin arrastre de flotantes', () => {
    assert.equal(toCentavos(0), 0);
    assert.equal(toCentavos(10), 1000);
    assert.equal(toCentavos(19.99), 1999);
    assert.equal(toCentavos(0.1 + 0.2), 30);
    assert.equal(toCentavos(1234.565), 123457); // redondea a 2 decimales primero
    assert.equal(toCentavos('250.5'), 25050);
    for (const total of [1.005, 99.99, 4567.89, 0.01]) assert.ok(Number.isInteger(toCentavos(total)), String(total));
  });

  test('negativo o no numérico: INVALID_PRICE', () => {
    for (const bad of [-1, Number.NaN, 'abc', Infinity]) assert.equal(codeOf(() => toCentavos(bad)).code, 'INVALID_PRICE');
  });

  test('mínimo de Stripe en MXN (10 pesos): BELOW_MINIMUM con minimumAmount', () => {
    assert.equal(MIN_CARD_AMOUNT_CENTS, 1000);
    assert.deepEqual(codeOf(() => assertCardAmount('s1', 9.99)), { storeId: 's1', reason: 'BELOW_MINIMUM', minimumAmount: 10, code: 'CARD_PAYMENTS_UNAVAILABLE' });
    assert.equal(assertCardAmount('s1', 10), undefined);
  });
});

describe('reconcilePayment: la orden según Stripe', () => {
  const pending = (paymentStatus, status = 'PENDING') => ({ status, paymentStatus });
  const none = { paymentStatus: null, cancelOrder: false, cancelIntent: false, expireSession: false };

  test('sin pagar: autorizada en Stripe → AUTHORIZED (sin cancelar nada)', () => {
    assert.deepEqual(reconcilePayment({ order: pending('REQUIRES_PAYMENT'), intentStatus: 'requires_capture', sessionStatus: 'complete' }), { ...none, paymentStatus: 'AUTHORIZED' });
    // Aunque ya pasó el plazo: lo que dice Stripe gana.
    assert.equal(reconcilePayment({ order: pending('REQUIRES_PAYMENT'), intentStatus: 'requires_capture', windowClosed: true }).paymentStatus, 'AUTHORIZED');
  });

  test('sin pagar: sigue en plazo o en proceso → nada', () => {
    for (const intentStatus of [null, 'requires_payment_method', 'requires_action', 'processing']) {
      assert.deepEqual(reconcilePayment({ order: pending('REQUIRES_PAYMENT'), intentStatus, sessionStatus: 'open' }), none, String(intentStatus));
    }
    assert.deepEqual(reconcilePayment({ order: pending('REQUIRES_PAYMENT'), intentStatus: 'processing', windowClosed: true }), none);
  });

  test('sin pagar: sesión vencida, PaymentIntent cancelado o plazo vencido → ABANDONED y se cancela la orden', () => {
    assert.deepEqual(reconcilePayment({ order: pending('REQUIRES_PAYMENT'), sessionStatus: 'expired' }), { paymentStatus: 'ABANDONED', cancelOrder: true, cancelIntent: false, expireSession: false });
    assert.deepEqual(reconcilePayment({ order: pending('REQUIRES_PAYMENT'), intentStatus: 'canceled' }), { paymentStatus: 'ABANDONED', cancelOrder: true, cancelIntent: false, expireSession: false });
    assert.deepEqual(
      reconcilePayment({ order: pending('REQUIRES_PAYMENT'), intentStatus: 'requires_payment_method', sessionStatus: 'open', windowClosed: true }),
      { paymentStatus: 'ABANDONED', cancelOrder: true, cancelIntent: true, expireSession: true },
    );
  });

  test('pagó después de abandonarse o cancelarse: se libera esa retención, el estado no cambia', () => {
    for (const paymentStatus of ['ABANDONED', 'CANCELED']) {
      assert.deepEqual(reconcilePayment({ order: pending(paymentStatus, 'CANCELLED'), intentStatus: 'requires_capture' }), { ...none, cancelIntent: true });
      assert.deepEqual(reconcilePayment({ order: pending(paymentStatus, 'CANCELLED'), intentStatus: 'canceled' }), none);
    }
    // Orden ya cancelada pero aún REQUIRES_PAYMENT (corte a la mitad): se completa el abandono.
    assert.deepEqual(
      reconcilePayment({ order: pending('REQUIRES_PAYMENT', 'CANCELLED'), intentStatus: 'requires_capture', sessionStatus: 'complete' }),
      { paymentStatus: 'ABANDONED', cancelOrder: false, cancelIntent: true, expireSession: false },
    );
  });

  test('pago abandonado o liberado con la orden aún abierta (cancelación cortada): se cancela ahora', () => {
    for (const paymentStatus of ['ABANDONED', 'CANCELED']) {
      for (const status of ['PENDING', 'CONFIRMED']) {
        assert.deepEqual(reconcilePayment({ order: pending(paymentStatus, status), intentStatus: 'canceled' }), { ...none, cancelOrder: true }, `${paymentStatus}/${status}`);
        assert.deepEqual(reconcilePayment({ order: pending(paymentStatus, status), intentStatus: null }), { ...none, cancelOrder: true });
      }
      // Y si quedó un PaymentIntent que aún se puede pagar o cobrar, también se cancela.
      assert.deepEqual(reconcilePayment({ order: pending(paymentStatus), intentStatus: 'requires_payment_method' }), { ...none, cancelOrder: true, cancelIntent: true });
    }
  });

  test('autorizada: la retención venció o se canceló en Stripe → CANCELED y se cancela la orden', () => {
    assert.deepEqual(reconcilePayment({ order: pending('AUTHORIZED'), intentStatus: 'canceled' }), { ...none, paymentStatus: 'CANCELED', cancelOrder: true });
    assert.deepEqual(reconcilePayment({ order: pending('AUTHORIZED'), intentStatus: 'requires_capture', windowClosed: true }), none);
    assert.deepEqual(reconcilePayment({ order: pending('AUTHORIZED'), intentStatus: 'succeeded' }), { ...none, paymentStatus: 'CAPTURED' });
  });

  test('cobrada: reembolso o disputa hechos en Stripe se reflejan; nunca retrocede', () => {
    assert.equal(reconcilePayment({ order: pending('CAPTURED', 'PREPARING'), intentStatus: 'succeeded', charge: { refunded: true, disputed: false } }).paymentStatus, 'REFUNDED');
    assert.equal(reconcilePayment({ order: pending('CAPTURED', 'PREPARING'), intentStatus: 'succeeded', charge: { refunded: false, disputed: true } }).paymentStatus, 'DISPUTED');
    assert.deepEqual(reconcilePayment({ order: pending('CAPTURED', 'PREPARING'), intentStatus: 'succeeded', charge: { refunded: false, disputed: false } }), none);
    for (const paymentStatus of ['REFUNDED', 'DISPUTED', 'NOT_REQUIRED']) {
      for (const intentStatus of ['requires_capture', 'canceled', 'succeeded']) {
        assert.deepEqual(reconcilePayment({ order: pending(paymentStatus, 'CANCELLED'), intentStatus }), none, `${paymentStatus}/${intentStatus}`);
      }
    }
  });

  test('cada salida es un estado del catálogo', () => {
    const statuses = ['requires_payment_method', 'requires_action', 'requires_capture', 'processing', 'canceled', 'succeeded', null];
    for (const paymentStatus of PAYMENT_STATUSES) {
      for (const intentStatus of statuses) {
        for (const status of ['PENDING', 'CONFIRMED', 'CANCELLED']) {
          const out = reconcilePayment({ order: { status, paymentStatus }, intentStatus, sessionStatus: 'expired', windowClosed: true, charge: { refunded: true, disputed: true } });
          assert.ok(out.paymentStatus === null || PAYMENT_STATUSES.includes(out.paymentStatus));
        }
      }
    }
  });
});

describe('cancelación y confirmación', () => {
  test('plan de cancelación según el estado de pago', () => {
    assert.deepEqual(cancellationPlan('REQUIRES_PAYMENT'), { action: 'RELEASE_UNPAID', paymentStatus: 'ABANDONED' });
    assert.deepEqual(cancellationPlan('AUTHORIZED'), { action: 'CANCEL_AUTHORIZATION', paymentStatus: 'CANCELED' });
    assert.deepEqual(cancellationPlan('CAPTURED'), { action: 'REFUND', paymentStatus: 'REFUNDED' });
    for (const s of ['NOT_REQUIRED', 'CANCELED', 'ABANDONED', 'REFUNDED', 'DISPUTED', undefined]) assert.deepEqual(cancellationPlan(s), { action: null, paymentStatus: null });
  });

  test('confirmar exige la retención (o el cobro de un intento anterior)', () => {
    assert.equal(assertCapturable({ _id: 'o1', paymentStatus: 'AUTHORIZED' }), true);
    assert.equal(assertCapturable({ _id: 'o1', paymentStatus: 'CAPTURED' }), true);
    for (const paymentStatus of ['REQUIRES_PAYMENT', 'ABANDONED', 'CANCELED']) {
      assert.deepEqual(codeOf(() => assertCapturable({ _id: 'o1', paymentStatus })), { orderId: 'o1', paymentStatus, code: 'PAYMENT_NOT_AUTHORIZED' });
    }
  });
});

describe('parámetros para Stripe', () => {
  const expiresAt = new Date('2026-12-09T12:31:00.000Z');
  const order = { _id: 'o1', number: 'PK-20261209-ABC123', storeId: 's1', total: 349.9, payment: { expiresAt, paymentIntentId: 'pi_1' } };

  const assertNoForbiddenParams = params => {
    const json = JSON.stringify(params);
    assert.ok(!json.includes('payment_method_types'), 'nunca payment_method_types');
    assert.ok(!json.includes('application_fee'), 'nunca application_fee_amount (herramienta de precios)');
    assert.ok(!json.includes('on_behalf_of'), 'sin on_behalf_of: plataforma y sucursales en México');
  };

  test('Checkout Session: pago único, retención manual, destino, metadata, plazo y URL con el id de la orden', () => {
    const params = checkoutSessionParams({ order, storeName: 'Frutería La Huerta', destination: 'acct_9', webUrl: 'https://pickaroo.mx' });
    assert.equal(params.mode, 'payment');
    assert.equal(params.client_reference_id, 'o1');
    assert.deepEqual(params.line_items, [{ quantity: 1, price_data: { currency: 'mxn', unit_amount: 34990, product_data: { name: 'Frutería La Huerta', description: 'PK-20261209-ABC123' } } }]);
    assert.deepEqual(params.payment_intent_data, { capture_method: 'manual', transfer_data: { destination: 'acct_9' }, metadata: { orderId: 'o1', orderNumber: 'PK-20261209-ABC123', storeId: 's1' } });
    assert.deepEqual(params.metadata, { orderId: 'o1', orderNumber: 'PK-20261209-ABC123', storeId: 's1' });
    assert.deepEqual(params.payment_method_options, { card: { installments: { enabled: false } } });
    assert.equal(params.expires_at, Math.floor(expiresAt.getTime() / 1000));
    assert.equal(params.success_url, 'https://pickaroo.mx/mis-pedidos/o1?pago=completado&session_id={CHECKOUT_SESSION_ID}');
    assert.equal(params.cancel_url, 'https://pickaroo.mx/mis-pedidos/o1?pago=cancelado');
    assertNoForbiddenParams(params);
  });

  test('el plazo cabe en lo que acepta Stripe (30 min a 24 h)', () => {
    assert.ok(CARD_PAYMENT_WINDOW_MS > 30 * 60_000 && CARD_PAYMENT_WINDOW_MS < 24 * 3_600_000);
  });

  test('PaymentIntent de PaymentSheet: mismo importe, retención manual y destino, sin Customer', () => {
    const params = paymentIntentParams({ order, destination: 'acct_9' });
    assert.deepEqual(params, {
      amount: 34990, currency: 'mxn', capture_method: 'manual', transfer_data: { destination: 'acct_9' },
      payment_method_options: { card: { installments: { enabled: false } } },
      metadata: { orderId: 'o1', orderNumber: 'PK-20261209-ABC123', storeId: 's1' },
    });
    assertNoForbiddenParams(params);
  });

  test('reembolso: revierte la transferencia y devuelve la comisión a la sucursal', () => {
    assert.deepEqual(refundParams(order), {
      payment_intent: 'pi_1', reverse_transfer: true, refund_application_fee: true,
      metadata: { orderId: 'o1', orderNumber: 'PK-20261209-ABC123', storeId: 's1' },
    });
  });

  test('llave de idempotencia por orden, operación e intento; ids expandibles', () => {
    assert.equal(idempotencyKey(order, 'capture'), 'order-o1-capture');
    assert.equal(idempotencyKey(order, 'capture', 0), 'order-o1-capture');
    assert.equal(idempotencyKey(order, 'refund', 2), 'order-o1-refund-2');
    assert.equal(stripeId('pi_1'), 'pi_1');
    assert.equal(stripeId({ id: 'ch_1' }), 'ch_1');
    assert.equal(stripeId(null), null);
  });

  test('los siete eventos del destino de pagos', () => {
    assert.deepEqual([...PAYMENT_EVENT_TYPES].sort(), [
      'charge.dispute.created', 'charge.refunded', 'checkout.session.completed', 'checkout.session.expired',
      'payment_intent.amount_capturable_updated', 'payment_intent.canceled', 'payment_intent.payment_failed',
    ]);
  });
});

describe('una orden sin pagar solo la ve (y la mueve) su cliente', () => {
  const STORE = '64b000000000000000000001';
  const customer = { id: 'c1', role: 'CUSTOMER', permissions: [], storeIds: [] };
  const staff = { id: 'st1', role: 'STAFF', permissions: [PERMISSIONS.ORDERS_PREPARE], storeIds: [STORE] };
  const admin = { id: 'ad1', role: 'ADMIN', permissions: Object.values(PERMISSIONS), storeIds: [] };
  const order = paymentStatus => ({ userId: 'c1', storeId: STORE, status: 'PENDING', mode: 'PICKUP', driverId: null, paymentStatus });

  test('REQUIRES_PAYMENT y ABANDONED: ocultas a la sucursal y a ADMIN; visibles al cliente', () => {
    for (const paymentStatus of ['REQUIRES_PAYMENT', 'ABANDONED']) {
      assert.equal(isHiddenFromStore(order(paymentStatus)), true);
      assert.equal(canViewOrder(customer, order(paymentStatus)), true);
      assert.equal(canViewOrder(staff, order(paymentStatus)), false);
      assert.equal(canViewOrder(admin, order(paymentStatus)), false);
      assert.deepEqual(orderStatusDenial(staff, order(paymentStatus), 'CONFIRMED'), { reason: 'ORDER_STATUS_CHANGE_DENIED', status: 'CONFIRMED' });
      assert.deepEqual(orderStatusDenial(admin, order(paymentStatus), 'CANCELLED'), { reason: 'ORDER_STATUS_CHANGE_DENIED', status: 'CANCELLED' });
    }
    assert.equal(orderStatusDenial(customer, order('REQUIRES_PAYMENT'), 'CANCELLED'), null);
  });

  test('autorizada, efectivo o anterior a PIC-166: la sucursal la ve como siempre', () => {
    for (const paymentStatus of ['AUTHORIZED', 'CAPTURED', 'NOT_REQUIRED', undefined]) {
      assert.equal(canViewOrder(staff, order(paymentStatus)), true, String(paymentStatus));
      assert.equal(orderStatusDenial(staff, order(paymentStatus), 'CONFIRMED'), null, String(paymentStatus));
    }
  });
});

describe('carrito al autorizarse la tarjeta: solo lo que compró la orden', () => {
  test('resta por artículo y cantidad; lo que llegó después se queda; 0 quita la partida', () => {
    const cart = [
      { productId: 'p1', quantity: 2 }, // lo de la orden
      { productId: 'p2', quantity: 5 }, // la orden compró 2: quedan 3
      { packageId: 'k1', quantity: 1 }, // paquete de la orden
      { productId: 'p9', quantity: 4 }, // carrito nuevo: no se toca
    ];
    const items = [
      { productId: { toString: () => 'p1' }, quantity: 2 }, // ObjectId en la orden
      { productId: 'p2', quantity: 2 },
      { packageId: 'k1', quantity: 3 }, // más de lo que hay: se quita
      { productId: 'p7', quantity: 1 }, // ya no está en el carrito
    ];
    assert.deepEqual(cartLinesAfterOrder(cart, items), [
      { ref: { productId: 'p1' }, quantity: 0 },
      { ref: { productId: 'p2' }, quantity: 3 },
      { ref: { packageId: 'k1' }, quantity: 0 },
    ]);
  });

  test('un producto y un paquete con el mismo id no se confunden; carrito vacío: nada', () => {
    assert.deepEqual(cartLinesAfterOrder([{ productId: 'x', quantity: 1 }], [{ packageId: 'x', quantity: 1 }]), []);
    assert.deepEqual(cartLinesAfterOrder([], [{ productId: 'p1', quantity: 1 }]), []);
  });
});
