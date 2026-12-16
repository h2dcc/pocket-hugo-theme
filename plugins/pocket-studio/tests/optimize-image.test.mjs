import test from "node:test";
import assert from "node:assert/strict";
import { computeTargetSize, optimizeImageFile, MAX_IMAGE_WIDTH, WEBP_QUALITY } from "../assets/pocket-studio/lib/optimize-image.js";

const PNG_BYTES = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
const GIF_BYTES = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
const WEBP_BYTES = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 0x00]);

const fakeFile = (bytes) => ({ arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });

test("computeTargetSize caps width at 1280 and never upscales", () => {
  assert.equal(MAX_IMAGE_WIDTH, 1280);
  assert.equal(WEBP_QUALITY, 0.8);
  assert.deepEqual(computeTargetSize(4000, 3000), { width: 1280, height: 960 });
  assert.deepEqual(computeTargetSize(2560, 1440), { width: 1280, height: 720 });
  assert.deepEqual(computeTargetSize(800, 600), { width: 800, height: 600 });
  assert.deepEqual(computeTargetSize(1280, 720), { width: 1280, height: 720 });
  assert.deepEqual(computeTargetSize(1001, 667), { width: 1001, height: 667 });
  assert.deepEqual(computeTargetSize(0, 0), { width: 1, height: 1 });
});

test("optimizeImageFile rejects files that are not real raster images", async () => {
  await assert.rejects(
    () => optimizeImageFile(fakeFile(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]))),
    /不是真实的 PNG、JPEG、WebP 或 GIF 图片/,
  );
});

test("optimizeImageFile keeps GIF bytes untouched so animation survives", async () => {
  const result = await optimizeImageFile(fakeFile(GIF_BYTES));
  assert.equal(result.optimized, false);
  assert.equal(result.mimeType, "image/gif");
  assert.equal(result.ext, "gif");
  assert.deepEqual([...result.bytes], [...GIF_BYTES]);
});

test("optimizeImageFile scales with canvas and encodes WebP at 80% quality", async () => {
  const calls = [];
  const originalBitmap = globalThis.createImageBitmap;
  const originalCanvas = globalThis.OffscreenCanvas;
  let released = false;
  globalThis.createImageBitmap = async () => ({ width: 4000, height: 3000, close() { released = true; } });
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { calls.push(["canvas", width, height]); }
    getContext() {
      return { drawImage() { calls.push(["drawImage"]); }, imageSmoothingEnabled: false, imageSmoothingQuality: "low" };
    }
    async convertToBlob(options) {
      calls.push(["encode", options.type, options.quality]);
      return new Blob([WEBP_BYTES], { type: "image/webp" });
    }
  };
  try {
    const result = await optimizeImageFile(fakeFile(PNG_BYTES));
    assert.equal(result.optimized, true);
    assert.equal(result.mimeType, "image/webp");
    assert.equal(result.ext, "webp");
    assert.equal(result.width, 1280);
    assert.equal(result.height, 960);
    assert.deepEqual([...result.bytes], [...WEBP_BYTES]);
    assert.equal(result.base64, Buffer.from(WEBP_BYTES).toString("base64"));
    assert.ok(calls.some((call) => call[0] === "canvas" && call[1] === 1280 && call[2] === 960));
    assert.ok(calls.some((call) => call[0] === "encode" && call[1] === "image/webp" && call[2] === 0.8));
    assert.equal(released, true, "bitmap must be released after encoding");
  } finally {
    globalThis.createImageBitmap = originalBitmap;
    globalThis.OffscreenCanvas = originalCanvas;
  }
});

test("optimizeImageFile falls back to original bytes when the browser cannot encode WebP", async () => {
  const originalBitmap = globalThis.createImageBitmap;
  const originalCanvas = globalThis.OffscreenCanvas;
  globalThis.createImageBitmap = async () => ({ width: 2000, height: 1000, close() {} });
  globalThis.OffscreenCanvas = class {
    getContext() { return { drawImage() {}, imageSmoothingEnabled: false, imageSmoothingQuality: "low" }; }
    async convertToBlob() { return new Blob([PNG_BYTES], { type: "image/png" }); }
  };
  try {
    const result = await optimizeImageFile(fakeFile(PNG_BYTES));
    assert.equal(result.optimized, false);
    assert.equal(result.mimeType, "image/png");
    assert.equal(result.ext, "png");
    assert.deepEqual([...result.bytes], [...PNG_BYTES]);
  } finally {
    globalThis.createImageBitmap = originalBitmap;
    globalThis.OffscreenCanvas = originalCanvas;
  }
});

test("optimizeImageFile reports a decode failure without throwing raw browser errors", async () => {
  const originalBitmap = globalThis.createImageBitmap;
  const originalImage = globalThis.Image;
  globalThis.createImageBitmap = async () => { throw new Error("decode failed"); };
  globalThis.Image = class {
    set src(_value) { setTimeout(() => this.onerror?.(new Error("decode failed")), 0); }
  };
  try {
    await assert.rejects(() => optimizeImageFile(fakeFile(PNG_BYTES)), /无法解码这张图片/);
  } finally {
    globalThis.createImageBitmap = originalBitmap;
    globalThis.Image = originalImage;
  }
});
