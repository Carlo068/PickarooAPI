import test from 'node:test';
import assert from 'node:assert/strict';
import { validateImageDataUrl } from '../../src/infrastructure/cloudinary.js';

const b64 = bytes => Buffer.from(bytes).toString('base64');

test('validates actual supported image signatures', () => {
  assert.equal(validateImageDataUrl(`data:image/png;base64,${b64([137,80,78,71,13,10,26,10,1])}`).format, 'png');
  assert.equal(validateImageDataUrl(`data:image/gif;base64,${b64(Buffer.from('GIF89a000'))}`).format, 'gif');
  assert.equal(validateImageDataUrl(`data:image/webp;base64,${b64(Buffer.from('RIFF0000WEBP'))}`).format, 'webp');
  assert.equal(validateImageDataUrl(`data:image/jpeg;base64,${b64([255,216,255,1,2,255,217])}`).format, 'jpeg');
});

test('rejects mislabeled and malformed image content before upload', () => {
  assert.throws(() => validateImageDataUrl(`data:image/png;base64,${b64(Buffer.from('not an image'))}`), { code: 'INVALID_IMAGE_SIGNATURE' });
  assert.throws(() => validateImageDataUrl('data:image/svg+xml;base64,PHN2Zz4='), { code: 'INVALID_IMAGE' });
});

test('rejects payloads larger than five mebibytes', () => {
  const tooLarge = Buffer.alloc(5 * 1024 * 1024 + 1, 1);
  assert.throws(() => validateImageDataUrl(`data:image/png;base64,${tooLarge.toString('base64')}`), { code: 'IMAGE_TOO_LARGE' });
});
