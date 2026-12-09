// ============================================================
// PAGO DE UNA ORDEN CON TARJETA (Stripe, cargos de destino) — dominio puro (PIC-166)
//
// Una orden se paga en efectivo al recibirla (CASH, paymentStatus NOT_REQUIRED) o con tarjeta
// (CARD). Con tarjeta la orden nace sin pagar y oculta a la sucursal (REQUIRES_PAYMENT), con el
// stock y el turno apartados; la tarjeta se autoriza (retención, capture_method manual) y se
// cobra cuando la sucursal confirma la orden (PENDING → CONFIRMED). La plataforma cobra y
// transfiere todo a la cuenta conectada de la sucursal (transfer_data.destination); la comisión
// la aplica la herramienta de precios de la plataforma en Stripe, así que nunca se envía
// application_fee_amount.
//
// Aquí viven los estados, la conversión a centavos (el ÚNICO lugar), los parámetros que se
// envían a Stripe y la máquina de estados que decide qué hacer con lo que Stripe dice. Nada de
// esto llama a Stripe ni a la base.
//
//   paymentStatus        significado
//   NOT_REQUIRED         efectivo: no hay pago en línea
//   REQUIRES_PAYMENT     tarjeta, aún sin autorizar: oculta a la sucursal
//   AUTHORIZED           retención hecha: la sucursal la ve; el carrito se vacía
//   CAPTURED             cobrada (al confirmar la sucursal)
//   CANCELED             la retención se liberó (cancelada antes de cobrar o venció)
//   ABANDONED            nunca se autorizó: se acabó el tiempo o el cliente la canceló antes de pagar
//   REFUNDED             reembolsada después del cobro (con reversa de la transferencia)
//   DISPUTED             el cliente abrió una disputa: se revirtió la transferencia a la sucursal
// ============================================================

import { DomainError } from './errors.js';
import { round2 } from './entities.js';

export const PAYMENT_METHODS = ['CASH', 'CARD'];
export const PAYMENT_STATUSES = ['NOT_REQUIRED', 'REQUIRES_PAYMENT', 'AUTHORIZED', 'CAPTURED', 'CANCELED', 'ABANDONED', 'REFUNDED', 'DISPUTED'];
// HOSTED_CHECKOUT: página de Stripe (web). PAYMENT_SHEET: PaymentIntent para la app Android.
export const CARD_FLOWS = ['HOSTED_CHECKOUT', 'PAYMENT_SHEET'];

// La sucursal no ve (ni mueve) una orden con tarjeta que nunca se autorizó (regla en access.js).
export { HIDDEN_PAYMENT_STATUSES, isHiddenFromStore } from './access.js';

export const PAYMENT_CURRENCY = 'mxn';
// Tiempo para pagar. Una Checkout Session vive de 30 min a 24 h: 31 min deja margen ante
// una diferencia de reloj con Stripe. El barrido abandona la orden pasado este plazo más la gracia.
export const CARD_PAYMENT_WINDOW_MS = 31 * 60_000;
export const PAYMENT_SWEEP_GRACE_MS = 2 * 60_000;
// Lo mínimo que debe faltar para el plazo al crear la Checkout Session (Stripe exige 30 min desde
// la llamada, con margen). Si falta menos (p. ej. al reintentar), se amplía el plazo de la orden.
export const CHECKOUT_MIN_REMAINING_MS = 30 * 60_000 + 30_000;
// Mínimo de Stripe para un cargo en MXN (10 pesos).
export const MIN_CARD_AMOUNT_CENTS = 1000;

// Eventos "snapshot" (v1) del destino de pagos. Cada uno solo avisa: se relee el PaymentIntent
// (y la Checkout Session) y se ajusta la orden a lo que diga Stripe, así que duplicados y
// desorden no hacen daño. charge.dispute.created además revierte la transferencia.
export const PAYMENT_EVENT_TYPES = Object.freeze(new Set([
  'checkout.session.completed',
  'checkout.session.expired',
  'payment_intent.amount_capturable_updated',
  'payment_intent.canceled',
  'payment_intent.payment_failed',
  'charge.refunded',
  'charge.dispute.created',
]));

// ---------- Dinero: pesos con 2 decimales → centavos enteros (único punto de conversión) ----------
export function toCentavos(pesos) {
  const n = Number(pesos);
  if (!Number.isFinite(n) || n < 0) throw new DomainError('Importe inválido para cobrar.', 'INVALID_PRICE', { entity: 'ORDER' });
  return Math.round(round2(n) * 100);
}

// Estados del PaymentIntent en los que todavía se puede cancelar (libera la retención si la hay).
const CANCELABLE_INTENT = new Set(['requires_payment_method', 'requires_confirmation', 'requires_action', 'requires_capture']);
export const isCancelableIntent = status => CANCELABLE_INTENT.has(status);

// ---------- Errores ----------
export const cardPaymentsUnavailable = (storeId, reason, extra = {}) => new DomainError(
  'La sucursal no puede recibir pagos con tarjeta en este momento.', 'CARD_PAYMENTS_UNAVAILABLE',
  { storeId: String(storeId), reason, ...extra },
);

export const notAwaitingPayment = order => new DomainError(
  'La orden no está esperando un pago con tarjeta.', 'ORDER_NOT_AWAITING_PAYMENT',
  { orderId: String(order._id ?? order.id), paymentStatus: order.paymentStatus ?? 'NOT_REQUIRED' },
);

export const paymentNotAuthorized = order => new DomainError(
  'El pago con tarjeta de la orden no está autorizado: no se puede confirmar.', 'PAYMENT_NOT_AUTHORIZED',
  { orderId: String(order._id ?? order.id), paymentStatus: order.paymentStatus ?? 'NOT_REQUIRED' },
);

export const captureFailed = (order, reason) => new DomainError(
  'No se pudo cobrar la tarjeta de la orden; no se confirmó.', 'PAYMENT_CAPTURE_FAILED',
  { orderId: String(order._id ?? order.id), reason },
);

export const refundFailed = order => new DomainError(
  'No se pudo devolver el pago de la orden; no se canceló.', 'PAYMENT_REFUND_FAILED',
  { orderId: String(order._id ?? order.id) },
);

// Cobro mínimo de Stripe: se revisa antes de apartar stock y turno.
export function assertCardAmount(storeId, total) {
  if (toCentavos(total) < MIN_CARD_AMOUNT_CENTS) {
    throw cardPaymentsUnavailable(storeId, 'BELOW_MINIMUM', { minimumAmount: MIN_CARD_AMOUNT_CENTS / 100 });
  }
}

// Confirmar una orden con tarjeta exige la retención (o el cobro ya hecho en un intento anterior).
export function assertCapturable(order) {
  if (order.paymentStatus === 'AUTHORIZED' || order.paymentStatus === 'CAPTURED') return true;
  throw paymentNotAuthorized(order);
}

// Qué hacer con el dinero al cancelar una orden con tarjeta, según su estado de pago.
//   RELEASE_UNPAID          vencer la sesión y cancelar el PaymentIntent si existe → ABANDONED
//   CANCEL_AUTHORIZATION    cancelar el PaymentIntent (libera la retención)       → CANCELED
//   REFUND                  reembolso con reverse_transfer                        → REFUNDED
//   null                    nada que mover (efectivo, ya liberada, reembolsada o en disputa)
export function cancellationPlan(paymentStatus) {
  switch (paymentStatus) {
    case 'REQUIRES_PAYMENT': return { action: 'RELEASE_UNPAID', paymentStatus: 'ABANDONED' };
    case 'AUTHORIZED': return { action: 'CANCEL_AUTHORIZATION', paymentStatus: 'CANCELED' };
    case 'CAPTURED': return { action: 'REFUND', paymentStatus: 'REFUNDED' };
    default: return { action: null, paymentStatus: null };
  }
}

// ---------- Máquina de estados: la orden según lo que dice Stripe ----------
// Entrada: la orden ({ status, paymentStatus }), el estado del PaymentIntent (o null si aún no
// existe), el de la Checkout Session (open | complete | expired | null), si ya pasó el plazo para
// pagar y el último cargo ({ refunded, disputed } o null).
// Salida: { paymentStatus (nuevo o null), cancelOrder, cancelIntent, expireSession }.
// Nunca retrocede: una orden cobrada no vuelve a autorizada, una abandonada no se autoriza.
export function reconcilePayment({ order, intentStatus = null, sessionStatus = null, windowClosed = false, charge = null }) {
  const none = { paymentStatus: null, cancelOrder: false, cancelIntent: false, expireSession: false };
  const open = order.status !== 'CANCELLED' && order.status !== 'DELIVERED';
  switch (order.paymentStatus) {
    case 'REQUIRES_PAYMENT': {
      if (!open) return { ...none, paymentStatus: 'ABANDONED', cancelIntent: isCancelableIntent(intentStatus), expireSession: sessionStatus === 'open' };
      if (intentStatus === 'requires_capture') return { ...none, paymentStatus: 'AUTHORIZED' };
      if (intentStatus === 'succeeded') return { ...none, paymentStatus: 'CAPTURED' };
      if (intentStatus === 'processing') return none; // se espera el resultado
      if (intentStatus === 'canceled' || sessionStatus === 'expired' || windowClosed) {
        return {
          paymentStatus: 'ABANDONED', cancelOrder: true,
          cancelIntent: isCancelableIntent(intentStatus), expireSession: sessionStatus === 'open',
        };
      }
      return none;
    }
    case 'ABANDONED':
    case 'CANCELED':
      // Pagó después de que se abandonó o canceló la orden: se libera esa retención. Si la orden
      // sigue abierta (se guardó el estado de pago y la cancelación no llegó a escribirse), se
      // cancela ahora: así un corte a la mitad se repara en el siguiente evento o barrido.
      return { ...none, cancelIntent: isCancelableIntent(intentStatus), cancelOrder: open };
    case 'AUTHORIZED':
      if (intentStatus === 'succeeded') return { ...none, paymentStatus: 'CAPTURED' };
      // La retención venció (~7 días) o se canceló en Stripe: la orden ya no se puede cobrar.
      if (intentStatus === 'canceled') return { ...none, paymentStatus: 'CANCELED', cancelOrder: open };
      if (!open && intentStatus === 'requires_capture') return { ...none, paymentStatus: 'CANCELED', cancelIntent: true };
      return none;
    case 'CAPTURED':
      if (charge?.disputed) return { ...none, paymentStatus: 'DISPUTED' };
      if (charge?.refunded) return { ...none, paymentStatus: 'REFUNDED' };
      return none;
    default:
      return none;
  }
}

// Campo de fecha que acompaña a cada estado de pago.
export const PAYMENT_STATUS_TIMESTAMP = Object.freeze({
  AUTHORIZED: 'payment.authorizedAt',
  CAPTURED: 'payment.capturedAt',
  CANCELED: 'payment.canceledAt',
  ABANDONED: 'payment.canceledAt',
  REFUNDED: 'payment.refundedAt',
  DISPUTED: 'payment.disputedAt',
});

// ---------- Parámetros para Stripe ----------
export const paymentMetadata = order => ({
  orderId: String(order._id),
  orderNumber: order.number,
  storeId: String(order.storeId),
});

// Sin meses sin intereses (decisión del producto). Nunca payment_method_types: los métodos se
// eligen en el Dashboard; con capture_method manual Stripe solo ofrece los que admiten retención.
const NO_INSTALLMENTS = { card: { installments: { enabled: false } } };

// Página alojada de Stripe (web). Una sola partida por el total de la orden (nombre de la
// sucursal y número de orden: nombres propios, nada que traducir); Stripe traduce su página.
// Las URL de regreso son del sitio del cliente (CUSTOMER_WEB_URL) con el id de la orden.
export function checkoutSessionParams({ order, storeName, destination, webUrl }) {
  const orderId = String(order._id);
  const metadata = paymentMetadata(order);
  return {
    mode: 'payment',
    client_reference_id: orderId,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: PAYMENT_CURRENCY,
        unit_amount: toCentavos(order.total),
        product_data: { name: storeName, description: order.number },
      },
    }],
    payment_intent_data: {
      capture_method: 'manual',
      transfer_data: { destination },
      metadata,
    },
    payment_method_options: NO_INSTALLMENTS,
    expires_at: Math.floor(new Date(order.payment.expiresAt).getTime() / 1000),
    success_url: `${webUrl}/mis-pedidos/${orderId}?pago=completado&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${webUrl}/mis-pedidos/${orderId}?pago=cancelado`,
    metadata,
  };
}

// PaymentIntent para PaymentSheet (Android): sin Customer ni llave efímera (no se guardan tarjetas).
export function paymentIntentParams({ order, destination }) {
  return {
    amount: toCentavos(order.total),
    currency: PAYMENT_CURRENCY,
    capture_method: 'manual',
    transfer_data: { destination },
    payment_method_options: NO_INSTALLMENTS,
    metadata: paymentMetadata(order),
  };
}

// Reembolso total de una orden cobrada: la sucursal devuelve la transferencia y recupera la
// comisión de la plataforma (no vendió nada); la comisión de Stripe no se devuelve.
export function refundParams(order) {
  return {
    payment_intent: order.payment.paymentIntentId,
    reverse_transfer: true,
    refund_application_fee: true,
    metadata: paymentMetadata(order),
  };
}

// Llaves de idempotencia: una por orden y operación. Stripe repite durante 24 h la respuesta
// guardada de una llave, también un rechazo: tras un rechazo definitivo (cobro o reembolso) se
// cuenta un intento más y el siguiente usa otra llave (attempt > 0). Mismo intento, misma llave.
export const idempotencyKey = (order, operation, attempt = 0) => `order-${String(order._id)}-${operation}${attempt > 0 ? `-${attempt}` : ''}`;

// ---------- Carrito al autorizarse la tarjeta ----------
// Solo se quita del carrito lo que compró la orden (por artículo y cantidad): lo que el cliente
// agregó después (p. ej. un carrito nuevo tras abandonar el pago) se conserva. Devuelve las
// partidas que cambian, con su cantidad nueva (0 = se quita).
const lineKey = ({ productId, packageId }) => (packageId ? `k:${String(packageId)}` : `p:${String(productId)}`);
export function cartLinesAfterOrder(cartLines, orderItems) {
  const bought = new Map();
  for (const item of orderItems ?? []) bought.set(lineKey(item), (bought.get(lineKey(item)) ?? 0) + item.quantity);
  return (cartLines ?? [])
    .filter(line => bought.has(lineKey(line)))
    .map(line => ({
      ref: line.packageId ? { packageId: String(line.packageId) } : { productId: String(line.productId) },
      quantity: Math.max(0, line.quantity - bought.get(lineKey(line))),
    }));
}

// Id de un campo expandible de Stripe (cadena u objeto).
export const stripeId = value => (value == null ? null : typeof value === 'string' ? value : value.id ?? null);
