import { v2 as cloudinary } from 'cloudinary';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DATA_URL_PATTERN = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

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
  const match = DATA_URL_PATTERN.exec(dataUrl);
  if (!match) {
    const error = new Error('La imagen debe ser JPEG, PNG, WebP o GIF codificada en base64.');
    error.code = 'INVALID_IMAGE';
    throw error;
  }
  if (Buffer.from(match[2], 'base64').length > MAX_IMAGE_BYTES) {
    const error = new Error('La imagen excede el límite de 5 MB.');
    error.code = 'IMAGE_TOO_LARGE';
    throw error;
  }

  configureCloudinary();
  const result = await cloudinary.uploader.upload(dataUrl, {
    folder: 'pickaroo/catalog',
    resource_type: 'image',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
    transformation: [{ width: 1600, height: 1600, crop: 'limit' }],
  });
  return { url: result.secure_url, publicId: result.public_id };
}
