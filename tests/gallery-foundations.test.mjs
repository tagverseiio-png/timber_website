import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

import {
  analyzeGalleryImage,
  validateGalleryImageInput,
} from '../server/src/galleryImage.js';
import {
  processGalleryUpload,
  GalleryUploadError,
} from '../server/src/galleryUpload.js';
import imagekitUrls from '../lib/gallery/imagekitUrls.js';
import {
  createGalleryDoc,
  updateGalleryDoc,
  redactDocId,
  sanitizeFirestoreMessage,
} from '../server/src/firestoreRest.js';

const { buildGalleryUrlSet, getGalleryVariantUrl, stripExistingTransformations } = imagekitUrls;
const ORIGINAL = 'https://ik.imagekit.io/t56pwj9mg/timber/gallery/photo.jpg';

async function makeImage(format, width, height, orientation) {
  let pipeline = sharp({
    create: { width, height, channels: 3, background: { r: 90, g: 120, b: 140 } },
  });
  if (format === 'jpeg') pipeline = pipeline.jpeg();
  else if (format === 'png') pipeline = pipeline.png();
  else pipeline = pipeline.webp();
  if (orientation) pipeline = pipeline.withMetadata({ orientation });
  return pipeline.toBuffer();
}

function baseDeps(overrides = {}) {
  const calls = { find: [], create: [], update: [], upload: [], delete: [] };
  return {
    calls,
    findBySha1: async (sha1) => {
      calls.find.push(sha1);
      return null;
    },
    createGalleryDoc: async (docId, fields) => {
      calls.create.push({ docId, fields });
      return docId;
    },
    updateGalleryDoc: async (docId, fields) => {
      calls.update.push({ docId, fields });
    },
    uploadToImageKit: async (buffer, fileName, metadata) => {
      calls.upload.push({ buffer, fileName, metadata });
      return {
        url: ORIGINAL,
        fileId: 'abc123def456',
        filePath: '/timber/gallery/test.jpg',
      };
    },
    deleteFromImageKit: async (fileId) => {
      calls.delete.push(fileId);
    },
    ...overrides,
  };
}

test('normal JPEG: validates, decodes, and hashes actual bytes', async () => {
  const buffer = await makeImage('jpeg', 1200, 800);
  const result = await analyzeGalleryImage(buffer, {
    fileName: 'sofa.jpg',
    mimeType: 'image/jpeg',
  });
  assert.equal(result.format, 'jpeg');
  assert.equal(result.width, 1200);
  assert.equal(result.height, 800);
  assert.equal(result.lowRes, false);
  assert.match(result.sha1, /^[a-f0-9]{40}$/);
});

test('PNG: supported and decoded', async () => {
  const buffer = await makeImage('png', 640, 480);
  const result = await analyzeGalleryImage(buffer, {
    fileName: 'chair.png',
    mimeType: 'image/png',
  });
  assert.equal(result.format, 'png');
  assert.equal(result.width, 640);
  assert.equal(result.height, 480);
  assert.equal(result.lowRes, true);
});

test('WebP: supported and decoded', async () => {
  const buffer = await makeImage('webp', 1000, 750);
  const result = await analyzeGalleryImage(buffer, {
    fileName: 'table.webp',
    mimeType: 'image/webp',
  });
  assert.equal(result.format, 'webp');
  assert.equal(result.width, 1000);
  assert.equal(result.height, 750);
});

test('over 10 MB: rejected before decoding', () => {
  assert.throws(
    () =>
      validateGalleryImageInput({
        fileName: 'huge.jpg',
        mimeType: 'image/jpeg',
        byteSize: 10 * 1024 * 1024 + 1,
      }),
    /10 MB or smaller/
  );
});

test('corrupted image: rejected with a clear error', async () => {
  await assert.rejects(
    analyzeGalleryImage(Buffer.from('this is not an image'), {
      fileName: 'broken.jpg',
      mimeType: 'image/jpeg',
    }),
    /corrupted or not a readable image/
  );
});

test('same content with different filenames: identical SHA-1', async () => {
  const buffer = await makeImage('jpeg', 900, 600);
  const first = await analyzeGalleryImage(buffer, {
    fileName: 'first.jpg',
    mimeType: 'image/jpeg',
  });
  const second = await analyzeGalleryImage(buffer, {
    fileName: 'renamed-copy.jpeg',
    mimeType: 'image/jpeg',
  });
  assert.equal(first.sha1, second.sha1);
});

test('EXIF orientation 6: Sharp rotation gives corrected dimensions', async () => {
  const buffer = await makeImage('jpeg', 1200, 800, 6);
  const result = await analyzeGalleryImage(buffer, {
    fileName: 'rotated.jpg',
    mimeType: 'image/jpeg',
  });
  assert.equal(result.orientation, 6);
  assert.equal(result.width, 800);
  assert.equal(result.height, 1200);
});

test('URL variants: original, 800px 4:3 grid, and 1600px full', () => {
  const urls = buildGalleryUrlSet({
    originalUrl: ORIGINAL,
    width: 1600,
    height: 1200,
    lowRes: false,
  });
  assert.equal(urls.originalUrl, ORIGINAL);
  assert.equal(
    new URL(urls.gridUrl).searchParams.get('tr'),
    'w-800,h-600,c-maintain_ratio_no_enlarge,f-auto,q-auto'
  );
  assert.equal(
    new URL(urls.fullUrl).searchParams.get('tr'),
    'w-1600,c-at_max,f-auto,q-auto'
  );
});

test('low-res handling: 640px target and never upscale', () => {
  const urls = buildGalleryUrlSet({
    originalUrl: ORIGINAL,
    width: 800,
    height: 600,
    lowRes: true,
  });
  assert.equal(
    new URL(urls.gridUrl).searchParams.get('tr'),
    'w-640,h-480,c-maintain_ratio_no_enlarge,f-auto,q-auto'
  );
  assert.equal(
    new URL(urls.fullUrl).searchParams.get('tr'),
    'w-640,c-at_max,f-auto,q-auto'
  );

  const tiny = buildGalleryUrlSet({
    originalUrl: ORIGINAL,
    width: 400,
    height: 300,
    lowRes: true,
  });
  assert.equal(
    new URL(tiny.gridUrl).searchParams.get('tr'),
    'w-400,h-300,c-maintain_ratio_no_enlarge,f-auto,q-auto'
  );
  assert.equal(
    new URL(tiny.fullUrl).searchParams.get('tr'),
    'w-400,c-at_max,f-auto,q-auto'
  );
});

test('existing transformations are stripped before building variants', () => {
  const stripped = stripExistingTransformations(`${ORIGINAL}?tr=w-100,f-auto`);
  assert.equal(stripped, ORIGINAL);
  const built = getGalleryVariantUrl(
    { url: `${ORIGINAL}?tr=w-100,f-auto`, width: 1200, height: 800 },
    'grid'
  );
  assert.equal(new URL(built).searchParams.getAll('tr').length, 1);
});

test('legacy URLs: Firebase untouched; ImageKit without dimensions keeps old transform', () => {
  const firebase =
    'https://firebasestorage.googleapis.com/v0/b/timber/o/gallery%2Fa.jpg?alt=media';
  assert.equal(getGalleryVariantUrl({ provider: 'firebase', url: firebase }), firebase);
  const legacy = getGalleryVariantUrl({ provider: 'imagekit', url: ORIGINAL }, 'grid');
  assert.equal(new URL(legacy).searchParams.get('tr'), 'w-400,q-75,f-auto');
});

test('normal upload: uploads once, writes compatible Firestore fields', async () => {
  const buffer = await makeImage('jpeg', 1200, 800);
  const deps = baseDeps();
  const result = await processGalleryUpload({
    buffer,
    fileName: 'sofa.jpg',
    mimeType: 'image/jpeg',
    metadata: {
      title: 'Sofa',
      description: 'Oak',
      category: 'Sofas',
      orderIndex: 2,
      isActive: true,
    },
    ...deps,
  });

  assert.equal(result.success, true);
  assert.equal(result.docId, result.sha1);
  assert.equal(deps.calls.upload.length, 1);
  assert.equal(deps.calls.create.length, 1);
  assert.equal(deps.calls.delete.length, 0);
  const fields = deps.calls.create[0].fields;
  assert.equal(fields.imageUrl, ORIGINAL);
  assert.equal(fields.originalUrl, ORIGINAL);
  assert.equal(fields.imageProvider, 'imagekit');
  assert.equal(fields.sha1, result.sha1);
  assert.equal(fields.width, 1200);
  assert.equal(fields.height, 800);
  assert.equal(typeof fields.lowRes, 'boolean');
  assert.match(fields.gridUrl, /tr=w-800,h-600/);
  assert.match(fields.fullUrl, /tr=w-1600/);
});

test('duplicate content: detected before any ImageKit upload', async () => {
  const buffer = await makeImage('jpeg', 900, 600);
  const deps = baseDeps({
    findBySha1: async () => ({ id: 'existing', title: 'Existing photo', imageUrl: ORIGINAL }),
  });
  await assert.rejects(
    processGalleryUpload({
      buffer,
      fileName: 'renamed.jpg',
      mimeType: 'image/jpeg',
      metadata: { title: 'Copy', category: 'Other', orderIndex: 0, isActive: true },
      ...deps,
    }),
    (err) => err instanceof GalleryUploadError && err.code === 'DUPLICATE'
  );
  assert.equal(deps.calls.upload.length, 0);
  assert.equal(deps.calls.create.length, 0);
});

test('replacement: updates the existing document instead of creating a new one', async () => {
  const buffer = await makeImage('jpeg', 1400, 900);
  const deps = baseDeps();
  const result = await processGalleryUpload({
    buffer,
    fileName: 'new-sofa.jpg',
    mimeType: 'image/jpeg',
    docId: 'gallery-123',
    metadata: { title: 'New sofa', category: 'Sofas', orderIndex: 1, isActive: true },
    ...deps,
  });
  assert.equal(result.docId, 'gallery-123');
  assert.equal(deps.calls.update.length, 1);
  assert.equal(deps.calls.create.length, 0);
});

test('identical replacement: reuses the existing asset and skips upload', async () => {
  const buffer = await makeImage('jpeg', 900, 600);
  const deps = baseDeps({
    findBySha1: async () => ({
      id: 'same-doc',
      title: 'Original',
      imageUrl: ORIGINAL,
      originalUrl: ORIGINAL,
      imageKitFileId: 'abc123def456',
    }),
  });
  const result = await processGalleryUpload({
    buffer,
    fileName: 'same-bytes.jpg',
    mimeType: 'image/jpeg',
    docId: 'same-doc',
    metadata: { title: 'Renamed only', category: 'Other', orderIndex: 0, isActive: true },
    ...deps,
  });
  assert.equal(result.unchanged, true);
  assert.equal(deps.calls.upload.length, 0);
  assert.equal(deps.calls.update.length, 1);
});

test('metadata failure: uploaded asset is deleted for cleanup', async () => {
  const buffer = await makeImage('jpeg', 1000, 700);
  const deps = baseDeps({
    createGalleryDoc: async () => {
      throw new Error('Firestore unavailable');
    },
  });
  await assert.rejects(
    processGalleryUpload({
      buffer,
      fileName: 'orphan.jpg',
      mimeType: 'image/jpeg',
      metadata: { title: 'Orphan', category: 'Other', orderIndex: 0, isActive: true },
      ...deps,
    }),
    (err) =>
      err instanceof GalleryUploadError &&
      err.code === 'METADATA_FAILED' &&
      err.details?.cleanupAttempted === true &&
      err.details?.cleanupSucceeded === true
  );
  assert.deepEqual(deps.calls.delete, ['abc123def456']);
});

function firestoreError(status, firestoreStatus, firestoreMessage) {
  const err = new Error(`Firestore createGalleryDoc failed (${status}): ${firestoreStatus}: ${firestoreMessage}`);
  err.name = 'FirestoreAccessError';
  err.status = status;
  err.operation = 'createGalleryDoc';
  err.firestoreStatus = firestoreStatus;
  err.firestoreMessage = firestoreMessage;
  return err;
}

for (const scenario of [
  { status: 400, firestoreStatus: 'INVALID_ARGUMENT', message: 'Bad field', classification: 'invalid' },
  { status: 401, firestoreStatus: 'UNAUTHENTICATED', message: 'Token expired', classification: 'auth' },
  { status: 403, firestoreStatus: 'PERMISSION_DENIED', message: 'Missing or insufficient permissions', classification: 'permission' },
  { status: 409, firestoreStatus: 'ABORTED', message: 'Transaction contention', classification: 'conflict' },
  { status: 429, firestoreStatus: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded', classification: 'rate-limit' },
  { status: 503, firestoreStatus: 'UNAVAILABLE', message: 'Backend unavailable', classification: 'server' },
]) {
  test(`metadata failure classification: ${scenario.status} ${scenario.firestoreStatus}`, async () => {
    const buffer = await makeImage('jpeg', 1000, 700);
    const original = firestoreError(scenario.status, scenario.firestoreStatus, scenario.message);
    const deps = baseDeps({
      createGalleryDoc: async () => {
        throw original;
      },
    });
    await assert.rejects(
      processGalleryUpload({
        buffer,
        fileName: 'classified.jpg',
        mimeType: 'image/jpeg',
        metadata: { title: 'Classified', category: 'Other', orderIndex: 0, isActive: true },
        ...deps,
      }),
      (err) => {
        assert.ok(err instanceof GalleryUploadError);
        assert.equal(err.code, 'METADATA_FAILED');
        assert.equal(err.details?.classification, scenario.classification);
        assert.equal(err.details?.firestoreStatus, scenario.status);
        assert.equal(err.details?.firestoreStatusText, scenario.firestoreStatus);
        assert.equal(err.details?.firestoreOperation, 'createGalleryDoc');
        assert.match(String(err.details?.targetDocId || ''), /…/);
        assert.equal(err.details?.cleanupAttempted, true);
        assert.equal(err.details?.cleanupSucceeded, true);
        assert.equal(err.cause, original);
        return true;
      }
    );
    assert.deepEqual(deps.calls.delete, ['abc123def456']);
  });
}

test('409 ALREADY_EXISTS is treated as duplicate, not generic conflict', async () => {
  const buffer = await makeImage('jpeg', 1000, 700);
  const deps = baseDeps({
    createGalleryDoc: async () => {
      throw firestoreError(409, 'ALREADY_EXISTS', 'Document already exists: projects/p/databases/(default)/documents/gallery/abc123');
    },
  });
  await assert.rejects(
    processGalleryUpload({
      buffer,
      fileName: 'dup.jpg',
      mimeType: 'image/jpeg',
      metadata: { title: 'Dup', category: 'Other', orderIndex: 0, isActive: true },
      ...deps,
    }),
    (err) =>
      err instanceof GalleryUploadError &&
      err.code === 'DUPLICATE' &&
      err.status === 409 &&
      err.details?.cleanupAttempted === true &&
      err.details?.cleanupSucceeded === true
  );
  assert.deepEqual(deps.calls.delete, ['abc123def456']);
});

test('400 FAILED_PRECONDITION already exists is treated as duplicate', async () => {
  const buffer = await makeImage('jpeg', 1000, 700);
  const deps = baseDeps({
    createGalleryDoc: async () => {
      throw firestoreError(400, 'FAILED_PRECONDITION', 'Document already exists: projects/p/databases/(default)/documents/gallery/abc123');
    },
  });
  await assert.rejects(
    processGalleryUpload({
      buffer,
      fileName: 'dup2.jpg',
      mimeType: 'image/jpeg',
      metadata: { title: 'Dup2', category: 'Other', orderIndex: 0, isActive: true },
      ...deps,
    }),
    (err) => err instanceof GalleryUploadError && err.code === 'DUPLICATE'
  );
  assert.deepEqual(deps.calls.delete, ['abc123def456']);
});

test('metadata failure: cleanup failure is reported but diagnostics preserved', async () => {
  const buffer = await makeImage('jpeg', 1000, 700);
  const deps = baseDeps({
    createGalleryDoc: async () => {
      throw firestoreError(403, 'PERMISSION_DENIED', 'Missing or insufficient permissions');
    },
    deleteFromImageKit: async () => {
      throw new Error('delete failed');
    },
  });
  await assert.rejects(
    processGalleryUpload({
      buffer,
      fileName: 'orphan2.jpg',
      mimeType: 'image/jpeg',
      metadata: { title: 'Orphan2', category: 'Other', orderIndex: 0, isActive: true },
      ...deps,
    }),
    (err) =>
      err instanceof GalleryUploadError &&
      err.code === 'METADATA_FAILED' &&
      err.details?.cleanupAttempted === true &&
      err.details?.cleanupSucceeded === false &&
      /could not be removed automatically/.test(err.message)
  );
});

test('Firestore diagnostics are sanitized and doc IDs redacted', () => {
  const raw =
    'PERMISSION_DENIED: Bearer eyJabc.def.ghi /documents/gallery/abcdefghijklmnop1234 key AIzaSyB4wMZ0rw8ri5YFFrFPcR8eKtFmqml5OEs';
  const safe = sanitizeFirestoreMessage(raw);
  assert.doesNotMatch(safe, /eyJabc/);
  assert.doesNotMatch(safe, /AIza/);
  assert.match(safe, /Bearer \[REDACTED\]/);
  assert.match(safe, /\[REDACTED_KEY\]/);
  assert.match(safe, /\/documents\/gallery\/abcdefgh…1234/);
  assert.equal(redactDocId('abcdefghijklmnop1234'), 'abcdefgh…1234');
});

test('createGalleryDoc uses Firestore document resource name, not HTTPS URL', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options: { ...options, body: JSON.parse(options.body) } });
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    await createGalleryDoc('abc123doc', { title: 'Test', isActive: true, orderIndex: 1 }, 'id-token');
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      'https://firestore.googleapis.com/v1/projects/timber-15a4d/databases/(default)/documents:commit'
    );
    const write = calls[0].options.body.writes[0];
    assert.equal(
      write.update.name,
      'projects/timber-15a4d/databases/(default)/documents/gallery/abc123doc'
    );
    assert.doesNotMatch(write.update.name, /^https?:/);
    assert.deepEqual(write.currentDocument, { exists: false });
    assert.equal(write.update.fields.title.stringValue, 'Test');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('updateGalleryDoc uses Firestore document resource name and update-if-exists precondition', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options: { ...options, body: JSON.parse(options.body) } });
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    await updateGalleryDoc('abc123doc', { title: 'Updated', isActive: false }, 'id-token');
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      'https://firestore.googleapis.com/v1/projects/timber-15a4d/databases/(default)/documents:commit'
    );
    const write = calls[0].options.body.writes[0];
    assert.equal(
      write.update.name,
      'projects/timber-15a4d/databases/(default)/documents/gallery/abc123doc'
    );
    assert.doesNotMatch(write.update.name, /^https?:/);
    assert.deepEqual(write.currentDocument, { exists: true });
    assert.deepEqual(write.updateMask, { fieldPaths: ['title', 'isActive'] });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('findGalleryDocBySha1 uses HTTPS runQuery endpoint and sha1 filter', async () => {
  const { findGalleryDocBySha1 } = await import('../server/src/firestoreRest.js');
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options: { ...options, body: JSON.parse(options.body) } });
    return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    await findGalleryDocBySha1('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'id-token');
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      'https://firestore.googleapis.com/v1/projects/timber-15a4d/databases/(default)/documents:runQuery'
    );
    const where = calls[0].options.body.structuredQuery.where;
    assert.equal(where.fieldFilter.field.fieldPath, 'sha1');
    assert.equal(where.fieldFilter.op, 'EQUAL');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
