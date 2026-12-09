// Cliente de Stripe (PIC-165). La versión de la API la fija el SDK (no se sobrescribe).
// null si los pagos no están configurados (resolvePaymentsConfig).
import Stripe from 'stripe';

export const createStripeClient = config => (config?.configured ? new Stripe(config.secretKey, { maxNetworkRetries: 2 }) : null);
