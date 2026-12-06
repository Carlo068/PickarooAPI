import { DomainError } from './errors.js';

const weekdayNumber = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function localParts(date, timeZone) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, calendar: 'iso8601', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).map(part => [part.type, part.value]));
  return {
    year: Number(values.year), month: Number(values.month), day: Number(values.day),
    weekday: weekdayNumber[values.weekday], hour: Number(values.hour),
    minute: Number(values.minute), second: Number(values.second),
  };
}

// Convert local wall-clock time to UTC using the IANA zone without adding a date library.
// Nonexistent times during a DST jump are rejected instead of silently shifted.
function localTimeToUtc(year, month, day, hour, minute, timeZone) {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const actual = localParts(new Date(guess), timeZone);
    const represented = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
    const difference = target - represented;
    if (!difference) return new Date(guess);
    guess += difference;
  }
  const actual = localParts(new Date(guess), timeZone);
  return actual.year === year && actual.month === month && actual.day === day
    && actual.hour === hour && actual.minute === minute ? new Date(guess) : null;
}

function parseClock(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value ?? ''));
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function validatePickupConfig(config) {
  if (!config?.enabled) return true;
  try { new Intl.DateTimeFormat('en-US', { timeZone: config.timeZone }).format(new Date()); }
  catch { throw new DomainError('La zona horaria de recogida no es válida.', 'INVALID_PICKUP_CONFIG', { field: 'timeZone' }); }
  if (!Number.isInteger(config.slotMinutes) || config.slotMinutes < 15 || config.slotMinutes > 240) {
    throw new DomainError('La duración de los turnos debe estar entre 15 y 240 minutos.', 'INVALID_PICKUP_CONFIG', { field: 'slotMinutes' });
  }
  if (!Number.isInteger(config.capacityPerSlot) || config.capacityPerSlot < 1 || config.capacityPerSlot > 500) {
    throw new DomainError('La capacidad por turno debe estar entre 1 y 500.', 'INVALID_PICKUP_CONFIG', { field: 'capacityPerSlot' });
  }
  if (!Number.isInteger(config.leadMinutes) || config.leadMinutes < 0 || config.leadMinutes > 10080) {
    throw new DomainError('El tiempo de preparación debe estar entre 0 y 10080 minutos.', 'INVALID_PICKUP_CONFIG', { field: 'leadMinutes' });
  }
  if (!Array.isArray(config.hours) || !config.hours.length) {
    throw new DomainError('Configura al menos un horario de recogida.', 'INVALID_PICKUP_CONFIG', { field: 'hours' });
  }
  const byDay = new Map();
  for (const hours of config.hours) {
    const open = parseClock(hours.open);
    const close = parseClock(hours.close);
    if (!Number.isInteger(hours.dayOfWeek) || hours.dayOfWeek < 1 || hours.dayOfWeek > 7
      || open == null || close == null || open >= close) {
      throw new DomainError('Cada horario debe indicar un día válido y una apertura anterior al cierre.', 'INVALID_PICKUP_CONFIG', { field: 'hours' });
    }
    const intervals = byDay.get(hours.dayOfWeek) ?? [];
    if (intervals.some(([from, to]) => open < to && close > from)) {
      throw new DomainError('Los horarios de un mismo día no pueden traslaparse.', 'INVALID_PICKUP_CONFIG', { field: 'hours' });
    }
    intervals.push([open, close]);
    byDay.set(hours.dayOfWeek, intervals);
  }
  return true;
}

/** Generates at most three local-calendar days of valid slots for a configured store. */
export function generatePickupSlots(config, { now = new Date(), days = 3 } = {}) {
  validatePickupConfig(config);
  if (!config?.enabled) return [];
  if (!Number.isInteger(days) || days < 1 || days > 3) {
    throw new DomainError('La consulta permite entre uno y tres días.', 'BAD_USER_INPUT', { field: 'days' });
  }
  const tz = config.timeZone;
  const today = localParts(now, tz);
  const slots = [];
  const earliest = now.getTime() + config.leadMinutes * 60_000;
  for (let offset = 0; offset < days; offset += 1) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const year = date.getUTCFullYear(); const month = date.getUTCMonth() + 1; const day = date.getUTCDate();
    const dayOfWeek = date.getUTCDay() || 7;
    const windows = config.hours.filter(item => item.dayOfWeek === dayOfWeek);
    for (const window of windows) {
      const open = parseClock(window.open); const close = parseClock(window.close);
      for (let minute = open; minute + config.slotMinutes <= close; minute += config.slotMinutes) {
        const startsAt = localTimeToUtc(year, month, day, Math.floor(minute / 60), minute % 60, tz);
        if (!startsAt || startsAt.getTime() < earliest) continue;
        const endsAt = new Date(startsAt.getTime() + config.slotMinutes * 60_000);
        const endLocal = localParts(endsAt, tz);
        if (endLocal.year !== year || endLocal.month !== month || endLocal.day !== day
          || endLocal.hour * 60 + endLocal.minute > close) continue;
        slots.push({ startsAt, endsAt, capacity: config.capacityPerSlot });
      }
    }
  }
  return slots;
}
