import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  slot: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
  storeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Store', default: null, immutable: true },
  imageUrl: { type: String, required: true, trim: true, maxlength: 1000 },
  imageAlt: { type: String, required: true, trim: true, maxlength: 200 },
  actionLabel: { type: String, required: true, trim: true, maxlength: 80 },
  productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
  collectionId: { type: mongoose.Schema.Types.ObjectId, ref: 'CommercialCollection', default: null },
  startsAt: { type: Date, default: null },
  endsAt: { type: Date, default: null },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });
schema.index({ storeId: 1, slot: 1 }, { unique: true });
schema.index({ storeId: 1, isActive: 1, startsAt: 1, endsAt: 1 });
export const HomeBanner = mongoose.model('HomeBanner', schema, 'home_banners');
