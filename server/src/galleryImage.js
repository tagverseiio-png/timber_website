// Server-only image validation and analysis. Sharp is deliberately confined to
// this Node.js module; it is never imported by client components.

import crypto from 'crypto';
import sharp from 'sharp';
import imagekitUrls from '../../lib/gallery/imagekitUrls.js';

const { MAX_GALLERY_UPLOAD_BYTES } = imagekitUrls;

const MAX_INPUT_PIXELS = 50_000_000;
const ROTATED_FORMATS = new Set([5, 6, 7, 8]);

const FORMAT_RULES = {
  jpeg: { mime: 'image/jpeg', extensions: ['jpg', 'jpeg'] },
  png: { mime: 'image/png', extensions: ['png'] },
  webp: { mime: 'image/webp', extensions: ['webp'] },
};

export class GalleryImageError extends Error {
  constructor(message, { code = 'VALIDATION', status = 400 } = {}) {
    super(message);
    this.name = 'GalleryImageError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Validate declared metadata before decoding. Actual image bytes are validated
 * in `analyzeGalleryImage`, so browser MIME/extension values are never trusted.
 */
export function validateGalleryImageInput({ fileName = '', mimeType = '', byteSize = 0 }) {
  const size = Number(byteSize) || 0;
  if (!Number.isFinite(size) || size <= 0) {
    throw new GalleryImageError('The uploaded file is empty.');
  }
  if (size > MAX_GALLERY_UPLOAD_BYTES) {
    throw new GalleryImageError(`"${fileName || 'image'}": File must be 10 MB or smaller.`);
  }

  const normalizedMime = String(mimeType || '').toLowerCase().trim();
  const extension = String(fileName || '').split('.').pop().toLowerCase();

  const match = Object.entries(FORMAT_RULES).find(
    ([, rule]) => rule.mime === normalizedMime && rule.extensions.includes(extension)
  );
  if (!match) {
    throw new GalleryImageError(
      `"${fileName || 'image'}": Only JPG, PNG, or WebP images are allowed (MIME type and extension must match).`
    );
  }
  return { format: match[0], extension };
}

/**
 * Decode the image with Sharp, apply EXIF auto-rotation in the analysis
 * pipeline, and return the final dimensions plus a SHA-1 of the original bytes.
 * The original bytes are uploaded unchanged, so Sharp never recompresses the
 * stored image.
 */
export async function analyzeGalleryImage(buffer, input) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new GalleryImageError('The uploaded file is empty.');
  }
  const { format } = validateGalleryImageInput({
    ...input,
    byteSize: input.byteSize || buffer.length,
  });

  let metadata;
  try {
    metadata = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  } catch {
    throw new GalleryImageError(
      `"${input.fileName || 'image'}": The file is corrupted or not a readable image.`
    );
  }

  if (!metadata || metadata.format !== format) {
    throw new GalleryImageError(
      `"${input.fileName || 'image'}": File content does not match its JPG/PNG/WebP type.`
    );
  }

  const sourceWidth = Number(metadata.width) || 0;
  const sourceHeight = Number(metadata.height) || 0;
  if (!sourceWidth || !sourceHeight) {
    throw new GalleryImageError(
      `"${input.fileName || 'image'}": Image dimensions could not be read.`
    );
  }

  let width = sourceWidth;
  let height = sourceHeight;
  const orientation = Number(metadata.orientation) || 1;

  // Sharp's metadata() reports source dimensions even after rotate(), so for
  // rotated EXIF images we use Sharp's rotate() pipeline to obtain the real
  // output dimensions. The decoded buffer is discarded; ImageKit receives the
  // original bytes and auto-rotates at delivery.
  if (ROTATED_FORMATS.has(orientation)) {
    try {
      const rotated = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS })
        .rotate()
        .png({ compressionLevel: 0 })
        .toBuffer({ resolveWithObject: true });
      width = rotated.info.width;
      height = rotated.info.height;
    } catch {
      throw new GalleryImageError(
        `"${input.fileName || 'image'}": Could not apply EXIF rotation to this image.`
      );
    }
  }

  const sha1 = crypto.createHash('sha1').update(buffer).digest('hex');

  return {
    sha1,
    width,
    height,
    lowRes: width < 1000,
    format: metadata.format,
    orientation,
    byteSize: buffer.length,
  };
}

export { FORMAT_RULES };
