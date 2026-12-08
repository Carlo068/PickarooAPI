// ============================================================
// RETENCIÓN DE LOS DOCUMENTOS DE ALTA DE TIENDA (PIC-145)
//
// 1. Solicitudes vencidas: REJECTED hace más de 90 días (fecha del rechazo en el historial) y
//    borradores (DRAFT) sin cambios hace más de 30. Primero se RECLAMAN con una escritura
//    condicionada a la revisión y al estado leídos: los espacios vuelven a MISSING, se vacían
//    las cargas pendientes, sus archivos pasan a `discardedAssets` y queda `documentsPurgedAt`.
//    Si la solicitud cambió entre la lectura y el reclamo (se guardó, se envió), no se borra nada.
// 2. `discardedAssets` de cualquier solicitud cuyo `notBefore` ya pasó: se borran (como image y
//    como raw) y se quitan con $pull solo las entradas borradas; nunca se reescribe la lista, así
//    que una entrada que otra petición agregue mientras tanto se conserva.
// 3. Huérfanos: archivos de la carpeta privada (image y raw, type authenticated) con más de 2 h que
//    ninguna solicitud referencia (cargas pedidas antes de que existiera el registro, subidas con
//    otro tipo de recurso...). Por páginas, con tope por corrida.
// Con `dryRun` solo cuenta: no borra ni escribe nada.
// Lo corre `npm run store-applications:purge-documents` (purge-store-application-documents.js);
// en Render, como Cron Job (README). Nunca registra public_ids ni URLs: solo conteos.
// ============================================================

import { STORE_APPLICATION_CONFIG as CONFIG } from '../domain/store-application-config.js';
import { claimableAssets, isDueForDocumentPurge, isTombstoneDue, missingSlot, retentionCutoffs } from '../domain/store-application-documents.js';
import { documentsUnavailableError } from './store-application-storage.js';

const DOCS = CONFIG.documents;
const PROJECTION = { status: 1, statusHistory: 1, updatedAt: 1, revision: 1, documents: 1, pendingUploads: 1, discardedAssets: 1 };

/** Deletes the stored documents that the retention policy no longer allows to keep. Returns counts only. */
export async function purgeStoreApplicationDocuments({ StoreApplication, storage, now = new Date(), dryRun = false }) {
  if (!storage && !dryRun) throw documentsUnavailableError();
  const { draftUpdatedBefore } = retentionCutoffs(now);
  const hasAssets = {
    $or: [{ 'documents.publicId': { $exists: true } }, { 'pendingUploads.0': { $exists: true } }, { 'discardedAssets.0': { $exists: true } }],
  };
  // REJECTED: la fecha del rechazo se revisa aquí (isDueForDocumentPurge); son pocas.
  const candidates = await StoreApplication.find({
    $and: [
      { $or: [{ status: 'REJECTED' }, { status: 'DRAFT', updatedAt: { $lt: draftUpdatedBefore } }, { 'discardedAssets.0': { $exists: true } }] },
      hasAssets,
    ],
  }, PROJECTION, { lean: true });

  const summary = {
    dryRun, applications: 0, purgedApplications: 0, assets: 0, deleted: 0, failed: 0, skipped: 0, orphans: 0, orphansDeleted: 0,
  };
  for (const app of candidates) {
    const due = isDueForDocumentPurge(app, now);
    const claimed = due ? claimableAssets(app, now) : [];
    const pending = [...(app.discardedAssets ?? []), ...claimed].filter(entry => isTombstoneDue(entry, now));
    if (!claimed.length && !pending.length) continue;
    summary.applications += 1;
    if (due) summary.purgedApplications += 1;
    summary.assets += pending.length;
    if (dryRun) continue;

    if (due) {
      // Reclamo: solo si nadie guardó, envió ni movió la solicitud desde la lectura.
      const claim = await StoreApplication.updateOne(
        { _id: app._id, revision: app.revision, status: app.status },
        {
          $set: { documents: (app.documents ?? []).map(missingSlot), pendingUploads: [], documentsPurgedAt: now },
          $push: { discardedAssets: { $each: claimed } },
          $inc: { revision: 1 },
        },
      );
      if (!claim.matchedCount) {
        summary.skipped += 1;
        summary.assets -= pending.length;
        continue;
      }
    }
    await deleteAndPull(StoreApplication, storage, app._id, pending, summary);
  }

  await purgeOrphans(StoreApplication, storage, now, dryRun, summary);
  return summary;
}

async function deleteAndPull(StoreApplication, storage, applicationId, entries, summary) {
  const deleted = [];
  for (const entry of entries) {
    try {
      await storage.deleteEverywhere(entry.publicId);
      deleted.push(entry.publicId);
      summary.deleted += 1;
    } catch {
      summary.failed += 1; // la entrada se queda para la siguiente corrida
    }
  }
  if (deleted.length) await StoreApplication.updateOne({ _id: applicationId }, { $pull: { discardedAssets: { publicId: { $in: deleted } } } });
}

// Archivos de la carpeta privada que ninguna solicitud referencia (documento, carga pendiente o descartado).
async function purgeOrphans(StoreApplication, storage, now, dryRun, summary) {
  if (!storage) return; // la simulación sin Cloudinary no puede listar
  const { orphanMinAgeMs, orphanPageSize, orphanMaxPages, orphanMaxDeletes } = DOCS.retention;
  const olderThan = now.getTime() - orphanMinAgeMs;
  for (const resourceType of ['image', 'raw']) {
    let cursor = null;
    for (let page = 0; page < orphanMaxPages && summary.orphans < orphanMaxDeletes; page += 1) {
      const result = await storage.listAssets(resourceType, { prefix: `${DOCS.folder}/`, cursor, pageSize: orphanPageSize });
      const old = result.assets.filter(asset => new Date(asset.created_at).getTime() < olderThan).map(asset => asset.public_id);
      if (old.length) {
        const referenced = new Set();
        const owners = await StoreApplication.find({
          $or: [{ 'documents.publicId': { $in: old } }, { 'pendingUploads.publicId': { $in: old } }, { 'discardedAssets.publicId': { $in: old } }],
        }, { documents: 1, pendingUploads: 1, discardedAssets: 1 }, { lean: true });
        for (const owner of owners) {
          for (const item of [...(owner.documents ?? []), ...(owner.pendingUploads ?? []), ...(owner.discardedAssets ?? [])]) referenced.add(item.publicId);
        }
        for (const publicId of old.filter(id => !referenced.has(id))) {
          if (summary.orphans >= orphanMaxDeletes) break;
          summary.orphans += 1;
          if (dryRun) continue;
          try {
            await storage.deleteAsset({ publicId, resourceType });
            summary.orphansDeleted += 1;
          } catch {
            summary.failed += 1;
          }
        }
      }
      cursor = result.cursor;
      if (!cursor) break;
    }
  }
}
