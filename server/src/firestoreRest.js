// Server-only Firestore REST helpers.
// Requests are made AS the signed-in admin (their Firebase ID token), so
// Firestore Security Rules stay the single source of truth - no service
// account is needed and nothing here can bypass the rules.

const PROJECT_ID = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'timber-15a4d';
const DB = `projects/${PROJECT_ID}/databases/(default)/documents`;
const BASE = `https://firestore.googleapis.com/v1/${DB}`;

export const RATE_LIMIT = 60; // requests
export const RATE_WINDOW_MS = 60 * 1000;
// Rules only allow a window reset once the window is >= 60s old (Google clock).
// Reset slightly later on our side so both clocks agree.
const RESET_AFTER_MS = RATE_WINDOW_MS + 2000;

export class FirestoreAccessError extends Error {
  constructor(message, status, details = {}) {
    super(message);
    this.name = 'FirestoreAccessError';
    this.status = status;
    this.operation = details.operation || 'request';
    this.firestoreStatus = details.firestoreStatus || '';
    this.firestoreMessage = details.firestoreMessage || '';
    this.rawBody = details.rawBody || '';
    if (details.cause) this.cause = details.cause;
  }
}

export function redactDocId(docId) {
  const id = String(docId || '');
  if (id.length <= 12) return `${id.slice(0, 4)}…`;
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

export function sanitizeFirestoreMessage(message) {
  return String(message || '')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{10,}/g, '[REDACTED_KEY]')
    .replace(/(\/documents\/gallery\/)([A-Za-z0-9_-]+)/g, (_, prefix, id) => `${prefix}${redactDocId(id)}`)
    .replace(/(\/documents\/rateLimits\/)([A-Za-z0-9_-]+)/g, (_, prefix, id) => `${prefix}${redactDocId(id)}`)
    .slice(0, 500);
}

async function fsRequest(url, idToken, { method = 'POST', body, operation } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  if (res.status === 404 && method === 'GET') return { notFound: true };
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const op = operation || url.split(':').pop()?.split('/').pop() || 'request';
    let firestoreStatus = String(res.status);
    let firestoreMsg = errText;
    try {
      const parsed = JSON.parse(errText);
      if (parsed?.error?.message) {
        firestoreStatus = String(parsed.error.status || res.status);
        firestoreMsg = parsed.error.message;
      }
    } catch {
      /* keep raw text */
    }
    const safeMsg = sanitizeFirestoreMessage(firestoreMsg);
    console.error(`[firestoreRest] ${method} ${op} -> ${res.status} ${firestoreStatus}: ${safeMsg}`);
    throw new FirestoreAccessError(
      `Firestore ${op} failed (${res.status}): ${sanitizeFirestoreMessage(firestoreStatus)}: ${safeMsg}`,
      res.status,
      {
        operation: op,
        firestoreStatus: sanitizeFirestoreMessage(firestoreStatus),
        firestoreMessage: safeMsg,
        rawBody: sanitizeFirestoreMessage(errText),
      }
    );
  }
  return res.status === 204 ? {} : res.json();
}

/**
 * Shared, atomic rate limiter backed by Firestore (`rateLimits/{uid}`).
 * Uses optimistic concurrency (read + conditional commit with updateTime precondition)
 * instead of beginTransaction, because Firestore REST beginTransaction is not
 * compatible with Firebase ID-token / security-rules authentication.
 *
 * @returns {Promise<{ allowed: boolean, retryAfterSeconds: number, count: number }>}
 */
export async function consumeRateLimit(uid, idToken) {
  const name = `${DB}/rateLimits/${uid}`;
  const docUrl = `${BASE}/rateLimits/${uid}`;

  for (let attempt = 0; attempt < 4; attempt++) {
    const doc = await fsRequest(docUrl, idToken, { method: 'GET' });
    const found = doc?.notFound ? null : doc;

    const now = Date.now();
    let write;
    let count;

    if (found) {
      const prevCount = Number(found.fields?.count?.integerValue || 0);
      const windowStart = Date.parse(found.fields?.windowStart?.timestampValue || '') || 0;
      const age = now - windowStart;

      if (age >= RESET_AFTER_MS) {
        count = 1;
        write = {
          update: { name, fields: { count: { integerValue: '1' } } },
          updateTransforms: [{ fieldPath: 'windowStart', setToServerValue: 'REQUEST_TIME' }],
          currentDocument: { updateTime: found.updateTime },
        };
      } else if (prevCount >= RATE_LIMIT) {
        const retryMs = Math.max(1000, windowStart + RESET_AFTER_MS - now);
        return { allowed: false, count: prevCount, retryAfterSeconds: Math.ceil(retryMs / 1000) };
      } else {
        count = prevCount + 1;
        // Write both fields explicitly (no updateMask) so the resulting document
        // always has exactly {count, windowStart}, satisfying rules' hasOnly check
        // even if the existing doc somehow contains extra fields.
        write = {
          update: {
            name,
            fields: {
              count: { integerValue: String(count) },
              ...(found.fields?.windowStart ? { windowStart: found.fields.windowStart } : {}),
            },
          },
          ...(found.fields?.windowStart
            ? {}
            : { updateTransforms: [{ fieldPath: 'windowStart', setToServerValue: 'REQUEST_TIME' }] }),
          currentDocument: { updateTime: found.updateTime },
        };
      }
    } else {
      count = 1;
      write = {
        update: { name, fields: { count: { integerValue: '1' } } },
        updateTransforms: [{ fieldPath: 'windowStart', setToServerValue: 'REQUEST_TIME' }],
        currentDocument: { exists: false },
      };
    }

    try {
      await fsRequest(`${BASE}:commit`, idToken, { body: { writes: [write] } });
      return { allowed: true, count, retryAfterSeconds: 0 };
    } catch (err) {
      // 409 ABORTED / FAILED_PRECONDITION = concurrent write, retry with fresh read
      if (err instanceof FirestoreAccessError && (err.status === 409 || err.status === 400) && attempt < 3) {
        // 400 can be FAILED_PRECONDITION in some Firestore REST responses
        continue;
      }
      throw err;
    }
  }
  throw new FirestoreAccessError('Rate limiter could not commit', 409);
}

const DOC_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SHA1 = /^[a-f0-9]{40}$/;

/** Convert plain JS values into Firestore REST field values. */
function toFirestoreFields(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (value === undefined) continue;
    if (typeof value === 'string') out[key] = { stringValue: value };
    else if (typeof value === 'boolean') out[key] = { booleanValue: value };
    else if (typeof value === 'number') {
      out[key] = Number.isInteger(value)
        ? { integerValue: String(value) }
        : { doubleValue: value };
    } else if (value === null) out[key] = { nullValue: null };
    else throw new FirestoreAccessError(`Unsupported Firestore field type: ${key}`, 400);
  }
  return out;
}

function fromFirestoreValue(value) {
  if (!value || typeof value !== 'object') return undefined;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('booleanValue' in value) return value.booleanValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('nullValue' in value) return null;
  return undefined;
}

function documentToGalleryRecord(document) {
  if (!document) return null;
  const id = String(document.name || '').split('/').pop() || '';
  const fields = document.fields || {};
  return {
    id,
    title: fromFirestoreValue(fields.title) || '',
    imageUrl: fromFirestoreValue(fields.imageUrl) || '',
    originalUrl: fromFirestoreValue(fields.originalUrl) || '',
    gridUrl: fromFirestoreValue(fields.gridUrl) || '',
    fullUrl: fromFirestoreValue(fields.fullUrl) || '',
    imageKitFileId: fromFirestoreValue(fields.imageKitFileId) || '',
    imageKitFilePath: fromFirestoreValue(fields.imageKitFilePath) || '',
    fileName: fromFirestoreValue(fields.fileName) || '',
    fileSize: Number(fromFirestoreValue(fields.fileSize)) || 0,
    width: Number(fromFirestoreValue(fields.width)) || 0,
    height: Number(fromFirestoreValue(fields.height)) || 0,
    lowRes: fromFirestoreValue(fields.lowRes) === true,
    sha1: fromFirestoreValue(fields.sha1) || '',
  };
}

/**
 * Find one gallery document by content SHA-1. A single-field equality query
 * uses Firestore's automatic index, so no collection scan is required.
 */
export async function findGalleryDocBySha1(sha1, idToken) {
  if (!SHA1.test(sha1 || '')) return null;
  const rows = await fsRequest(`${BASE}:runQuery`, idToken, {
    operation: 'findGalleryDocBySha1',
    body: {
      structuredQuery: {
        from: [{ collectionId: 'gallery' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'sha1' },
            op: 'EQUAL',
            value: { stringValue: sha1 },
          },
        },
        limit: 1,
      },
    },
  });
  if (!Array.isArray(rows)) return null;
  const row = rows.find((item) => item.document);
  return documentToGalleryRecord(row && row.document);
}

function galleryDocResourceName(docId) {
  return `${DB}/gallery/${docId}`;
}

/** Create gallery/{docId} only if it does not already exist. */
export async function createGalleryDoc(docId, fields, idToken) {
  if (!DOC_ID.test(docId || '')) throw new FirestoreAccessError('Invalid gallery doc ID', 400);
  const name = galleryDocResourceName(docId);
  try {
    await fsRequest(`${BASE}:commit`, idToken, {
      operation: 'createGalleryDoc',
      body: {
        writes: [
          {
            update: { name, fields: toFirestoreFields(fields) },
            currentDocument: { exists: false },
          },
        ],
      },
    });
  } catch (err) {
    if (err instanceof FirestoreAccessError) {
      err.targetDocId = redactDocId(docId);
    }
    throw err;
  }
  return docId;
}

/** Update an existing gallery/{docId} document with only the supplied fields. */
export async function updateGalleryDoc(docId, fields, idToken) {
  if (!DOC_ID.test(docId || '')) throw new FirestoreAccessError('Invalid gallery doc ID', 400);
  const name = galleryDocResourceName(docId);
  const firestoreFields = toFirestoreFields(fields);
  try {
    await fsRequest(`${BASE}:commit`, idToken, {
      operation: 'updateGalleryDoc',
      body: {
        writes: [
          {
            update: { name, fields: firestoreFields },
            updateMask: { fieldPaths: Object.keys(firestoreFields) },
            currentDocument: { exists: true },
          },
        ],
      },
    });
  } catch (err) {
    if (err instanceof FirestoreAccessError) {
      err.targetDocId = redactDocId(docId);
    }
    throw err;
  }
}

/** Read `gallery/{docId}` as the admin. Returns the imageKitFileId or null if missing. */
export async function getGalleryDocFileId(docId, idToken) {
  if (!DOC_ID.test(docId || '')) return { exists: false };
  const data = await fsRequest(`${BASE}/gallery/${docId}`, idToken, { method: 'GET' });
  if (data.notFound) return { exists: false };
  return { exists: true, imageKitFileId: data.fields?.imageKitFileId?.stringValue || '' };
}

/** True when any gallery document currently references this ImageKit fileId. */
export async function isFileIdReferenced(fileId, idToken) {
  const rows = await fsRequest(`${BASE}:runQuery`, idToken, {
    body: {
      structuredQuery: {
        from: [{ collectionId: 'gallery' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'imageKitFileId' },
            op: 'EQUAL',
            value: { stringValue: fileId },
          },
        },
        limit: 1,
      },
    },
  });
  return Array.isArray(rows) && rows.some((r) => r.document);
}
