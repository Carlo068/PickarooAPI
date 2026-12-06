import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 100 },
  slug: { type: String, required: true, trim: true, lowercase: true, maxlength: 100 },
  description: { type: String, trim: true, maxlength: 500, default: '' },
  storeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Store', default: null, immutable: true },
  rule: { type: String, enum: ['CURATED', 'CATEGORY', 'ACTIVE_OFFERS', 'BEST_SELLERS'], required: true },
  categoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Category', default: null },
  productIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Product' }], validate: value => value.length <= 100 },
  imageUrl: { type: String, required: true, trim: true, maxlength: 1000 },
  imageAlt: { type: String, required: true, trim: true, maxlength: 200 },
  priority: { type: Number, default: 0, validate: Number.isInteger },
  sortOrder: { type: Number, min: 0, default: 0, validate: Number.isInteger },
  startsAt: { type: Date, default: null },
  endsAt: { type: Date, default: null },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });
schema.index({ storeId: 1, slug: 1 }, { unique: true });
schema.index({ storeId: 1, isActive: 1, priority: -1, sortOrder: 1, startsAt: 1, endsAt: 1 });
export const CommercialCollection = mongoose.model('CommercialCollection', schema, 'commercial_collections');
