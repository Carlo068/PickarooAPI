// Retención de documentos (infrastructure/store-application-document-retention.js, PIC-145) con un
// Cloudinary falso y una colección en memoria: reclamo condicionado antes de borrar, $pull solo de
// lo borrado, ventana de la firma, huérfanos de la carpeta privada y simulación.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { purgeStoreApplicationDocuments } from '../../src/infrastructure/store-application-document-retention.js';
import { NOW, uploadedDocuments } from '../support/store-application-fixture.js';

const DAY = 24 * 60 * 60_000;
const ago = days => new Date(NOW.getTime() - days * DAY);
const FOLDER = 'pickaroo/private/store-applications';
const clone = value => structuredClone(value);

// Lo justo de MongoDB: find devuelve los candidatos (el filtro real lo resuelve MongoDB; aquí se
// distingue la búsqueda de dueños de los huérfanos), updateOne aplica $set/$push/$pull/$inc
// condicionado por _id, revision y status.
function collection(apps) {
  const updates = [];
  const queries = [];
  return {
    apps,
    updates,
    queries,
    beforeUpdate: null,
    async find(filter) {
      queries.push(filter);
      if (filter.$and) return clone(apps.filter(a => a.candidate !== false));
      const ids = filter.$or.flatMap(cond => Object.values(cond)[0].$in);
      return clone(apps.filter(a => [...(a.documents ?? []), ...(a.pendingUploads ?? []), ...(a.discardedAssets ?? [])].some(x => ids.includes(x.publicId))));
    },
    async updateOne(filter, update) {
      if (this.beforeUpdate) { const hook = this.beforeUpdate; this.beforeUpdate = null; hook(); }
      updates.push({ filter, update });
      const doc = apps.find(a => a._id === filter._id
        && (filter.revision === undefined || a.revision === filter.revision)
        && (filter.status === undefined || a.status === filter.status));
      if (!doc) return { matchedCount: 0 };
      Object.assign(doc, clone(update.$set ?? {}));
      for (const [k, v] of Object.entries(update.$push ?? {})) doc[k] = [...(doc[k] ?? []), ...clone(v.$each)];
      for (const [k, v] of Object.entries(update.$pull ?? {})) doc[k] = (doc[k] ?? []).filter(x => !v.publicId.$in.includes(x.publicId));
      for (const [k, v] of Object.entries(update.$inc ?? {})) doc[k] += v;
      return { matchedCount: 1 };
    },
  };
}

function fakeStorage({ failing = [], listed = { image: [], raw: [] }, pageSize = 2 } = {}) {
  const deleted = [];
  const orphanDeletes = [];
  return {
    deleted,
    orphanDeletes,
    async deleteEverywhere(publicId) {
      if (failing.includes(publicId)) throw new Error('down');
      deleted.push(publicId);
    },
    async deleteAsset({ publicId, resourceType }) { orphanDeletes.push(`${resourceType}:${publicId}`); },
    async listAssets(resourceType, { cursor }) {
      const start = Number(cursor ?? 0);
      const all = listed[resourceType];
      const next = start + pageSize < all.length ? String(start + pageSize) : null;
      return { assets: all.slice(start, start + pageSize), cursor: next };
    },
  };
}

async function apps() {
  const docs = await uploadedDocuments('FISICA', 1);
  const withAssets = prefix => docs.map(d => ({ ...d, publicId: `${FOLDER}/${prefix}-${d.kind}${d.branchIndex ?? ''}` }));
  return [
    { _id: 'rejectedOld', status: 'REJECTED', revision: 4, updatedAt: NOW, statusHistory: [{ status: 'REJECTED', at: ago(91) }], documents: withAssets('ro'), pendingUploads: [{ publicId: `${FOLDER}/ro-pending`, resourceType: 'raw' }], discardedAssets: [] },
    { _id: 'rejectedNew', status: 'REJECTED', revision: 4, updatedAt: ago(200), statusHistory: [{ status: 'REJECTED', at: ago(10) }], documents: withAssets('rn'), discardedAssets: [] },
    { _id: 'draftOld', status: 'DRAFT', revision: 2, updatedAt: ago(31), statusHistory: [], documents: withAssets('do'), discardedAssets: [] },
    {
      _id: 'submitted', status: 'SUBMITTED', revision: 7, updatedAt: ago(100), statusHistory: [], documents: withAssets('su'),
      discardedAssets: [{ publicId: `${FOLDER}/su-old`, resourceType: 'raw', notBefore: ago(1) }, { publicId: `${FOLDER}/su-window`, resourceType: 'raw', notBefore: new Date(NOW.getTime() + 60_000) }],
    },
  ];
}

const byId = (list, id) => list.find(a => a._id === id);

test('reclama y luego borra REJECTED > 90 días y DRAFT > 30 días; de las demás solo los descartados vencidos', async () => {
  const col = collection(await apps());
  const storage = fakeStorage();
  const summary = await purgeStoreApplicationDocuments({ StoreApplication: col, storage, now: NOW });
  const groups = new Set(storage.deleted.map(id => id.slice(FOLDER.length + 1, FOLDER.length + 3)));
  assert.deepEqual([...groups].sort(), ['do', 'ro', 'su']);
  assert.ok(storage.deleted.includes(`${FOLDER}/ro-pending`));
  assert.deepEqual(storage.deleted.filter(id => id.includes('/su-')), [`${FOLDER}/su-old`]); // la ventana aún abierta se respeta
  assert.equal(summary.purgedApplications, 2);
  assert.equal(summary.deleted, storage.deleted.length);
  assert.equal(summary.failed, 0);

  const ro = byId(col.apps, 'rejectedOld');
  assert.ok(ro.documents.every(d => d.status === 'MISSING' && !d.publicId));
  assert.deepEqual(ro.pendingUploads, []);
  assert.deepEqual(ro.discardedAssets, []);
  assert.equal(ro.revision, 5);
  assert.equal(ro.documentsPurgedAt.getTime(), NOW.getTime());
  // El reclamo va antes del borrado, condicionado a revisión y estado.
  const claim = col.updates.find(u => u.filter._id === 'rejectedOld');
  assert.deepEqual(claim.filter, { _id: 'rejectedOld', revision: 4, status: 'REJECTED' });
  assert.ok(claim.update.$push.discardedAssets.$each.length > 0);
  const su = byId(col.apps, 'submitted');
  assert.deepEqual(su.discardedAssets.map(d => d.publicId), [`${FOLDER}/su-window`]);
  assert.ok(su.documents.every(d => d.status === 'UPLOADED'));
  assert.ok(byId(col.apps, 'rejectedNew').documents.every(d => d.status === 'UPLOADED'));
});

test('si la solicitud se guarda o se envía entre la lectura y el reclamo, no se borra nada de ella', async () => {
  const col = collection(await apps());
  const storage = fakeStorage();
  col.beforeUpdate = () => { // llega antes que el primer reclamo (rejectedOld)
    const ro = byId(col.apps, 'rejectedOld');
    ro.revision += 1;
  };
  const draft = byId(col.apps, 'draftOld');
  const original = col.updateOne.bind(col);
  col.updateOne = async (filter, update) => {
    if (filter._id === 'draftOld' && filter.revision !== undefined) draft.status = 'SUBMITTED'; // se envió en medio
    return original(filter, update);
  };
  const summary = await purgeStoreApplicationDocuments({ StoreApplication: col, storage, now: NOW });
  assert.equal(summary.skipped, 2);
  assert.ok(!storage.deleted.some(id => id.includes('/ro-') || id.includes('/do-')));
  assert.ok(byId(col.apps, 'rejectedOld').documents.every(d => d.status === 'UPLOADED'));
  assert.ok(byId(col.apps, 'draftOld').documents.every(d => d.status === 'UPLOADED'));
});

test('solo se quitan con $pull las entradas borradas: un fallo se queda y una entrada concurrente sobrevive', async () => {
  const col = collection(await apps());
  const storage = fakeStorage({ failing: [`${FOLDER}/do-ID_FRONT`] });
  const draft = byId(col.apps, 'draftOld');
  const original = col.updateOne.bind(col);
  col.updateOne = async (filter, update) => {
    // Otra petición descarta un archivo mientras la retención borra.
    if (filter._id === 'draftOld' && update.$pull) draft.discardedAssets.push({ publicId: `${FOLDER}/concurrent`, resourceType: 'image', notBefore: NOW });
    return original(filter, update);
  };
  const summary = await purgeStoreApplicationDocuments({ StoreApplication: col, storage, now: NOW });
  assert.equal(summary.failed, 1);
  assert.deepEqual(draft.discardedAssets.map(d => d.publicId).sort(), [`${FOLDER}/concurrent`, `${FOLDER}/do-ID_FRONT`]);
  const pull = col.updates.find(u => u.filter._id === 'draftOld' && u.update.$pull);
  assert.ok(!pull.update.$pull.discardedAssets.publicId.$in.includes(`${FOLDER}/do-ID_FRONT`));
  assert.ok(col.updates.every(u => !u.update.$set?.discardedAssets)); // nunca se reescribe la lista
});

test('huérfanos: archivos de la carpeta privada con más de 2 h que nadie referencia, por páginas y con tope', async () => {
  const col = collection(await apps());
  const old = ago(1).toISOString();
  const listed = {
    image: [
      { public_id: `${FOLDER}/orphan-1`, created_at: old },
      { public_id: `${FOLDER}/su-ID_FRONT`, created_at: old }, // en uso
      { public_id: `${FOLDER}/orphan-young`, created_at: new Date(NOW.getTime() - 60 * 60_000).toISOString() },
    ],
    raw: [{ public_id: `${FOLDER}/su-window`, created_at: old }, { public_id: `${FOLDER}/orphan-2.pdf`, created_at: old }],
  };
  const storage = fakeStorage({ listed });
  const summary = await purgeStoreApplicationDocuments({ StoreApplication: col, storage, now: NOW });
  assert.deepEqual(storage.orphanDeletes, [`image:${FOLDER}/orphan-1`, `raw:${FOLDER}/orphan-2.pdf`]);
  assert.equal(summary.orphans, 2);
  assert.equal(summary.orphansDeleted, 2);
});

test('simulación: cuenta sin borrar ni escribir (sin Cloudinary, sin huérfanos); sin Cloudinary no corre de verdad', async () => {
  const col = collection(await apps());
  const summary = await purgeStoreApplicationDocuments({ StoreApplication: col, storage: null, now: NOW, dryRun: true });
  assert.equal(summary.dryRun, true);
  assert.equal(summary.applications, 3);
  assert.equal(summary.purgedApplications, 2);
  assert.ok(summary.assets > 0);
  assert.equal(summary.deleted, 0);
  assert.deepEqual(col.updates, []);

  const listed = { image: [{ public_id: `${FOLDER}/orphan-1`, created_at: ago(1).toISOString() }], raw: [] };
  const storage = fakeStorage({ listed });
  const withStorage = await purgeStoreApplicationDocuments({ StoreApplication: collection(await apps()), storage, now: NOW, dryRun: true });
  assert.equal(withStorage.orphans, 1);
  assert.deepEqual(storage.deleted, []);
  assert.deepEqual(storage.orphanDeletes, []);

  await assert.rejects(
    purgeStoreApplicationDocuments({ StoreApplication: col, storage: null, now: NOW }),
    e => e.extensions.service === 'STORE_APPLICATION_DOCUMENTS',
  );
});
