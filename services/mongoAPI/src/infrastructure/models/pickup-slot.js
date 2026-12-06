import mongoose from 'mongoose';

// Contador persistente de cupos. La actualización condicionada `reserved < capacity`
// es atómica en Mongo y evita sobrepasar el aforo cuando llegan compras simultáneas.
const pickupSlot = new mongoose.Schema({
  storeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Store', required: true },
  startsAt: { type: Date, required: true },
  capacity: { type: Number, required: true, min: 1 },
  reserved: { type: Number, required: true, min: 0, default: 0 },
}, { timestamps: true });

pickupSlot.index({ storeId: 1, startsAt: 1 }, { unique: true });
pickupSlot.index({ startsAt: 1 }, { expireAfterSeconds: 7776000 }); // 90 días de historial operativo

export const PickupSlot = mongoose.model('PickupSlot', pickupSlot, 'pickup_slots');
