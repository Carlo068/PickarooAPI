// ============================================================
// DOCUMENTOS DE LA SOLICITUD DE ALTA DE TIENDA — reglas puras (PIC-145)
//
// Identificación, constancia fiscal, carátula bancaria, actas y permisos NUNCA son
// públicos: se guardan en Cloudinary con type "authenticated" y un public_id aleatorio.
// Aquí viven:
//   · los espacios de documentos por tipo de persona y sucursal (cuáles hacen falta);
//   · las reglas de una carga (tipo, tamaño, fecha de emisión) y su permiso con vencimiento;
//   · la comprobación del archivo subido contra la carga pedida;
//   · lo que falta o venció al enviar;
//   · la vista sin public_id y la selección de la retención.
// Sin Cloudinary ni MongoDB: los resolvers (store-application-resolvers.js) y
// store-application-storage.js hacen la E/S.
// ============================================================

import { randomBytes } from 'node:crypto';
import { DomainError } from './errors.js';
import { STORE_APPLICATION_CONFIG as CONFIG, DOCUMENT_SLOTS } from './store-application-config.js';
import { isIsoDate } from './mx-identifiers.js';

const DOCS = CONFIG.documents;
const DAY_MS = 24 * 60 * 60_000;

export const DOCUMENT_KINDS = Object.freeze(DOCUMENT_SLOTS.map(slot => slot.kind));
export const ALLOWED_CONTENT_TYPES = Object.freeze(Object.keys(DOCS.contentTypes));
const definitionOf = kind => DOCUMENT_SLOTS.find(slot => slot.kind === kind);

// Lo que se guarda de un documento cargado (además de kind, branchIndex y status).
const STORED_FIELDS = ['contentType', 'publicId', 'resourceType', 'format', 'bytes', 'uploadedAt', 'issuedOn', 'ticketIssuedAt'];

export const slotKey = (kind, branchIndex) => `${kind}:${branchIndex ?? ''}`;
// Ruta del documento en APPLICATION_INCOMPLETE.fields y en violations: documents.ID_FRONT, documents.SANITARY_PERMIT[0].
export const documentPath = (kind, branchIndex) => `documents.${kind}${branchIndex == null ? '' : `[${branchIndex}]`}`;

// ---------- Espacios ----------
// Los que tocan por tipo de persona (sin tipo aún: los comunes) y los de cada sucursal.
// Conserva lo guardado de los que ya existían (estado y datos del archivo).
export function documentSlots(personType, branchCount, existing = []) {
  const previous = new Map(existing.map(slot => [slotKey(slot.kind, slot.branchIndex), slot]));
  const slots = [];
  for (const def of DOCUMENT_SLOTS) {
    if (personType ? !def.personTypes.includes(personType) : def.personTypes.length < CONFIG.personTypes.length) continue;
    const indexes = def.perBranch ? Array.from({ length: branchCount }, (_, i) => i) : [null];
    for (const branchIndex of indexes) {
      const prior = previous.get(slotKey(def.kind, branchIndex));
      const slot = { kind: def.kind, branchIndex, status: prior?.status === 'UPLOADED' ? 'UPLOADED' : 'MISSING' };
      if (slot.status === 'UPLOADED') for (const field of STORED_FIELDS) if (prior[field] != null) slot[field] = prior[field];
      slots.push(slot);
    }
  }
  return slots;
}

// ¿Hace falta para enviar? El reverso de la identificación no, si es pasaporte.
export function isDocumentRequired(kind, application) {
  const def = definitionOf(kind);
  if (!def?.required) return false;
  const idType = application?.legalRepresentative?.idDocument?.type;
  return !(idType && def.optionalForIdTypes?.includes(idType));
}

// Espacios con archivo que ya no existen (cambió el tipo de persona o se quitaron sucursales).
export function droppedDocumentSlots(previous = [], next = []) {
  const kept = new Set(next.map(slot => slotKey(slot.kind, slot.branchIndex)));
  return previous.filter(slot => slot.publicId && !kept.has(slotKey(slot.kind, slot.branchIndex)));
}

// Aviso del guardado por cada documento cargado que se descartó.
export const documentsDroppedWarnings = slots => slots.map(slot => ({ code: 'DOCUMENTS_DROPPED', field: documentPath(slot.kind, slot.branchIndex) }));

export const assetOf = ({ publicId, resourceType }) => ({ publicId, resourceType });

// ---------- Archivos descartados (`discardedAssets`) ----------
// Todo archivo que la solicitud deja de usar se anota aquí EN LA MISMA escritura que lo suelta;
// luego se borra (en Cloudinary, como image y como raw) y la entrada se quita con $pull. Si su
// permiso de carga se firmó hace menos de 65 min, la entrada se queda hasta `notBefore`: alguien
// podría volver a subirlo con la misma firma.
export function tombstoneFor(asset, now = new Date()) {
  const issued = asset.ticketIssuedAt ? new Date(asset.ticketIssuedAt).getTime() : null;
  const windowEnd = issued == null ? now.getTime() : issued + DOCS.signatureWindowMs;
  return { publicId: asset.publicId, resourceType: asset.resourceType, notBefore: new Date(Math.max(windowEnd, now.getTime())) };
}

export const isTombstoneDue = (entry, now = new Date()) => !entry.notBefore || new Date(entry.notBefore).getTime() <= now.getTime();
export const OTHER_RESOURCE_TYPE = Object.freeze({ image: 'raw', raw: 'image' });

// ---------- Una carga ----------
// Extensions al estilo de PIC-144: el campo y la lista de reglas incumplidas.
const violationDetails = (violation, extra = {}) => ({ field: violation.field, ...extra, violations: [violation] });

// El espacio debe existir para el tipo de persona y las sucursales guardadas.
export function assertDocumentTarget(application, kind, branchIndex) {
  const def = definitionOf(kind);
  const branchCount = (application.branches ?? []).length;
  if (def?.perBranch) {
    if (!Number.isInteger(branchIndex) || branchIndex < 0 || branchIndex >= branchCount) {
      throw new DomainError('La sucursal del documento no existe.', 'VALIDATION_ERROR', violationDetails({ field: 'branchIndex', rule: 'INVALID_BRANCH_INDEX' }));
    }
  } else if (branchIndex != null) {
    throw new DomainError('Este documento no es de una sucursal.', 'VALIDATION_ERROR', violationDetails({ field: 'branchIndex', rule: 'INVALID_BRANCH_INDEX' }));
  }
  const personType = application.company?.personType ?? null;
  const exists = documentSlots(personType, branchCount).some(slot => slot.kind === kind && (slot.branchIndex ?? null) === (branchIndex ?? null));
  if (!def || !exists) {
    throw new DomainError('Este documento no aplica a la solicitud.', 'VALIDATION_ERROR', violationDetails({ field: 'kind', rule: 'DOCUMENT_NOT_APPLICABLE' }));
  }
}

// Tipo (PDF, JPEG o PNG) y tamaño (1 byte a 10 MB) declarados por el cliente.
export function assertDocumentFile({ contentType, size }) {
  const type = typeof contentType === 'string' ? contentType.trim().toLowerCase() : contentType;
  if (!Object.hasOwn(DOCS.contentTypes, type ?? '')) {
    throw new DomainError('El tipo de archivo del documento no se acepta.', 'INVALID_DOCUMENT_TYPE', violationDetails({ field: 'contentType', rule: 'INVALID_DOCUMENT_TYPE' }, { allowed: [...ALLOWED_CONTENT_TYPES] }));
  }
  if (!Number.isInteger(size) || size < 1) {
    throw new DomainError('El tamaño del documento no es válido.', 'VALIDATION_ERROR', violationDetails({ field: 'size', rule: 'INVALID_SIZE' }));
  }
  if (size > DOCS.maxBytes) {
    throw new DomainError('El documento excede el tamaño máximo.', 'DOCUMENT_TOO_LARGE', violationDetails({ field: 'size', rule: 'DOCUMENT_TOO_LARGE' }, { maxBytes: DOCS.maxBytes }));
  }
  return type;
}

// Días completos entre la fecha (YYYY-MM-DD, UTC) y `now`.
const ageInDays = (isoDate, now) => Math.floor((now.getTime() - Date.parse(`${isoDate}T00:00:00Z`)) / DAY_MS);
const isExpiredIssueDate = (isoDate, now) => ageInDays(isoDate, now) > DOCS.taxCertificateMaxAgeDays;

// Fecha de emisión que declara el solicitante: obligatoria donde aplica (constancia fiscal),
// real, no futura y de hace 90 días o menos. En los demás documentos se ignora (null).
export function issueDateFor(kind, issuedOn, now = new Date()) {
  if (!definitionOf(kind)?.issuedOn) return null;
  const value = typeof issuedOn === 'string' ? issuedOn.trim() : issuedOn;
  if (value == null || value === '') {
    throw new DomainError('Falta la fecha de emisión del documento.', 'VALIDATION_ERROR', violationDetails({ field: 'issuedOn', rule: 'REQUIRED' }));
  }
  if (!isIsoDate(value) || value > now.toISOString().slice(0, 10)) {
    throw new DomainError('La fecha de emisión del documento no es válida.', 'VALIDATION_ERROR', violationDetails({ field: 'issuedOn', rule: 'INVALID_DATE' }));
  }
  if (isExpiredIssueDate(value, now)) {
    throw new DomainError('El documento tiene más antigüedad de la permitida.', 'VALIDATION_ERROR', violationDetails({ field: 'issuedOn', rule: 'DOCUMENT_EXPIRED' }));
  }
  return value;
}

export const createUploadId = () => randomBytes(18).toString('base64url');
// Aleatorio y sin relación con la solicitud ni el archivo; el PDF ("raw") lleva su extensión.
export function createDocumentPublicId(resourceType) {
  const name = `${DOCS.folder}/${randomBytes(16).toString('hex')}`;
  return resourceType === 'raw' ? `${name}.pdf` : name;
}

// Permiso de carga (se guarda en la solicitud hasta confirmarlo o vencer).
export function newPendingUpload({ kind, branchIndex = null, contentType, size, issuedOn = null, now = new Date() }) {
  const { resourceType, format } = DOCS.contentTypes[contentType];
  return {
    uploadId: createUploadId(),
    kind,
    branchIndex: branchIndex ?? null,
    contentType,
    size,
    issuedOn,
    publicId: createDocumentPublicId(resourceType),
    resourceType,
    format,
    ticketIssuedAt: now,
    expiresAt: new Date(now.getTime() + DOCS.uploadTtlMs),
  };
}

export const isUploadLive = (upload, now) => new Date(upload.expiresAt).getTime() > now.getTime();

// Al pedir una carga: las vencidas salen y, si aún hay demasiadas, también las más viejas.
// Las que salen pasan a `discardedAssets` (tombstoneFor): su archivo, si llegó, se borra al
// cerrarse la ventana de la firma.
export function prunePendingUploads(pending = [], now = new Date()) {
  const live = pending.filter(upload => isUploadLive(upload, now));
  const overflow = Math.max(live.length - (DOCS.maxPendingUploads - 1), 0);
  const kept = live.slice(overflow);
  const discarded = pending.filter(upload => !kept.includes(upload));
  return { kept, discarded };
}

// Firma de PDF en los primeros bytes del archivo.
export const isPdfHeader = bytes => Buffer.from(bytes ?? []).subarray(0, 5).toString('latin1') === '%PDF-';

// El recurso que reporta la Admin API de Cloudinary contra la carga pedida.
// null si coincide; si no, la razón de UPLOAD_VERIFICATION_FAILED.
export function uploadMismatch(asset, upload) {
  if (!asset) return 'NOT_UPLOADED';
  if (asset.public_id !== upload.publicId || asset.resource_type !== upload.resourceType || asset.type !== 'authenticated') return 'TYPE_MISMATCH';
  // "raw" no trae formato: la extensión del public_id (fijada por la API) lo dice.
  const format = upload.resourceType === 'raw' ? (asset.format ?? upload.format) : asset.format;
  if (format !== upload.format) return 'FORMAT_MISMATCH';
  if (asset.bytes !== upload.size || asset.bytes > DOCS.maxBytes) return 'SIZE_MISMATCH';
  return null;
}

// Espacio cargado a partir de la carga confirmada y lo que reporta Cloudinary.
export function uploadedSlot(upload, asset, now = new Date()) {
  const slot = {
    kind: upload.kind,
    branchIndex: upload.branchIndex ?? null,
    status: 'UPLOADED',
    contentType: upload.contentType,
    publicId: upload.publicId,
    resourceType: upload.resourceType,
    format: upload.format,
    bytes: asset.bytes,
    uploadedAt: now,
  };
  if (upload.ticketIssuedAt) slot.ticketIssuedAt = upload.ticketIssuedAt;
  if (upload.issuedOn) slot.issuedOn = upload.issuedOn;
  return slot;
}

export const missingSlot = ({ kind, branchIndex }) => ({ kind, branchIndex: branchIndex ?? null, status: 'MISSING' });

// ---------- Envío ----------
// Rutas de los documentos obligatorios que faltan (persona, identificación y sucursales guardadas).
export function missingDocuments(application) {
  const slots = documentSlots(application.company?.personType ?? null, (application.branches ?? []).length, application.documents ?? []);
  return slots
    .filter(slot => slot.status !== 'UPLOADED' && isDocumentRequired(slot.kind, application))
    .map(slot => documentPath(slot.kind, slot.branchIndex));
}

// Documentos cargados que ya vencieron (constancia fiscal de más de 90 días al enviar).
export function documentViolations(application, now = new Date()) {
  return (application.documents ?? [])
    .filter(slot => slot.status === 'UPLOADED' && definitionOf(slot.kind)?.issuedOn)
    .filter(slot => !slot.issuedOn || !isIsoDate(slot.issuedOn) || isExpiredIssueDate(slot.issuedOn, now))
    .map(slot => ({ field: `${documentPath(slot.kind, slot.branchIndex)}.issuedOn`, rule: 'DOCUMENT_EXPIRED' }));
}

// ---------- Vista (sin public_id, formato interno ni URL) ----------
export function documentView(slot, application) {
  return {
    kind: slot.kind,
    branchIndex: slot.branchIndex ?? null,
    status: slot.status,
    required: isDocumentRequired(slot.kind, application),
    contentType: slot.contentType ?? null,
    bytes: slot.bytes ?? null,
    issuedOn: slot.issuedOn ?? null,
    uploadedAt: slot.uploadedAt ?? null,
  };
}

// ---------- Acceso de la revisión (PIC-146) ----------
// Registro de quién vio qué documento y cuándo (nunca la URL ni el public_id).
export const documentAccessRecord = ({ actorId, kind, branchIndex = null, at }) => ({
  actorId: String(actorId), kind, branchIndex: branchIndex ?? null, at,
});

export const deliveryExpiresAt = (now = new Date()) => new Date(now.getTime() + DOCS.deliveryTtlSeconds * 1000);

// ---------- Retención ----------
// Solicitudes cuyos archivos se borran: REJECTED hace más de 90 días (fecha del rechazo en el
// historial) y DRAFT sin cambios hace más de 30 (abandonados).
export function retentionCutoffs(now = new Date()) {
  return {
    rejectedBefore: new Date(now.getTime() - DOCS.retention.rejectedDays * DAY_MS),
    draftUpdatedBefore: new Date(now.getTime() - DOCS.retention.abandonedDraftDays * DAY_MS),
  };
}

export function isDueForDocumentPurge(application, now = new Date()) {
  const { rejectedBefore, draftUpdatedBefore } = retentionCutoffs(now);
  if (application.status === 'REJECTED') {
    const rejected = [...(application.statusHistory ?? [])].reverse().find(entry => entry.status === 'REJECTED');
    const at = new Date(rejected?.at ?? application.updatedAt);
    return at.getTime() < rejectedBefore.getTime();
  }
  if (application.status === 'DRAFT') return new Date(application.updatedAt).getTime() < draftUpdatedBefore.getTime();
  return false;
}

// Archivos en uso (cargados y cargas pendientes) que la retención reclama como descartados,
// sin repetir los que ya están en `discardedAssets`.
export function claimableAssets(application, now = new Date()) {
  const seen = new Set((application.discardedAssets ?? []).map(entry => entry.publicId));
  return [...(application.documents ?? []).filter(slot => slot.publicId), ...(application.pendingUploads ?? [])]
    .filter(asset => asset.publicId && !seen.has(asset.publicId) && seen.add(asset.publicId))
    .map(asset => tombstoneFor(asset, now));
}
