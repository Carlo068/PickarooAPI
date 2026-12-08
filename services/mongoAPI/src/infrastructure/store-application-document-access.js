// ============================================================
// LECTURA DE LOS DOCUMENTOS DE UNA SOLICITUD PARA LA REVISIÓN (PIC-145, la usa PIC-146)
//
// Sin operación GraphQL propia: PIC-146 la llama desde sus resolvers de ADMIN, después de
// verificar el permiso. Cada llamada deja primero el registro de acceso (quién, cuándo,
// qué documento) en la solicitud (`documentAccessLog`, los 500 más recientes) y en la
// bitácora (STORE_APPLICATION_DOCUMENT_ACCESSED); sin registro no hay URL. La URL es de
// la API de descarga de Cloudinary, firmada, y vence en 5 minutos. Ni la URL ni el
// public_id van al registro, a la bitácora ni a los logs.
// ============================================================

import { DomainError } from '../domain/errors.js';
import { STORE_APPLICATION_CONFIG as CONFIG } from '../domain/store-application-config.js';
import { deliveryExpiresAt, documentAccessRecord, slotKey } from '../domain/store-application-documents.js';
import { documentsUnavailableError } from './store-application-storage.js';
import { storeApplicationDocumentAccessedEvent } from './security-events.js';

/** Builds the reviewer-side document access (signed URL plus access log). */
export function createStoreApplicationDocumentAccess({ StoreApplication, storage, emitEvent, clock = () => new Date() }) {
  // Registra el acceso en la solicitud. Lanza SERVICE_UNAVAILABLE si no se pudo guardar.
  async function recordDocumentAccess(application, { actorId, kind, branchIndex = null, at }) {
    const record = documentAccessRecord({ actorId, kind, branchIndex, at });
    try {
      await StoreApplication.updateOne(
        { _id: application._id },
        { $push: { documentAccessLog: { $each: [record], $slice: -CONFIG.documents.accessLogMax } } },
      );
    } catch {
      throw documentsUnavailableError();
    }
    return record;
  }

  /**
   * Signed, short-lived (≤ 5 min) download URL of one uploaded document, for an authorized reviewer.
   * `actor` is the reviewer ({ id, role }); the caller checks the permission first.
   */
  async function signedDocumentUrl(application, kind, branchIndex = null, { actor, ctx = {} } = {}) {
    if (!storage) throw documentsUnavailableError();
    if (!actor?.id) throw new DomainError('Se requiere una sesión para ver los documentos.', 'UNAUTHENTICATED');
    const slot = (application.documents ?? []).find(s => (
      slotKey(s.kind, s.branchIndex) === slotKey(kind, branchIndex) && s.status === 'UPLOADED' && s.publicId
    ));
    if (!slot) throw new DomainError('La solicitud no tiene ese documento.', 'DOCUMENT_NOT_UPLOADED', { kind, branchIndex: branchIndex ?? null });

    const now = clock();
    const expiresAt = deliveryExpiresAt(now);
    const record = await recordDocumentAccess(application, { actorId: actor.id, kind, branchIndex, at: now });
    emitEvent(storeApplicationDocumentAccessedEvent({
      applicationId: application._id, actorId: actor.id, actorRole: actor.role ?? null, kind, branchIndex,
    }), ctx);
    return { url: storage.signedDeliveryUrl(slot, expiresAt), expiresAt, access: record };
  }

  return { signedDocumentUrl, recordDocumentAccess };
}
