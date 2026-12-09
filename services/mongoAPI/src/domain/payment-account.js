// ============================================================
// CUENTA DE PAGOS DE UNA SUCURSAL (Stripe Connect, Accounts v2) — dominio puro (PIC-165)
//
// Una cuenta conectada por sucursal y por modo (test/live). La plataforma cobra con
// cargos de destino: la cuenta solo recibe transferencias (configuración "recipient",
// capacidad stripe_balance.stripe_transfers) y la plataforma asume comisiones y pérdidas.
// Aquí viven los parámetros que se envían a Stripe, la lectura del estado de la cuenta
// y la vista GraphQL; nada de esto llama a Stripe.
// ============================================================

// Estado de una capacidad en Stripe → enum PaymentCapabilityStatus.
export const CAPABILITY_STATUSES = Object.freeze({
  active: 'ACTIVE',
  pending: 'PENDING',
  restricted: 'RESTRICTED',
  rejected: 'REJECTED',
  unsupported: 'UNSUPPORTED',
});

// Campos que se piden al leer o crear la cuenta (sin ellos Stripe no los devuelve).
export const ACCOUNT_INCLUDE = Object.freeze(['configuration.recipient', 'requirements']);

// Eventos "thin" (v2) que cambian lo que se guarda: se relee la cuenta completa.
export const ACCOUNT_EVENT_TYPES = Object.freeze(new Set([
  'v2.core.account[requirements].updated',
  'v2.core.account[configuration.recipient].capability_status_updated',
  'v2.core.account[configuration.recipient].updated',
  'v2.core.account.updated',
  'v2.core.account.closed',
]));

export const mapCapabilityStatus = status => CAPABILITY_STATUSES[status] ?? null;

// Lo que se guarda de una cuenta v2 leída con ACCOUNT_INCLUDE.
export function accountState(account) {
  const balance = account?.configuration?.recipient?.capabilities?.stripe_balance;
  const deadline = account?.requirements?.summary?.minimum_deadline?.status;
  return {
    transfersStatus: mapCapabilityStatus(balance?.stripe_transfers?.status),
    payoutsStatus: mapCapabilityStatus(balance?.payouts?.status),
    requirementsDue: deadline === 'currently_due' || deadline === 'past_due',
    closed: account?.closed === true,
  };
}

// Puede cobrar con tarjeta (PIC-166): pagos configurados, transferencias activas y la cuenta abierta.
export const cardPaymentsEnabled = (record, { paymentsConfigured }) =>
  Boolean(paymentsConfigured && record?.stripeAccountId && record.transfersStatus === 'ACTIVE' && !record.closed);

// StorePaymentAccount (GraphQL). Nunca expone stripeAccountId, contactEmail ni creationKey.
export function paymentAccountView(storeId, record, { paymentsConfigured }) {
  const connected = Boolean(record?.stripeAccountId);
  return {
    storeId: String(storeId),
    connected,
    transfersStatus: connected ? record.transfersStatus ?? null : null,
    payoutsStatus: connected ? record.payoutsStatus ?? null : null,
    requirementsDue: connected ? Boolean(record.requirementsDue) : false,
    cardPaymentsEnabled: cardPaymentsEnabled(record, { paymentsConfigured }),
    syncedAt: connected ? record.syncedAt ?? null : null,
  };
}

// Parámetros de creación, siempre los mismos para un registro: un reintento con su
// creationKey (idempotencyKey) es la misma petición. Sin configuración "merchant", sin
// card_payments y nunca el `type` de las cuentas v1.
export function accountCreateParams(record) {
  return {
    contact_email: record.contactEmail,
    display_name: record.displayName,
    dashboard: 'express',
    identity: { country: 'mx' },
    defaults: {
      currency: 'mxn',
      responsibilities: { fees_collector: 'application', losses_collector: 'application' },
    },
    configuration: {
      recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
    },
    include: [...ACCOUNT_INCLUDE],
    metadata: { storeId: String(record.storeId) },
  };
}

// Componentes incrustados del onboarding y la administración de la cuenta. Con cargos de
// destino la plataforma maneja reembolsos, disputas y capturas: el componente de pagos
// solo los muestra.
export function accountSessionParams(stripeAccountId) {
  return {
    account: stripeAccountId,
    components: {
      account_onboarding: { enabled: true },
      notification_banner: { enabled: true },
      account_management: { enabled: true },
      payouts: { enabled: true },
      payments: {
        enabled: true,
        features: {
          refund_management: false,
          dispute_management: false,
          smart_disputes_management: false,
          capture_payments: false,
          destination_on_behalf_of_charge_management: false,
        },
      },
    },
  };
}

export const dashboardLinkParams = (stripeAccountId, refreshUrl) => ({
  account: stripeAccountId,
  use_case: { type: 'account_dashboard', account_dashboard: { refresh_url: refreshUrl } },
});

// Rechazo definitivo de Stripe: un 4xx que la misma petición volvería a recibir, así que el
// registro pendiente se borra y el siguiente intento usa otra creationKey. Se conserva (para
// reintentar con la misma) ante red, 5xx, 409 (petición idéntica en curso), 429 o un 400 con
// code rate_limit (StripeRateLimitError), 401/403 (llave o permisos de la plataforma: se
// corrigen sin cambiar la petición) y StripeIdempotencyError (la llave ya se usó: borrarla
// podría crear una segunda cuenta).
const RETRYABLE_STATUSES = new Set([401, 403, 409, 429]);
const RETRYABLE_TYPES = new Set(['StripeIdempotencyError', 'StripeRateLimitError']);
export function isDefinitiveStripeRejection(error) {
  const status = Number(error?.statusCode);
  if (!Number.isInteger(status) || status < 400 || status >= 500) return false;
  if (RETRYABLE_STATUSES.has(status) || RETRYABLE_TYPES.has(error?.type) || error?.code === 'rate_limit') return false;
  return true;
}
