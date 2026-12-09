// ============================================================
// REVISIÓN Y APROBACIÓN DE LAS SOLICITUDES DE ALTA DE TIENDA (PIC-146) — reglas puras
//
// Un ADMIN (permiso store_applications:review) toma una solicitud enviada, pide cambios,
// la rechaza o la aprueba. Aquí viven:
//   · las transiciones de la revisión (APPLICATION_INVALID_TRANSITION) y sus motivos;
//   · el filtro de la cola (búsqueda con la expresión regular escapada) y su paginación;
//   · la vista del revisor (datos sensibles enmascarados, historial con nombres, avisos);
//   · el plan del alta al aprobar: las sucursales (inactivas), el OWNER y las invitaciones.
// Sin MongoDB, Neo4j ni correo: eso está en infrastructure/store-application-review-*.js,
// store-application-provisioning.js y store-application-invitations.js.
// ============================================================

import { createHash, randomBytes } from 'node:crypto';
import { DomainError } from './errors.js';
import { applicationView, canApplicationTransition, throwIfViolations } from './store-application.js';
import { documentViolations } from './store-application-documents.js';
import { MEXICAN_STATES } from './mx-catalogs.js';

// ---------- Catálogos ----------
// Sección de la solicitud a la que se refiere un motivo de cambio.
export const REVIEW_SECTIONS = Object.freeze(['COMPANY', 'LEGAL_REPRESENTATIVE', 'BRANCHES', 'BANK', 'EMPLOYEES', 'DOCUMENTS', 'CONSENTS', 'OTHER']);
// Estados que ve la cola por omisión (sin `status`): todo menos los borradores.
export const REVIEW_QUEUE_STATUSES = Object.freeze(['SUBMITTED', 'IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED']);
// Esperan una decisión del revisor (pendingStoreApplicationsCount).
export const PENDING_REVIEW_STATUSES = Object.freeze(['SUBMITTED', 'IN_REVIEW']);

export const REVIEW_LIMITS = Object.freeze({
  maxReasons: 30,
  reasonMessageMax: 1000,
  reasonFieldMax: 200,
  rejectReasonMax: 1000,
  searchMax: 100,
  pageDefault: 20,
  pageMax: 100,
});

export const INVITATION_KINDS = Object.freeze(['OWNER', 'EMPLOYEE']);
export const INVITATION_ROLES = Object.freeze(['OWNER', 'MANAGER', 'STAFF', 'DELIVERY']);
// Aquí solo se crean PENDING; aceptarlas (ACCEPTED) es PIC-149 (domain/store-invitations.js).
export const INVITATION_STATUSES = Object.freeze(['PENDING', 'ACCEPTED', 'REVOKED']);
export const INVITATION_EMAIL_STATUSES = Object.freeze(['PENDING', 'SENT', 'FAILED']);
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60_000;
// Reenvíos (npm run resend:store-invitations): un PENDING sin respuesta en este tiempo se da
// por perdido (el proceso cayó entre crear y enviar); cada invitación, hasta este número de intentos.
export const INVITATION_RESEND_STALE_MS = 10 * 60_000;
export const INVITATION_MAX_EMAIL_ATTEMPTS = 10;

// ---------- Errores ----------
export const applicationNotFoundError = id => new DomainError('La solicitud de alta de tienda no existe.', 'APPLICATION_NOT_FOUND', { id: String(id ?? '') });

export function assertReviewTransition(from, to) {
  if (!canApplicationTransition(from, to)) {
    throw new DomainError('La revisión no permite ese cambio de estado de la solicitud.', 'APPLICATION_INVALID_TRANSITION', { from, to });
  }
}

export const isApplicationId = id => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id);

// ---------- Motivos ----------
const cleanText = value => (typeof value === 'string' ? value.trim().replace(/[ \t]+/g, ' ') : '');

// Motivos de CHANGES_REQUESTED: al menos uno, con sección del catálogo y mensaje.
// VALIDATION_ERROR con todas las reglas incumplidas (REQUIRED, TOO_MANY, INVALID_VALUE, TOO_LONG).
export function normalizeChangeReasons(reasons) {
  const list = Array.isArray(reasons) ? reasons : [];
  const out = [];
  const violations = [];
  if (!list.length) violations.push({ field: 'reasons', rule: 'REQUIRED' });
  if (list.length > REVIEW_LIMITS.maxReasons) violations.push({ field: 'reasons', rule: 'TOO_MANY' });
  list.forEach((reason, i) => {
    const p = `reasons[${i}]`;
    if (!REVIEW_SECTIONS.includes(reason?.section)) violations.push({ field: `${p}.section`, rule: 'INVALID_VALUE' });
    const message = cleanText(reason?.message);
    if (!message) violations.push({ field: `${p}.message`, rule: 'REQUIRED' });
    else if (message.length > REVIEW_LIMITS.reasonMessageMax) violations.push({ field: `${p}.message`, rule: 'TOO_LONG' });
    const field = cleanText(reason?.field) || null;
    if (field && field.length > REVIEW_LIMITS.reasonFieldMax) violations.push({ field: `${p}.field`, rule: 'TOO_LONG' });
    out.push({ section: reason?.section, field, message });
  });
  throwIfViolations(violations);
  return out;
}

// Motivo del rechazo: obligatorio (se le envía al solicitante).
export function normalizeRejectReason(reason) {
  const text = cleanText(reason);
  if (!text) throwIfViolations([{ field: 'reason', rule: 'REQUIRED' }]);
  if (text.length > REVIEW_LIMITS.rejectReasonMax) throwIfViolations([{ field: 'reason', rule: 'TOO_LONG' }]);
  return text;
}

// ---------- Cola de revisión ----------
// Texto del usuario como literal dentro de una expresión regular.
export const escapeRegex = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Filtro de storeApplications: un estado, o todos menos DRAFT; `search` (nombre comercial,
// razón social, RFC o correo del solicitante) sin distinguir mayúsculas.
export function applicationListFilter({ status = null, search = null } = {}) {
  const filter = status ? { status } : { status: { $in: [...REVIEW_QUEUE_STATUSES] } };
  const text = cleanText(search).slice(0, REVIEW_LIMITS.searchMax);
  if (text) {
    const pattern = { $regex: escapeRegex(text), $options: 'i' };
    filter.$or = [
      { 'company.tradeName': pattern },
      { 'company.legalName': pattern },
      { 'company.rfc': pattern },
      { applicantEmail: pattern },
    ];
  }
  return filter;
}

// limit entre 1 y 100 (por omisión 20); offset entero no negativo.
export function pageArgs({ limit, offset } = {}) {
  const asInt = v => (Number.isFinite(v) ? Math.trunc(v) : null);
  const l = asInt(limit);
  return {
    limit: Math.min(Math.max(l ?? REVIEW_LIMITS.pageDefault, 1), REVIEW_LIMITS.pageMax),
    offset: Math.max(asInt(offset) ?? 0, 0),
  };
}

// La cola: lo más antiguo enviado primero.
export const REVIEW_QUEUE_SORT = Object.freeze({ submittedAt: 1, createdAt: 1, _id: 1 });

const nameOf = (names, id) => (id == null ? null : names.get(String(id)) ?? null);

export function applicationSummary(app, names = new Map()) {
  return {
    id: String(app._id),
    status: app.status,
    applicantEmail: app.applicantEmail,
    tradeName: app.company?.tradeName ?? null,
    legalName: app.company?.legalName ?? null,
    rfc: app.company?.rfc ?? null,
    personType: app.company?.personType ?? null,
    branchCount: (app.branches ?? []).length,
    employeeCount: (app.employees ?? []).length,
    reviewer: app.reviewerId ? { id: String(app.reviewerId), name: nameOf(names, app.reviewerId) } : null,
    submittedAt: app.submittedAt ?? null,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
  };
}

// Ids de usuario que la vista del revisor necesita nombrar (revisor e historial).
export const actorIdsOf = app => [...new Set([
  ...(app.reviewerId ? [String(app.reviewerId)] : []),
  ...(app.statusHistory ?? []).map(e => e.actorId).filter(Boolean).map(String),
])];

// ---------- Vista del revisor ----------
// Avisos para decidir. `existingEmails`: correos (del representante o de empleados) que ya
// tienen cuenta; `duplicateRfc`: otra solicitud APPROVED con el mismo RFC.
export function reviewWarnings(app, { now = new Date(), existingEmails = new Set(), duplicateRfc = false } = {}) {
  const out = documentViolations(app, now).map(v => ({ code: 'DOCUMENT_EXPIRED', field: v.field }));
  if (existingEmails.has(app.applicantEmail)) out.push({ code: 'APPLICANT_HAS_ACCOUNT', field: 'legalRepresentative.email' });
  (app.employees ?? []).forEach((employee, i) => {
    if (employee.email && existingEmails.has(employee.email)) out.push({ code: 'EMPLOYEE_HAS_ACCOUNT', field: `employees[${i}].email` });
  });
  if (duplicateRfc) out.push({ code: 'RFC_ALREADY_APPROVED', field: 'company.rfc' });
  return out;
}

export const isApprovalComplete = app => Boolean(app.approval?.completedAt);

export function approvalView(app) {
  const a = app.approval;
  if (!a) return null;
  return {
    startedAt: a.startedAt,
    completedAt: a.completedAt ?? null,
    complete: Boolean(a.completedAt),
    storeIds: (a.storeIds ?? []).map(String),
    ownerUserId: a.ownerUserId ? String(a.ownerUserId) : null,
    ownerExistingAccount: Boolean(a.ownerExistingAccount),
  };
}

// Todo lo de la vista del solicitante (CLABE y número de identificación: solo los últimos 4,
// más el banco que corresponde a la CLABE) y además: quién hizo cada cambio, el revisor,
// el avance de la aprobación y los avisos.
export function reviewerApplicationView(app, { names = new Map(), warnings = [] } = {}) {
  const base = applicationView(app);
  return {
    ...base,
    statusHistory: (app.statusHistory ?? []).map((entry, i) => ({
      ...base.statusHistory[i],
      actorId: entry.actorId ? String(entry.actorId) : null,
      actorName: nameOf(names, entry.actorId),
    })),
    reviewer: app.reviewerId ? { id: String(app.reviewerId), name: nameOf(names, app.reviewerId) } : null,
    approval: approvalView(app),
    warnings,
  };
}

// ============================================================
// Plan del alta al aprobar
// ============================================================
const DAY_LABELS = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

// Zona horaria de los turnos de recogida por entidad (lo demás: hora del centro).
const STATE_TIME_ZONES = Object.freeze({
  BCN: 'America/Tijuana',
  BCS: 'America/Mazatlan',
  SIN: 'America/Mazatlan',
  NAY: 'America/Mazatlan',
  SON: 'America/Hermosillo',
  CHH: 'America/Chihuahua',
  ROO: 'America/Cancun',
});
export const timeZoneForState = state => STATE_TIME_ZONES[state] ?? 'America/Mexico_City';

// "Lun 08:00-20:00; Mar 08:00-20:00" (máximo 200 caracteres, como Store.schedule).
export function scheduleText(weeklySchedule = []) {
  return [...weeklySchedule]
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.open.localeCompare(b.open))
    .map(h => `${DAY_LABELS[h.dayOfWeek - 1]} ${h.open}-${h.close}`)
    .join('; ')
    .slice(0, 200);
}

export function storeAddress(address = {}) {
  const street = [address.street, address.exteriorNumber].filter(Boolean).join(' ')
    + (address.interiorNumber ? ` Int. ${address.interiorNumber}` : '')
    + (address.neighborhood ? `, ${address.neighborhood}` : '');
  return {
    street: street.slice(0, 200),
    city: String(address.municipality ?? '').slice(0, 80),
    state: MEXICAN_STATES[address.state]?.name ?? address.state ?? undefined,
    zipCode: address.postalCode,
    lat: address.lat ?? null,
    lng: address.lng ?? null,
  };
}

// Una sucursal (Store) por sucursal de la solicitud, INACTIVA hasta que el OWNER termine de
// configurarla. Sin datos fiscales ni bancarios: quedan en la solicitud (applicationId).
export function storeDocumentsFor(app, storeIds) {
  const tradeName = app.company?.tradeName ?? '';
  return (app.branches ?? []).map((branch, i) => ({
    _id: storeIds[i],
    name: `${tradeName} - ${branch.name}`.slice(0, 120),
    address: storeAddress(branch.address),
    phone: branch.phone,
    schedule: scheduleText(branch.weeklySchedule),
    isActive: false,
    deliveryFee: branch.deliveryEnabled ? branch.deliveryFee ?? 0 : 0,
    freeDeliveryThreshold: branch.deliveryEnabled ? branch.freeDeliveryThreshold ?? null : null,
    pickupConfig: {
      enabled: Boolean(branch.pickupEnabled) && Boolean(branch.weeklySchedule?.length),
      timeZone: timeZoneForState(branch.address?.state),
      hours: (branch.weeklySchedule ?? []).map(({ dayOfWeek, open, close }) => ({ dayOfWeek, open, close })),
    },
    applicationId: app._id,
    branchIndex: i,
  }));
}

export const ownerNameOf = app => [app.legalRepresentative?.firstName, app.legalRepresentative?.lastName, app.legalRepresentative?.secondLastName]
  .filter(Boolean).join(' ').slice(0, 120) || app.applicantEmail;

// ---------- Token de la invitación ----------
export const createInvitationToken = () => randomBytes(32).toString('base64url');
export const hashInvitationToken = token => createHash('sha256').update(String(token)).digest('hex');
export const isWellFormedInvitationToken = token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
export const invitationExpiresAt = (now = new Date()) => new Date(now.getTime() + INVITATION_TTL_MS);

// Invitaciones de la aprobación: la del OWNER (todas las sucursales) y una por empleado (sus
// sucursales). `accounts`: correo → id de la cuenta que ya existe. El token inicial no se envía
// nunca: el envío (store-application-invitations.js) lo reemplaza por uno nuevo.
export function invitationPlan(app, { storeIds, ownerUserId, ownerExistingAccount, accounts = new Map(), now = new Date() }) {
  const tradeName = app.company?.tradeName ?? null;
  const base = () => ({
    applicationId: app._id,
    tradeName,
    tokenHash: hashInvitationToken(createInvitationToken()),
    expiresAt: invitationExpiresAt(now),
    status: 'PENDING',
    emailStatus: 'PENDING',
    emailAttempts: 0,
  });
  const owner = {
    ...base(),
    kind: 'OWNER',
    email: app.applicantEmail,
    name: ownerNameOf(app),
    phone: app.legalRepresentative?.mobilePhone ?? null,
    role: 'OWNER',
    storeIds: [...storeIds],
    userId: ownerUserId,
    existingAccount: Boolean(ownerExistingAccount),
  };
  const employees = (app.employees ?? []).map(employee => ({
    ...base(),
    kind: 'EMPLOYEE',
    email: employee.email,
    name: employee.name ?? null,
    phone: employee.phone ?? null,
    role: employee.role,
    storeIds: (employee.branchIndexes ?? []).map(i => storeIds[i]).filter(Boolean),
    vehicleType: employee.vehicleType ?? null,
    driverLicenseNumber: employee.driverLicenseNumber ?? null,
    userId: accounts.get(employee.email) ?? null,
    existingAccount: accounts.has(employee.email),
  }));
  return [owner, ...employees];
}

// Avisos de la respuesta de approveStoreApplication, a partir de las invitaciones guardadas.
export function provisioningNotices(invitations = []) {
  const out = [];
  for (const inv of invitations) {
    if (inv.existingAccount) out.push({ code: inv.kind === 'OWNER' ? 'OWNER_EXISTING_ACCOUNT' : 'EMPLOYEE_EXISTING_ACCOUNT', email: inv.email, role: inv.role });
    if (inv.emailStatus === 'FAILED') out.push({ code: 'EMAIL_DELIVERY_FAILED', email: inv.email, role: inv.role });
  }
  return out;
}
