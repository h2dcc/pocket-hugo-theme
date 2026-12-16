/**
 * Image validation shared by the browser studio.
 * Mirrors the original server-side rules: only real raster signatures
 * (PNG / JPEG / WebP / GIF), strict lowercase file names, size limits.
 */
import { StudioError } from "./errors.js";

export const MAX_IMAGES = 6;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;

function invalid(message, field = "assets") {
  return new StudioError("VALIDATION_ERROR", 422, message, { field });
}

export function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function utf8Bytes(text) {
  return new TextEncoder().encode(String(text));
}

export function sniff(bytes) {
  const starts = (...prefix) => prefix.every((value, i) => bytes[i] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { mime: "image/png", exts: [".png"] };
  if (starts(0xff, 0xd8, 0xff)) return { mime: "image/jpeg", exts: [".jpg", ".jpeg"] };
  if (starts(0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || starts(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)) return { mime: "image/gif", exts: [".gif"] };
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return { mime: "image/webp", exts: [".webp"] };
  return null;
}

export function decodeBase64(contentBase64) {
  if (typeof contentBase64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(contentBase64) || contentBase64.length % 4 !== 0) return null;
  let binary;
  try { binary = atob(contentBase64); } catch { return null; }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, canonical: btoa(binary) };
}

export function imageExtension(name) {
  const match = String(name).match(/(\.[a-z0-9]+)$/i);
  return match ? match[1].toLowerCase() : "";
}

export function sanitizeImageName(name, ext) {
  const stem = String(name || "image").replace(/\.[^.]+$/, "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "image";
  return `${stem}${ext}`;
}

export function uniqueName(name, takenLowerSet) {
  if (!takenLowerSet.has(name.toLowerCase())) return name;
  const match = name.match(/^(.*?)(\.[a-z0-9]+)$/i);
  const stem = match ? match[1] : name;
  const ext = match ? match[2] : "";
  let index = 2;
  while (takenLowerSet.has(`${stem}-${index}${ext}`.toLowerCase())) index++;
  return `${stem}-${index}${ext}`;
}

function validateName(name, field) {
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(name) || name.includes("..") || name.endsWith(".")) {
    throw invalid("图片文件名只能包含小写字母、数字、点、下划线或连字符，且不能是隐藏文件。", field);
  }
}

function parseOne(raw, { field = "assets", label = "图片" } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid(`${label}格式不正确。`, field);
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  validateName(name, field);
  if (typeof raw.contentBase64 !== "string") throw invalid(`${label} ${name} 缺少内容。`, field);
  if (raw.contentBase64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) throw invalid(`${label} ${name} 超过单张 2 MB 的限制。`, field);
  const decoded = decodeBase64(raw.contentBase64);
  if (!decoded || decoded.bytes.length === 0) throw invalid(`${label} ${name} 不是有效的 Base64 图片数据。`, field);
  if (decoded.bytes.length > MAX_IMAGE_BYTES) throw invalid(`${label} ${name} 超过单张 2 MB 的限制。`, field);
  const kind = sniff(decoded.bytes);
  if (!kind || !kind.exts.some((ext) => name.endsWith(ext))) throw invalid(`${label} ${name} 必须是真实的 PNG、JPEG、WebP 或 GIF，且扩展名与内容相符。`, field);
  return { name, mimeType: kind.mime, byteLength: decoded.bytes.length, contentBase64: decoded.canonical, bytes: decoded.bytes };
}

export function prepareImages(rawAssets, { prefixPath, max = MAX_IMAGES } = {}) {
  if (rawAssets == null) return [];
  if (!Array.isArray(rawAssets)) throw invalid("图片列表格式不正确。");
  if (rawAssets.length > max) throw invalid(`每篇文章最多上传 ${max} 张图片。`);
  const output = [];
  const seen = new Set();
  let total = 0;
  for (const raw of rawAssets) {
    const image = parseOne(raw, { field: "assets", label: "图片" });
    const key = image.name.toLowerCase();
    if (seen.has(key)) throw invalid(`图片文件名重复：${image.name}`);
    total += image.byteLength;
    if (total > MAX_TOTAL_IMAGE_BYTES) throw invalid(`本次上传的图片合计超过 ${MAX_TOTAL_IMAGE_BYTES / 1024 / 1024} MB，请减少图片或缩小尺寸。`);
    seen.add(key);
    output.push({ ...image, path: `${prefixPath}/${image.name}` });
  }
  return output;
}

export function prepareCover(rawCover) {
  if (rawCover == null) return null;
  const cover = parseOne(rawCover, { field: "cover", label: "封面图" });
  return { ...cover };
}

/** Remove fenced blocks and inline code before inspecting prose for references. */
export function stripMarkdownCode(markdown) {
  return String(markdown)
    .replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]{0,3}\1[ \t]*$/gm, "")
    .replace(/`+[^`\n]*`+/g, "");
}

export function imageReferences(body) {
  const names = [];
  const pattern = /!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^\s)\n]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g;
  for (const match of stripMarkdownCode(body).matchAll(pattern)) {
    const destination = match[2].replace(/^<|>$/g, "");
    if (/^https?:\/\//i.test(destination)) continue;
    const local = destination.replace(/^\.\//, "");
    if (!names.includes(local)) names.push(local);
  }
  return names;
}

export function validateArticleImages(body, images) {
  const names = new Set(images.map((image) => image.name));
  for (const local of imageReferences(body)) {
    if (!names.has(local)) {
      throw new StudioError("IMAGE_REFERENCE_MISSING", 422, "正文引用的图片「" + local + "」不在本次上传的图片中。请重新上传它，或删除这一处图片引用后再试。", { field: "body" });
    }
  }
}

export function replaceImageRefs(body, mapping) {
  if (!mapping || !Object.keys(mapping).length) return body;
  const pattern = /(!\[[^\]\n]*\]\(\s*(?:<)?(?:\.\/)?)([^\s)>\n]+)(?=[\s)>])/g;
  return String(body).replace(pattern, (whole, prefix, name) => (mapping[name] ? `${prefix}${mapping[name]}` : whole));
}
