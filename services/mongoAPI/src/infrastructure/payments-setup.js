// ============================================================
// PAGOS (Stripe Connect): arranque en mongoAPI (PIC-165)
//
// Lee la configuración (domain/payments-config.js), registra sus avisos sin material de las
// llaves, crea el cliente de Stripe, los resolvers de la cuenta de pagos de la sucursal y,
// con la llave secreta y el secreto de firma, el receptor local de webhooks.
// ============================================================

import { resolvePaymentsConfig } from '../domain/payments-config.js';
import { StorePaymentAccount, Store, User } from './models/index.js';
import { customerWebUrl } from './email-template.js';
import { createStripeClient } from './stripe-client.js';
import { createStorePayments } from './store-payments.js';
import { createAccountsWebhookHandler, createWebhookRequestListener, startWebhookServer } from './stripe-webhook.js';

// Página del dashboard web a la que Stripe regresa si la liga del panel venció (PIC-167).
export const paymentsRefreshUrl = () => `${customerWebUrl()}/sucursal/pagos`;

export function setupPayments({ redisClient, withLock, emitEvent, category, requireAuth, deny, env = process.env, logger = console }) {
  const config = resolvePaymentsConfig(env);
  for (const error of config.errors) logger.error(`🚨 ${error}`);
  for (const warning of config.warnings) logger.warn(`⚠️  ${warning}`);
  const stripe = createStripeClient(config);

  const payments = createStorePayments({
    StorePaymentAccount, Store, User, stripe, config, redisClient, withLock, emitEvent, category,
    requireAuth, deny, refreshUrl: paymentsRefreshUrl(), logger,
  });

  if (stripe && config.webhookSecret) {
    const handle = createAccountsWebhookHandler({
      stripe, webhookSecret: config.webhookSecret, logger,
      onAccountEvent: accountId => payments.handleAccountEvent(accountId),
    });
    startWebhookServer({ port: config.webhookPort, listener: createWebhookRequestListener({ handle, logger }), logger });
  }
  return payments;
}
