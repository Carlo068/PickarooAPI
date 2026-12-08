// Almacenamiento privado de documentos (infrastructure/store-application-storage.js, PIC-145):
// firmas reales del SDK de Cloudinary, sin red (la Admin API y el borrado van con un SDK falso).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { v2 as cloudinary } from 'cloudinary';
import { createStoreApplicationStorage } from '../../src/infrastructure/store-application-storage.js';

const ENV = { CLOUDINARY_CLOUD_NAME: 'demo', CLOUDINARY_API_KEY: 'key123', CLOUDINARY_API_SECRET: 'secret456' };
const NOW = new Date('2026-12-08T12:00:00Z');
const pdf = { publicId: 'pickaroo/private/store-applications/abc.pdf', resourceType: 'raw', format: 'pdf' };
const jpg = { publicId: 'pickaroo/private/store-applications/def', resourceType: 'image', format: 'jpg' };

function fakeSdk({ resource, destroy, resources } = {}) {
  const calls = [];
  return {
    calls,
    utils: cloudinary.utils,
    api: {
      resource: async (id, options) => { calls.push(['resource', id, options]); return resource(id, options); },
      resources: async options => { calls.push(['resources', options]); return resources(options); },
    },
    uploader: { destroy: async (id, options) => { calls.push(['destroy', id, options]); return destroy(id, options); } },
  };
}

test('sin alguna credencial de Cloudinary no hay almacenamiento (carga desactivada)', () => {
  assert.equal(createStoreApplicationStorage({}), null);
  assert.equal(createStoreApplicationStorage({ ...ENV, CLOUDINARY_API_SECRET: '' }), null);
  assert.ok(createStoreApplicationStorage(ENV));
});

test('la carga firmada es privada, con el public_id fijo y sin sobrescribir; la firma es la de Cloudinary', () => {
  const storage = createStoreApplicationStorage(ENV);
  const { url, fields } = storage.signUpload(pdf, NOW);
  assert.equal(url, 'https://api.cloudinary.com/v1_1/demo/raw/upload');
  assert.deepEqual({ ...fields, signature: undefined }, {
    timestamp: String(NOW.getTime() / 1000), public_id: pdf.publicId, type: 'authenticated', overwrite: 'false', api_key: 'key123', signature: undefined,
  });
  const { signature, api_key: _key, ...signed } = fields;
  assert.equal(signature, cloudinary.utils.api_sign_request(signed, 'secret456'));
  assert.ok(!JSON.stringify(fields).includes('secret456'));

  const image = storage.signUpload(jpg, NOW);
  assert.equal(image.url, 'https://api.cloudinary.com/v1_1/demo/image/upload');
  assert.equal(image.fields.allowed_formats, 'jpg');
});

test('fetchAsset: privado y del tipo de recurso; 404 es null y otro fallo SERVICE_UNAVAILABLE sin el public_id', async () => {
  const sdk = fakeSdk({ resource: async id => ({ public_id: id, bytes: 5 }) });
  const storage = createStoreApplicationStorage(ENV, sdk);
  assert.deepEqual(await storage.fetchAsset(pdf), { public_id: pdf.publicId, bytes: 5 });
  assert.equal(sdk.calls[0][2].type, 'authenticated');
  assert.equal(sdk.calls[0][2].resource_type, 'raw');
  assert.equal(sdk.calls[0][2].cloud_name, 'demo');

  const missing = createStoreApplicationStorage(ENV, fakeSdk({ resource: async () => { throw { error: { http_code: 404, message: 'Resource not found' } }; } }));
  assert.equal(await missing.fetchAsset(pdf), null);
  const down = createStoreApplicationStorage(ENV, fakeSdk({ resource: async () => { throw { error: { http_code: 500, message: pdf.publicId } }; } }));
  await assert.rejects(down.fetchAsset(pdf), e => {
    assert.deepEqual(e.extensions, { code: 'SERVICE_UNAVAILABLE', service: 'STORE_APPLICATION_DOCUMENTS' });
    assert.ok(!e.message.includes(pdf.publicId));
    return true;
  });
});

test('deleteAsset invalida la CDN; "not found" cuenta como borrado y otra respuesta falla', async () => {
  const sdk = fakeSdk({ destroy: async () => ({ result: 'not found' }) });
  await createStoreApplicationStorage(ENV, sdk).deleteAsset(jpg);
  assert.deepEqual(sdk.calls[0].slice(0, 2), ['destroy', jpg.publicId]);
  assert.equal(sdk.calls[0][2].invalidate, true);
  assert.equal(sdk.calls[0][2].type, 'authenticated');
  const failing = createStoreApplicationStorage(ENV, fakeSdk({ destroy: async () => ({ result: 'error' }) }));
  await assert.rejects(failing.deleteAsset(jpg), e => e.extensions.code === 'SERVICE_UNAVAILABLE');
});

test('la URL de lectura es la descarga firmada de Cloudinary con expires_at', () => {
  const storage = createStoreApplicationStorage(ENV);
  const until = new Date(NOW.getTime() + 5 * 60_000);
  const url = new URL(storage.signedDeliveryUrl(pdf, until));
  assert.equal(url.origin + url.pathname, 'https://api.cloudinary.com/v1_1/demo/raw/download');
  assert.equal(url.searchParams.get('expires_at'), String(until.getTime() / 1000));
  assert.equal(url.searchParams.get('type'), 'authenticated');
  assert.equal(url.searchParams.get('public_id'), pdf.publicId);
  assert.equal(url.searchParams.get('format'), null);
  assert.ok(url.searchParams.get('signature'));
  const image = new URL(storage.signedDeliveryUrl(jpg, until));
  assert.equal(image.pathname, '/v1_1/demo/image/download');
  assert.equal(image.searchParams.get('format'), 'jpg');
});

test('deleteEverywhere borra el public_id como image y como raw', async () => {
  const sdk = fakeSdk({ destroy: async () => ({ result: 'ok' }) });
  await createStoreApplicationStorage(ENV, sdk).deleteEverywhere(pdf.publicId);
  assert.deepEqual(sdk.calls.map(([, id, options]) => [id, options.resource_type]), [[pdf.publicId, 'image'], [pdf.publicId, 'raw']]);
});

test('readHead lee solo los primeros bytes con una URL firmada de 1 minuto y corta la respuesta', async () => {
  const requests = [];
  let cancelled = false;
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    const chunks = [Buffer.from('%PD'), Buffer.from('F-1.7 resto'), Buffer.from('nunca')];
    return {
      ok: true,
      status: 206,
      body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: chunks.shift() } : { done: true }), cancel: async () => { cancelled = true; } }) },
    };
  };
  const storage = createStoreApplicationStorage(ENV, cloudinary, fetchImpl);
  assert.equal((await storage.readHead(pdf, 5, NOW)).toString('latin1'), '%PDF-');
  assert.equal(cancelled, true);
  const url = new URL(requests[0].url);
  assert.equal(url.searchParams.get('expires_at'), String(NOW.getTime() / 1000 + 60));
  assert.equal(requests[0].options.headers.Range, 'bytes=0-4');

  const failing = createStoreApplicationStorage(ENV, cloudinary, async () => ({ ok: false, status: 404 }));
  await assert.rejects(failing.readHead(pdf, 5, NOW), e => e.extensions.service === 'STORE_APPLICATION_DOCUMENTS');
  const offline = createStoreApplicationStorage(ENV, cloudinary, async () => { throw new Error(pdf.publicId); });
  await assert.rejects(offline.readHead(pdf, 5, NOW), e => !e.message.includes(pdf.publicId));
});

test('listAssets pagina la carpeta privada por tipo de recurso', async () => {
  const sdk = fakeSdk({ resources: async () => ({ resources: [{ public_id: 'a' }], next_cursor: 'next' }) });
  const page = await createStoreApplicationStorage(ENV, sdk).listAssets('raw', { prefix: 'pickaroo/private/store-applications/', cursor: 'c1', pageSize: 50 });
  assert.deepEqual(page, { assets: [{ public_id: 'a' }], cursor: 'next' });
  const [, options] = sdk.calls[0];
  assert.deepEqual([options.resource_type, options.type, options.prefix, options.max_results, options.next_cursor], ['raw', 'authenticated', 'pickaroo/private/store-applications/', 50, 'c1']);
});
