import { StudioError } from "./errors.js";
import { stripMarkdownCode } from "./images.js";
import { t } from "./i18n.js";

export const DEFAULT_CATEGORIES = Object.freeze(["未分类"]);

const charLength = (value) => Array.from(value).length;

const oneLine = (value, max, label, min = 1) => {
  if (typeof value !== "string") throw new StudioError("VALIDATION_ERROR", 422, t("lib.field.format", { label }), { field: "title" });
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (charLength(text) < min || charLength(text) > max || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new StudioError("VALIDATION_ERROR", 422, t("lib.field.range", { label, min, max }), { field: "title" });
  }
  return text;
};

export function plainExcerpt(body, limit = 96) {
  const plain = String(body || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_~`|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return charLength(plain) > limit ? `${Array.from(plain).slice(0, limit - 1).join("")}…` : plain;
}

export function validTag(tag) {
  return typeof tag === "string" && /^[\p{L}\p{N}][\p{L}\p{N}_ -]{0,19}$/u.test(tag);
}

/** Beijing wall-clock time with explicit +08:00, e.g. 2026-12-16T10:30:00+08:00 */
export function chinaIso(now = new Date()) {
  return `${new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 19)}+08:00`;
}

export function chinaWallClock(now = new Date()) {
  return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
}

/** Beijing calendar date, e.g. 2026-12-16 — used as the post folder prefix. */
export function chinaDate(now = new Date()) {
  return chinaWallClock(now).slice(0, 10);
}

export function generateSlug(now = new Date()) {
  const stamp = chinaWallClock(now).replace(/[-: ]/g, "").slice(0, 12);
  const random = crypto.getRandomValues(new Uint8Array(3));
  const suffix = Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `post-${stamp}-${suffix}`;
}

export function formatPostFrontMatter(article, { coverName = "" } = {}) {
  const fq = (value) => JSON.stringify(value);
  const lines = [
    "---",
    `title: ${fq(article.title)}`,
    `slug: ${fq(article.slug)}`,
    `date: ${fq(article.date)}`,
    `description: ${fq(article.description)}`,
    "categories:",
    `  - ${article.category}`,
    "tags:",
  ];
  if (article.tags.length) {
    for (const tag of article.tags) lines.push(`  - ${tag}`);
  } else {
    lines[lines.length - 1] = "tags: []";
  }
  if (coverName) lines.push(`image: ${fq(coverName)}`);
  lines.push("draft: false", "---");
  return `${lines.join("\n")}\n`;
}

export function prepareArticle(input, { categories = [t("admin.defaultCategory")], now = new Date() } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.provideInput"));
  }
  const title = oneLine(input.title, 90, t("lib.article.labelTitle"), 2);
  let description = "";
  if (input.description != null && String(input.description).trim() !== "") {
    if (typeof input.description !== "string") throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.descriptionFormat"), { field: "description" });
    const text = input.description.replace(/\r\n?/g, "\n").trim();
    if (charLength(text) < 2 || charLength(text) > 200 || /[\u0000-\u001f\u007f]/.test(text)) {
      throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.descriptionRange"), { field: "description" });
    }
    description = text;
  }
  if (!categories.includes(input.category)) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.category"), { field: "category" });
  if (input.tags != null && !Array.isArray(input.tags)) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.tagsFormat"), { field: "tags" });
  const rawTags = input.tags || [];
  if (rawTags.length > 5) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.tagsMax"), { field: "tags" });
  const tags = [];
  const seen = new Set();
  for (const raw of rawTags) {
    const tag = typeof raw === "string" ? raw.trim() : "";
    if (!validTag(tag)) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.tagRule"), { field: "tags" });
    const key = tag.toLocaleLowerCase("zh-CN");
    if (!seen.has(key)) { seen.add(key); tags.push(tag); }
  }
  let slug = "";
  if (input.slug != null && String(input.slug).trim() !== "") {
    slug = String(input.slug).trim().toLowerCase();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 64 || slug === "page" || slug === "admin") {
      throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.slugRule"), { field: "slug" });
    }
  } else {
    slug = generateSlug(now);
  }
  if (typeof input.body !== "string") throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.bodyRequired"), { field: "body" });
  const body = input.body.replace(/\r\n?/g, "\n").trim();
  const bodyLength = charLength(body);
  if (bodyLength < 20) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.bodyMin"), { field: "body" });
  if (bodyLength > 30000) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.bodyMax"), { field: "body" });
  if (!body.replace(/[\s#>*_`\-]/g, "")) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.bodyText"), { field: "body" });
  if (/\{\{[<%]/.test(body)) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.bodyShortcodes"), { field: "body" });
  const withoutCode = stripMarkdownCode(body);
  if (/<img\b/i.test(withoutCode)) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.bodyImg"), { field: "body" });
  if (/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/.test(withoutCode)) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.bodyHtml"), { field: "body" });
  if (!description) {
    description = plainExcerpt(body);
    if (!description) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.excerptEmpty"), { field: "description" });
  }
  if (body.includes("\u0000")) throw new StudioError("VALIDATION_ERROR", 422, t("lib.article.bodyNull"), { field: "body" });
  const date = chinaIso(now);
  const dir = `${chinaDate(now)}-${slug}`;
  const wordCount = body.replace(/[#>*_`~\[\]()!-]/g, "").replace(/\s+/g, "").length;
  const readingTime = Math.max(1, Math.ceil(wordCount / 400));
  return {
    title, description, category: input.category, tags, slug, body, date, dir,
    bundle: `content/post/${dir}`,
    path: `content/post/${dir}/index.md`,
    url: `/article/${slug}/`,
    readingTime,
  };
}

export function buildArticleSource(article, coverName = "") {
  return `${formatPostFrontMatter(article, { coverName })}\n${article.body}\n`;
}
