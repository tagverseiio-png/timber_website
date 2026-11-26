# Timber Project – Master Technical Report

> **Consolidated report** generated from prior implementation/debugging reports and current codebase state.  
> **Scope:** ImageKit integration, admin gallery, Firestore/rate-limiter hardening, import feature, verification status.  
> **Note:** Build/TypeScript results below are from CLI checks in this environment; **real browser upload/import verification has not been performed** unless explicitly stated.

---

## 1. Project Overview & Technology Stack

| Layer | Technology | Notes |
|---|---|---|
| Framework | Next.js 16.3.5 (App Router, webpack build) | `dev`: `next dev --webpack`, `build`: `next build --webpack` |
| Runtime | Node.js >= 20.9.0 | |
| UI | React 19.2.8, Tailwind CSS v4, Framer Motion, Lucide React | |
| Auth/DB | Firebase Auth, Cloud Firestore, Realtime Database, Firebase Storage | Client SDK `firebase ^12.19.0`; server-side admin verification via Identity Toolkit + Firestore REST with Firebase ID token |
| Image CDN | ImageKit (`@imagekit/javascript`) | Uploads direct to ImageKit from browser using server-signed token; private key server-only |
| Validation/Forms | Zod, react-hook-form | |
| State | Zustand | |

### Key directories/files
- `app/admin/gallery/page.tsx` – Admin Gallery Management UI.
- `components/admin/GalleryUploadPanel.tsx` – Multi-file upload queue UI.
- `components/admin/GalleryEditModal.tsx` – Edit/replace image modal.
- `components/admin/ImageKitImportModal.tsx` – ImageKit folder browse/bulk import modal.
- `lib/gallery/service.ts` – Client gallery CRUD, ImageKit upload/import helpers, Firestore writes.
- `lib/gallery/types.ts` – Gallery schema/types/normalizers/categories.
- `server/src/imagekit.js` – Server-only ImageKit signature, delete, details, list.
- `server/src/adminAuth.js` – Admin auth verification + rate-limit enforcement.
- `server/src/firestoreRest.js` – Firestore REST helpers (rate limiter, gallery lookup helpers).
- `app/api/imagekit/upload-signature/route.js` – Admin-only signed upload token.
- `app/api/imagekit/delete/route.js` – Admin-only ImageKit delete (with gallery reference checks).
- `app/api/imagekit/list/route.js` – Admin-only ImageKit folder listing for import.
- `firestore.rules` – Firestore security rules (gallery, rateLimits, etc.).

---

## 2. ImageKit Integration Architecture

### Flow (upload)
1. Admin browser requests signed params from `GET /api/imagekit/upload-signature?fileName=...` with `Authorization: Bearer <Firebase ID token>`.
2. `requireAdmin()` verifies token via Google Identity Toolkit `accounts:lookup`, checks admin allowlist/emailVerified or custom claim `admin=true`, then enforces rate limit.
3. Server generates ImageKit upload signature (`token, expire, signature`) using `IMAGEKIT_PRIVATE_KEY` (server-only).
4. Browser uploads file directly to ImageKit `https://upload.imagekit.io/api/v1/files/upload`.
5. Client saves Firestore `gallery` doc with ImageKit CDN URL and metadata (`imageProvider: "imagekit"`).

### Flow (delete)
1. Admin UI calls `POST /api/imagekit/delete` with Firebase ID token.
2. Server verifies admin, validates `fileId/docId/orphan` request, confirms asset belongs to `/timber/gallery/` and is referenced appropriately, deletes from ImageKit server-side.
3. Client removes Firestore doc only after successful server delete (prevents record loss on delete failure).

### Flow (import from ImageKit, no re-upload)
1. Admin opens Import modal; client calls `GET /api/imagekit/list?path=...&skip=...&limit=...&includeFolder=true` with admin token.
2. Server verifies admin, normalizes/constrains path to `/timber/gallery/`, lists ImageKit assets via server-side private key, returns safe metadata.
3. Client marks already-imported assets by `imageKitFileId` (in-memory + fresh Firestore check before import).
4. On import, client creates Firestore `gallery` doc reusing existing ImageKit `url`, `fileId`, `filePath`; **no ImageKit upload/delete/modify**.

### Environment variables
- `NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT` – public ImageKit URL endpoint.
- `IMAGEKIT_PUBLIC_KEY` / `NEXT_PUBLIC_IMAGEKIT_PUBLIC_KEY` – public key.
- `IMAGEKIT_PRIVATE_KEY` – **server-only**, never exposed to client.

---

## 3. Gallery Upload & Bulk Upload Implementation

### Single upload
- `lib/gallery/service.ts` `uploadGalleryPhotoToImageKit()` gets signature then uploads via `uploadFileToImageKit()` and saves Firestore doc.
- Duplicate direct-upload bug (old) fixed: upload happens once through service flow.

### Bulk upload
- `GalleryUploadPanel.tsx` supports queueing multiple files, controlled concurrency (`MAX_CONCURRENT = 5`), per-file progress/status, retry logic (max attempts), duplicate prevention in queue/session.
- UI preserves existing design; retry button for failed items.

### Edit/replace
- `updateGalleryPhoto()` supports ImageKit replacement: fetch signature, upload new file, update Firestore, delete old ImageKit file only after successful update (provider-aware).
- Firebase Storage replacement path preserved.

### Deletion
- `deleteGalleryPhoto()` is provider-aware: ImageKit assets deleted via secured API; Firebase Storage via `deleteObject`.
- `delete` API requires admin auth and validates file ownership/reference before deleting.

---

## 4. ImageKit Folder Browsing & Bulk Import Implementation

### Server API: `GET /api/imagekit/list`
- File: `app/api/imagekit/list/route.js`
- Admin auth required (`requireAdmin`).
- Path normalization: ensures leading `/`, collapses slashes, trailing `/`, blocks `..`, enforces `/timber/gallery/` root. Invalid explicit out-of-root paths return **400** (no silent fallback to root).
- Calls `listImageKitFiles()` in `server/src/imagekit.js`.
- Returns safe fields: `type, fileId, name, filePath, url, thumbnail, fileType, size, mime, createdAt`, plus pagination/count metadata.
- Temporary sanitized diagnostics log requested path, counts, and sample raw shape fields (no secrets/tokens).

### Folder path resolution (critical fix)
- **Bug:** folder items could have `folderPath` as full folder path; old code appended `name`, producing `/timber/gallery/SOFAS/SOFAS/`. Breadcrumb showed `gallery / SOFAS / SOFAS`, files count 0.
- **Fix:** `resolveFolderFullPath()` treats candidate as full path if it already ends with `/<name>/`; otherwise joins parent+name; guards against double append. Files keep `filePath` as-is.
- **Correct canonical path:** `/timber/gallery/SOFAS/`.

### Client modal: `components/admin/ImageKitImportModal.tsx`
- Features: folder browsing, breadcrumbs, Up button, refresh current folder, pagination/load more, thumbnail/filename/path/import status, Select All/individual selection, editable title/category/caption, bulk import with progress/success/skipped/failed/retry.
- Defensive client path normalization and folder target resolution.
- Duplicate prevention: marks imported by in-memory `imageKitFileId`s; fresh `getExistingGalleryImageKitFileIds()` before import; skips duplicates without write.
- Import writes Firestore doc via `importImageKitAssetToGallery()`; no re-upload.

### Service helpers: `lib/gallery/service.ts`
- `getExistingGalleryImageKitFileIds(fileIds)` – chunked Firestore `in` queries (30 ids).
- `importImageKitAssetToGallery(asset, metadata)` – creates gallery doc with ImageKit URL/fileId/path; `imageProvider:"imagekit"`.

---

## 5. Firestore Integration & Document Structure

### Collection: `gallery`
Canonical fields (from `lib/gallery/types.ts` and service writes):
- `title`, `description`, `category`, `imageUrl`, `storagePath`, `fileName`, `fileSize`, `contentType`, `orderIndex`, `isActive`, `createdAt`, `updatedAt`
- ImageKit metadata: `imageKitFileId`, `imageKitFilePath`, `imageProvider: 'firebase' | 'imagekit'`
- Import also writes `caption` (and `description`) for compatibility with import requirement.

### Provider behavior
- `imagekit`: `imageUrl` = ImageKit CDN URL, `storagePath` empty, has ImageKit file ID/path.
- `firebase`: legacy Firebase Storage URL/path; still supported.

### Visibility
- Admin sees all gallery docs; public projects page subscribes to active/public gallery items via existing service query/subscription.

---

## 6. Authentication & Admin Authorization

- **Client:** Firebase Auth; admin UI gated by `onAuthStateChanged` + `hasAdminClaim`/allowlist logic.
- **Server (`server/src/adminAuth.js`):** extracts Bearer Firebase ID token; verifies via Google Identity Toolkit `accounts:lookup` (validates signature/expiry/project; rejects disabled users).  
  Admin allowed if `customClaims.admin === true` OR (allowlisted email AND `emailVerified === true`). Mirrors `firestore.rules` `isAdmin()`.
- **API routes:** upload-signature, delete, list all require admin auth.
- **Rate limit:** enforced after successful auth by default; fail-closed on limiter errors.

---

## 7. Rate Limiter Implementation & Fixes

### Current implementation (`server/src/firestoreRest.js`)
- Collection/doc: `rateLimits/{uid}` per admin.
- Limit: `RATE_LIMIT = 60` requests/minute; `RATE_WINDOW_MS = 60_000`; `RESET_AFTER_MS = 62_000`.
- **No `beginTransaction`**. Uses Firestore REST document GET + non-transactional `:commit` with optimistic preconditions:
  - New doc: write `count=1`, `windowStart=REQUEST_TIME`, `currentDocument.exists=false`.
  - Reset (window expired): write `count=1`, `windowStart=REQUEST_TIME`, `currentDocument.updateTime`.
  - Increment: write both `count` and `windowStart` explicitly (no updateMask) with `currentDocument.updateTime`, ensuring resulting doc has exactly `{count, windowStart}`.
  - Over limit: return `allowed:false` with `retryAfterSeconds`; no write.
- Retries on 409/400 precondition conflicts (up to 4 attempts). Fails closed.

### Key fixes/investigations
1. **503 UID mismatch report (old):** earlier report claimed `user.localId` email vs UID mismatch; fix used `user.uid || user.localId`. Later investigation showed Identity Toolkit `localId` is Firebase UID; this was not the real 403 cause but harmless.
2. **403 on `beginTransaction` (confirmed):** `POST .../documents:beginTransaction` with Firebase ID token is rules-evaluated and not a document-path rule match; default deny caused `PERMISSION_DENIED`. Fix replaced with GET + conditional commit.
3. **403 on `commit` in import modal (investigated/fixed):** error surfaced as `Firestore commit failed (403): PERMISSION_DENIED`. Commit is rule-evaluated; increment write previously used `updateMask:['count']`, which can preserve extra fields and violate rules `hasOnly(['count','windowStart'])`. Fix writes both fields explicitly with no updateMask. Also fixed modal refetch dependency causing unnecessary rate-limit calls.

### Firestore rules (`rateLimits/{uid}`)
- Read/create/update allowed only for admin and own `uid`.
- Create: keys only `count,windowStart`, `count==1`, `windowStart==request.time`.
- Update: increment by 1 with unchanged windowStart, or reset after 60s with `count==1`, `windowStart==request.time`.
- Delete: false.

---

## 8. ImageKit API Security & Private-Key Handling

- `IMAGEKIT_PRIVATE_KEY` accessed only in `server/src/imagekit.js` / server env; never sent to client.
- API routes return only safe data (no private key, no raw tokens/secrets logged).
- Upload signature endpoint returns short-lived signed params; admin-only.
- Delete endpoint verifies admin, validates fileId/docId/orphan, checks gallery folder/reference before deleting.
- List endpoint verifies admin, constrains path to gallery root, normalizes input, rejects traversal.
- Auth failures: 401 missing/invalid token; 403 non-admin/unverified; 429 rate limit with `Retry-After`; 503/403 on limiter failure (fail closed, surfaced detail).

---

## 9. Firebase Storage Backward Compatibility

- `GalleryItem.imageProvider` discriminates `imagekit` vs `firebase`.
- Legacy Firebase Storage images keep `storagePath`, `imageUrl`, and delete via Firebase Storage.
- ImageKit images use `imageKitFileId/imageKitFilePath`, empty `storagePath`, delete via ImageKit API.
- Display logic and services handle both providers; Base64/unoptimized cases preserved where applicable.

---

## 10. Important Bugs, Root Causes, Fixes & Resolutions

| Issue | Root cause | Fix | Status |
|---|---|---|---|
| TS build errors (admin gallery token nullability, upload panel auth block) | Type mismatch/nullability and broken try/catch structure | Used `undefined` for optional token, restored `onAuthStateChanged` import/structure | Fixed; build passed |
| Dev server Turbopack conflict | Next 16 default Turbopack with webpack config | `package.json` dev script `next dev --webpack` | Fixed |
| Duplicate ImageKit upload | Direct upload + service upload | Removed duplicate path; single service flow | Fixed (earlier) |
| Unauthenticated upload/delete APIs | Missing auth checks | Added Firebase admin verification via `requireAdmin` | Fixed (earlier) |
| Rate limiter 503 (old report) | Reported UID mismatch | `user.uid || user.localId` (harmless; not true root cause) | Superseded |
| **beginTransaction 403** | Firestore REST `beginTransaction` denied under Firebase ID token/rules (not document-path rule match) | Replaced with GET + conditional `:commit` preconditions | Fixed in code; **browser not verified** |
| **Import modal commit 403** | Rate limiter increment write used `updateMask:['count']`, risking rules `hasOnly` violation; also extra refetches | Increment writes both `count,windowStart` explicitly; stabilized modal `fetchList` with ref | Fixed in code; **browser not verified** |
| **Import folder nav `gallery / SOFAS / SOFAS`, FILES(0)** | Folder `folderPath` treated as parent and name appended, duplicating when `folderPath` already full path | Robust `resolveFolderFullPath()`; canonical normalization; defensive client nav; no silent root fallback | Fixed in code; **browser not verified** |
| Server import in client code | `service.ts` imported server imagekit util | Removed/avoided; client uses API routes/params | Fixed (earlier) |

---

## 11. Build & TypeScript Verification Results

Latest checks run in this environment:

- `npx tsc --noEmit` – **PASS** (no errors).
- `npx next build --webpack` – **PASS** (exit 0, Next.js 16.3.5 webpack, compiled successfully, TypeScript finished successfully). `/api/imagekit/list` present.
- Pre-existing warnings: RTDB `projects.json` cache >2MB during static generation (unrelated).

**Not run / not possible here:** authenticated browser E2E tests, live ImageKit credentialed import/upload against real account.

---

## 12. Remaining Issues & Pending Browser Tests

### Pending browser verification (required before claiming success)
1. **Rate limiter/upload signature:** authorized admin gets 200 signature; no `beginTransaction` 403; 429 after limit with `Retry-After`.
2. **ImageKit import modal:** open root `/timber/gallery/`, click `SOFAS`, confirm request path `/timber/gallery/SOFAS/`, images appear, breadcrumb `gallery / SOFAS`, Up/Refresh/pagination work.
3. **Bulk import:** select/import previously unimported images; Firestore docs contain correct `imageUrl,imageKitFileId,imageKitFilePath,imageProvider,isActive,orderIndex,...`; images appear in Admin Gallery and public `/projects`.
4. **Duplicate behavior:** already-imported `imageKitFileId` skipped with no unnecessary write.
5. **Delete/upload flows:** admin-only delete/upload still work; unauthorized requests get 401/403.

### Known caveats
- Diagnostic console logging was added for ImageKit list path/count debugging (sanitized, no secrets). Remove or gate behind dev-only flag after verification if desired.
- Rate-limit doc schema is strict (`count, windowStart` only); code now writes defensively to satisfy `hasOnly`.
- ImageKit folder object shapes vary; resolver handles common `filePath/folderPath/name` patterns but live response should be confirmed via logs.

---

## 13. Production Readiness & Security Considerations

### Ready/implemented
- Admin auth on ImageKit API routes; fail-closed rate limiting.
- Private key server-only.
- Path constrained to `/timber/gallery/` for listing/import.
- No ImageKit asset mutation on import.
- Firestore rules preserved (no weakening).
- Firebase Storage legacy support preserved.
- Webpack build/TS pass.

### Before production confidence
- Run real browser/admin E2E tests with valid ImageKit credentials and Firebase admin account.
- Confirm Firestore rules deployed match repo expectations for `rateLimits` and `gallery`.
- Monitor rate-limit 429 behavior and Firestore REST error logs.
- Consider removing temporary diagnostics after validation.
- Ensure `.env.local`/deployment env has correct ImageKit and Firebase keys configured.