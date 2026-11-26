import type { Timestamp } from "firebase/firestore";

/**
 * Canonical Firestore gallery image record.
 * Images may live in Firebase Storage or ImageKit CDN, identified by `imageProvider`.
 */
export interface GalleryItem {
  id: string;
  title: string;
  description: string;
  category: string;
  imageUrl: string; // Display URL (Firebase Storage or ImageKit CDN)
  storagePath: string; // Firebase Storage path (empty if in ImageKit)
  fileName: string; // Original filename
  fileSize: number; // File size in bytes
  contentType: string; // MIME type
  orderIndex: number;
  isActive: boolean;
  createdAt?: number;
  updatedAt?: number;

  // ImageKit metadata (optional; empty/absent = Firebase Storage)
  imageKitFileId: string; // ImageKit unique file ID
  imageKitFilePath: string; // ImageKit file path/folder
  imageProvider: 'firebase' | 'imagekit'; // Which service hosts the image
}

export type RawGalleryDoc = Record<string, unknown>;

export const GALLERY_CATEGORIES = [
  "Chairs",
  "Sofas",
  "2 Seaters",
  "3 Seaters",
  "Cots",
  "Dining & Tables",
  "Bar Units",
  "Book Shelves",
  "Buffets",
  "Chest Boxes",
  "Chest of Draws",
  "Diwans",
  "Misc",
  "Desks & Vanity",
  "Outdoor",
  "Puja Units",
  "Shoe Racks",
  "Showcases",
  "Souvenirs",
  "Wardrobes",
  "Wallmounts and Mirrors",
  "Craftsmanship",
  "Showroom",
  "Other",
] as const;

export const MAX_GALLERY_UPLOAD_BYTES = 5 * 1024 * 1024;
export const ALLOWED_GALLERY_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

function toMillis(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (
    value !== null &&
    typeof value === "object" &&
    "toMillis" in value &&
    typeof (value as Timestamp).toMillis === "function"
  ) {
    return (value as Timestamp).toMillis();
  }
  return undefined;
}

/** Normalize a Firestore document snapshot into a typed GalleryItem. */
export function toGalleryItem(id: string, raw: RawGalleryDoc): GalleryItem {
  const orderNum = Number(raw.orderIndex);
  const sizeNum = Number(raw.fileSize);

  const imageUrl = typeof raw.imageUrl === "string" ? raw.imageUrl : "";
  const storagePath = typeof raw.storagePath === "string" ? raw.storagePath : "";
  const fileName = typeof raw.fileName === "string" ? raw.fileName : "";
  const contentType = typeof raw.contentType === "string" ? raw.contentType : "image/jpeg";

  // Determine image provider based on URL or stored metadata
  const imageProvider: 'firebase' | 'imagekit' = (() => {
    if (typeof raw.imageProvider === "string" && (raw.imageProvider === 'firebase' || raw.imageProvider === 'imagekit')) {
      return raw.imageProvider;
    }
    // Fallback: detect from imageUrl pattern
    if (imageUrl && imageUrl.includes('firebasestorage.googleapis.com')) {
      return 'firebase';
    }
    if (imageUrl && imageUrl.includes('ik.imagekit.io')) {
      return 'imagekit';
    }
    return 'firebase'; // Default to Firebase for backward compatibility
  })();

  return {
    id,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : "Untitled Photo",
    description: typeof raw.description === "string" ? raw.description : "",
    category: typeof raw.category === "string" && raw.category.trim() ? raw.category : "Other",
    imageUrl,
    storagePath,
    fileName,
    fileSize: Number.isFinite(sizeNum) && sizeNum >= 0 ? sizeNum : 0,
    contentType,
    orderIndex: Number.isInteger(orderNum) && orderNum >= 0 ? orderNum : 0,
    isActive: raw.isActive !== false,
    createdAt: toMillis(raw.createdAt),
    updatedAt: toMillis(raw.updatedAt),
    // ImageKit metadata - preserve existing values or default to Firebase
    imageKitFileId: typeof raw.imageKitFileId === "string" ? raw.imageKitFileId : "",
    imageKitFilePath: typeof raw.imageKitFilePath === "string" ? raw.imageKitFilePath : "",
    imageProvider,
  };
}

/** Derive a clean display title from a local file name. */
export function titleFromFilename(fileName: string): string {
  const stem = fileName.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  if (!stem) return "Gallery Photo";
  return stem
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")
    .slice(0, 120);
}

/** Format byte size for compact display in admin cards. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Validate file type and 5 MB storage limit before uploading. */
export function validateGalleryFile(file: File): string | null {
  if (!ALLOWED_GALLERY_MIME_TYPES.includes(file.type as (typeof ALLOWED_GALLERY_MIME_TYPES)[number])) {
    return `"${file.name}": Only JPG, PNG, or WebP images are allowed.`;
  }
  if (file.size > MAX_GALLERY_UPLOAD_BYTES) {
    return `"${file.name}": File must be under 5 MB.`;
  }
  return null;
}

