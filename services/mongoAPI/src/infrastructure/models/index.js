// ============================================================
// PERSISTENCIA PICKAROO (Mongoose) — Capa de Infraestructura
//
// Un archivo por modelo. Colecciones: users, categories, products, packages,
// stores, orders, shopping_lists, store_applications,
// store_application_verifications, store_invitations y
// store_payment_accounts. Cada dato vive en un solo lugar; lo que se
// puede derivar (stock de un paquete, subtotales, descuentos en pesos) se
// calcula.
// ============================================================

import { User } from './user.js';
import { Category } from './category.js';
import { Product } from './product.js';
import { Package } from './package.js';
import { Store } from './store.js';
import { Order } from './order.js';
import { ShoppingList } from './shopping-list.js';
import { CommercialCollection } from './commercial-collection.js';
import { Portfolio } from './portfolio.js';
import { HomeBanner } from './home-banner.js';
import { PickupSlot } from './pickup-slot.js';
import { StoreApplication, StoreApplicationVerification } from './store-application.js';
import { StoreInvitation } from './store-invitation.js';
import { StorePaymentAccount } from './store-payment-account.js';

export { User, Category, Product, Package, Store, Order, ShoppingList, CommercialCollection, Portfolio, HomeBanner, PickupSlot, StoreApplication, StoreApplicationVerification, StoreInvitation };
export { StorePaymentAccount };

export const models = [User, Category, Product, Package, Store, Order, ShoppingList, CommercialCollection, Portfolio, HomeBanner, PickupSlot, StoreApplication, StoreApplicationVerification, StoreInvitation];
models.push(StorePaymentAccount);
