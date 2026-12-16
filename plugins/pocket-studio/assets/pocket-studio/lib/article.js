import { StudioError } from "./errors.js";
import { stripMarkdownCode } from "./images.js";

export const DEFAULT_CATEGORIES = Object.freeze(["未分类"]);

const charLength = (value) => Array.from(value).length;

const oneLine = (value, max, label, min = 1) => {
  if (typeof value !== "string") throw new StudioError("VALIDATION_ERROR", 422, `${label}格式不正确。`, { field: "title" });
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (charLength(text) < min || charLength(text) > max || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new StudioError("VALIDATION_ERROR", 422, `${label}应为 ${min}–${max} 个字符，且不能包含换行或控制字符。`, { field: "title" });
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

export function prepareArticle(input, { categories = DEFAULT_CATEGORIES, now = new Date() } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new StudioError("VALIDATION_ERROR", 422, "请提供文章内容。");
  }
  const title = oneLine(input.title, 90, "标题", 2);
  let description = "";
  if (input.description != null && String(input.description).trim() !== "") {
    if (typeof input.description !== "string") throw new StudioError("VALIDATION_ERROR", 422, "摘要格式不正确。", { field: "description" });
    const text = input.description.replace(/\r\n?/g, "\n").trim();
    if (charLength(text) < 2 || charLength(text) > 200 || /[\u0000-\u001f\u007f]/.test(text)) {
      throw new StudioError("VALIDATION_ERROR", 422, "摘要应为 2–200 个字符，且不能包含换行或控制字符。", { field: "description" });
    }
    description = text;
  }
  if (!categories.includes(input.category)) throw new StudioError("VALIDATION_ERROR", 422, "请选择一个有效的栏目。", { field: "category" });
  if (input.tags != null && !Array.isArray(input.tags)) throw new StudioError("VALIDATION_ERROR", 422, "标签格式不正确。", { field: "tags" });
  const rawTags = input.tags || [];
  if (rawTags.length > 5) throw new StudioError("VALIDATION_ERROR", 422, "最多添加 5 个标签。", { field: "tags" });
  const tags = [];
  const seen = new Set();
  for (const raw of rawTags) {
    const tag = typeof raw === "string" ? raw.trim() : "";
    if (!validTag(tag)) throw new StudioError("VALIDATION_ERROR", 422, "标签应为 1–20 个汉字、字母或数字，可含空格和连字符。", { field: "tags" });
    const key = tag.toLocaleLowerCase("zh-CN");
    if (!seen.has(key)) { seen.add(key); tags.push(tag); }
  }
  let slug = "";
  if (input.slug != null && String(input.slug).trim() !== "") {
    slug = String(input.slug).trim().toLowerCase();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 64 || slug === "page" || slug === "admin") {
      throw new StudioError("VALIDATION_ERROR", 422, "链接 slug 只能使用小写字母、数字和单个连字符，最长 64 个字符；不能使用 page 或 admin。", { field: "slug" });
    }
  } else {
    slug = generateSlug(now);
  }
  if (typeof input.body !== "string") throw new StudioError("VALIDATION_ERROR", 422, "请输入文章正文。", { field: "body" });
  const body = input.body.replace(/\r\n?/g, "\n").trim();
  const bodyLength = charLength(body);
  if (bodyLength < 20) throw new StudioError("VALIDATION_ERROR", 422, "正文至少需要 20 个字符，才能成为一篇完整的文章。", { field: "body" });
  if (bodyLength > 30000) throw new StudioError("VALIDATION_ERROR", 422, "正文最多 30000 个字符，请精简后再发布。", { field: "body" });
  if (!body.replace(/[\s#>*_`\-]/g, "")) throw new StudioError("VALIDATION_ERROR", 422, "正文需要包含实际的文字内容。", { field: "body" });
  if (/\{\{[<%]/.test(body)) throw new StudioError("VALIDATION_ERROR", 422, "正文暂不支持 Hugo 短代码或模板语法，请直接使用普通 Markdown 写作。", { field: "body" });
  const withoutCode = stripMarkdownCode(body);
  if (/<img\b/i.test(withoutCode)) throw new StudioError("VALIDATION_ERROR", 422, "正文图片请使用 Markdown 的 ![说明](文件名) 语法，并先通过「添加图片」上传。", { field: "body" });
  if (/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/.test(withoutCode)) throw new StudioError("VALIDATION_ERROR", 422, "新文章暂不支持原始 HTML；请使用普通 Markdown（代码可以放在反引号或代码块中）。", { field: "body" });
  if (!description) {
    description = plainExcerpt(body);
    if (!description) throw new StudioError("VALIDATION_ERROR", 422, "无法从正文生成摘要，请填写摘要。", { field: "description" });
  }
  if (body.includes("\u0000")) throw new StudioError("VALIDATION_ERROR", 422, "正文包含不支持的字符。", { field: "body" });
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
