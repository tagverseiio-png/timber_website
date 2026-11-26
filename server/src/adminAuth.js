// Server-only: authenticate an admin request.
//
// Token verification is delegated to Google (Identity Toolkit accounts:lookup),
// which validates the JWT signature, expiry and project, and rejects disabled or
// deleted users. We never trust a locally decoded token.
//
// Admin = (allow-listed email AND emailVerified === true) OR custom claim admin === true.
// This mirrors `isAdmin()` in firestore.rules exactly.

import { NextResponse } from 'next/server';
import { consumeRateLimit, FirestoreAccessError } from '@/server/src/firestoreRest';

// Keep in sync with firestore.rules and lib/auth/admin.ts
const ADMIN_EMAILS = [
  'admin@timber.com',
  'admin@timber_ts.com',
  'admin@timber-ts.com',
  'admin@tgtimber.com',
  'admin@tg-timber.com',
  'admin@tg.timber',
  'admin@timberteak.com',
];

/**
 * @param {Request} request
 * @param {{ rateLimit?: boolean }} [options]
 * @returns {Promise<
 *   | { ok: true, uid: string, email: string, idToken: string }
 *   | { ok: false, status: number, error: string, retryAfterSeconds?: number }>}
 */
export async function requireAdmin(request, { rateLimit = true } = {}) {
  const authHeader = request.headers.get('authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!idToken) {
    return { ok: false, status: 401, error: 'Unauthorized: Missing Firebase ID token' };
  }

  // Public web API key (same fallback as lib/env.ts so production keeps working).
  const apiKey =
    process.env.NEXT_PUBLIC_FIREBASE_API_KEY || 'AIzaSyB4wMZ0rw8ri5YFFrFPcR8eKtFmqml5OEs';

  let user;
  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        cache: 'no-store',
      }
    );
    if (!res.ok) {
      return { ok: false, status: 401, error: 'Unauthorized: Invalid Firebase ID token' };
    }
    const data = await res.json();
    user = data.users && data.users[0];
  } catch {
    return { ok: false, status: 502, error: 'Could not verify Firebase ID token' };
  }
  if (!user || user.disabled) {
    return { ok: false, status: 401, error: 'Unauthorized: Invalid Firebase ID token' };
  }

  // Custom claims come from Google's response (TLS), not from the client token.
  let claims = {};
  try {
    claims = user.customAttributes ? JSON.parse(user.customAttributes) : {};
  } catch {
    claims = {};
  }

  const email = (user.email || '').toLowerCase().trim();
  const hasAdminClaim = claims.admin === true;
  const isAllowlisted = ADMIN_EMAILS.includes(email);

  if (!hasAdminClaim) {
    if (!isAllowlisted) {
      return { ok: false, status: 403, error: 'Forbidden: Admin access required' };
    }
    if (user.emailVerified !== true) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Admin email address must be verified',
      };
    }
  }

  if (rateLimit) {
    try {
      const rl = await consumeRateLimit(user.uid || user.localId, idToken);
      if (!rl.allowed) {
        return {
          ok: false,
          status: 429,
          error: 'Too many requests. Please wait and retry.',
          retryAfterSeconds: rl.retryAfterSeconds,
        };
      }
    } catch (err) {
      // Fail closed: if the shared limiter is unreachable or denied, deny rather
      // than silently skipping rate limiting, and surface the actual Firestore error.
      console.error('[imagekit] rate limiter error:', err);
      const detail = err instanceof Error ? err.message : String(err);
      const status = err instanceof FirestoreAccessError && err.status === 403 ? 403 : 503;
      return {
        ok: false,
        status,
        error: detail,
      };
    }
  }

  return { ok: true, uid: user.localId, email, idToken };
}

/** Build the JSON error response (adds Retry-After in whole seconds on 429). */
export function adminErrorResponse(admin) {
  const headers = {};
  if (admin.status === 429) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil(admin.retryAfterSeconds || 1)));
  }
  return NextResponse.json({ error: admin.error }, { status: admin.status, headers });
}
