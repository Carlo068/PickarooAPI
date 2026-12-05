import { v2 as cloudinary } from 'cloudinary';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DATA_URL_PATTERN = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

export function validateImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 64) {
    const error = new Error('La imagen excede el límite de 5 MB o no es válida.');
    error.code = 'IMAGE_TOO_LARGE';
    throw error;
  }
  const match = DATA_URL_PATTERN.exec(dataUrl);
  if (!match) {
    const error = new Error('La imagen debe ser JPEG, PNG, WebP o GIF codificada en base64.');
    error.code = 'INVALID_IMAGE';
    throw error;
  }
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > MAX_IMAGE_BYTES) {
    const error = new Error('La imagen excede el límite de 5 MB.');
    error.code = 'IMAGE_TOO_LARGE';
    throw error;
  }
  const signatureMatches = {
    jpeg: bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9,
    png: bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    gif: bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')),
    webp: bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP',
  };
  if (!signatureMatches[match[1]]) {
    const error = new Error('El contenido real del archivo no coincide con su tipo de imagen.');
    error.code = 'INVALID_IMAGE_SIGNATURE';
    throw error;
  }
  return { bytes, format: match[1] };
}

function configureCloudinary() {
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
  if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
    const error = new Error('Cloudinary no está configurado.');
    error.code = 'CLOUDINARY_NOT_CONFIGURED';
    throw error;
  }
  cloudinary.config({ cloud_name: CLOUDINARY_CLOUD_NAME, api_key: CLOUDINARY_API_KEY, api_secret: CLOUDINARY_API_SECRET, secure: true });
}

export async function uploadCatalogImage(dataUrl) {
  validateImageDataUrl(dataUrl);

  configureCloudinary();
  const result = await cloudinary.uploader.upload(dataUrl, {
    folder: 'pickaroo/catalog',
    resource_type: 'image',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
    transformation: [{ width: 1800, height: 1200, crop: 'limit', quality: 'auto', fetch_format: 'auto' }],
  });
  return { url: result.secure_url, publicId: result.public_id };
}
