'use strict';

// Shared, runtime-agnostic ImageKit URL helpers.
// Keep this file free of server-only imports so it can be used by both the
// Node.js upload route and client components without pulling in Sharp.

const GRID_TARGET_WIDTH = 800;
const FULL_TARGET_WIDTH = 1600;
const LOW_RES_SOURCE_WIDTH_LIMIT = 1000;
const LOW_RES_TARGET_WIDTH = 640;
const LEGACY_TRANSFORM = 'w-400,q-75,f-auto';

/** @param {unknown} value */
function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Remove any existing ImageKit transformation so URLs are never transformed twice.
 * Handles both `?tr=...` and path-style `/tr:.../` transforms.
 * @param {string} url
 */
function stripExistingTransformations(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete('tr');
    parsed.pathname = parsed.pathname.replace(/\/?tr:[^/]+/g, '');
    return parsed.toString();
  } catch {
    return String(url)
      .replace(/(^|\/)tr:[^/]+/g, '$1')
      .replace(/([?&])tr=[^&]*/g, '$1')
      .replace(/[?&]$/, '');
  }
}

/** @param {string} url */
function isImageKitUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === 'ik.imagekit.io' ||
      parsed.hostname.endsWith('.imagekit.io') ||
      parsed.pathname.includes('/tr:')
    );
  } catch {
    return false;
  }
}

/**
 * @param {string} url
 * @param {string} transform
 */
function appendTransform(url, transform) {
  if (!url || !transform) return url;
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete('tr');
    const base = parsed.toString();
    // ImageKit documents comma-separated transform values unencoded in the
    // query string; URLSearchParams would percent-encode the commas.
    return `${base}${base.includes('?') ? '&' : '?'}tr=${transform}`;
  } catch {
    const separator = url.includes('?') ? '&' : '?';
    return `${url}${separator}tr=${transform}`;
  }
}

/**
 * Build one optimized ImageKit URL from an original asset URL.
 * `c-maintain_ratio_no_enlarge` gives an intentional 4:3 grid crop without
 * upscaling; `c-at_max` keeps the full image aspect ratio without upscaling.
 *
 * @param {string} originalUrl
 * @param {{ variant: 'grid' | 'full', width?: number, height?: number, lowRes?: boolean }} options
 */
function buildImageKitUrl(originalUrl, { variant, width, height, lowRes }) {
  const base = stripExistingTransformations(originalUrl);
  if (!base) return '';

  const sourceWidth = positiveNumber(width);
  const sourceHeight = positiveNumber(height);
  if (!sourceWidth || !sourceHeight) {
    // Legacy ImageKit records have no stored dimensions. Preserve the
    // previously working transform instead of guessing or upscaling.
    return appendTransform(base, LEGACY_TRANSFORM);
  }

  const isLowRes =
    typeof lowRes === 'boolean' ? lowRes : sourceWidth < LOW_RES_SOURCE_WIDTH_LIMIT;

  if (variant === 'grid') {
    const gridWidth = isLowRes
      ? Math.min(sourceWidth, LOW_RES_TARGET_WIDTH)
      : GRID_TARGET_WIDTH;
    const gridHeight = Math.max(1, Math.round((gridWidth * 3) / 4));
    return appendTransform(
      base,
      `w-${gridWidth},h-${gridHeight},c-maintain_ratio_no_enlarge,f-auto,q-auto`
    );
  }

  const fullWidth = isLowRes
    ? Math.min(sourceWidth, LOW_RES_TARGET_WIDTH)
    : FULL_TARGET_WIDTH;
  return appendTransform(base, `w-${fullWidth},c-at_max,f-auto,q-auto`);
}

/**
 * Build the persisted URL variants for a newly analyzed ImageKit upload.
 * @param {{ originalUrl: string, width: number, height: number, lowRes?: boolean }} image
 */
function buildGalleryUrlSet({ originalUrl, width, height, lowRes }) {
  const original = stripExistingTransformations(originalUrl);
  return {
    imageUrl: original,
    originalUrl: original,
    gridUrl: buildImageKitUrl(originalUrl, { variant: 'grid', width, height, lowRes }),
    fullUrl: buildImageKitUrl(originalUrl, { variant: 'full', width, height, lowRes }),
  };
}

/**
 * Resolve the URL to render for a gallery item. Legacy Firebase URLs are
 * returned untouched; legacy ImageKit URLs fall back to their old transform.
 *
 * @param {{ provider?: string, url?: string, originalUrl?: string, gridUrl?: string, fullUrl?: string, width?: number, height?: number, lowRes?: boolean }} image
 * @param {'original' | 'grid' | 'full'} [variant]
 */
function getGalleryVariantUrl(image, variant = 'grid') {
  const url = image.originalUrl || image.url || '';
  if (!url) return '';
  if (!isImageKitUrl(url)) return url;

  if (variant === 'original') {
    return image.originalUrl || stripExistingTransformations(url);
  }

  const explicit = variant === 'grid' ? image.gridUrl : image.fullUrl;
  if (explicit) return explicit;

  const width = positiveNumber(image.width);
  const height = positiveNumber(image.height);
  if (!width || !height) {
    return appendTransform(stripExistingTransformations(url), LEGACY_TRANSFORM);
  }

  const lowRes =
    typeof image.lowRes === 'boolean' ? image.lowRes : width < LOW_RES_SOURCE_WIDTH_LIMIT;
  return buildImageKitUrl(url, { variant, width, height, lowRes });
}

module.exports = {
  GRID_TARGET_WIDTH,
  FULL_TARGET_WIDTH,
  LOW_RES_SOURCE_WIDTH_LIMIT,
  LOW_RES_TARGET_WIDTH,
  MAX_GALLERY_UPLOAD_BYTES: 10 * 1024 * 1024,
  isImageKitUrl,
  stripExistingTransformations,
  buildImageKitUrl,
  buildGalleryUrlSet,
  getGalleryVariantUrl,
};
