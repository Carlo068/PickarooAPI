// ============================================================
// PAGOS (Stripe Connect): arranque en mongoAPI (PIC-165, PIC-166)
//
// Lee la configuración (domain/payments-config.js), registra sus avisos sin material de las
// llaves, crea el cliente de Stripe, los resolvers de la cuenta de pagos de la sucursal, el pago
// de órdenes con tarjeta y, con la llave secreta y algún secreto de firma, el receptor local de
// webhooks (una ruta por secreto). Arranca también el barrido de órdenes con tarjeta sin pagar
// (cada PAYMENT_SWEEP_INTERVAL_MS y una vez al arrancar).
// ============================================================

import { resolvePaymentsConfig } from '../domain/payments-config.js';
import { StorePaymentAccount, Store, User, Order } from './models/index.js';
import { customerWebUrl } from './email-template.js';
import { createStripeClient } from './stripe-client.js';
import { createStorePayments } from './store-payments.js';
import { createOrderPayments } from './order-payments.js';
import {
  STRIPE_ACCOUNTS_WEBHOOK_PATH, STRIPE_PAYMENTS_WEBHOOK_PATH,
  createAccountsWebhookHandler, createPaymentsWebhookHandler, createWebhookRequestListener, startWebhookServer,
} from './stripe-webhook.js';

export const PAYMENT_SWEEP_INTERVAL_MS = 5 * 60_000;
const FIRST_SWEEP_DELAY_MS = 15_000;

// Página del dashboard web a la que Stripe regresa si la liga del panel venció (PIC-167).
export const paymentsRefreshUrl = () => `${customerWebUrl()}/sucursal/pagos`;

export function setupPayments({
  redisClient, withLock, emitEvent, category, orderCategory, requireAuth, forbidden, deny,
  storeOwnerIds, cancelOrder, removeOrderFromCart, env = process.env, logger = console,
}) {
  const config = resolvePaymentsConfig(env);
  for (const error of config.errors) logger.error(`🚨 ${error}`);
  for (const warning of config.warnings) logger.warn(`⚠️  ${warning}`);
  const stripe = createStripeClient(config);

  const payments = createStorePayments({
    StorePaymentAccount, Store, User, stripe, config, redisClient, withLock, emitEvent, category,
    requireAuth, deny, refreshUrl: paymentsRefreshUrl(), logger,
  });

  const orderPayments = createOrderPayments({
    Order, StorePaymentAccount, stripe, config, redisClient, withLock, storeOwnerIds, cancelOrder, removeOrderFromCart,
    requireAuth, forbidden, emitEvent, category: orderCategory, webUrl: customerWebUrl, logger,
  });

  const routes = {};
  if (stripe && config.webhookSecret) {
    routes[STRIPE_ACCOUNTS_WEBHOOK_PATH] = createAccountsWebhookHandler({
      stripe, webhookSecret: config.webhookSecret, logger,
      onAccountEvent: accountId => payments.handleAccountEvent(accountId),
    });
  }
  if (stripe && config.paymentsWebhookSecret) {
    routes[STRIPE_PAYMENTS_WEBHOOK_PATH] = createPaymentsWebhookHandler({
      stripe, webhookSecret: config.paymentsWebhookSecret, logger,
      onPaymentEvent: event => orderPayments.handleEvent(event),
    });
  }
  if (Object.keys(routes).length) {
    startWebhookServer({ port: config.webhookPort, listener: createWebhookRequestListener({ routes, logger }), paths: Object.keys(routes), logger });
  }

  // Siempre, aun sin Stripe: una orden con tarjeta sin pagar de una configuración anterior
  // también debe soltar su stock y su turno.
  const sweep = () => orderPayments.sweepExpired().catch(error => logger.warn(`⚠️  Barrido de pagos fallido (${error?.name ?? 'error'}).`));
  setTimeout(sweep, FIRST_SWEEP_DELAY_MS).unref();
  setInterval(sweep, PAYMENT_SWEEP_INTERVAL_MS).unref();
  return { ...payments, orderPayments };
}
