import { DomainError, notFoundError } from './errors.js';

export const MAX_USER_ADDRESSES = 25;

export function addUserAddress(user, input) {
  if (user.addresses.length >= MAX_USER_ADDRESSES) {
    throw new DomainError('No se pueden guardar más de 25 direcciones.', 'ADDRESS_LIMIT_REACHED', { limit: MAX_USER_ADDRESSES });
  }
  const { isDefault, ...data } = input;
  user.addresses.push(data);
  const added = user.addresses[user.addresses.length - 1];
  if (isDefault || !user.defaultAddressId) user.defaultAddressId = added._id;
  return added;
}

export function updateUserAddress(user, addressId, input) {
  const address = user.addresses.id(addressId);
  if (!address) throw notFoundError('ADDRESS', addressId);
  const { isDefault, ...data } = input;
  address.set(data);
  if (isDefault) user.defaultAddressId = address._id;
  return address;
}

export function setDefaultUserAddress(user, addressId) {
  const address = user.addresses.id(addressId);
  if (!address) throw notFoundError('ADDRESS', addressId);
  user.defaultAddressId = address._id;
  return address;
}

export function removeUserAddress(user, addressId) {
  const address = user.addresses.id(addressId);
  if (!address) throw notFoundError('ADDRESS', addressId);
  address.deleteOne();
  if (String(user.defaultAddressId) === String(addressId)) user.defaultAddressId = user.addresses[0]?._id ?? null;
  return address;
}
