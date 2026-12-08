// ============================================================
// CIFRADO DE DATOS SENSIBLES DE LAS SOLICITUDES DE ALTA DE TIENDA
//
// La CLABE y el número de identificación del representante se guardan con
// AES-256-GCM. La llave es STORE_APPLICATION_ENCRYPTION_KEY (base64 de 32 bytes).
// Sin llave válida la función queda DESACTIVADA (las operaciones responden
// SERVICE_UNAVAILABLE con service STORE_APPLICATION) pero mongoAPI arranca.
// Solo fuera de producción y con STORE_APPLICATION_ALLOW_DEV_KEY=true se usa una
// llave de desarrollo derivada fija (pública: nada cifrado con ella es secreto).
// Generar una llave: openssl rand -base64 32
//
// Formato guardado: "v1.<kid>.<iv>.<tag>.<cifrado>" (base64url). `kid` son los
// primeros 8 hex del SHA-256 de la llave: identifica con qué llave se cifró
// (hoy hay una; rotar será agregar otra). Cada valor va atado a su solicitud y a
// su campo con AAD "<applicationId>:<campo>": un cifrado copiado a otra solicitud
// u otro campo no se descifra.
//
// El código de verificación del correo se guarda como HMAC-SHA256 con una
// subllave de la misma llave: con solo un volcado de la base no se pueden probar
// los 10^6 códigos.
// ============================================================

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const STORE_APPLICATION_KEY_ENV = 'STORE_APPLICATION_ENCRYPTION_KEY';
export const STORE_APPLICATION_DEV_KEY_ENV = 'STORE_APPLICATION_ALLOW_DEV_KEY';
const DEV_KEY_SEED = 'pickaroo-dev-store-application-key';
const VERSION = 'v1';

// Campos cifrados (parte del AAD).
export const ENCRYPTED_FIELDS = Object.freeze({
  CLABE: 'bank.clabe',
  ID_NUMBER: 'legalRepresentative.idDocument.number',
});

export const keyId = key => createHash('sha256').update(key).digest('hex').slice(0, 8);

// { key, source: 'env' } | { key, source: 'dev-default', warning } | { error } (función desactivada).
// No lanza ni termina el proceso: index.js registra el error y sigue.
export function resolveStoreApplicationKey(env = process.env) {
  const raw = String(env[STORE_APPLICATION_KEY_ENV] ?? '').trim();
  if (raw) {
    const key = Buffer.from(raw, 'base64');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || key.length !== 32) {
      return { error: `${STORE_APPLICATION_KEY_ENV} no es base64 de exactamente 32 bytes: el alta de tiendas queda desactivada.` };
    }
    return { key, source: 'env' };
  }
  const devAllowed = String(env[STORE_APPLICATION_DEV_KEY_ENV] ?? '').trim().toLowerCase() === 'true';
  if (devAllowed && env.NODE_ENV !== 'production') {
    return {
      key: createHash('sha256').update(DEV_KEY_SEED).digest(),
      source: 'dev-default',
      warning: `${STORE_APPLICATION_KEY_ENV} no está definida: el alta de tiendas usa la llave de desarrollo pública (${STORE_APPLICATION_DEV_KEY_ENV}=true).`,
    };
  }
  return {
    error: env.NODE_ENV === 'production'
      ? `${STORE_APPLICATION_KEY_ENV} no está definida: el alta de tiendas queda desactivada (la llave de desarrollo no se permite en producción).`
      : `${STORE_APPLICATION_KEY_ENV} no está definida: el alta de tiendas queda desactivada (en desarrollo: ${STORE_APPLICATION_DEV_KEY_ENV}=true).`,
  };
}

export function createStoreApplicationCipher(key) {
  const keys = new Map([[keyId(key), key]]);
  const currentKid = keyId(key);
  const hmacKey = createHmac('sha256', key).update('pickaroo:store-application:hmac').digest();
  const aadOf = (applicationId, field) => Buffer.from(`${applicationId}:${field}`, 'utf8');

  return {
    keyId: currentKid,

    encrypt(plain, { applicationId, field }) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aadOf(applicationId, field));
      const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
      return [VERSION, currentKid, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
    },

    // null si el valor no es de este formato, se alteró, es de otra llave, de otra solicitud
    // o de otro campo (nunca lanza).
    decrypt(payload, { applicationId, field }) {
      const parts = String(payload ?? '').split('.');
      if (parts.length !== 5 || parts[0] !== VERSION) return null;
      const keyForKid = keys.get(parts[1]);
      if (!keyForKid) return null;
      try {
        const decipher = createDecipheriv('aes-256-gcm', keyForKid, Buffer.from(parts[2], 'base64url'));
        decipher.setAAD(aadOf(applicationId, field));
        decipher.setAuthTag(Buffer.from(parts[3], 'base64url'));
        return Buffer.concat([decipher.update(Buffer.from(parts[4], 'base64url')), decipher.final()]).toString('utf8');
      } catch {
        return null;
      }
    },

    // HMAC del código de verificación, atado al correo para que no sirva con otro.
    hashVerificationCode(email, code) {
      return createHmac('sha256', hmacKey).update(`${email}:${code}`).digest('hex');
    },

    verificationCodeMatches(email, code, expectedHash) {
      const actual = Buffer.from(this.hashVerificationCode(email, code), 'hex');
      const expected = Buffer.from(String(expectedHash ?? ''), 'hex');
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    },
  };
}
