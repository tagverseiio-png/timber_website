// ImageKit server-side utility for generating upload signatures and managing files
// Keep the private key server-only; never expose to browser

import crypto from 'crypto';

// Validate required environment variables
export const urlEndpoint = (process.env.NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT || '').trim();
export const publicKey = (process.env.IMAGEKIT_PUBLIC_KEY || '').trim();
export const privateKey = (process.env.IMAGEKIT_PRIVATE_KEY || '').trim();

if (!urlEndpoint) {
  console.warn('[imagekit] WARNING: NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT is not set.');
}
if (!publicKey) {
  console.warn('[imagekit] WARNING: IMAGEKIT_PUBLIC_KEY is not set.');
}
if (!privateKey) {
  console.warn('[imagekit] WARNING: IMAGEKIT_PRIVATE_KEY is not set. Upload signatures will fail.');
}

/**
 * Generate a signed upload token for ImageKit direct client-side uploads.
 * Must be called from the server side only.
 */
export function generateUploadSignature({ fileName, expireSeconds = 1800 } = {}) {
  const key = privateKey || (process.env.IMAGEKIT_PRIVATE_KEY || '').trim();
  if (!key) {
    throw new Error('IMAGEKIT_PRIVATE_KEY is not configured. Cannot generate upload signature.');
  }

  // Generate a unique token
  const timestamp = Math.round(Date.now() / 1000);
  const randomPart = Math.random().toString(36).slice(2, 12);
  const token = `${timestamp}_${randomPart}`;

  // ImageKit expects expiration strictly less than 1 hour into the future (default: 30 minutes)
  const expire = timestamp + Math.min(expireSeconds, 3000);

  // HMAC-SHA1 signature of "token + expire" using private key as hex digest
  const signature = crypto
    .createHmac('sha1', key)
    .update(token + expire)
    .digest('hex');

  return { token, expire, signature };
}

/**
 * Upload an image file to ImageKit from the server.
 */
export async function uploadFileToImageKit(fileData, { fileName, folder = '/timber/gallery/', metadata = {} } = {}) {
  const key = privateKey || (process.env.IMAGEKIT_PRIVATE_KEY || '').trim();
  const pubKey = publicKey || (process.env.IMAGEKIT_PUBLIC_KEY || '').trim();

  if (!key) {
    throw new Error('IMAGEKIT_PRIVATE_KEY is not configured. Cannot upload to ImageKit.');
  }

  const { token, expire, signature } = generateUploadSignature({ fileName });

  const blob = fileData instanceof Blob ? fileData : new Blob([fileData]);
  const formData = new FormData();
  formData.append('file', blob, fileName);
  formData.append('fileName', fileName);
  formData.append('folder', folder);
  formData.append('token', token);
  formData.append('signature', signature);
  formData.append('expire', String(expire));
  formData.append('publicKey', pubKey);

  if (metadata.title) formData.append('customMetadata[title]', metadata.title);
  if (metadata.description) formData.append('customMetadata[description]', metadata.description);
  if (metadata.tags) formData.append('tags', metadata.tags);

  const response = await fetch('https://upload.imagekit.io/api/v1/files/upload', {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`ImageKit upload failed: ${response.status} - ${errorText}`);
  }

  return response.json();
}

/**
 * Delete a file from ImageKit using its file ID via official REST API.
 */
export async function deleteFileFromImageKit(fileId) {
  const key = privateKey || (process.env.IMAGEKIT_PRIVATE_KEY || '').trim();
  if (!key) {
    throw new Error('IMAGEKIT_PRIVATE_KEY is not configured. Cannot delete from ImageKit.');
  }

  const auth = Buffer.from(key + ':').toString('base64');
  const response = await fetch(`https://api.imagekit.io/v1/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Basic ${auth}`,
    },
  });

  if (response.status === 404) {
    // Asset is already gone from ImageKit: nothing left to delete.
    return { success: true, alreadyDeleted: true };
  }
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`ImageKit delete failed: ${response.status} - ${errorText.slice(0, 200)}`);
  }

  return { success: true, alreadyDeleted: false };
}

/** Fetch ImageKit file details (used to confirm an asset lives in the gallery folder). */
export async function getImageKitFileDetails(fileId) {
  const key = privateKey || (process.env.IMAGEKIT_PRIVATE_KEY || '').trim();
  if (!key) {
    throw new Error('IMAGEKIT_PRIVATE_KEY is not configured.');
  }
  const auth = Buffer.from(key + ':').toString('base64');
  const response = await fetch(
    `https://api.imagekit.io/v1/files/${encodeURIComponent(fileId)}/details`,
    { headers: { Authorization: `Basic ${auth}` } }
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`ImageKit lookup failed: ${response.status}`);
  }
  return response.json();
}

/**
 * List assets in an ImageKit folder (server-only).
 * Uses ImageKit List API: GET /v1/files
 * @param {{ path?: string, skip?: number, limit?: number, includeFolder?: boolean }} opts
 */
export async function listImageKitFiles({
  path = '/timber/gallery/',
  skip = 0,
  limit = 100,
  includeFolder = false,
} = {}) {
  const key = privateKey || (process.env.IMAGEKIT_PRIVATE_KEY || '').trim();
  if (!key) {
    throw new Error('IMAGEKIT_PRIVATE_KEY is not configured.');
  }

  const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 100));
  const safeSkip = Math.max(0, Number(skip) || 0);

  const params = new URLSearchParams();
  params.set('path', path);
  params.set('skip', String(safeSkip));
  params.set('limit', String(safeLimit));
  params.set('sort', 'ASC_CREATED');
  if (includeFolder) params.set('includeFolder', 'true');

  const auth = Buffer.from(key + ':').toString('base64');
  const response = await fetch(`https://api.imagekit.io/v1/files?${params.toString()}`, {
    headers: { Authorization: `Basic ${auth}` },
    cache: 'no-store',
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`ImageKit list failed: ${response.status} - ${errorText.slice(0, 200)}`);
  }

  const data = await response.json();
  return Array.isArray(data) ? data : [];
}
