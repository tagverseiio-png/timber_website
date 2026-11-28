// Server-only gallery upload orchestration. Dependencies are injected so the
// same logic can be exercised with fakes in node:test without live Firebase or
// ImageKit credentials.

import { analyzeGalleryImage } from './galleryImage.js';
import imagekitUrls from '../../lib/gallery/imagekitUrls.js';

const { buildGalleryUrlSet } = imagekitUrls;

export class GalleryUploadError extends Error {
  constructor(code, status, message, details = {}, cause) {
    super(message);
    this.name = 'GalleryUploadError';
    this.code = code;
    this.status = status;
    this.details = details;
    if (cause !== undefined) this.cause = cause;
  }
}

function cleanString(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

export function cleanMetadata(metadata = {}) {
  const orderIndex = Number(metadata.orderIndex);
  return {
    title: cleanString(metadata.title) || 'Untitled Photo',
    description: cleanString(metadata.description),
    category: cleanString(metadata.category) || 'Other',
    orderIndex: Number.isInteger(orderIndex) && orderIndex >= 0 ? orderIndex : 0,
    isActive: metadata.isActive !== false,
  };
}

function safeUploadFileName(fileName, sha1, format) {
  const base = cleanString(fileName, `image.${format === 'jpeg' ? 'jpg' : format}`)
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 160);
  return `${Date.now()}_${sha1.slice(0, 10)}_${base || `image.${format}`}`;
}

function redactDocId(docId) {
  const id = String(docId || '');
  if (!id) return '';
  if (id.length <= 12) return `${id.slice(0, 4)}…`;
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

function isAlreadyExistsError(err) {
  const reason = `${err?.firestoreStatus || ''} ${err?.firestoreMessage || ''} ${err?.message || ''}`.toLowerCase();
  return /already exists|already_exists|entity already exists/.test(reason);
}

function classifyFirestoreError(err) {
  const status = Number(err?.status) || 0;
  if ((status === 409 || status === 400) && isAlreadyExistsError(err)) {
    return { kind: 'duplicate', httpStatus: 409 };
  }
  if (status === 400) return { kind: 'invalid', httpStatus: 400 };
  if (status === 401) return { kind: 'auth', httpStatus: 401 };
  if (status === 403) return { kind: 'permission', httpStatus: 403 };
  if (status === 409) return { kind: 'conflict', httpStatus: 409 };
  if (status === 429) return { kind: 'rate-limit', httpStatus: 429 };
  if (status >= 500) return { kind: 'server', httpStatus: 502 };
  return { kind: 'unknown', httpStatus: 502 };
}

function sanitizedFirestoreDetails(err, operation, targetDocId) {
  return {
    firestoreOperation: operation || err?.operation || 'unknown',
    firestoreStatus: Number(err?.status) || 0,
    firestoreStatusText: String(err?.firestoreStatus || ''),
    firestoreMessage: String(err?.firestoreMessage || err?.message || '').slice(0, 300),
    targetDocId: redactDocId(targetDocId),
  };
}

/**
 * Validate, dedupe, upload, and persist one gallery image.
 *
 * Dependencies: findBySha1, createGalleryDoc, updateGalleryDoc,
 * uploadToImageKit, and deleteFromImageKit are all supplied by the route.
 */
export async function processGalleryUpload(options) {
  const {
    buffer,
    fileName,
    mimeType,
    docId,
    metadata,
    findBySha1,
    createGalleryDoc,
    updateGalleryDoc,
    uploadToImageKit,
    deleteFromImageKit,
  } = options;

  const analysis = await analyzeGalleryImage(buffer, {
    fileName,
    mimeType,
    byteSize: buffer.length,
  });
  const baseMetadata = cleanMetadata(metadata);
  const existing = await findBySha1(analysis.sha1);
  const isReplacement = typeof docId === 'string' && docId.length > 0;

  if (existing && (!isReplacement || existing.id !== docId)) {
    throw new GalleryUploadError(
      'DUPLICATE',
      409,
      `This image has already been uploaded${existing.title ? ` as "${existing.title}"` : ''}.`,
      {
        sha1: analysis.sha1,
        docId: existing.id,
        title: existing.title || '',
        imageUrl: existing.imageUrl || '',
      }
    );
  }

  // Replacing an image with identical bytes: reuse the existing asset and only
  // refresh editable metadata. No second ImageKit upload is created.
  if (existing && isReplacement && existing.id === docId) {
    await updateGalleryDoc(docId, {
      ...baseMetadata,
      updatedAt: new Date().toISOString(),
    });
    return {
      success: true,
      unchanged: true,
      docId,
      sha1: analysis.sha1,
      width: Number(existing.width) || analysis.width,
      height: Number(existing.height) || analysis.height,
      lowRes: existing.lowRes === true,
      fileSize: Number(existing.fileSize) || analysis.byteSize,
      contentType: mimeType,
      imageUrl: existing.imageUrl || '',
      originalUrl: existing.originalUrl || existing.imageUrl || '',
      gridUrl: existing.gridUrl || '',
      fullUrl: existing.fullUrl || '',
      imageKitFileId: existing.imageKitFileId || '',
      imageKitFilePath: existing.imageKitFilePath || '',
    };
  }

  const uploadFileName = safeUploadFileName(fileName, analysis.sha1, analysis.format);
  let uploaded;
  try {
    uploaded = await uploadToImageKit(buffer, uploadFileName, {
      title: baseMetadata.title,
      description: baseMetadata.description,
      tags: baseMetadata.category,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new GalleryUploadError(
      'UPLOAD_FAILED',
      502,
      `ImageKit upload failed: ${reason}`,
      { sha1: analysis.sha1 }
    );
  }

  if (!uploaded || !uploaded.url) {
    throw new GalleryUploadError(
      'UPLOAD_FAILED',
      502,
      'ImageKit upload finished without returning an image URL.',
      { sha1: analysis.sha1 }
    );
  }

  const urls = buildGalleryUrlSet({
    originalUrl: uploaded.url,
    width: analysis.width,
    height: analysis.height,
    lowRes: analysis.lowRes,
  });

  const fields = {
    ...baseMetadata,
    imageUrl: urls.imageUrl,
    storagePath: '',
    fileName: uploadFileName,
    fileSize: analysis.byteSize,
    contentType: mimeType,
    imageKitFileId: uploaded.fileId || '',
    imageKitFilePath: uploaded.filePath || '',
    imageProvider: 'imagekit',
    sha1: analysis.sha1,
    width: analysis.width,
    height: analysis.height,
    originalUrl: urls.originalUrl,
    gridUrl: urls.gridUrl,
    fullUrl: urls.fullUrl,
    lowRes: analysis.lowRes,
    updatedAt: new Date().toISOString(),
  };

  const targetDocId = isReplacement ? docId : analysis.sha1;
  let created = true;

  try {
    if (isReplacement) {
      await updateGalleryDoc(targetDocId, fields);
    } else {
      await createGalleryDoc(targetDocId, { ...fields, createdAt: new Date().toISOString() });
    }
  } catch (err) {
    const operation = isReplacement ? 'updateGalleryDoc' : 'createGalleryDoc';
    const redactedId = redactDocId(targetDocId);
    const diagnostics = sanitizedFirestoreDetails(err, operation, targetDocId);
    const classification = classifyFirestoreError(err);

    let cleanupAttempted = false;
    let cleanupSucceeded = false;
    let cleanupNote = '';
    if (uploaded.fileId) {
      cleanupAttempted = true;
      try {
        await deleteFromImageKit(uploaded.fileId);
        cleanupSucceeded = true;
      } catch (cleanupErr) {
        cleanupSucceeded = false;
        cleanupNote = ' The uploaded ImageKit asset could not be removed automatically.';
        console.error('[galleryUpload] ImageKit cleanup failed after Firestore error', {
          operation,
          targetDocId: redactedId,
          sha1: analysis.sha1,
          cleanupAttempted,
          cleanupSucceeded,
          cleanupError: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      }
    }

    console.error('[galleryUpload] Firestore metadata write failed', {
      operation,
      targetDocId: redactedId,
      sha1: analysis.sha1,
      classification: classification.kind,
      firestoreStatus: diagnostics.firestoreStatus,
      firestoreStatusText: diagnostics.firestoreStatusText,
      firestoreMessage: diagnostics.firestoreMessage,
      cleanupAttempted,
      cleanupSucceeded,
    });

    if (classification.kind === 'duplicate') {
      throw new GalleryUploadError(
        'DUPLICATE',
        409,
        `This image has already been uploaded (SHA-1 ${analysis.sha1}).`,
        {
          sha1: analysis.sha1,
          docId: targetDocId,
          ...diagnostics,
          cleanupAttempted,
          cleanupSucceeded,
        },
        err
      );
    }

    throw new GalleryUploadError(
      'METADATA_FAILED',
      classification.httpStatus,
      `Image uploaded, but Firestore metadata could not be saved.${cleanupNote}`,
      {
        sha1: analysis.sha1,
        ...diagnostics,
        classification: classification.kind,
        cleanupAttempted,
        cleanupSucceeded,
      },
      err
    );
  }

  return {
    success: true,
    unchanged: false,
    created,
    docId: targetDocId,
    sha1: analysis.sha1,
    width: analysis.width,
    height: analysis.height,
    lowRes: analysis.lowRes,
    fileSize: analysis.byteSize,
    contentType: mimeType,
    imageUrl: urls.imageUrl,
    originalUrl: urls.originalUrl,
    gridUrl: urls.gridUrl,
    fullUrl: urls.fullUrl,
    imageKitFileId: uploaded.fileId || '',
    imageKitFilePath: uploaded.filePath || '',
  };
}
