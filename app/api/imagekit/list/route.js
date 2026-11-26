import { NextResponse } from 'next/server';
import { requireAdmin, adminErrorResponse } from '@/server/src/adminAuth';
import { listImageKitFiles } from '@/server/src/imagekit';

export const dynamic = 'force-dynamic';

const GALLERY_ROOT = '/timber/gallery/';

function ensureTrailingSlash(p) {
  return p.endsWith('/') ? p : `${p}/`;
}

function normalizePath(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  let p = raw || GALLERY_ROOT;
  if (!p.startsWith('/')) p = `/${p}`;
  p = p.replace(/\/+/g, '/');
  p = ensureTrailingSlash(p);
  if (p.includes('..')) {
    throw new Error('Invalid folder path');
  }
  // Only allow listing within the gallery root
  if (!p.startsWith(GALLERY_ROOT)) {
    throw new Error(`Invalid folder path. Must be within ${GALLERY_ROOT}`);
  }
  return p;
}

function endsWithFolderName(path, name) {
  if (!path || !name) return false;
  const norm = ensureTrailingSlash(path).toLowerCase();
  const n = name.toLowerCase().replace(/\/+$/g, '');
  return norm.endsWith(`/${n}/`);
}

function resolveFolderFullPath(item) {
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  const rawFilePath = typeof item.filePath === 'string' ? item.filePath.trim() : '';
  const rawFolderPath = typeof item.folderPath === 'string' ? item.folderPath.trim() : '';

  // Prefer a candidate that already represents the full folder path ending with /name/
  for (const candidate of [rawFilePath, rawFolderPath]) {
    if (candidate && endsWithFolderName(candidate, name)) {
      return ensureTrailingSlash(candidate.replace(/\/+/g, '/'));
    }
  }

  // If folderPath looks like a parent path, join it with name
  if (rawFolderPath && name) {
    const joined = ensureTrailingSlash(`${ensureTrailingSlash(rawFolderPath.replace(/\/+/g, '/'))}${name}`);
    // Guard against accidental double-append
    const lowerName = name.toLowerCase();
    if (!joined.toLowerCase().endsWith(`/${lowerName}/${lowerName}/`)) {
      return joined;
    }
  }

  if (rawFilePath) return ensureTrailingSlash(rawFilePath.replace(/\/+/g, '/'));
  if (name) return ensureTrailingSlash(`${GALLERY_ROOT}${name}`);
  return GALLERY_ROOT;
}

/**
 * GET /api/imagekit/list?path=/timber/gallery/&skip=0&limit=100&includeFolder=true
 * Lists ImageKit assets in the gallery folder. Admin only.
 */
export async function GET(request) {
  try {
    const admin = await requireAdmin(request);
    if (!admin.ok) return adminErrorResponse(admin);

    const { searchParams } = new URL(request.url);
    const path = normalizePath(searchParams.get('path'));
    const skip = Math.max(0, Number(searchParams.get('skip') || 0));
    const limit = Math.max(1, Math.min(100, Number(searchParams.get('limit') || 100)));
    const includeFolder = searchParams.get('includeFolder') === 'true';

    console.info('[imagekit][list] request', { requestedPath: path, imagekitPathParam: path, skip, limit, includeFolder });

    const items = await listImageKitFiles({ path, skip, limit, includeFolder });

    // Temporary sanitized diagnostics (no credentials/tokens)
    const rawSample = items.slice(0, 5).map((item) => ({
      type: item?.type,
      name: item?.name,
      filePath: item?.filePath,
      folderPath: item?.folderPath,
      fileId: item?.fileId ? '[present]' : '',
    }));
    console.info('[imagekit][list] rawSample', rawSample);

    // Normalize to a safe shape for the client (no secrets)
    const files = items.map((item) => {
      const isFolder = item.type === 'folder';
      const name = typeof item.name === 'string' ? item.name : '';
      const resolvedPath = isFolder
        ? resolveFolderFullPath(item)
        : (typeof item.filePath === 'string' ? item.filePath : '');

      return {
        type: isFolder ? 'folder' : 'file',
        fileId: item.fileId || '',
        name,
        filePath: resolvedPath,
        url: item.url || '',
        thumbnail: item.thumbnail || item.url || '',
        fileType: item.fileType || '',
        size: typeof item.size === 'number' ? item.size : 0,
        mime: item.mime || '',
        createdAt: item.createdAt || '',
      };
    });

    const folderCount = files.filter((f) => f.type === 'folder').length;
    const fileCount = files.filter((f) => f.type === 'file').length;
    console.info('[imagekit][list] response', {
      requestedPath: path,
      returnedFolderCount: folderCount,
      returnedFileCount: fileCount,
      hasMore: items.length === limit,
      sampleFiles: files.filter((f) => f.type === 'file').slice(0, 5).map((f) => ({ name: f.name, filePath: f.filePath })),
    });

    return NextResponse.json({
      path,
      skip,
      limit,
      count: files.length,
      folderCount,
      fileCount,
      hasMore: items.length === limit,
      items: files,
    });
  } catch (error) {
    console.error('[imagekit] List API error:', error);
    const message = error instanceof Error ? error.message : 'Failed to list ImageKit files';
    const status = message.startsWith('Invalid folder path') ? 400 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
