import { NextResponse } from 'next/server';
import { requireAdmin, adminErrorResponse } from '@/server/src/adminAuth';
import { getGalleryDocFileId, isFileIdReferenced } from '@/server/src/firestoreRest';
import { deleteFileFromImageKit, getImageKitFileDetails } from '@/server/src/imagekit';

export const dynamic = 'force-dynamic';

const FILE_ID = /^[A-Za-z0-9]{10,40}$/;
const GALLERY_FOLDER = '/timber/gallery/';

/**
 * POST { fileId, docId }          -> delete the asset referenced by gallery/{docId}
 * POST { fileId, orphan: true }   -> delete a replaced asset that no gallery doc
 *                                    references any more (must live in /timber/gallery/)
 * The Firestore document is NEVER touched here; the client removes it only after
 * this endpoint reports success, so a failure can never lose a record.
 */
export async function POST(request) {
  try {
    const admin = await requireAdmin(request);
    if (!admin.ok) return adminErrorResponse(admin);

    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const { fileId, docId, orphan } = body || {};

    if (typeof fileId !== 'string' || !FILE_ID.test(fileId)) {
      return NextResponse.json({ error: 'A valid fileId is required' }, { status: 400 });
    }

    if (typeof docId === 'string' && docId) {
      // Normal delete: the fileId must match the stored gallery document.
      const doc = await getGalleryDocFileId(docId, admin.idToken);
      if (!doc.exists) {
        return NextResponse.json({ error: 'Gallery document not found' }, { status: 404 });
      }
      if (doc.imageKitFileId !== fileId) {
        return NextResponse.json(
          { error: 'fileId does not match the gallery document' },
          { status: 409 }
        );
      }
    } else if (orphan === true) {
      // Replacement cleanup: only unreferenced assets inside the gallery folder.
      if (await isFileIdReferenced(fileId, admin.idToken)) {
        return NextResponse.json(
          { error: 'fileId is still referenced by a gallery document' },
          { status: 409 }
        );
      }
      const details = await getImageKitFileDetails(fileId);
      if (details && !String(details.filePath || '').startsWith(GALLERY_FOLDER)) {
        return NextResponse.json(
          { error: 'Asset is outside the gallery folder' },
          { status: 403 }
        );
      }
    } else {
      return NextResponse.json({ error: 'docId or orphan flag is required' }, { status: 400 });
    }

    const result = await deleteFileFromImageKit(fileId);
    return NextResponse.json({ success: true, alreadyDeleted: !!result.alreadyDeleted });
  } catch (error) {
    console.error('[imagekit] Delete API error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Delete failed' },
      { status: 502 }
    );
  }
}
