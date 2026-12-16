import { StudioError } from "./errors.js";
import { stripMarkdownCode } from "./images.js";

const count = (value) => Array.from(value).length;

const oneLine = (value, label, min, max) => {
  if (typeof value !== "string") throw new StudioError("VALIDATION_ERROR", 422, `${label}格式不正确。`, { field: "title" });
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (count(text) < min || count(text) > max || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new StudioError("VALIDATION_ERROR", 422, `${label}应为 ${min}–${max} 个字符，且不能包含换行或控制字符。`, { field: "title" });
  }
  return text;
};

export const TALK_TARGETS = Object.freeze({
  "zh-cn": { file: "content/page/talks/index.md", url: "/talks/" },
  en: { file: "content/page/talks/index.en.md", url: "/en/talks/" },
});

/**
 * Talks on the site live in one page (`content/page/talks/index.md`) as
 * `## Title` sections with a `> YYYY-MM-DD HH:MM` timestamp line. A new Talk
 * is prepended as a new section; images go into the same page bundle.
 */
export function prepareTalk(input, { language = "zh-cn", now = new Date() } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new StudioError("VALIDATION_ERROR", 422, "请提供说说内容。");
  const lang = language === "en" ? "en" : language === "zh-cn" || language === "zh" || language == null ? "zh-cn" : "";
  if (!lang) throw new StudioError("VALIDATION_ERROR", 422, "说说只支持中文或英文页面。", { field: "language" });
  const title = oneLine(input.title, "标题", 2, 90);
  if (typeof input.body !== "string") throw new StudioError("VALIDATION_ERROR", 422, "请输入说说正文。", { field: "body" });
  const body = input.body.replace(/\r\n?/g, "\n").trim();
  if (count(body) < 2 || count(body) > 5000) throw new StudioError("VALIDATION_ERROR", 422, "说说正文应为 2–5000 个字符。", { field: "body" });
  if (body.includes("\u0000") || /\{\{[<%]/.test(body)) throw new StudioError("VALIDATION_ERROR", 422, "说说正文不支持短代码或空字符，请使用普通 Markdown。", { field: "body" });
  if (/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/.test(stripMarkdownCode(body))) throw new StudioError("VALIDATION_ERROR", 422, "说说正文不支持原始 HTML，请使用普通 Markdown。", { field: "body" });
  if (/^\s{0,3}#{1,6}\s/m.test(body)) throw new StudioError("VALIDATION_ERROR", 422, "说说标题请填在标题框，正文里不要使用 # 小标题。", { field: "body" });
  if (!body.replace(/[\s#>*_`\-\[\]()!]/g, "")) throw new StudioError("VALIDATION_ERROR", 422, "说说正文需要包含实际的文字内容。", { field: "body" });
  const china = new Date(now.getTime() + 8 * 3600 * 1000).toISOString();
  const time = china.slice(0, 16).replace("T", " ");
  const anchor = china.slice(0, 16).replace(/[-:T]/g, "");
  const publishedAt = `${china.slice(0, 19)}+08:00`;
  const target = TALK_TARGETS[lang];
  return {
    mode: "talk", title, body, time, anchor, publishedAt, language: lang,
    file: target.file, url: target.url,
    readingTime: Math.max(1, Math.ceil(body.replace(/\s+/g, "").length / 400)),
  };
}
