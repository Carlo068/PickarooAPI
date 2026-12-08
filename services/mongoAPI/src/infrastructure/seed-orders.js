import { statusChangeEntry } from '../domain/entities.js';
import { newLocationRecord } from '../domain/driver-location.js';

const STATUS_PATHS = {
  PENDING: ['PENDING'],
  CONFIRMED: ['PENDING', 'CONFIRMED'],
  PREPARING: ['PENDING', 'CONFIRMED', 'PREPARING'],
  READY: ['PENDING', 'CONFIRMED', 'PREPARING', 'READY'],
  IN_DELIVERY: ['PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'IN_DELIVERY'],
  DELIVERED: ['PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'DELIVERED'],
  CANCELLED: ['PENDING', 'CANCELLED'],
};

const DEMO_ADDRESS = {
  street: 'Dirección de demostración 100',
  city: 'Chihuahua',
  state: 'Chihuahua',
  zipCode: '31000',
  lat: 28.6353,
  lng: -106.0889,
};

function demoHistory(status, { customer, manager, driver }, createdAt) {
  const path = status === 'DELIVERED' && driver
    ? ['PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'IN_DELIVERY', 'DELIVERED']
    : STATUS_PATHS[status];
  return path.map((step, index) => {
    const actor = step === 'PENDING' || step === 'CANCELLED'
      ? { id: customer._id, role: 'CUSTOMER' }
      : step === 'IN_DELIVERY' || step === 'DELIVERED'
        ? { id: driver?._id ?? manager._id, role: driver ? 'DELIVERY' : 'MANAGER' }
        : { id: manager._id, role: manager.role };
    return statusChangeEntry(step, actor, new Date(createdAt.getTime() + index * 5 * 60_000));
  });
}

async function ensureDemoOrder(Order, number, doc) {
  const existing = await Order.findOne({ number });
  if (existing) return { order: existing, created: false };
  try {
    return { order: await Order.create({ number, ...doc }), created: true };
  } catch (error) {
    // Render may start multiple API instances at once; the deterministic number
    // makes concurrent seed runs converge on the same record.
    if (error?.code !== 11000) throw error;
    const order = await Order.findOne({ number });
    if (!order) throw error;
    return { order, created: false };
  }
}

/**
 * Add two sample orders per status, one per store. Existing orders remain
 * untouched; inventory is not reserved or decremented by demo data.
 */
export async function seedDemoOrders({ Order, customer, stores, locationStore, now = new Date() }) {
  const statuses = Object.keys(STATUS_PATHS);
  let created = 0;
  let existing = 0;
  const activeDemoOrders = [];

  for (const [storeIndex, storeData] of stores.entries()) {
    const { store, manager, driver, product, deliveryFee } = storeData;
    for (const [statusIndex, status] of statuses.entries()) {
      const mode = status === 'IN_DELIVERY'
        ? 'DELIVERY'
        : (statusIndex + storeIndex) % 2 === 0 ? 'PICKUP' : 'DELIVERY';
      const orderDriver = mode === 'DELIVERY' ? driver : null;
      const number = `DEMO-${storeIndex === 0 ? 'CENTRO' : 'HUERTA'}-${status}-01`;
      const historyLength = status === 'DELIVERED' && orderDriver ? 6 : STATUS_PATHS[status].length;
      const createdAt = new Date(now.getTime() - (historyLength * 5 + 5) * 60_000);
      const delivery = mode === 'DELIVERY';
      const fee = delivery ? deliveryFee : 0;
      const { order, created: wasCreated } = await ensureDemoOrder(Order, number, {
        userId: customer._id,
        storeId: store._id,
        mode,
        deliveryAddress: delivery ? DEMO_ADDRESS : null,
        status,
        statusHistory: demoHistory(status, { customer, manager, driver: orderDriver }, createdAt),
        ...(status === 'IN_DELIVERY' || (status === 'DELIVERED' && orderDriver)
          ? { driverId: orderDriver._id, assignedAt: new Date(now.getTime() - (status === 'IN_DELIVERY' ? 10 : 15) * 60_000) }
          : {}),
        items: [{
          productId: product._id,
          name: product.name,
          unit: product.unit,
          quantity: 1,
          unitPrice: product.price,
          discountPercent: 0,
          lineTotal: product.price,
          contents: [],
        }],
        deliveryFee: fee,
        total: Number((product.price + fee).toFixed(2)),
        notes: 'Pedido de demostración generado por SEED; no es una compra real.',
        createdAt,
        updatedAt: new Date(createdAt.getTime() + (historyLength - 1) * 5 * 60_000),
      });
      if (wasCreated) created += 1;
      else existing += 1;
      if (status === 'IN_DELIVERY') activeDemoOrders.push(order);
    }
  }

  // This location is ephemeral in Redis. Refresh it at each seed run so the
  // long-lived demo order remains trackable after its previous TTL expires.
  for (const order of activeDemoOrders) {
    try {
      const nowMs = await locationStore.now();
      await locationStore.save(order._id, newLocationRecord({ lat: DEMO_ADDRESS.lat, lng: DEMO_ADDRESS.lng, nowMs }));
    } catch (error) {
      console.warn(`⚠️  No se pudo guardar la ubicación demo para ${order.number}:`, error?.message ?? error);
    }
  }

  console.log(`🌱 Seed de pedidos demo: ${created} creados, ${existing} ya existentes; estados ${statuses.join(', ')} en ambas sucursales.`);
  return { created, existing };
}
