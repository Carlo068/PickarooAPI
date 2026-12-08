// ============================================================
// SOLICITUD DE ALTA DE TIENDA (StoreApplication) — reglas puras
//
// Un comercio llena una solicitud PÚBLICA (sin cuenta). Nada se crea en
// Pickaroo hasta que un ADMIN la aprueba (PIC-146). Aquí viven:
//   · los estados y sus transiciones;
//   · el código de verificación del correo y el token opaco del borrador;
//   · la normalización y validación del borrador (solo lo que llega) y la del
//     envío (todo lo obligatorio, con la lista de campos que faltan);
//   · los espacios de documentos por tipo (la carga es PIC-145);
//   · la vista enmascarada que devuelve la API.
// Sin MongoDB, Redis ni cifrado: los resolvers (store-application-resolvers.js)
// cifran la CLABE y el número de identificación antes de guardarlos.
// ============================================================

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { DomainError } from './errors.js';
import { STORE_APPLICATION_CONFIG as CONFIG, DOCUMENT_SLOTS } from './store-application-config.js';
import { LEGAL_DOCUMENTS, LEGAL_DOCUMENT_KINDS, currentLegalVersion, legalKindForField } from './legal-documents.js';
import {
  ageOn, clabeBank, clabeViolation, comparableName, curpBirthDate, curpViolation, isIsoDate, isMexicanState,
  isMxPhone, normalizeMxPhone, postalCodeViolation, rfcViolation, taxRegimeViolation,
} from './mx-identifiers.js';
import { isWellFormedRecoveryEmail, normalizeRecoveryEmail } from './password-recovery.js';

// ---------- Estados ----------
export const APPLICATION_STATUSES = Object.freeze(['DRAFT', 'SUBMITTED', 'IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED']);
// El solicitante solo edita y envía en estos estados.
export const EDITABLE_STATUSES = Object.freeze(['DRAFT', 'CHANGES_REQUESTED']);
// Una solicitud abierta por correo: las cerradas (APPROVED, REJECTED) permiten empezar otra.
export const OPEN_STATUSES = Object.freeze(['DRAFT', 'SUBMITTED', 'IN_REVIEW', 'CHANGES_REQUESTED']);

export const APPLICATION_TRANSITIONS = Object.freeze({
  DRAFT: ['SUBMITTED'],
  SUBMITTED: ['IN_REVIEW'],
  IN_REVIEW: ['CHANGES_REQUESTED', 'APPROVED', 'REJECTED'],
  CHANGES_REQUESTED: ['SUBMITTED'],
  APPROVED: [],
  REJECTED: [],
});

export const canApplicationTransition = (from, to) => APPLICATION_TRANSITIONS[from]?.includes(to) ?? false;
export const isEditableStatus = status => EDITABLE_STATUSES.includes(status);

export function assertApplicationTransition(from, to) {
  if (!canApplicationTransition(from, to)) {
    throw new DomainError('La transición de estado de la solicitud no está permitida.', 'INVALID_STATUS_TRANSITION', { from, to });
  }
}

export function assertApplicationEditable(status) {
  if (!isEditableStatus(status)) {
    throw new DomainError('La solicitud ya no se puede editar en su estado actual.', 'APPLICATION_NOT_EDITABLE', { status });
  }
}

// Entrada del historial. `actorId` es null cuando actúa el solicitante (no tiene cuenta).
export const statusHistoryEntry = (status, at, { actorId = null, reason = null } = {}) => ({ status, at, actorId, reason });

// ---------- Correo, código y token ----------
export const normalizeApplicantEmail = normalizeRecoveryEmail;
export const isWellFormedApplicantEmail = isWellFormedRecoveryEmail;

export const createVerificationCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');
export const isWellFormedVerificationCode = code => typeof code === 'string' && /^\d{6}$/.test(code);

export const createDraftToken = () => randomBytes(32).toString('base64url');
export const hashDraftToken = token => createHash('sha256').update(String(token)).digest('hex');
export const isWellFormedDraftToken = token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
export const draftTokenExpiresAt = (now = new Date()) => new Date(now.getTime() + CONFIG.draftTokenTtlMs);
export const verificationCodeExpiresAt = (now = new Date()) => new Date(now.getTime() + CONFIG.verificationCodeTtlMs);

// El token sirve si la solicitud existe y su vencimiento es posterior a `now`.
export const isDraftTokenLive = (application, now = new Date()) => Boolean(
  application?.draftTokenExpiresAt && new Date(application.draftTokenExpiresAt).getTime() > now.getTime(),
);

export const tokenInvalidError = () => new DomainError('El enlace de la solicitud no es válido o ya venció.', 'APPLICATION_TOKEN_INVALID');

// ---------- Enmascarado ----------
export const lastFour = value => String(value ?? '').slice(-4);
// Solo los últimos 4: "**************4567". `length` es el largo original (CLABE: 18).
export const maskLast4 = (last4, length = 8) => (last4 ? `${'*'.repeat(Math.max(length - last4.length, 4))}${last4}` : null);

// ============================================================
// Normalización del input (GraphQL → valores limpios)
//
// undefined = el campo no vino (se conserva lo guardado); null o '' = borrarlo.
// ============================================================
const isAbsent = v => v === undefined;
const text = v => (v == null ? v : typeof v === 'string' ? (v.trim() === '' ? null : v.trim().replace(/\s+/g, ' ')) : v);
const upper = v => { const t = text(v); return typeof t === 'string' ? t.toUpperCase() : t; };
const compact = v => (v == null ? v : typeof v === 'string' ? (v.replace(/\s+/g, '') || null) : v);
const upperCompact = v => { const c = compact(v); return typeof c === 'string' ? c.toUpperCase() : c; };
const email = v => { const t = text(v); return typeof t === 'string' ? normalizeApplicantEmail(t) : t; };
const phone = v => { const t = text(v); return typeof t === 'string' ? normalizeMxPhone(t) : t; };
const keep = v => v;

const ADDRESS = {
  street: text, exteriorNumber: text, interiorNumber: text, neighborhood: text, municipality: text, state: upper, postalCode: compact,
};
const BRANCH_ADDRESS = { ...ADDRESS, lat: keep, lng: keep };
const DEED = { deedNumber: text, notaryName: text, notaryNumber: text, date: text, mercantileFolio: text };
const POWER = { deedNumber: text, notaryName: text, date: text };

const nested = spec => v => (v == null ? v : normalizeObject(v, spec));
const listOf = item => v => (v == null ? v : Array.isArray(v) ? v.map(item) : v);

const COMPANY = {
  personType: upper, legalName: text, tradeName: text, rfc: upperCompact, taxRegime: compact,
  fiscalAddress: nested(ADDRESS), invoiceEmail: email, scianCode: compact, website: text,
  socialLinks: listOf(text), incorporationDeed: nested(DEED),
};
const REPRESENTATIVE = {
  firstName: text, lastName: text, secondLastName: text, curp: upperCompact, birthDate: text, position: text,
  mobilePhone: phone, idDocument: nested({ type: upper, number: upperCompact }), powerOfAttorney: nested(POWER),
};
const SCHEDULE = { dayOfWeek: keep, open: text, close: text };
const BRANCH = {
  name: text, address: nested(BRANCH_ADDRESS), phone, weeklySchedule: listOf(nested(SCHEDULE)),
  pickupEnabled: keep, deliveryEnabled: keep, deliveryFee: keep, freeDeliveryThreshold: keep,
  sanitaryPermit: nested({ type: upper, number: text }),
};
const BANK = { bankName: text, clabe: compact, accountHolder: text };
const EMPLOYEE = {
  name: text, email, phone, role: upper, branchIndexes: keep, vehicleType: upper, driverLicenseNumber: upperCompact,
};
const CONSENT = { accepted: keep, version: text };
const CONSENTS = Object.fromEntries(LEGAL_DOCUMENT_KINDS.map(kind => [LEGAL_DOCUMENTS[kind].field, nested(CONSENT)]));

function normalizeObject(value, spec) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const out = {};
  for (const [key, normalize] of Object.entries(spec)) {
    if (!isAbsent(value[key])) out[key] = normalize(value[key]);
  }
  return out;
}

// Secciones presentes del input, normalizadas. Las listas (sucursales, empleados) se reemplazan completas.
export function normalizeApplicationInput(input = {}) {
  const out = {};
  if (!isAbsent(input.company)) out.company = nested(COMPANY)(input.company);
  if (!isAbsent(input.legalRepresentative)) out.legalRepresentative = nested(REPRESENTATIVE)(input.legalRepresentative);
  if (!isAbsent(input.branches)) out.branches = listOf(nested(BRANCH))(input.branches);
  if (!isAbsent(input.bank)) out.bank = nested(BANK)(input.bank);
  if (!isAbsent(input.employees)) out.employees = listOf(nested(EMPLOYEE))(input.employees);
  if (!isAbsent(input.consents)) out.consents = nested(CONSENTS)(input.consents);
  return out;
}

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

// Copia sin claves null/undefined ni objetos que quedan vacíos (nunca se guarda null).
// Las listas se conservan (sus elementos objeto también se limpian).
export function withoutNulls(value) {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    const clean = withoutNulls(inner);
    if (clean === null || clean === undefined) continue;
    if (isPlainObject(clean) && !Object.keys(clean).length) continue;
    out[key] = clean;
  }
  return out;
}

// Mezcla de una sección objeto sobre lo guardado: lo que no vino se conserva y null lo borra.
// Los hijos objeto (fiscalAddress, incorporationDeed, idDocument, powerOfAttorney) se mezclan
// también campo por campo (un nivel); las listas (socialLinks) se reemplazan. null en la sección
// completa la borra.
export function mergeSection(stored, patch) {
  if (patch === null) return null;
  const merged = { ...(stored ?? {}) };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null) delete merged[key];
    else if (isPlainObject(value) && isPlainObject(merged[key])) {
      const child = { ...merged[key] };
      for (const [childKey, childValue] of Object.entries(value)) {
        if (childValue === null) delete child[childKey];
        else child[childKey] = childValue;
      }
      merged[key] = child;
    } else merged[key] = value;
  }
  return withoutNulls(merged);
}

// Al cambiar las sucursales, los empleados pierden los índices que ya no existen.
// Devuelve los empleados ajustados y un aviso por cada uno que cambió.
export function pruneEmployeeBranches(employees = [], branchCount) {
  const warnings = [];
  const pruned = employees.map((employee, i) => {
    const indexes = employee.branchIndexes ?? [];
    const kept = indexes.filter(n => n < branchCount);
    if (kept.length === indexes.length) return employee;
    warnings.push({ code: 'EMPLOYEE_BRANCHES_PRUNED', field: `employees[${i}].branchIndexes` });
    return { ...employee, branchIndexes: kept };
  });
  return { employees: pruned, warnings };
}

// ============================================================
// Validación
//
// Cada regla agrega { field, rule, reason? } a la lista. El error lleva SIEMPRE
// todas en `violations`. Su código es el de la primera regla con código propio
// (INVALID_RFC, INVALID_CURP, INVALID_CLABE, INVALID_TAX_REGIME,
// INVALID_POSTAL_CODE), con su `field` y su `reason`; si no hay ninguna,
// VALIDATION_ERROR con el `field` de la primera.
// ============================================================
const has = v => v !== undefined && v !== null;
const DEDICATED_RULES = new Set(['INVALID_RFC', 'INVALID_CURP', 'INVALID_CLABE', 'INVALID_TAX_REGIME', 'INVALID_POSTAL_CODE']);

function dedicatedError({ field, rule, reason }, violations) {
  const details = { field, reason, violations };
  switch (rule) {
    case 'INVALID_RFC': return new DomainError('El RFC no es válido.', 'INVALID_RFC', details);
    case 'INVALID_CURP': return new DomainError('La CURP no es válida.', 'INVALID_CURP', details);
    case 'INVALID_CLABE': return new DomainError('La CLABE no es válida.', 'INVALID_CLABE', details);
    case 'INVALID_TAX_REGIME': return new DomainError('El régimen fiscal no es válido.', 'INVALID_TAX_REGIME', details);
    default: return new DomainError('El código postal no es válido.', 'INVALID_POSTAL_CODE', details);
  }
}

export function throwIfViolations(violations) {
  if (!violations.length) return;
  const all = violations.map(({ field, rule, reason }) => (reason ? { field, rule, reason } : { field, rule }));
  const dedicated = violations.find(v => DEDICATED_RULES.has(v.rule));
  if (dedicated) throw dedicatedError(dedicated, all);
  throw new DomainError('Hay datos de la solicitud que no son válidos.', 'VALIDATION_ERROR', { field: violations[0].field, violations: all });
}

function checkText(out, field, value, { min = 1, max = 120 } = {}) {
  if (!has(value)) return;
  if (typeof value !== 'string' || value.length < min) out.push({ field, rule: 'TOO_SHORT' });
  else if (value.length > max) out.push({ field, rule: 'TOO_LONG' });
}

function checkEmail(out, field, value) {
  if (has(value) && !isWellFormedApplicantEmail(value)) out.push({ field, rule: 'INVALID_EMAIL' });
}

function checkPhone(out, field, value) {
  if (has(value) && !isMxPhone(value)) out.push({ field, rule: 'INVALID_PHONE' });
}

function checkPastDate(out, field, value, now) {
  if (!has(value)) return;
  if (!isIsoDate(value) || value > now.toISOString().slice(0, 10)) out.push({ field, rule: 'INVALID_DATE' });
}

function checkUrl(out, field, value) {
  if (!has(value)) return;
  let ok = typeof value === 'string' && value.length <= 300;
  if (ok) {
    try { ok = ['http:', 'https:'].includes(new URL(value).protocol); } catch { ok = false; }
  }
  if (!ok) out.push({ field, rule: 'INVALID_URL' });
}

function checkEnum(out, field, value, values) {
  if (has(value) && !values.includes(value)) out.push({ field, rule: 'INVALID_VALUE' });
}

function checkAddress(out, prefix, address, { withCoordinates = false } = {}) {
  if (!has(address)) return;
  for (const key of ['street', 'neighborhood', 'municipality']) checkText(out, `${prefix}.${key}`, address[key], { max: 120 });
  checkText(out, `${prefix}.exteriorNumber`, address.exteriorNumber, { max: 20 });
  checkText(out, `${prefix}.interiorNumber`, address.interiorNumber, { max: 20 });
  if (has(address.state) && !isMexicanState(address.state)) out.push({ field: `${prefix}.state`, rule: 'INVALID_STATE' });
  if (has(address.postalCode)) {
    const reason = postalCodeViolation(address.postalCode, isMexicanState(address.state) ? address.state : null);
    if (reason) out.push({ field: `${prefix}.postalCode`, rule: 'INVALID_POSTAL_CODE', reason });
  }
  if (withCoordinates) {
    const { lat, lng } = address;
    if (has(lat) && !(Number.isFinite(lat) && lat >= -90 && lat <= 90)) out.push({ field: `${prefix}.lat`, rule: 'INVALID_LOCATION' });
    if (has(lng) && !(Number.isFinite(lng) && lng >= -180 && lng <= 180)) out.push({ field: `${prefix}.lng`, rule: 'INVALID_LOCATION' });
    if (lat === 0 && lng === 0) out.push({ field: `${prefix}`, rule: 'INVALID_LOCATION' });
  }
}

function checkCompany(out, company, now) {
  if (!has(company)) return;
  const p = 'company';
  checkEnum(out, `${p}.personType`, company.personType, CONFIG.personTypes);
  const personType = CONFIG.personTypes.includes(company.personType) ? company.personType : null;
  checkText(out, `${p}.legalName`, company.legalName, { min: 2, max: 200 });
  checkText(out, `${p}.tradeName`, company.tradeName, { min: 2, max: 120 });
  if (has(company.rfc)) {
    const reason = rfcViolation(company.rfc, personType);
    if (reason) out.push({ field: `${p}.rfc`, rule: 'INVALID_RFC', reason });
  }
  if (has(company.taxRegime)) {
    const reason = taxRegimeViolation(company.taxRegime, personType);
    if (reason) out.push({ field: `${p}.taxRegime`, rule: 'INVALID_TAX_REGIME', reason });
  }
  checkAddress(out, `${p}.fiscalAddress`, company.fiscalAddress);
  checkEmail(out, `${p}.invoiceEmail`, company.invoiceEmail);
  if (has(company.scianCode) && !/^\d{6}$/.test(company.scianCode)) out.push({ field: `${p}.scianCode`, rule: 'INVALID_SCIAN' });
  checkUrl(out, `${p}.website`, company.website);
  if (has(company.socialLinks)) {
    if (company.socialLinks.length > 10) out.push({ field: `${p}.socialLinks`, rule: 'TOO_MANY' });
    company.socialLinks.forEach((link, i) => checkUrl(out, `${p}.socialLinks[${i}]`, link));
  }
  const deed = company.incorporationDeed;
  if (has(deed)) {
    const d = `${p}.incorporationDeed`;
    checkText(out, `${d}.deedNumber`, deed.deedNumber, { max: 40 });
    checkText(out, `${d}.notaryName`, deed.notaryName, { min: 2, max: 120 });
    checkText(out, `${d}.notaryNumber`, deed.notaryNumber, { max: 10 });
    checkPastDate(out, `${d}.date`, deed.date, now);
    checkText(out, `${d}.mercantileFolio`, deed.mercantileFolio, { max: 40 });
  }
}

function checkRepresentative(out, rep, now) {
  if (!has(rep)) return;
  const p = 'legalRepresentative';
  checkText(out, `${p}.firstName`, rep.firstName, { min: 2, max: 80 });
  checkText(out, `${p}.lastName`, rep.lastName, { min: 2, max: 80 });
  checkText(out, `${p}.secondLastName`, rep.secondLastName, { min: 2, max: 80 });
  checkText(out, `${p}.position`, rep.position, { min: 2, max: 80 });
  checkPhone(out, `${p}.mobilePhone`, rep.mobilePhone);
  const curpOk = has(rep.curp) && !curpViolation(rep.curp);
  if (has(rep.curp) && !curpOk) out.push({ field: `${p}.curp`, rule: 'INVALID_CURP', reason: curpViolation(rep.curp) });
  if (has(rep.birthDate)) {
    if (!isIsoDate(rep.birthDate)) out.push({ field: `${p}.birthDate`, rule: 'INVALID_DATE' });
    else if (ageOn(rep.birthDate, now) < CONFIG.minRepresentativeAge) out.push({ field: `${p}.birthDate`, rule: 'UNDERAGE' });
    else if (curpOk && curpBirthDate(rep.curp) !== rep.birthDate) out.push({ field: `${p}.birthDate`, rule: 'BIRTH_DATE_MISMATCH' });
  }
  const id = rep.idDocument;
  if (has(id)) {
    checkEnum(out, `${p}.idDocument.type`, id.type, ['INE', 'PASSPORT']);
    if (has(id.number) && !/^[A-Z0-9]{6,20}$/.test(id.number)) out.push({ field: `${p}.idDocument.number`, rule: 'INVALID_ID_NUMBER' });
  }
  const power = rep.powerOfAttorney;
  if (has(power)) {
    checkText(out, `${p}.powerOfAttorney.deedNumber`, power.deedNumber, { max: 40 });
    checkText(out, `${p}.powerOfAttorney.notaryName`, power.notaryName, { min: 2, max: 120 });
    checkPastDate(out, `${p}.powerOfAttorney.date`, power.date, now);
  }
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const isMoney = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100_000;

function checkBranches(out, branches) {
  if (!has(branches)) return;
  if (branches.length > CONFIG.branches.max) out.push({ field: 'branches', rule: 'TOO_MANY' });
  branches.forEach((branch, i) => {
    const p = `branches[${i}]`;
    if (!has(branch)) return;
    checkText(out, `${p}.name`, branch.name, { min: 2, max: 120 });
    checkAddress(out, `${p}.address`, branch.address, { withCoordinates: true });
    checkPhone(out, `${p}.phone`, branch.phone);
    if (has(branch.weeklySchedule)) {
      if (branch.weeklySchedule.length > 21) out.push({ field: `${p}.weeklySchedule`, rule: 'TOO_MANY' });
      branch.weeklySchedule.forEach((h, j) => {
        const valid = h && Number.isInteger(h.dayOfWeek) && h.dayOfWeek >= 1 && h.dayOfWeek <= 7
          && TIME.test(h.open ?? '') && TIME.test(h.close ?? '') && h.open < h.close;
        if (!valid) out.push({ field: `${p}.weeklySchedule[${j}]`, rule: 'INVALID_SCHEDULE' });
      });
    }
    if (has(branch.deliveryFee) && !isMoney(branch.deliveryFee)) out.push({ field: `${p}.deliveryFee`, rule: 'INVALID_AMOUNT' });
    if (has(branch.freeDeliveryThreshold) && !isMoney(branch.freeDeliveryThreshold)) out.push({ field: `${p}.freeDeliveryThreshold`, rule: 'INVALID_AMOUNT' });
    const permit = branch.sanitaryPermit;
    if (has(permit)) {
      checkEnum(out, `${p}.sanitaryPermit.type`, permit.type, ['COFEPRIS_NOTICE', 'MUNICIPAL_LICENSE']);
      checkText(out, `${p}.sanitaryPermit.number`, permit.number, { max: 60 });
    }
  });
}

function checkBank(out, bank) {
  if (!has(bank)) return;
  checkText(out, 'bank.bankName', bank.bankName, { min: 2, max: 80 });
  checkText(out, 'bank.accountHolder', bank.accountHolder, { min: 2, max: 200 });
  if (has(bank.clabe)) {
    const reason = clabeViolation(bank.clabe);
    if (reason) out.push({ field: 'bank.clabe', rule: 'INVALID_CLABE', reason });
  }
}

const VEHICLES = ['BICYCLE', 'MOTORCYCLE', 'CAR', 'ON_FOOT'];
export const needsDriverLicense = vehicleType => vehicleType === 'MOTORCYCLE' || vehicleType === 'CAR';

// Vehículo y licencia solo se guardan para repartidores.
export function employeeForStorage(employee) {
  if (employee?.role === 'DELIVERY') return employee;
  const { vehicleType: _vehicle, driverLicenseNumber: _license, ...rest } = employee ?? {};
  return rest;
}

function checkEmployees(out, employees, applicantEmail) {
  if (!has(employees)) return;
  if (employees.length > CONFIG.employees.max) out.push({ field: 'employees', rule: 'TOO_MANY' });
  const seen = new Set();
  employees.forEach((employee, i) => {
    const p = `employees[${i}]`;
    if (!has(employee)) return;
    checkText(out, `${p}.name`, employee.name, { min: 2, max: 120 });
    checkEmail(out, `${p}.email`, employee.email);
    if (has(employee.email)) {
      if (employee.email === applicantEmail) out.push({ field: `${p}.email`, rule: 'REPRESENTATIVE_EMAIL' });
      else if (seen.has(employee.email)) out.push({ field: `${p}.email`, rule: 'DUPLICATE_EMAIL' });
      seen.add(employee.email);
    }
    checkPhone(out, `${p}.phone`, employee.phone);
    if (has(employee.role) && !CONFIG.employeeRoles.includes(employee.role)) out.push({ field: `${p}.role`, rule: 'INVALID_ROLE' });
    if (has(employee.branchIndexes)) {
      const valid = Array.isArray(employee.branchIndexes)
        && employee.branchIndexes.every(n => Number.isInteger(n) && n >= 0 && n < CONFIG.branches.max)
        && new Set(employee.branchIndexes).size === employee.branchIndexes.length;
      if (!valid) out.push({ field: `${p}.branchIndexes`, rule: 'INVALID_BRANCH_INDEX' });
    }
    checkEnum(out, `${p}.vehicleType`, employee.vehicleType, VEHICLES);
    if (has(employee.driverLicenseNumber) && !/^[A-Z0-9-]{4,30}$/.test(employee.driverLicenseNumber)) {
      out.push({ field: `${p}.driverLicenseNumber`, rule: 'INVALID_LICENSE' });
    }
  });
}

function checkConsents(out, consents) {
  if (!has(consents)) return;
  for (const [field, consent] of Object.entries(consents)) {
    if (!has(consent) || consent.accepted !== true) continue;
    const kind = legalKindForField(field);
    if (consent.version !== currentLegalVersion(kind)) out.push({ field: `consents.${field}`, rule: 'LEGAL_VERSION_MISMATCH' });
  }
}

// Valida SOLO lo presente de cada sección (borrador). `sections` ya normalizado y, en las
// secciones objeto, mezclado con lo guardado (para cruzar RFC/régimen con personType, CURP con fecha).
export function draftViolations(sections, { applicantEmail, now = new Date() } = {}) {
  const out = [];
  checkCompany(out, sections.company, now);
  checkRepresentative(out, sections.legalRepresentative, now);
  checkBranches(out, sections.branches);
  checkBank(out, sections.bank);
  checkEmployees(out, sections.employees, applicantEmail);
  checkConsents(out, sections.consents);
  return out;
}

export function assertValidDraft(sections, options) {
  throwIfViolations(draftViolations(sections, options));
}

// ---------- Consentimientos ----------
// Aplica el input de consentimientos a las aceptaciones guardadas [{ kind, version, acceptedAt }].
// accepted: true registra (o renueva) la aceptación con la versión vigente; false la retira.
export function applyConsents(accepted = [], consents = {}, now = new Date()) {
  const byKind = new Map(accepted.map(entry => [entry.kind, entry]));
  for (const [field, consent] of Object.entries(consents ?? {})) {
    const kind = legalKindForField(field);
    if (!kind || consent === undefined) continue;
    if (consent === null || consent.accepted !== true) byKind.delete(kind);
    else if (byKind.get(kind)?.version !== consent.version) byKind.set(kind, { kind, version: consent.version, acceptedAt: now });
  }
  return LEGAL_DOCUMENT_KINDS.filter(kind => byKind.has(kind)).map(kind => byKind.get(kind));
}

// ---------- Espacios de documentos ----------
// Los que tocan por tipo de persona (sin tipo aún: los comunes) y uno de permiso sanitario por sucursal.
// Conserva el estado de los que ya existían.
export function documentSlots(personType, branchCount, existing = []) {
  const previous = new Map(existing.map(slot => [`${slot.kind}:${slot.branchIndex ?? ''}`, slot]));
  const slots = [];
  for (const def of DOCUMENT_SLOTS) {
    if (personType ? !def.personTypes.includes(personType) : def.personTypes.length < CONFIG.personTypes.length) continue;
    const indexes = def.perBranch ? Array.from({ length: branchCount }, (_, i) => i) : [null];
    for (const branchIndex of indexes) {
      const prior = previous.get(`${def.kind}:${branchIndex ?? ''}`);
      slots.push({ kind: def.kind, branchIndex, status: prior?.status ?? 'MISSING' });
    }
  }
  return slots;
}

// ============================================================
// Envío: completitud y reglas cruzadas sobre la solicitud guardada
// ============================================================
const missingIn = (out, prefix, object, keys) => {
  for (const key of keys) if (!has(object?.[key])) out.push(`${prefix}.${key}`);
};
const ADDRESS_REQUIRED = ['street', 'exteriorNumber', 'neighborhood', 'municipality', 'state', 'postalCode'];

// Campos obligatorios que faltan para enviar (rutas como "company.rfc" o "branches[0].phone").
export function missingFields(application) {
  const out = [];
  const company = application.company ?? {};
  const personType = company.personType;
  missingIn(out, 'company', company, ['personType', 'legalName', 'tradeName', 'rfc', 'taxRegime', 'fiscalAddress', 'invoiceEmail', 'scianCode']);
  if (has(company.fiscalAddress)) missingIn(out, 'company.fiscalAddress', company.fiscalAddress, ADDRESS_REQUIRED);
  if (personType === 'MORAL') {
    if (!has(company.incorporationDeed)) out.push('company.incorporationDeed');
    else missingIn(out, 'company.incorporationDeed', company.incorporationDeed, ['deedNumber', 'notaryName', 'notaryNumber', 'date', 'mercantileFolio']);
  }

  const rep = application.legalRepresentative ?? {};
  missingIn(out, 'legalRepresentative', rep, ['firstName', 'lastName', 'curp', 'birthDate', 'position', 'mobilePhone']);
  if (!has(rep.idDocument?.type)) out.push('legalRepresentative.idDocument.type');
  if (!has(rep.idDocument?.numberLast4)) out.push('legalRepresentative.idDocument.number');
  if (personType === 'MORAL') {
    if (!has(rep.powerOfAttorney)) out.push('legalRepresentative.powerOfAttorney');
    else missingIn(out, 'legalRepresentative.powerOfAttorney', rep.powerOfAttorney, ['deedNumber', 'notaryName', 'date']);
  }

  const branches = application.branches ?? [];
  if (branches.length < CONFIG.branches.min) out.push('branches');
  branches.forEach((branch, i) => {
    const p = `branches[${i}]`;
    missingIn(out, p, branch, ['name', 'address', 'phone', 'pickupEnabled', 'deliveryEnabled', 'sanitaryPermit']);
    if (has(branch.address)) missingIn(out, `${p}.address`, branch.address, [...ADDRESS_REQUIRED, 'lat', 'lng']);
    if (!branch.weeklySchedule?.length) out.push(`${p}.weeklySchedule`);
    if (branch.deliveryEnabled === true && !has(branch.deliveryFee)) out.push(`${p}.deliveryFee`);
    if (has(branch.sanitaryPermit)) missingIn(out, `${p}.sanitaryPermit`, branch.sanitaryPermit, ['type', 'number']);
  });

  if (CONFIG.clabeRequired || has(application.bank)) {
    const bank = application.bank ?? {};
    missingIn(out, 'bank', bank, ['bankName', 'accountHolder']);
    if (!has(bank.clabeLast4)) out.push('bank.clabe');
  }

  (application.employees ?? []).forEach((employee, i) => {
    const p = `employees[${i}]`;
    missingIn(out, p, employee, ['name', 'email', 'role']);
    if (!employee.branchIndexes?.length) out.push(`${p}.branchIndexes`);
    if (employee.role === 'DELIVERY') {
      if (!has(employee.vehicleType)) out.push(`${p}.vehicleType`);
      else if (needsDriverLicense(employee.vehicleType) && !has(employee.driverLicenseNumber)) out.push(`${p}.driverLicenseNumber`);
    }
  });

  const accepted = new Map((application.acceptedLegalTexts ?? []).map(entry => [entry.kind, entry.version]));
  for (const kind of LEGAL_DOCUMENT_KINDS) {
    if (accepted.get(kind) !== currentLegalVersion(kind)) out.push(`consents.${LEGAL_DOCUMENTS[kind].field}`);
  }
  return out;
}

// Todo lo que impide enviar: primero los campos que faltan (APPLICATION_INCOMPLETE), luego las
// reglas de formato de lo guardado y las cruzadas entre secciones.
export function assertSubmittable(application, { now = new Date() } = {}) {
  const fields = missingFields(application);
  if (fields.length) {
    throw new DomainError('Faltan datos obligatorios para enviar la solicitud.', 'APPLICATION_INCOMPLETE', { fields });
  }
  const violations = draftViolations({
    company: application.company,
    legalRepresentative: application.legalRepresentative,
    branches: application.branches,
    employees: application.employees,
  }, { applicantEmail: application.applicantEmail, now });
  const branchCount = application.branches.length;
  (application.employees ?? []).forEach((employee, i) => {
    if (employee.branchIndexes.some(n => n >= branchCount)) violations.push({ field: `employees[${i}].branchIndexes`, rule: 'UNKNOWN_BRANCH' });
  });
  if (application.bank && comparableName(application.bank.accountHolder) !== comparableName(application.company.legalName)) {
    violations.push({ field: 'bank.accountHolder', rule: 'ACCOUNT_HOLDER_MISMATCH' });
  }
  throwIfViolations(violations);
}

// ============================================================
// Vista para el solicitante (GraphQL StoreApplication)
// CLABE y número de identificación: solo los últimos 4. RFC y CURP son del propio solicitante.
// ============================================================
// `warnings`: avisos del guardado que produjo esta vista (p. ej. EMPLOYEE_BRANCHES_PRUNED).
export function applicationView(app, { warnings = [] } = {}) {
  const rep = app.legalRepresentative;
  const bank = app.bank;
  const accepted = new Map((app.acceptedLegalTexts ?? []).map(entry => [entry.kind, entry]));
  return {
    id: String(app._id),
    status: app.status,
    applicantEmail: app.applicantEmail,
    editable: isEditableStatus(app.status),
    statusHistory: (app.statusHistory ?? []).map(({ status, at, reason }) => ({ status, at, reason: reason ?? null })),
    company: app.company ?? null,
    legalRepresentative: rep ? {
      ...rep,
      email: app.applicantEmail,
      idDocument: rep.idDocument ? { type: rep.idDocument.type ?? null, numberMasked: maskLast4(rep.idDocument.numberLast4) } : null,
    } : null,
    branches: app.branches ?? [],
    bank: bank ? {
      bankName: bank.bankName ?? null,
      accountHolder: bank.accountHolder ?? null,
      clabeMasked: maskLast4(bank.clabeLast4, 18),
      resolvedBank: bank.bankCode ? clabeBank(bank.bankCode) : null,
    } : null,
    employees: app.employees ?? [],
    consents: LEGAL_DOCUMENT_KINDS.map(kind => ({
      kind,
      currentVersion: currentLegalVersion(kind),
      acceptedVersion: accepted.get(kind)?.version ?? null,
      acceptedAt: accepted.get(kind)?.acceptedAt ?? null,
      upToDate: accepted.get(kind)?.version === currentLegalVersion(kind),
    })),
    documents: app.documents ?? [],
    warnings,
    submittedAt: app.submittedAt ?? null,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
  };
}
