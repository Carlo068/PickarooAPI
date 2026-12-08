// ============================================================
// ALMACENAMIENTO PRIVADO DE LOS DOCUMENTOS DE ALTA DE TIENDA (Cloudinary, PIC-145)
//
// A diferencia del catálogo (cloudinary.js, imágenes públicas), aquí todo va con
// type "authenticated": el archivo no se puede ver sin una URL firmada.
//   signUpload(upload, now)          parámetros firmados para que el cliente suba directo a Cloudinary
//   fetchAsset(asset)                Admin API: el recurso subido (null si no existe)
//   deleteAsset(asset)               lo borra (y lo invalida en la CDN); "not found" cuenta como borrado
//   deleteEverywhere(publicId)       lo borra como image y como raw (la firma de carga no fija el tipo)
//   signedDeliveryUrl(asset, until)  URL de descarga firmada que vence en `until` (≤ 5 min)
//   readHead(asset, length, now)     primeros bytes del archivo, leídos por el servidor con una URL de 1 min
//   listAssets(resourceType, cursor) Admin API: una página de la carpeta privada (para los huérfanos)
//
// Las credenciales van en cada llamada (no se toca la configuración global del SDK).
// Sin CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY o CLOUDINARY_API_SECRET devuelve null:
// los resolvers responden SERVICE_UNAVAILABLE (STORE_APPLICATION_DOCUMENTS).
// Los errores nunca llevan el public_id ni la URL.
// ============================================================

import { v2 as cloudinary } from 'cloudinary';
import { DomainError } from '../domain/errors.js';

export const DOCUMENTS_SERVICE = 'STORE_APPLICATION_DOCUMENTS';
export const documentsUnavailableError = () => new DomainError(
  'La carga de documentos no está disponible temporalmente.',
  'SERVICE_UNAVAILABLE',
  { service: DOCUMENTS_SERVICE },
);

const httpCodeOf = error => error?.error?.http_code ?? error?.http_code;

/** Builds the private document storage, or null when Cloudinary is not configured. */
export function createStoreApplicationStorage(env = process.env, sdk = cloudinary, fetchImpl = globalThis.fetch) {
  const { CLOUDINARY_CLOUD_NAME: cloudName, CLOUDINARY_API_KEY: apiKey, CLOUDINARY_API_SECRET: apiSecret } = env;
  if (!cloudName || !apiKey || !apiSecret) return null;
  const auth = { cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret };
  const target = ({ resourceType }) => ({ ...auth, resource_type: resourceType, type: 'authenticated' });

  const storage = {
    // Campos del POST multipart a `url` (el archivo va en `file`). Todo lo que limita la carga
    // está firmado: public_id, entrega privada, sin sobrescribir y, en imágenes, el formato.
    signUpload(upload, now = new Date()) {
      const params = {
        timestamp: String(Math.floor(now.getTime() / 1000)),
        public_id: upload.publicId,
        type: 'authenticated',
        overwrite: 'false',
      };
      if (upload.resourceType === 'image') params.allowed_formats = upload.format;
      const signature = sdk.utils.api_sign_request(params, apiSecret);
      return {
        url: sdk.utils.api_url('upload', { cloud_name: cloudName, resource_type: upload.resourceType }),
        fields: { ...params, api_key: apiKey, signature },
      };
    },

    async fetchAsset(asset) {
      try {
        return await sdk.api.resource(asset.publicId, target(asset));
      } catch (error) {
        if (httpCodeOf(error) === 404) return null;
        throw documentsUnavailableError();
      }
    },

    async deleteAsset(asset) {
      let result;
      try {
        result = await sdk.uploader.destroy(asset.publicId, { ...target(asset), invalidate: true });
      } catch {
        throw documentsUnavailableError();
      }
      if (result?.result !== 'ok' && result?.result !== 'not found') throw documentsUnavailableError();
    },

    async deleteEverywhere(publicId) {
      await storage.deleteAsset({ publicId, resourceType: 'image' });
      await storage.deleteAsset({ publicId, resourceType: 'raw' });
    },

    // Lee solo el principio: la respuesta se corta en cuanto llegan `length` bytes.
    async readHead(asset, length, now = new Date()) {
      const url = storage.signedDeliveryUrl(asset, new Date(now.getTime() + 60_000));
      const chunks = [];
      let read = 0;
      try {
        const response = await fetchImpl(url, { headers: { Range: `bytes=0-${length - 1}` }, signal: AbortSignal.timeout(15_000) });
        if (!response.ok || !response.body) throw documentsUnavailableError();
        const reader = response.body.getReader();
        while (read < length) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(Buffer.from(value));
          read += value.length;
        }
        await reader.cancel().catch(() => {});
      } catch {
        throw documentsUnavailableError();
      }
      return Buffer.concat(chunks).subarray(0, length);
    },

    async listAssets(resourceType, { prefix, cursor = null, pageSize = 500 } = {}) {
      try {
        const page = await sdk.api.resources({
          ...auth, resource_type: resourceType, type: 'authenticated', prefix, max_results: pageSize, ...(cursor ? { next_cursor: cursor } : {}),
        });
        return { assets: page.resources ?? [], cursor: page.next_cursor ?? null };
      } catch {
        throw documentsUnavailableError();
      }
    },

    // API de descarga de Cloudinary: firmada y con expires_at. El PDF ("raw") ya lleva la
    // extensión en el public_id; las imágenes se piden en su formato.
    signedDeliveryUrl(asset, until) {
      return sdk.utils.private_download_url(asset.publicId, asset.resourceType === 'raw' ? '' : asset.format, {
        ...target(asset),
        expires_at: Math.floor(until.getTime() / 1000),
      });
    },
  };
  return storage;
}
