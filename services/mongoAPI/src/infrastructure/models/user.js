// USERS  (+ direcciones incrustadas)

import mongoose from 'mongoose';
import { USER_ROLES } from '../../domain/entities.js';
import { text, optionalText, choice, array, main } from './helpers.js';
import { locationFields } from './location.js';

const { Schema } = mongoose;

const userAddress = new Schema({ label: text(60), ...locationFields }); // con _id: se elige por id

const user = main({
  name: text(120),
  username: { type: String, trim: true, lowercase: true, minlength: 3, maxlength: 32, match: [/^[a-z0-9_]+$/, 'El usuario solo admite letras, números y guion bajo.'] },
  emailVerified: { type: Boolean, default: true },
  pendingEmail: { type: String, lowercase: true, trim: true, maxlength: 255 },
  emailVerificationTokenHash: { type: String, select: false },
  emailVerificationExpiresAt: { type: Date, select: false },
  email: { ...text(255), lowercase: true, match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Correo con formato inválido.'] },
  passwordHash: { type: String, select: false, maxlength: 255 },
  avatarUrl: optionalText(500),
  role: choice(USER_ROLES, 'CUSTOMER'),
  isActive: { type: Boolean, default: true },
  addresses: array(userAddress, 25),
  defaultAddressId: { type: Schema.Types.ObjectId, default: null },
});
user.index({ email: 1 }, { unique: true });
user.index({ username: 1 }, { unique: true, sparse: true });
user.pre('validate', function () {
  if (this.defaultAddressId && !this.addresses.id(this.defaultAddressId)) {
    this.invalidate('defaultAddressId', 'La dirección predeterminada no pertenece al usuario.');
  }
});

export const User = mongoose.model('User', user, 'users');
