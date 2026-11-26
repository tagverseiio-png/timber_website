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
  constructor(message, status) {
    super(message);
    this.name = 'FirestoreAccessError';
    this.status = status;
  }
}

async function fsRequest(url, idToken, { method = 'POST', body } = {}) {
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
    const op = url.split(':').pop()?.split('/').pop() || 'request';
    console.error(`[firestoreRest] ${method} ${op} -> ${res.status}:`, errText);
    let firestoreMsg = errText;
    try {
      const parsed = JSON.parse(errText);
      if (parsed?.error?.message) {
        firestoreMsg = `${parsed.error.status || res.status}: ${parsed.error.message}`;
      }
    } catch {
      /* keep raw text */
    }
    throw new FirestoreAccessError(`Firestore ${op} failed (${res.status}): ${firestoreMsg}`, res.status);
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
