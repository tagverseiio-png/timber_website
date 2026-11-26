import { NextResponse } from 'next/server';
import { requireAdmin, adminErrorResponse } from '@/server/src/adminAuth';
import {
  generateUploadSignature,
  urlEndpoint,
  publicKey,
} from '@/server/src/imagekit';

export const dynamic = 'force-dynamic';

/** GET: returns a short-lived signed upload token for admins only. */
export async function GET(request) {
  try {
    const admin = await requireAdmin(request);
    if (!admin.ok) return adminErrorResponse(admin);

    const { searchParams } = new URL(request.url);
    const fileName = searchParams.get('fileName') || `gallery_${Date.now()}.jpg`;
    const { token, expire, signature } = generateUploadSignature({ fileName });

    return NextResponse.json({
      token,
      expire,
      signature,
      fileName,
      publicKey: publicKey || (process.env.IMAGEKIT_PUBLIC_KEY || '').trim(),
      urlEndpoint: urlEndpoint || (process.env.NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT || '').trim(),
    });
  } catch (error) {
    console.error('[imagekit] Error generating upload signature:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to generate upload signature' },
      { status: 500 }
    );
  }
}
