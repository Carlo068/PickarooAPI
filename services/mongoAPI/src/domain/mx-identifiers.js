// ============================================================
// IDENTIFICADORES MEXICANOS — reglas puras (RFC, CURP, CLABE, código postal…)
//
// Cada validador devuelve null si el valor es válido o una razón fija
// (FORMAT, CHECK_DIGIT, …) si no; nunca lanza ni registra el valor: RFC y CURP
// no son secretos, pero no van a logs ni a la bitácora.
// ============================================================

import { BANKS, CURP_STATE_CODES, MEXICAN_STATES, TAX_REGIMES } from './mx-catalogs.js';

// ---------- Fechas YYMMDD / YYYY-MM-DD ----------
function isRealDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// "YYYY-MM-DD" de calendario real (sin hora).
export function isIsoDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ''));
  return Boolean(m) && isRealDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

// Años cumplidos en `now` por alguien nacido en `birthDate` (YYYY-MM-DD).
export function ageOn(birthDate, now = new Date()) {
  const [year, month, day] = birthDate.split('-').map(Number);
  let age = now.getUTCFullYear() - year;
  const beforeBirthday = now.getUTCMonth() + 1 < month || (now.getUTCMonth() + 1 === month && now.getUTCDate() < day);
  if (beforeBirthday) age -= 1;
  return age;
}

// ---------- RFC (SAT) ----------
// Persona moral: 3 letras + fecha + homoclave (12). Persona física: 4 letras + fecha + homoclave (13).
const RFC_PATTERN = /^([A-ZÑ&]{3,4})(\d{2})(\d{2})(\d{2})([A-Z\d]{2})([A\d])$/;
const RFC_DICTIONARY = '0123456789ABCDEFGHIJKLMN&OPQRSTUVWXYZ Ñ';
export const GENERIC_RFCS = Object.freeze(['XAXX010101000', 'XEXX010101000']);

// Dígito verificador de la homoclave (algoritmo del SAT): el RFC moral se completa
// con un espacio a la izquierda y los 12 primeros caracteres pesan de 13 a 2, módulo 11.
export function rfcCheckDigit(rfc) {
  const body = (rfc.length === 12 ? ' ' : '') + rfc.slice(0, -1);
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += RFC_DICTIONARY.indexOf(body[i]) * (13 - i);
  const digit = 11 - (sum % 11);
  return digit === 11 ? '0' : digit === 10 ? 'A' : String(digit);
}

export const rfcPersonType = rfc => (rfc.length === 12 ? 'MORAL' : 'FISICA');

// Razones: FORMAT, GENERIC, CHECK_DIGIT, PERSON_TYPE (largo que no corresponde a personType).
export function rfcViolation(rfc, personType = null) {
  if (typeof rfc !== 'string') return 'FORMAT';
  if (GENERIC_RFCS.includes(rfc)) return 'GENERIC';
  const m = RFC_PATTERN.exec(rfc);
  if (!m) return 'FORMAT';
  // El año va en dos dígitos: la fecha debe existir en el siglo XX o en el XXI (29 de febrero).
  const [year, month, day] = [Number(m[2]), Number(m[3]), Number(m[4])];
  if (!isRealDate(1900 + year, month, day) && !isRealDate(2000 + year, month, day)) return 'FORMAT';
  if (rfcCheckDigit(rfc) !== rfc.at(-1)) return 'CHECK_DIGIT';
  if (personType && rfcPersonType(rfc) !== personType) return 'PERSON_TYPE';
  return null;
}

// ---------- CURP (RENAPO) ----------
const CURP_PATTERN = /^[A-Z][AEIOUX][A-Z]{2}(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[HMX]([A-Z]{2})[B-DF-HJ-NP-TV-Z]{3}([A-Z\d])(\d)$/;
const CURP_DICTIONARY = '0123456789ABCDEFGHIJKLMNÑOPQRSTUVWXYZ';

// Los 17 primeros caracteres pesan de 18 a 2; el dígito es el complemento a 10 del módulo 10.
export function curpCheckDigit(curp) {
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += CURP_DICTIONARY.indexOf(curp[i]) * (18 - i);
  return String((10 - (sum % 10)) % 10);
}

// Fecha de nacimiento de la CURP (YYYY-MM-DD). La posición 17 es un dígito para
// los nacidos antes de 2000 y una letra para los nacidos desde 2000.
export function curpBirthDate(curp) {
  const m = CURP_PATTERN.exec(curp ?? '');
  if (!m) return null;
  const century = /\d/.test(m[5]) ? 1900 : 2000;
  return `${century + Number(m[1])}-${m[2]}-${m[3]}`;
}

// Razones: FORMAT, CHECK_DIGIT.
export function curpViolation(curp) {
  if (typeof curp !== 'string') return 'FORMAT';
  const m = CURP_PATTERN.exec(curp);
  if (!m || !CURP_STATE_CODES.has(m[4]) || !isIsoDate(curpBirthDate(curp))) return 'FORMAT';
  if (curpCheckDigit(curp) !== curp.at(-1)) return 'CHECK_DIGIT';
  return null;
}

// ---------- CLABE (Banxico) ----------
const CLABE_WEIGHTS = [3, 7, 1];

export function clabeCheckDigit(clabe) {
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += (Number(clabe[i]) * CLABE_WEIGHTS[i % 3]) % 10;
  return String((10 - (sum % 10)) % 10);
}

// Razones: FORMAT, CHECK_DIGIT, UNKNOWN_BANK.
export function clabeViolation(clabe) {
  if (typeof clabe !== 'string' || !/^\d{18}$/.test(clabe)) return 'FORMAT';
  if (clabeCheckDigit(clabe) !== clabe[17]) return 'CHECK_DIGIT';
  if (!Object.hasOwn(BANKS, clabe.slice(0, 3))) return 'UNKNOWN_BANK';
  return null;
}

// Banco de una CLABE válida: { code, name }.
export const clabeBank = clabe => {
  const code = String(clabe ?? '').slice(0, 3);
  return Object.hasOwn(BANKS, code) ? { code, name: BANKS[code] } : null;
};

// ---------- Régimen fiscal ----------
// Razones: UNKNOWN (no está en el catálogo), PERSON_TYPE (no aplica a ese tipo de persona).
export function taxRegimeViolation(code, personType = null) {
  if (typeof code !== 'string' || !Object.hasOwn(TAX_REGIMES, code)) return 'UNKNOWN';
  if (personType && !TAX_REGIMES[code].personTypes.includes(personType)) return 'PERSON_TYPE';
  return null;
}

// ---------- Código postal ----------
// Razones: FORMAT (no son 5 dígitos o el prefijo no existe), STATE_MISMATCH (es de otra entidad).
export function postalCodeViolation(postalCode, state = null) {
  if (typeof postalCode !== 'string' || !/^\d{5}$/.test(postalCode)) return 'FORMAT';
  const prefix = Number(postalCode.slice(0, 2));
  const inRanges = s => s.postal.some(([from, to]) => prefix >= from && prefix <= to);
  if (!Object.values(MEXICAN_STATES).some(inRanges)) return 'FORMAT';
  if (state && Object.hasOwn(MEXICAN_STATES, state) && !inRanges(MEXICAN_STATES[state])) return 'STATE_MISMATCH';
  return null;
}

export const isMexicanState = state => typeof state === 'string' && Object.hasOwn(MEXICAN_STATES, state);

// ---------- Teléfono ----------
// Celular o fijo de México: 10 dígitos. Acepta espacios, guiones, paréntesis y el prefijo +52.
export function normalizeMxPhone(value) {
  if (typeof value !== 'string') return value;
  const digits = value.replace(/[\s().-]/g, '');
  return digits.startsWith('+52') && digits.length === 13 ? digits.slice(3) : digits;
}

export const isMxPhone = value => typeof value === 'string' && /^\d{10}$/.test(value);

// ---------- Nombres comparables ----------
// Sin acentos, mayúsculas y espacios simples: "Comercializadora  Pérez" = "COMERCIALIZADORA PEREZ".
// La Ñ se conserva (es otra letra, no una N acentuada).
export function comparableName(value) {
  return String(value ?? '')
    .toUpperCase()
    .replace(/Ñ/g, '\u0000')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\u0000/g, 'Ñ')
    .replace(/\s+/g, ' ')
    .trim();
}
