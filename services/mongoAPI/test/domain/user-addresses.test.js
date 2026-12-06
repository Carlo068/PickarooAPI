import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { requireSelfOrPermission } from '../../src/auth.js';
import {
  addUserAddress, updateUserAddress, setDefaultUserAddress, removeUserAddress, MAX_USER_ADDRESSES,
} from '../../src/domain/user-addresses.js';

function fakeUser() {
  const addresses = [];
  addresses.id = id => addresses.find(address => String(address._id) === String(id)) ?? null;
  const nativePush = Array.prototype.push.bind(addresses);
  addresses.push = input => {
    const address = {
      ...input,
      _id: `address-${addresses.length + 1}`,
      set(values) { Object.assign(this, values); },
      deleteOne() { addresses.splice(addresses.indexOf(this), 1); },
    };
    return nativePush(address);
  };
  return { addresses, defaultAddressId: null };
}

describe('saved user addresses', () => {
  test('adds, edits, selects a default, and moves the default when it is removed', () => {
    const user = fakeUser();
    const home = addUserAddress(user, { label: 'Home', street: '1 Main St', city: 'Chihuahua', isDefault: false });
    const work = addUserAddress(user, { label: 'Work', street: '2 Main St', city: 'Chihuahua', isDefault: false });
    assert.equal(String(user.defaultAddressId), String(home._id));

    updateUserAddress(user, work._id, { label: 'Office', street: '3 Main St', city: 'Chihuahua', isDefault: true });
    assert.equal(user.addresses.id(work._id).label, 'Office');
    assert.equal(String(user.defaultAddressId), String(work._id));
    setDefaultUserAddress(user, home._id);
    assert.equal(String(user.defaultAddressId), String(home._id));
    removeUserAddress(user, home._id);
    assert.equal(String(user.defaultAddressId), String(work._id));
  });

  test('enforces the 25 address limit and stable error code', () => {
    const user = fakeUser();
    for (let index = 0; index < MAX_USER_ADDRESSES; index += 1) {
      addUserAddress(user, { label: `Address ${index}`, street: '1 Main St', city: 'Chihuahua' });
    }
    assert.throws(
      () => addUserAddress(user, { label: 'Extra', street: '2 Main St', city: 'Chihuahua' }),
      error => error.extensions?.code === 'ADDRESS_LIMIT_REACHED' && error.extensions.limit === MAX_USER_ADDRESSES,
    );
  });

  test('owner guard allows only the signed-in owner or users:manage', () => {
    assert.equal(requireSelfOrPermission({ currentUser: { id: 'customer-1', permissions: [] } }, 'customer-1').id, 'customer-1');
    assert.throws(
      () => requireSelfOrPermission({ currentUser: { id: 'customer-1', permissions: [] } }, 'customer-2'),
      error => error.extensions?.code === 'FORBIDDEN' && error.extensions.reason === 'NOT_RESOURCE_OWNER',
    );
    assert.equal(requireSelfOrPermission({ currentUser: { id: 'admin', permissions: ['users:manage'] } }, 'customer-2').id, 'admin');
  });
});
