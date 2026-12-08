// Reglas puras de los documentos de alta de tienda (domain/store-application-documents.js, PIC-145):
// espacios, tipo y tamaño, fecha de la constancia fiscal, comprobación del archivo subido,
// faltantes y vencidos al enviar, vista sin public_id y selección de la retención.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError } from '../../src/domain/errors.js';
import {
  assertDocumentFile, assertDocumentTarget, claimableAssets, documentAccessRecord, documentSlots, documentView, documentViolations,
  deliveryExpiresAt, documentsDroppedWarnings, droppedDocumentSlots, isDocumentRequired, isDueForDocumentPurge, isPdfHeader, isTombstoneDue,
  issueDateFor, missingDocuments, newPendingUpload, prunePendingUploads, tombstoneFor, uploadMismatch, uploadedSlot,
} from '../../src/domain/store-application-documents.js';
import { NOW, uploadedDocuments } from '../support/store-application-fixture.js';

const DAY = 24 * 60 * 60_000;
const expectError = (fn, code, check = () => {}) => assert.throws(fn, e => {
  assert.ok(e instanceof DomainError);
  assert.equal(e.extensions.code, code, JSON.stringify(e.extensions));
  check(e.extensions);
  return true;
});

describe('espacios', () => {
  test('conservan lo cargado y descartan los archivos de los espacios que desaparecen', async () => {
    const moral = await uploadedDocuments('MORAL', 2);
    const fisica = documentSlots('FISICA', 1, moral);
    assert.ok(fisica.every(s => s.status === 'UPLOADED' && s.publicId));
    const dropped = droppedDocumentSlots(moral, fisica);
    assert.deepEqual(dropped.map(s => `${s.kind}${s.branchIndex ?? ''}`).sort(), ['BRANCH_ADDRESS_PROOF1', 'INCORPORATION_DEED', 'POWER_OF_ATTORNEY', 'SANITARY_PERMIT1']);
    assert.deepEqual(documentsDroppedWarnings(dropped.filter(s => s.kind === 'SANITARY_PERMIT')), [{ code: 'DOCUMENTS_DROPPED', field: 'documents.SANITARY_PERMIT[1]' }]);
  });

  test('obligatorios: el reverso no con pasaporte; el comprobante de sucursal nunca', () => {
    const passport = { legalRepresentative: { idDocument: { type: 'PASSPORT' } } };
    assert.equal(isDocumentRequired('ID_BACK', {}), true);
    assert.equal(isDocumentRequired('ID_BACK', passport), false);
    assert.equal(isDocumentRequired('ID_FRONT', passport), true);
    assert.equal(isDocumentRequired('BRANCH_ADDRESS_PROOF', {}), false);
  });

  test('el destino debe existir para el tipo de persona y las sucursales', () => {
    const app = { company: { personType: 'MORAL' }, branches: [{}] };
    assert.doesNotThrow(() => assertDocumentTarget(app, 'POWER_OF_ATTORNEY', null));
    assert.doesNotThrow(() => assertDocumentTarget(app, 'BRANCH_ADDRESS_PROOF', 0));
    expectError(() => assertDocumentTarget(app, 'BRANCH_ADDRESS_PROOF', 1), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_BRANCH_INDEX'));
    expectError(() => assertDocumentTarget({ company: { personType: 'FISICA' }, branches: [] }, 'POWER_OF_ATTORNEY', null), 'VALIDATION_ERROR', ext => assert.equal(ext.field, 'kind'));
    // Sin tipo de persona aún, solo los comunes.
    expectError(() => assertDocumentTarget({ branches: [] }, 'INCORPORATION_DEED', null), 'VALIDATION_ERROR');
    expectError(() => assertDocumentTarget(app, 'NOPE', null), 'VALIDATION_ERROR');
  });
});

describe('una carga', () => {
  test('tipo y tamaño: PDF, JPEG o PNG hasta 10 MB exactos', () => {
    assert.equal(assertDocumentFile({ contentType: ' Image/PNG ', size: 1 }), 'image/png');
    assert.equal(assertDocumentFile({ contentType: 'application/pdf', size: 10 * 1024 * 1024 }), 'application/pdf');
    expectError(() => assertDocumentFile({ contentType: 'image/webp', size: 1 }), 'INVALID_DOCUMENT_TYPE', ext => assert.equal(ext.field, 'contentType'));
    expectError(() => assertDocumentFile({ contentType: 'application/pdf', size: 10 * 1024 * 1024 + 1 }), 'DOCUMENT_TOO_LARGE', ext => {
      assert.deepEqual(ext, { code: 'DOCUMENT_TOO_LARGE', field: 'size', maxBytes: 10 * 1024 * 1024, violations: [{ field: 'size', rule: 'DOCUMENT_TOO_LARGE' }] });
    });
    expectError(() => assertDocumentFile({ contentType: 'application/pdf', size: 1.5 }), 'VALIDATION_ERROR');
  });

  test('fecha de la constancia: obligatoria, real, no futura y de 90 días o menos; en los demás se ignora', () => {
    assert.equal(issueDateFor('TAX_STATUS_CERTIFICATE', '2026-09-09', NOW), '2026-09-09'); // 90 días
    expectError(() => issueDateFor('TAX_STATUS_CERTIFICATE', '2026-09-08', NOW), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'DOCUMENT_EXPIRED'));
    expectError(() => issueDateFor('TAX_STATUS_CERTIFICATE', '2026-02-30', NOW), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_DATE'));
    expectError(() => issueDateFor('TAX_STATUS_CERTIFICATE', '  ', NOW), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'REQUIRED'));
    assert.equal(issueDateFor('ID_FRONT', '1999-01-01', NOW), null);
  });

  test('el permiso: id y public_id aleatorios, PDF como raw con extensión, imagen con su formato', () => {
    const pdf = newPendingUpload({ kind: 'BANK_STATEMENT', contentType: 'application/pdf', size: 10, now: NOW });
    const png = newPendingUpload({ kind: 'ID_FRONT', contentType: 'image/png', size: 10, now: NOW });
    assert.equal(pdf.resourceType, 'raw');
    assert.ok(pdf.publicId.endsWith('.pdf'));
    assert.deepEqual([png.resourceType, png.format], ['image', 'png']);
    assert.notEqual(pdf.publicId, png.publicId);
    assert.match(pdf.uploadId, /^[A-Za-z0-9_-]{24}$/);
    assert.equal(pdf.expiresAt.getTime() - NOW.getTime(), 10 * 60_000);
  });

  test('las cargas vencidas y las que sobran salen', () => {
    const at = minutes => ({ uploadId: String(minutes), publicId: `p${minutes}`, resourceType: 'raw', expiresAt: new Date(NOW.getTime() + minutes * 60_000) });
    const { kept, discarded } = prunePendingUploads([at(-1), ...Array.from({ length: 10 }, (_, i) => at(i + 1))], NOW);
    assert.equal(kept.length, 9);
    assert.deepEqual(discarded.map(a => a.publicId), ['p-1', 'p1']);
  });

  test('descartados: se vuelven a borrar al cerrarse la ventana de la firma (65 min desde el permiso)', () => {
    const upload = newPendingUpload({ kind: 'BANK_STATEMENT', contentType: 'application/pdf', size: 9, now: NOW });
    const later = new Date(NOW.getTime() + 20 * 60_000);
    const entry = tombstoneFor(upload, later);
    assert.deepEqual(entry, { publicId: upload.publicId, resourceType: 'raw', notBefore: new Date(NOW.getTime() + 65 * 60_000) });
    assert.equal(isTombstoneDue(entry, later), false);
    assert.equal(isTombstoneDue(entry, new Date(NOW.getTime() + 65 * 60_000)), true);
    // Sin permiso conocido (o ya fuera de la ventana): enseguida.
    assert.equal(tombstoneFor({ publicId: 'x', resourceType: 'image' }, later).notBefore.getTime(), later.getTime());
    assert.equal(tombstoneFor(upload, new Date(NOW.getTime() + 2 * 60 * 60_000)).notBefore.getTime(), NOW.getTime() + 2 * 60 * 60_000);
  });

  test('firma de PDF', () => {
    assert.equal(isPdfHeader(Buffer.from('%PDF-1.4 rest')), true);
    assert.equal(isPdfHeader(Buffer.from('%PDF')), false);
    assert.equal(isPdfHeader(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d])), false);
    assert.equal(isPdfHeader(null), false);
  });

  test('el archivo de Cloudinary contra la carga pedida', () => {
    const upload = newPendingUpload({ kind: 'ID_FRONT', contentType: 'image/jpeg', size: 500, now: NOW });
    const asset = { public_id: upload.publicId, resource_type: 'image', type: 'authenticated', format: 'jpg', bytes: 500 };
    assert.equal(uploadMismatch(asset, upload), null);
    assert.equal(uploadMismatch(null, upload), 'NOT_UPLOADED');
    assert.equal(uploadMismatch({ ...asset, type: 'upload' }, upload), 'TYPE_MISMATCH');
    assert.equal(uploadMismatch({ ...asset, resource_type: 'raw' }, upload), 'TYPE_MISMATCH');
    assert.equal(uploadMismatch({ ...asset, public_id: 'otro' }, upload), 'TYPE_MISMATCH');
    assert.equal(uploadMismatch({ ...asset, format: 'png' }, upload), 'FORMAT_MISMATCH');
    assert.equal(uploadMismatch({ ...asset, bytes: 501 }, upload), 'SIZE_MISMATCH');
    const pdf = newPendingUpload({ kind: 'BANK_STATEMENT', contentType: 'application/pdf', size: 9, now: NOW });
    assert.equal(uploadMismatch({ public_id: pdf.publicId, resource_type: 'raw', type: 'authenticated', bytes: 9 }, pdf), null);
  });
});

describe('envío, vista y acceso', () => {
  test('faltantes por tipo de persona y sucursal; la constancia vencida es DOCUMENT_EXPIRED', async () => {
    const app = { company: { personType: 'FISICA' }, branches: [{}, {}], documents: await uploadedDocuments('FISICA', 1) };
    assert.deepEqual(missingDocuments(app), ['documents.SANITARY_PERMIT[1]']);
    assert.deepEqual(documentViolations(app, NOW), []);
    const later = new Date(NOW.getTime() + 81 * DAY); // emitida el 2026-11-28: 91 días después
    assert.deepEqual(documentViolations(app, later), [{ field: 'documents.TAX_STATUS_CERTIFICATE.issuedOn', rule: 'DOCUMENT_EXPIRED' }]);
  });

  test('la vista no trae public_id, formato interno ni URL', () => {
    const upload = newPendingUpload({ kind: 'BANK_STATEMENT', contentType: 'application/pdf', size: 9, now: NOW });
    const view = documentView(uploadedSlot(upload, { bytes: 9 }, NOW), {});
    assert.deepEqual(view, { kind: 'BANK_STATEMENT', branchIndex: null, status: 'UPLOADED', required: true, contentType: 'application/pdf', bytes: 9, issuedOn: null, uploadedAt: NOW });
  });

  test('registro de acceso y vencimiento de la URL (5 minutos)', () => {
    assert.deepEqual(documentAccessRecord({ actorId: 42, kind: 'ID_FRONT', at: NOW }), { actorId: '42', kind: 'ID_FRONT', branchIndex: null, at: NOW });
    assert.equal(deliveryExpiresAt(NOW).getTime() - NOW.getTime(), 5 * 60_000);
  });
});

describe('retención', () => {
  const ago = days => new Date(NOW.getTime() - days * DAY);
  test('REJECTED hace más de 90 días (por el historial) y DRAFT sin cambios hace más de 30', () => {
    const rejected = days => ({ status: 'REJECTED', updatedAt: NOW, statusHistory: [{ status: 'DRAFT', at: ago(200) }, { status: 'REJECTED', at: ago(days) }] });
    assert.equal(isDueForDocumentPurge(rejected(91), NOW), true);
    assert.equal(isDueForDocumentPurge(rejected(89), NOW), false);
    assert.equal(isDueForDocumentPurge({ status: 'DRAFT', updatedAt: ago(31) }, NOW), true);
    assert.equal(isDueForDocumentPurge({ status: 'DRAFT', updatedAt: ago(29) }, NOW), false);
    for (const status of ['SUBMITTED', 'IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED']) assert.equal(isDueForDocumentPurge({ status, updatedAt: ago(400) }, NOW), false);
  });

  test('lo que reclama la retención: cargados y pendientes que aún no están descartados', () => {
    const app = {
      documents: [{ kind: 'ID_FRONT', status: 'UPLOADED', publicId: 'a', resourceType: 'image' }, { kind: 'ID_BACK', status: 'MISSING' }],
      pendingUploads: [{ publicId: 'b', resourceType: 'raw' }, { publicId: 'c', resourceType: 'raw' }],
      discardedAssets: [{ publicId: 'c', resourceType: 'raw' }],
    };
    assert.deepEqual(claimableAssets(app, NOW), [
      { publicId: 'a', resourceType: 'image', notBefore: NOW },
      { publicId: 'b', resourceType: 'raw', notBefore: NOW },
    ]);
  });
});
