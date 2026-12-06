import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError } from '../../src/domain/errors.js';
import { generatePickupSlots, validatePickupConfig } from '../../src/domain/pickup-slots.js';

const config = over => ({
  enabled: true,
  timeZone: 'UTC',
  slotMinutes: 60,
  capacityPerSlot: 4,
  leadMinutes: 0,
  hours: [{ dayOfWeek: 1, open: '09:00', close: '12:00' }],
  ...over,
});

describe('turnos de recogida', () => {
  test('genera turnos solo dentro del horario del día y muestra el aforo configurado', () => {
    const slots = generatePickupSlots(config(), { now: new Date('2026-06-15T08:00:00.000Z'), days: 1 });
    assert.deepEqual(slots.map(slot => slot.startsAt.toISOString()), [
      '2026-06-15T09:00:00.000Z', '2026-06-15T10:00:00.000Z', '2026-06-15T11:00:00.000Z',
    ]);
    assert.deepEqual(slots.map(slot => slot.capacity), [4, 4, 4]);
    assert.ok(slots.every(slot => slot.endsAt > slot.startsAt));
  });

  test('respeta días de apertura, horizonte de tres días y tiempo de preparación', () => {
    const slots = generatePickupSlots(config({
      hours: [
        { dayOfWeek: 1, open: '09:00', close: '12:00' },
        { dayOfWeek: 2, open: '09:00', close: '10:00' },
      ],
      leadMinutes: 75,
    }), { now: new Date('2026-06-15T08:00:00.000Z'), days: 3 });
    assert.deepEqual(slots.map(slot => slot.startsAt.toISOString()), [
      '2026-06-15T10:00:00.000Z', '2026-06-15T11:00:00.000Z', '2026-06-16T09:00:00.000Z',
    ]);
  });

  test('genera horas según la zona horaria local de la sucursal', () => {
    const slots = generatePickupSlots(config({
      timeZone: 'America/Chihuahua',
      hours: [{ dayOfWeek: 1, open: '09:00', close: '10:00' }],
    }), { now: new Date('2026-06-15T14:00:00.000Z'), days: 1 });
    assert.equal(slots.length, 1);
    assert.equal(slots[0].startsAt.toISOString(), '2026-06-15T15:00:00.000Z');
  });

  test('una configuración activa sin horas válidas se rechaza', () => {
    assert.throws(() => validatePickupConfig(config({ hours: [{ dayOfWeek: 1, open: '12:00', close: '09:00' }] })), error => {
      assert.ok(error instanceof DomainError);
      assert.equal(error.extensions.code, 'INVALID_PICKUP_CONFIG');
      return true;
    });
  });

  test('la búsqueda nunca admite más de tres días', () => {
    assert.throws(() => generatePickupSlots(config(), { now: new Date('2026-06-15T08:00:00.000Z'), days: 4 }), error => {
      assert.equal(error.extensions.code, 'BAD_USER_INPUT');
      return true;
    });
  });
});
