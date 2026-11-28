export const GRID_TARGET_WIDTH: number;
export const FULL_TARGET_WIDTH: number;
export const LOW_RES_SOURCE_WIDTH_LIMIT: number;
export const LOW_RES_TARGET_WIDTH: number;
export const MAX_GALLERY_UPLOAD_BYTES: number;

export interface GalleryUrlImage {
  provider?: string;
  url?: string;
  originalUrl?: string;
  gridUrl?: string;
  fullUrl?: string;
  width?: number;
  height?: number;
  lowRes?: boolean;
}

export function isImageKitUrl(url: string): boolean;
export function stripExistingTransformations(url: string): string;
export function buildImageKitUrl(
  originalUrl: string,
  options: {
    variant: "grid" | "full";
    width?: number;
    height?: number;
    lowRes?: boolean;
  }
): string;
export function buildGalleryUrlSet(image: {
  originalUrl: string;
  width: number;
  height: number;
  lowRes?: boolean;
}): {
  imageUrl: string;
  originalUrl: string;
  gridUrl: string;
  fullUrl: string;
};
export function getGalleryVariantUrl(
  image: GalleryUrlImage,
  variant?: "original" | "grid" | "full"
): string;
