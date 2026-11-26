import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import {
  deleteObject,
  getDownloadURL,
  ref as storageRef,
  uploadBytesResumable,
} from "firebase/storage";
import { auth, firestore, storage } from "@/lib/firebase";

/** Firebase ID token of the signed-in admin (used to authorize ImageKit API routes). */
async function getAdminIdToken(): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error("You must be signed in as an admin to upload images.");
  }
  try {
    return await user.getIdToken();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Firebase auth token refresh failed (${msg}). Please sign out and sign in again.`);
  }
}

/** Ask the server for a signed ImageKit upload token (admin only). */
async function fetchImageKitSignature(fileName: string): Promise<{
  token: string;
  signature: string;
  expire: number;
  publicKey?: string;
  urlEndpoint?: string;
}> {
  const idToken = await getAdminIdToken();
  let res: Response;
  try {
    res = await fetch(
      `/api/imagekit/upload-signature?fileName=${encodeURIComponent(fileName)}`,
      { cache: "no-store", headers: { Authorization: `Bearer ${idToken}` } }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not reach /api/imagekit/upload-signature (${msg}). Ensure the dev server is running.`);
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.json()).error || "";
    } catch {
      /* ignore */
    }
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("Retry-After"));
      throw new RateLimitError(
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 5,
        detail || "Rate limit reached"
      );
    }
    throw new Error(
      `Failed to get ImageKit upload signature (${res.status})${detail ? `: ${detail}` : ""}`
    );
  }
  return res.json();
}

/** Thrown when the server answers 429; `retryAfterSeconds` comes from Retry-After. */
export class RateLimitError extends Error {
  retryAfterSeconds: number;
  constructor(retryAfterSeconds: number, message: string) {
    super(message);
    this.name = "RateLimitError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
import {
  toGalleryItem,
  validateGalleryFile,
  formatBytes,
  type GalleryItem,
  type RawGalleryDoc,
  GALLERY_CATEGORIES,
  MAX_GALLERY_UPLOAD_BYTES,
  ALLOWED_GALLERY_MIME_TYPES,
} from "@/lib/gallery/types";

// Re-export canonical types and helpers
export {
  toGalleryItem,
  validateGalleryFile,
  formatBytes,
  type GalleryItem,
  type RawGalleryDoc,
  GALLERY_CATEGORIES,
  MAX_GALLERY_UPLOAD_BYTES,
  ALLOWED_GALLERY_MIME_TYPES,
};

export const GALLERY_COLLECTION = "gallery";
const GALLERY_STORAGE_DIR = "gallery";

export interface UploadMetadataInput {
  title: string;
  description: string;
  category: string;
  orderIndex: number;
  isActive: boolean;
}

interface StoredUploadResult {
  imageUrl: string;
  storagePath: string;
  fileName: string;
  fileSize: number;
  contentType: string;
  imageKitFileId?: string;
  imageKitFilePath?: string;
  imageProvider: "firebase" | "imagekit";
}

function buildSafeStoragePath(fileName: string): string {
  const sanitized = fileName.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${GALLERY_STORAGE_DIR}/${Date.now()}_${suffix}_${sanitized}`;
}

/**
 * Upload a file directly to ImageKit CDN with a signed token from server API.
 */
async function uploadFileToImageKit(
  file: File,
  token: string,
  signature: string,
  expire: number,
  publicKey?: string,
  urlEndpoint?: string,
  onProgress?: (percent: number) => void
): Promise<StoredUploadResult> {
  const validationError = validateGalleryFile(file);
  if (validationError) {
    throw new Error(validationError);
  }

  const fileName = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${file.name.replace(
    /[^a-zA-Z0-9._-]+/g,
    "_"
  )}`;

  const pubKey = publicKey || process.env.NEXT_PUBLIC_IMAGEKIT_PUBLIC_KEY || "";
  const endpoint =
    urlEndpoint ||
    process.env.NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT ||
    "https://upload.imagekit.io";

  const formData = new FormData();
  formData.append("file", file);
  formData.append("fileName", fileName);
  formData.append("token", token);
  formData.append("signature", signature);
  formData.append("expire", expire.toString());
  formData.append("publicKey", pubKey);
  formData.append("folder", "/timber/gallery/");

  onProgress?.(20);

  const uploadUrl = "https://upload.imagekit.io/api/v1/files/upload";

  const response = await fetch(uploadUrl, {
    method: "POST",
    body: formData,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`ImageKit upload failed: ${response.status} - ${errorText}`);
  }

  onProgress?.(80);
  const data = await response.json();
  onProgress?.(100);

  return {
    imageUrl: data.url || "",
    storagePath: "",
    fileName,
    fileSize: file.size,
    contentType: file.type,
    imageKitFileId: data.fileId || "",
    imageKitFilePath: `/timber/gallery/${fileName}`,
    imageProvider: "imagekit",
  };
}

/**
 * Delete an ImageKit asset via the authenticated server route.
 * Throws on ANY failure (never silently ignored) so callers keep their Firestore record.
 *  - { docId }  : the server confirms gallery/{docId}.imageKitFileId === fileId
 *  - { orphan } : asset replaced earlier; the server confirms nothing references it
 */
async function deleteImageKitFile(
  fileId: string,
  target: { docId: string } | { orphan: true }
): Promise<void> {
  if (!fileId) return;
  for (let tries = 0; ; tries++) {
    const token = await getAdminIdToken();
    const res = await fetch("/api/imagekit/delete", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ fileId, ...target }),
    });
    if (res.ok) return;
    if (res.status === 429 && tries < 10) {
      const wait = Number(res.headers.get("Retry-After")) || 5;
      await new Promise((r) => setTimeout(r, (wait + 1) * 1000));
      continue;
    }
    let detail = "";
    try {
      detail = (await res.json()).error || "";
    } catch {
      /* ignore */
    }
    throw new Error(
      `ImageKit delete failed (${res.status})${detail ? `: ${detail}` : ""}`
    );
  }
}

/** Upload an image file to Firebase Storage with live percentage progress. */
function uploadFileToStorage(
  file: File,
  onProgress?: (percent: number) => void
): Promise<StoredUploadResult> {
  const validationError = validateGalleryFile(file);
  if (validationError) {
    return Promise.reject(new Error(validationError));
  }

  const path = buildSafeStoragePath(file.name);
  const fileRef = storageRef(storage, path);
  const task = uploadBytesResumable(fileRef, file, {
    contentType: file.type,
    customMetadata: {
      originalName: file.name,
    },
  });

  return new Promise((resolve, reject) => {
    task.on(
      "state_changed",
      (snapshot) => {
        if (snapshot.totalBytes > 0) {
          const pct = Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100);
          onProgress?.(pct);
        }
      },
      (error) => reject(error),
      async () => {
        try {
          const imageUrl = await getDownloadURL(task.snapshot.ref);
          resolve({
            imageUrl,
            storagePath: path,
            fileName: file.name,
            fileSize: file.size,
            contentType: file.type,
            imageKitFileId: "",
            imageKitFilePath: "",
            imageProvider: "firebase",
          });
        } catch (err) {
          reject(err);
        }
      }
    );
  });
}

/** Delete a file from Firebase Storage if it exists, ignoring missing-object errors. */
async function deleteFileFromStorage(storagePath: string): Promise<void> {
  if (!storagePath) return;
  try {
    await deleteObject(storageRef(storage, storagePath));
  } catch (err: unknown) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code?: unknown }).code)
        : "";
    if (code !== "storage/object-not-found") {
      throw err;
    }
  }
}

/** Subscribe to real-time updates from the Firestore `gallery` collection. */
export function subscribeGalleryPhotos(
  onData: (items: GalleryItem[]) => void,
  onError: (message: string) => void
): () => void {
  const q = query(collection(firestore, GALLERY_COLLECTION), orderBy("orderIndex", "asc"));
  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs
        .map((snap) => toGalleryItem(snap.id, snap.data() as RawGalleryDoc))
        .sort((a, b) => a.orderIndex - b.orderIndex || (b.createdAt ?? 0) - (a.createdAt ?? 0));
      onData(items);
    },
    (err) => {
      onError(err.message || "Failed to load gallery items from Firestore.");
    }
  );
}

/** Subscribe to active (`isActive === true`) gallery photos for the public frontend. */
export function subscribePublicGalleryPhotos(
  onData: (items: GalleryItem[]) => void,
  onError: (message: string) => void
): () => void {
  const q = query(
    collection(firestore, GALLERY_COLLECTION),
    where("isActive", "==", true)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs
        .map((snap) => toGalleryItem(snap.id, snap.data() as RawGalleryDoc))
        .sort((a, b) => a.orderIndex - b.orderIndex || (b.createdAt ?? 0) - (a.createdAt ?? 0));
      onData(items);
    },
    (err) => {
      onError(err.message || "Failed to load gallery showcase from Firestore.");
    }
  );
}

/**
 * Upload a photo to Firebase Storage and create its metadata document in Firestore.
 */
export async function uploadGalleryPhoto(
  file: File,
  metadata: UploadMetadataInput,
  onProgress?: (percent: number) => void
): Promise<string> {
  const stored = await uploadFileToStorage(file, onProgress);
  const docRef = await addDoc(collection(firestore, GALLERY_COLLECTION), {
    title: metadata.title.trim() || "Untitled Photo",
    description: metadata.description.trim(),
    category: metadata.category.trim() || "Other",
    imageUrl: stored.imageUrl,
    storagePath: stored.storagePath,
    fileName: stored.fileName,
    fileSize: stored.fileSize,
    contentType: stored.contentType,
    orderIndex: metadata.orderIndex,
    isActive: metadata.isActive,
    imageProvider: "firebase",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return docRef.id;
}

/**
 * Upload a photo to ImageKit CDN and save its metadata in Firestore.
 */
export async function uploadGalleryPhotoImageKit(
  file: File,
  token: string,
  signature: string,
  expire: number,
  metadata: UploadMetadataInput,
  onProgress?: (percent: number) => void,
  publicKey?: string,
  urlEndpoint?: string
): Promise<string> {
  const result = await uploadFileToImageKit(
    file,
    token,
    signature,
    expire,
    publicKey,
    urlEndpoint,
    onProgress
  );

  const docRef = await addDoc(collection(firestore, GALLERY_COLLECTION), {
    title: metadata.title.trim() || "Untitled Photo",
    description: metadata.description.trim(),
    category: metadata.category.trim() || "Other",
    imageUrl: result.imageUrl,
    storagePath: "",
    fileName: result.fileName,
    fileSize: result.fileSize,
    contentType: result.contentType,
    orderIndex: metadata.orderIndex,
    isActive: metadata.isActive,
    imageKitFileId: result.imageKitFileId || "",
    imageKitFilePath: result.imageKitFilePath || "",
    imageProvider: "imagekit",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  return docRef.id;
}

/**
 * One-call upload: get signature → upload to ImageKit → save the CDN URL and
 * metadata into Firestore `gallery` (field `imageUrl`). Returns the document ID.
 */
export async function uploadGalleryPhotoToImageKit(
  file: File,
  metadata: UploadMetadataInput,
  onProgress?: (percent: number) => void
): Promise<string> {
  const sig = await fetchImageKitSignature(
    file.name.replace(/\.[^.]+$/, "") + "_" + Date.now()
  );
  return uploadGalleryPhotoImageKit(
    file,
    sig.token,
    sig.signature,
    sig.expire,
    metadata,
    onProgress,
    sig.publicKey,
    sig.urlEndpoint
  );
}

/** Check which ImageKit fileIds already exist in the gallery collection. */
export async function getExistingGalleryImageKitFileIds(
  fileIds: string[]
): Promise<Set<string>> {
  const existing = new Set<string>();
  const unique = Array.from(new Set(fileIds.filter(Boolean)));
  // Firestore 'in' supports up to 30 values per query
  for (let i = 0; i < unique.length; i += 30) {
    const chunk = unique.slice(i, i + 30);
    const q = query(
      collection(firestore, GALLERY_COLLECTION),
      where("imageKitFileId", "in", chunk)
    );
    const snap = await getDocs(q);
    snap.docs.forEach((d) => {
      const fid = (d.data() as RawGalleryDoc).imageKitFileId;
      if (typeof fid === "string" && fid) existing.add(fid);
    });
  }
  return existing;
}

/**
 * Import an existing ImageKit asset into the Firestore gallery collection.
 * Does NOT upload the file again - reuses the existing ImageKit URL and fileId.
 */
export async function importImageKitAssetToGallery(asset: {
  fileId: string;
  filePath: string;
  url: string;
  name: string;
  size?: number;
  mime?: string;
}, metadata: {
  title: string;
  description: string;
  category: string;
  isActive: boolean;
  orderIndex: number;
}): Promise<string> {
  if (!asset.fileId || !asset.url) {
    throw new Error("Missing ImageKit fileId or url");
  }

  const docRef = await addDoc(collection(firestore, GALLERY_COLLECTION), {
    title: metadata.title.trim() || "Untitled Photo",
    description: metadata.description.trim(),
    caption: metadata.description.trim(),
    category: metadata.category.trim() || "Other",
    imageUrl: asset.url,
    storagePath: "",
    fileName: asset.name || asset.filePath.split("/").pop() || "image",
    fileSize: typeof asset.size === "number" ? asset.size : 0,
    contentType: asset.mime || "image/jpeg",
    orderIndex: metadata.orderIndex,
    isActive: metadata.isActive,
    imageKitFileId: asset.fileId,
    imageKitFilePath: asset.filePath || "",
    imageProvider: "imagekit",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  return docRef.id;
}

/**
 * Update a gallery document in Firestore and optionally replace its image.
 */
export async function updateGalleryPhoto(
  id: string,
  metadata: UploadMetadataInput,
  options?: {
    newFile?: File;
    previousStoragePath?: string;
    previousImageKitFileId?: string;
    onProgress?: (percent: number) => void;
    imageProvider?: "firebase" | "imagekit";
  }
): Promise<void> {
  const provider =
    options?.imageProvider || (options?.previousImageKitFileId ? "imagekit" : "firebase");
  let replacement: StoredUploadResult | null = null;

  if (options?.newFile) {
    if (provider === "imagekit") {
      const validationError = validateGalleryFile(options.newFile);
      if (validationError) {
        throw new Error(validationError);
      }

      const sigData = await fetchImageKitSignature(
        options.newFile.name.replace(/\.[^.]+$/, "") + "_" + Date.now()
      );
      replacement = await uploadFileToImageKit(
        options.newFile,
        sigData.token,
        sigData.signature,
        sigData.expire,
        sigData.publicKey,
        sigData.urlEndpoint,
        options.onProgress
      );
    } else {
      replacement = await uploadFileToStorage(options.newFile, options.onProgress);
    }
  }

  const docRef = doc(firestore, GALLERY_COLLECTION, id);
  await updateDoc(docRef, {
    title: metadata.title.trim() || "Untitled Photo",
    description: metadata.description.trim(),
    category: metadata.category.trim() || "Other",
    orderIndex: metadata.orderIndex,
    isActive: metadata.isActive,
    ...(replacement
      ? {
          imageUrl: replacement.imageUrl,
          storagePath: replacement.storagePath,
          fileName: replacement.fileName,
          fileSize: replacement.fileSize,
          contentType: replacement.contentType,
          imageKitFileId: replacement.imageKitFileId || "",
          imageKitFilePath: replacement.imageKitFilePath || "",
          imageProvider: replacement.imageProvider,
        }
      : {}),
    updatedAt: serverTimestamp(),
  });

  // If a replacement image was uploaded, clean up old assets
  if (replacement) {
    if (options?.previousStoragePath) {
      try {
        await deleteFileFromStorage(options.previousStoragePath);
      } catch {
        // Non-blocking cleanup
      }
    }
    if (options?.previousImageKitFileId) {
      try {
        await deleteImageKitFile(options.previousImageKitFileId, { orphan: true });
      } catch (err) {
        // Firestore already points at the new image, so surface (don't hide) the leftover.
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Photo updated, but the old ImageKit file could not be removed: ${reason}`
        );
      }
    }
  }
}

/** Toggle visibility (`isActive`) of a gallery item in Firestore. */
export async function setGalleryPhotoVisibility(id: string, isActive: boolean): Promise<void> {
  await updateDoc(doc(firestore, GALLERY_COLLECTION, id), {
    isActive,
    updatedAt: serverTimestamp(),
  });
}

async function commitVisibilityUpdates(
  updates: Array<{ id: string; isActive: boolean }>
): Promise<void> {
  const BATCH_LIMIT = 400;
  for (let i = 0; i < updates.length; i += BATCH_LIMIT) {
    const batch = writeBatch(firestore);
    for (const entry of updates.slice(i, i + BATCH_LIMIT)) {
      batch.update(doc(firestore, GALLERY_COLLECTION, entry.id), {
        isActive: entry.isActive,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }
}

/** Set visibility (`isActive`) across all provided gallery document IDs. */
export async function setAllGalleryVisibility(
  ids: string[],
  isActive: boolean
): Promise<void> {
  if (ids.length === 0) return;
  await commitVisibilityUpdates(ids.map((id) => ({ id, isActive })));
}

/** Mark only the selected IDs as active (`isActive: true`) and hide all others. */
export async function showOnlySelectedGalleryPhotos(
  allIds: string[],
  selectedIds: string[]
): Promise<void> {
  if (allIds.length === 0) return;
  const selectedSet = new Set(selectedIds);
  await commitVisibilityUpdates(
    allIds.map((id) => ({ id, isActive: selectedSet.has(id) }))
  );
}

/** Permanently delete a gallery item from Firestore and its underlying storage. */
export async function deleteGalleryPhoto(
  item: Pick<GalleryItem, "id"> & {
    storagePath?: string;
    imageKitFileId?: string;
    imageProvider?: "firebase" | "imagekit";
  }
): Promise<void> {
  // Remove the stored image FIRST. If this throws, the Firestore record is kept,
  // so the admin can retry and no document is ever orphaned or lost.
  if (item.imageKitFileId) {
    await deleteImageKitFile(item.imageKitFileId, { docId: item.id });
  }
  if (item.storagePath) {
    await deleteFileFromStorage(item.storagePath);
  }
  await deleteDoc(doc(firestore, GALLERY_COLLECTION, item.id));
}

/**
 * Upsert a Base64-encoded gallery photo directly into Firestore `gallery/{docId}`.
 */
export async function upsertGalleryBase64Photo(
  docId: string,
  metadata: UploadMetadataInput & {
    imageUrl: string;
    fileName: string;
    fileSize: number;
    contentType: string;
    imageKitFileId?: string;
    imageKitFilePath?: string;
    imageProvider?: "firebase" | "imagekit";
  }
): Promise<void> {
  await setDoc(
    doc(firestore, GALLERY_COLLECTION, docId),
    {
      title: metadata.title.trim() || "Untitled Photo",
      description: metadata.description.trim(),
      category: metadata.category.trim() || "Other",
      imageUrl: metadata.imageUrl,
      storagePath: "",
      fileName: metadata.fileName,
      fileSize: metadata.fileSize,
      contentType: metadata.contentType,
      orderIndex: metadata.orderIndex,
      isActive: metadata.isActive,
      imageKitFileId: metadata.imageKitFileId || "",
      imageKitFilePath: metadata.imageKitFilePath || "",
      imageProvider: metadata.imageProvider || "firebase",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}
