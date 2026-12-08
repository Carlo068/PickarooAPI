// Lectura de documentos para la revisión (infrastructure/store-application-document-access.js, PIC-145):
// URL firmada de 5 minutos y registro de acceso (quién, cuándo, qué) antes de entregarla.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStoreApplicationDocumentAccess } from '../../src/infrastructure/store-application-document-access.js';
import { NOW, uploadedDocuments } from '../support/store-application-fixture.js';

async function fixture({ storage = true, failLog = false } = {}) {
  const updates = [];
  const events = [];
  const signed = [];
  const application = { _id: 'app1', status: 'SUBMITTED', documents: await uploadedDocuments('MORAL', 1) };
  const access = createStoreApplicationDocumentAccess({
    StoreApplication: {
      async updateOne(filter, update) {
        if (failLog) throw new Error('mongo down');
        updates.push({ filter, update });
        return { matchedCount: 1 };
      },
    },
    storage: storage ? {
      signedDeliveryUrl(asset, until) { signed.push({ asset, until }); return `https://api.cloudinary.test/download?sig=1&exp=${until.getTime()}`; },
    } : null,
    emitEvent: (event, ctx) => events.push({ event, ctx }),
    clock: () => NOW,
  });
  return { access, application, updates, events, signed };
}

const actor = { id: 'admin1', role: 'ADMIN' };

test('URL firmada de 5 minutos del documento cargado, con registro de acceso y evento sin URL ni public_id', async () => {
  const f = await fixture();
  const permit = f.application.documents.find(d => d.kind === 'SANITARY_PERMIT');
  const result = await f.access.signedDocumentUrl(f.application, 'SANITARY_PERMIT', 0, { actor, ctx: { ip: '1.2.3.4' } });
  assert.equal(result.expiresAt.getTime() - NOW.getTime(), 5 * 60_000);
  assert.equal(f.signed[0].asset.publicId, permit.publicId);
  assert.equal(f.signed[0].until.getTime(), result.expiresAt.getTime());
  assert.deepEqual(result.access, { actorId: 'admin1', kind: 'SANITARY_PERMIT', branchIndex: 0, at: NOW });

  assert.deepEqual(f.updates, [{
    filter: { _id: 'app1' },
    update: { $push: { documentAccessLog: { $each: [{ actorId: 'admin1', kind: 'SANITARY_PERMIT', branchIndex: 0, at: NOW }], $slice: -500 } } },
  }]);
  const [{ event, ctx }] = f.events;
  assert.equal(event.type, 'STORE_APPLICATION_DOCUMENT_ACCESSED');
  assert.equal(event.actorId, 'admin1');
  assert.equal(event.actorRole, 'ADMIN');
  assert.deepEqual(event.metadata, { applicationId: 'app1', kind: 'SANITARY_PERMIT', branchIndex: 0 });
  assert.equal(ctx.ip, '1.2.3.4');
  const logged = JSON.stringify([event, f.updates]);
  assert.ok(!logged.includes(permit.publicId));
  assert.ok(!logged.includes('cloudinary'));
});

test('sin documento cargado: DOCUMENT_NOT_UPLOADED, sin registro', async () => {
  const f = await fixture();
  f.application.documents.find(d => d.kind === 'ID_BACK').status = 'MISSING';
  await assert.rejects(f.access.signedDocumentUrl(f.application, 'ID_BACK', null, { actor }), e => {
    assert.deepEqual(e.extensions, { code: 'DOCUMENT_NOT_UPLOADED', kind: 'ID_BACK', branchIndex: null });
    return true;
  });
  await assert.rejects(f.access.signedDocumentUrl(f.application, 'SANITARY_PERMIT', 3, { actor }), e => e.extensions.code === 'DOCUMENT_NOT_UPLOADED');
  assert.equal(f.updates.length, 0);
  assert.equal(f.events.length, 0);
});

test('sin revisor, sin Cloudinary o sin poder guardar el registro no hay URL', async () => {
  const f = await fixture();
  await assert.rejects(f.access.signedDocumentUrl(f.application, 'ID_FRONT', null, {}), e => e.extensions.code === 'UNAUTHENTICATED');
  const off = await fixture({ storage: false });
  await assert.rejects(off.access.signedDocumentUrl(off.application, 'ID_FRONT', null, { actor }), e => e.extensions.service === 'STORE_APPLICATION_DOCUMENTS');
  const noLog = await fixture({ failLog: true });
  await assert.rejects(noLog.access.signedDocumentUrl(noLog.application, 'ID_FRONT', null, { actor }), e => e.extensions.code === 'SERVICE_UNAVAILABLE');
  assert.equal(noLog.signed.length, 0);
  assert.equal(noLog.events.length, 0);
});
