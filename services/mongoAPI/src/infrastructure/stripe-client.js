// Cliente de Stripe (PIC-165). La versión de la API la fija el SDK (no se sobrescribe).
// null si los pagos no están configurados (resolvePaymentsConfig).
import Stripe from 'stripe';

// Tiempo por petición acotado (15 s, un reintento de red): una operación de pagos hace pocas
// llamadas y debe terminar antes de que venza el lock de la orden (order-payments.js).
export const STRIPE_TIMEOUT_MS = 15_000;
export const createStripeClient = config => (config?.configured ? new Stripe(config.secretKey, { maxNetworkRetries: 1, timeout: STRIPE_TIMEOUT_MS }) : null);
