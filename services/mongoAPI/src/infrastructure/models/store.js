// STORES  (sucursales: recogida y origen del reparto)

import mongoose from 'mongoose';
import { round2 } from '../../domain/entities.js';
import { text, optionalText, main, sub, integer } from './helpers.js';
import { location } from './location.js';

const { Schema } = mongoose;

const pickupHours = sub({
  dayOfWeek: { ...integer(1), max: 7 }, // ISO-8601: Monday=1 ... Sunday=7
  open: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
  close: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
});

const pickupConfig = sub({
  enabled: { type: Boolean, default: false },
  timeZone: { type: String, trim: true, default: 'America/Chihuahua' },
  slotMinutes: { ...integer(15), max: 240, default: 60 },
  capacityPerSlot: { ...integer(1), max: 500, default: 10 },
  leadMinutes: { ...integer(0), max: 10080, default: 60 },
  hours: { type: [pickupHours], default: [] },
});

const store = main({
  name: text(120),
  address: { type: location, required: [true, 'El campo {PATH} es obligatorio.'] },
  phone: optionalText(20),
  schedule: optionalText(200), // "Lun-Sáb 8:00-20:00"
  isActive: { type: Boolean, default: true },
  // Configuración de reparto por sucursal (el diferenciador de Pickaroo)
  deliveryFee: { type: Number, default: 0, min: 0, set: round2 },
  freeDeliveryThreshold: { type: Number, default: null, min: 0, set: v => (v == null ? null : round2(v)) },
  pickupConfig: { type: pickupConfig, default: () => ({}) },
  // Sucursal creada al aprobar una solicitud de alta (PIC-146): sus datos fiscales (RFC,
  // régimen, razón social) y bancarios se quedan en la solicitud; aquí solo la referencia.
  applicationId: { type: Schema.Types.ObjectId, ref: 'StoreApplication', default: undefined },
  branchIndex: { type: Number, default: undefined },
});
store.index({ 'address.city': 1, isActive: 1 });
// Una sucursal por sucursal de la solicitud: un reintento de la aprobación no la duplica.
store.index({ applicationId: 1, branchIndex: 1 }, { unique: true, partialFilterExpression: { applicationId: { $exists: true } }, name: 'one_store_per_application_branch' });

export const Store = mongoose.model('Store', store, 'stores');
