// STORE_PAYMENT_ACCOUNTS  (cuenta conectada de Stripe de cada sucursal, PIC-165)
//
// Un documento por sucursal y por modo (livemode): una cuenta de pruebas nunca se reusa
// en producción. Se crea "pendiente" (sin stripeAccountId) con su creationKey y los
// parámetros congelados antes de llamar a Stripe; la creationKey es la idempotencyKey de
// esa llamada, así que un reintento tras un corte envía la misma petición.

import mongoose from 'mongoose';
import { main } from './helpers.js';

const { Schema } = mongoose;
const CAPABILITY_STATUSES = ['ACTIVE', 'PENDING', 'RESTRICTED', 'REJECTED', 'UNSUPPORTED'];
const capability = { type: String, enum: CAPABILITY_STATUSES, default: null };

const storePaymentAccount = main({
  storeId: { type: Schema.Types.ObjectId, ref: 'Store', required: true },
  livemode: { type: Boolean, required: true },
  // Propietario que abrió la cuenta: si la sucursal cambia de dueño, el nuevo no la hereda.
  ownerUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  // Parámetros congelados de la creación (no se exponen en GraphQL).
  contactEmail: { type: String, required: true, trim: true, maxlength: 255 },
  displayName: { type: String, required: true, trim: true, maxlength: 120 },
  creationKey: { type: String, required: true },
  stripeAccountId: { type: String, default: null },
  // Estado leído de Stripe (accountState en domain/payment-account.js).
  transfersStatus: capability,
  payoutsStatus: capability,
  requirementsDue: { type: Boolean, default: false },
  closed: { type: Boolean, default: false },
  syncedAt: { type: Date, default: null },
});
storePaymentAccount.index({ storeId: 1, livemode: 1 }, { unique: true });
storePaymentAccount.index({ stripeAccountId: 1 }, { unique: true, partialFilterExpression: { stripeAccountId: { $type: 'string' } } });

export const StorePaymentAccount = mongoose.model('StorePaymentAccount', storePaymentAccount, 'store_payment_accounts');
