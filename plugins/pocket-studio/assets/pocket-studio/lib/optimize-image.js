/**
 * Browser-side image optimisation shared by the article studio and the Talk
 * composer. Images uploaded by the author are decoded with browser APIs,
 * downscaled to at most 1280px wide and re-encoded as WebP at 80% quality.
 *
 * Animated GIFs are kept untouched because canvas encoding would drop their
 * animation frames; validation still accepts GIF as before.
 */
import { sniff, bytesToBase64 } from "./images.js";
import { t } from "./i18n.js";

export const MAX_IMAGE_WIDTH = 1280;
export const WEBP_QUALITY = 0.8;

/** Compute the scaled size while keeping the aspect ratio (never upscale). */
export function computeTargetSize(width, height, maxWidth = MAX_IMAGE_WIDTH) {
  const sourceWidth = Math.max(1, Math.round(Number(width) || 0));
  const sourceHeight = Math.max(1, Math.round(Number(height) || 0));
  const targetWidth = Math.min(sourceWidth, Math.max(1, Math.round(maxWidth)));
  const targetHeight = Math.max(1, Math.round((sourceHeight * targetWidth) / sourceWidth));
  return { width: targetWidth, height: targetHeight };
}

async function decodeImage(file) {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { source: bitmap, release: () => bitmap.close?.() };
    } catch {
      try {
        const bitmap = await createImageBitmap(file);
        return { source: bitmap, release: () => bitmap.close?.() };
      } catch { /* fall through to <img> */ }
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("decode failed"));
      element.src = url;
    });
    return { source: image, release: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function createCanvas(width, height) {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    if (canvas.getContext("2d")) return canvas;
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    if (canvas.getContext("2d")) return canvas;
  }
  return null;
}

async function encodeWebp(canvas, quality) {
  if (typeof canvas.convertToBlob === "function") {
    return canvas.convertToBlob({ type: "image/webp", quality });
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("encode failed"));
    }, "image/webp", quality);
  });
}

function originalResult(raw, kind) {
  return {
    bytes: raw,
    mimeType: kind.mime,
    ext: kind.exts[0].replace(/^\./, ""),
    base64: bytesToBase64(raw),
    width: 0,
    height: 0,
    optimized: false,
  };
}

/**
 * @param {File|Blob} file
 * @param {{ maxWidth?: number, quality?: number }} [options]
 * @returns {Promise<{ bytes: Uint8Array, mimeType: string, ext: string, base64: string, width: number, height: number, optimized: boolean }>}
 */
export async function optimizeImageFile(file, { maxWidth = MAX_IMAGE_WIDTH, quality = WEBP_QUALITY } = {}) {
  const raw = new Uint8Array(await file.arrayBuffer());
  const kind = sniff(raw);
  if (!kind) throw new Error(t("lib.image.notReal"));

  // Preserve animated GIFs; canvas would flatten them to a single frame.
  if (kind.mime === "image/gif") return originalResult(raw, kind);

  const decoded = await decodeImage(file).catch(() => null);
  if (!decoded) throw new Error(t("lib.image.decodeFailed"));
  try {
    const source = decoded.source;
    const sourceWidth = Number(source.width || source.naturalWidth || 0);
    const sourceHeight = Number(source.height || source.naturalHeight || 0);
    if (!sourceWidth || !sourceHeight) throw new Error(t("lib.image.noDimensions"));
    const target = computeTargetSize(sourceWidth, sourceHeight, maxWidth);
    const canvas = createCanvas(target.width, target.height);
    if (!canvas) return originalResult(raw, kind);
    const context = canvas.getContext("2d");
    if (!context) return originalResult(raw, kind);
    context.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in context) context.imageSmoothingQuality = "high";
    context.drawImage(source, 0, 0, target.width, target.height);
    let blob;
    try {
      blob = await encodeWebp(canvas, quality);
    } catch {
      return originalResult(raw, kind);
    }
    if (!blob || blob.type !== "image/webp") return originalResult(raw, kind);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!bytes.length || sniff(bytes)?.mime !== "image/webp") return originalResult(raw, kind);
    return {
      bytes,
      mimeType: "image/webp",
      ext: "webp",
      base64: bytesToBase64(bytes),
      width: target.width,
      height: target.height,
      optimized: true,
    };
  } finally {
    decoded.release();
  }
}
