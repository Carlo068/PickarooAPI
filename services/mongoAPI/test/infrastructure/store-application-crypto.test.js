// Cifrado de la CLABE y la identificación (AES-256-GCM con AAD y key id) y HMAC del código de
// verificación (infrastructure/store-application-crypto.js). Sin bases de datos.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  ENCRYPTED_FIELDS, STORE_APPLICATION_DEV_KEY_ENV, STORE_APPLICATION_KEY_ENV, createStoreApplicationCipher, keyId, resolveStoreApplicationKey,
} from '../../src/infrastructure/store-application-crypto.js';

const validKey = () => randomBytes(32).toString('base64');

describe('llave STORE_APPLICATION_ENCRYPTION_KEY', () => {
  test('usa la llave de la variable si es base64 de 32 bytes', () => {
    const raw = validKey();
    const resolved = resolveStoreApplicationKey({ [STORE_APPLICATION_KEY_ENV]: raw, NODE_ENV: 'production' });
    assert.equal(resolved.source, 'env');
    assert.deepEqual(resolved.key, Buffer.from(raw, 'base64'));
    assert.equal(resolved.error, undefined);
  });

  test('sin llave y sin opt-in: función desactivada (error, sin llave), en producción y fuera de ella', () => {
    for (const env of [{ NODE_ENV: 'production' }, {}, { NODE_ENV: 'development' }]) {
      const resolved = resolveStoreApplicationKey(env);
      assert.match(resolved.error, /desactivada/);
      assert.equal(resolved.key, undefined);
    }
  });

  test('un valor inválido desactiva la función en cualquier entorno', () => {
    for (const raw of ['corta', randomBytes(16).toString('base64'), `${validKey()}!`]) {
      const resolved = resolveStoreApplicationKey({ [STORE_APPLICATION_KEY_ENV]: raw, [STORE_APPLICATION_DEV_KEY_ENV]: 'true' });
      assert.match(resolved.error, /32 bytes/);
      assert.equal(resolved.key, undefined);
    }
  });

  test('la llave de desarrollo solo con STORE_APPLICATION_ALLOW_DEV_KEY=true y nunca en producción', () => {
    const a = resolveStoreApplicationKey({ [STORE_APPLICATION_DEV_KEY_ENV]: 'true' });
    const b = resolveStoreApplicationKey({ [STORE_APPLICATION_DEV_KEY_ENV]: 'TRUE', NODE_ENV: 'development' });
    assert.equal(a.source, 'dev-default');
    assert.equal(a.key.length, 32);
    assert.deepEqual(a.key, b.key);
    assert.match(a.warning, /desarrollo/);
    assert.equal(resolveStoreApplicationKey({ [STORE_APPLICATION_DEV_KEY_ENV]: 'false' }).key, undefined);
    const prod = resolveStoreApplicationKey({ [STORE_APPLICATION_DEV_KEY_ENV]: 'true', NODE_ENV: 'production' });
    assert.equal(prod.key, undefined);
    assert.match(prod.error, /producción/);
  });
});

describe('cifrado AES-256-GCM', () => {
  const key = randomBytes(32);
  const cipher = createStoreApplicationCipher(key);
  const clabeOf = applicationId => ({ applicationId, field: ENCRYPTED_FIELDS.CLABE });

  test('ida y vuelta; cada cifrado usa otro IV; el formato lleva el key id', () => {
    const clabe = '002010077777777771';
    const a = cipher.encrypt(clabe, clabeOf('app1'));
    const b = cipher.encrypt(clabe, clabeOf('app1'));
    assert.notEqual(a, b);
    assert.ok(!a.includes(clabe));
    const kid = createHash('sha256').update(key).digest('hex').slice(0, 8);
    assert.equal(keyId(key), kid);
    assert.equal(cipher.keyId, kid);
    assert.match(a, new RegExp(`^v1\\.${kid}\\.[\\w-]+\\.[\\w-]+\\.[\\w-]+$`));
    assert.equal(cipher.decrypt(a, clabeOf('app1')), clabe);
    assert.equal(cipher.decrypt(b, clabeOf('app1')), clabe);
  });

  test('un cifrado movido a otra solicitud u otro campo no se descifra (AAD)', () => {
    const clabe = cipher.encrypt('002010077777777771', clabeOf('app1'));
    const id = cipher.encrypt('IDMEX1234567890', { applicationId: 'app1', field: ENCRYPTED_FIELDS.ID_NUMBER });
    assert.equal(cipher.decrypt(clabe, clabeOf('app2')), null);
    assert.equal(cipher.decrypt(clabe, { applicationId: 'app1', field: ENCRYPTED_FIELDS.ID_NUMBER }), null);
    // Intercambiar los cifrados entre campos de la misma solicitud tampoco sirve.
    assert.equal(cipher.decrypt(id, clabeOf('app1')), null);
  });

  test('un valor alterado, de otra llave, de un kid desconocido o con otro formato da null (no lanza)', () => {
    const payload = cipher.encrypt('IDMEX1234567890', clabeOf('app1'));
    const parts = payload.split('.');
    const flipped = parts[4][0] === 'A' ? 'B' : 'A';
    assert.equal(cipher.decrypt([...parts.slice(0, 4), flipped + parts[4].slice(1)].join('.'), clabeOf('app1')), null);
    assert.equal(cipher.decrypt(['v1', '00000000', ...parts.slice(2)].join('.'), clabeOf('app1')), null);
    assert.equal(createStoreApplicationCipher(randomBytes(32)).decrypt(payload, clabeOf('app1')), null);
    assert.equal(cipher.decrypt('texto plano', clabeOf('app1')), null);
    assert.equal(cipher.decrypt(null, clabeOf('app1')), null);
  });

  test('HMAC del código: atado al correo, comparación en tiempo constante', () => {
    const hash = cipher.hashVerificationCode('a@x.test', '123456');
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.ok(cipher.verificationCodeMatches('a@x.test', '123456', hash));
    assert.ok(!cipher.verificationCodeMatches('a@x.test', '123457', hash));
    assert.ok(!cipher.verificationCodeMatches('b@x.test', '123456', hash));
    assert.ok(!cipher.verificationCodeMatches('a@x.test', '123456', 'corto'));
    // Otra llave, otro HMAC: un volcado de la base no basta para probar los códigos.
    assert.notEqual(createStoreApplicationCipher(randomBytes(32)).hashVerificationCode('a@x.test', '123456'), hash);
  });
});
