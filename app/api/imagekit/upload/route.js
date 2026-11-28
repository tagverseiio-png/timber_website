import { NextResponse } from 'next/server';
import { requireAdmin, adminErrorResponse } from '@/server/src/adminAuth';
import {
  createGalleryDoc,
  findGalleryDocBySha1,
  updateGalleryDoc,
} from '@/server/src/firestoreRest';
import { deleteFileFromImageKit, uploadFileToImageKit } from '@/server/src/imagekit';
import {
  GalleryUploadError,
  processGalleryUpload,
} from '@/server/src/galleryUpload';
import { MAX_GALLERY_UPLOAD_BYTES } from '@/lib/gallery/imagekitUrls';

// Sharp and the ImageKit private key require the Node.js runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DOC_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * POST /api/imagekit/upload
 * Admin-only, multipart upload. The server validates bytes, detects duplicate
 * content by SHA-1, uploads to ImageKit, and writes Firestore metadata.
 */
export async function POST(request) {
  const admin = await requireAdmin(request);
  if (!admin.ok) return adminErrorResponse(admin);

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_GALLERY_UPLOAD_BYTES + 1024 * 1024) {
    return NextResponse.json(
      { error: 'File must be 10 MB or smaller.', code: 'VALIDATION' },
      { status: 413 }
    );
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { error: 'Invalid multipart upload.', code: 'VALIDATION' },
      { status: 400 }
    );
  }

  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return NextResponse.json(
      { error: 'An image file is required.', code: 'VALIDATION' },
      { status: 400 }
    );
  }

  if (file.size > MAX_GALLERY_UPLOAD_BYTES) {
    return NextResponse.json(
      { error: 'File must be 10 MB or smaller.', code: 'VALIDATION' },
      { status: 413 }
    );
  }

  const requestedDocId = String(form.get('docId') || '').trim();
  if (requestedDocId && !DOC_ID.test(requestedDocId)) {
    return NextResponse.json(
      { error: 'Invalid gallery document ID.', code: 'VALIDATION' },
      { status: 400 }
    );
  }

  const metadata = {
    title: String(form.get('title') || ''),
    description: String(form.get('description') || ''),
    category: String(form.get('category') || ''),
    orderIndex: Number(form.get('orderIndex') || 0),
    isActive: form.get('isActive') !== 'false',
  };

  try {
    const buffer = Buffer.from(await file.arrayBuffer());
    const result = await processGalleryUpload({
      buffer,
      fileName: String(file.name || 'image'),
      mimeType: String(file.type || ''),
      docId: requestedDocId || undefined,
      metadata,
      findBySha1: (sha1) => findGalleryDocBySha1(sha1, admin.idToken),
      createGalleryDoc: (docId, fields) => createGalleryDoc(docId, fields, admin.idToken),
      updateGalleryDoc: (docId, fields) => updateGalleryDoc(docId, fields, admin.idToken),
      uploadToImageKit: (data, fileName, imagekitMetadata) =>
        uploadFileToImageKit(data, {
          fileName,
          metadata: imagekitMetadata,
        }),
      deleteFromImageKit: (fileId) => deleteFileFromImageKit(fileId),
    });

    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof GalleryUploadError) {
      const isDev = process.env.NODE_ENV !== 'production';
      const diagnosticDetails = isDev
        ? {
            diagnostics: {
              firestoreOperation: err.details?.firestoreOperation,
              firestoreStatus: err.details?.firestoreStatus,
              firestoreStatusText: err.details?.firestoreStatusText,
              firestoreMessage: err.details?.firestoreMessage,
              targetDocId: err.details?.targetDocId,
              classification: err.details?.classification,
              cleanupAttempted: err.details?.cleanupAttempted,
              cleanupSucceeded: err.details?.cleanupSucceeded,
            },
          }
        : {};
      console.error('[imagekit][upload] gallery upload error', {
        code: err.code,
        status: err.status,
        sha1: err.details?.sha1,
        firestoreOperation: err.details?.firestoreOperation,
        firestoreStatus: err.details?.firestoreStatus,
        firestoreStatusText: err.details?.firestoreStatusText,
        classification: err.details?.classification,
        cleanupAttempted: err.details?.cleanupAttempted,
        cleanupSucceeded: err.details?.cleanupSucceeded,
      });
      const safeDetails =
        err.code === 'DUPLICATE'
          ? {
              sha1: err.details?.sha1,
              docId: err.details?.docId,
              title: err.details?.title,
              imageUrl: err.details?.imageUrl,
            }
          : { sha1: err.details?.sha1 };
      return NextResponse.json(
        { error: err.message, code: err.code, ...safeDetails, ...diagnosticDetails },
        { status: err.status }
      );
    }
    console.error('[imagekit][upload] unexpected error:', err);
    return NextResponse.json(
      { error: 'Upload failed. Please try again.', code: 'UPLOAD_FAILED' },
      { status: 502 }
    );
  }
}
