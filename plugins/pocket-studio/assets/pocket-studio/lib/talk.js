import { StudioError } from "./errors.js";
import { stripMarkdownCode } from "./images.js";
import { t } from "./i18n.js";

const count = (value) => Array.from(value).length;

const oneLine = (value, label, min, max) => {
  if (typeof value !== "string") throw new StudioError("VALIDATION_ERROR", 422, t("lib.field.format", { label }), { field: "title" });
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (count(text) < min || count(text) > max || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new StudioError("VALIDATION_ERROR", 422, t("lib.field.range", { label, min, max }), { field: "title" });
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
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new StudioError("VALIDATION_ERROR", 422, t("lib.talk.provideInput"));
  const lang = language === "en" ? "en" : language === "zh-cn" || language === "zh" || language == null ? "zh-cn" : "";
  if (!lang) throw new StudioError("VALIDATION_ERROR", 422, t("lib.talk.language"), { field: "language" });
  const title = oneLine(input.title, t("lib.article.labelTitle"), 2, 90);
  if (typeof input.body !== "string") throw new StudioError("VALIDATION_ERROR", 422, t("lib.talk.bodyRequired"), { field: "body" });
  const body = input.body.replace(/\r\n?/g, "\n").trim();
  if (count(body) < 2 || count(body) > 5000) throw new StudioError("VALIDATION_ERROR", 422, t("lib.talk.bodyRange"), { field: "body" });
  if (body.includes("\u0000") || /\{\{[<%]/.test(body)) throw new StudioError("VALIDATION_ERROR", 422, t("lib.talk.shortcodes"), { field: "body" });
  if (/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/.test(stripMarkdownCode(body))) throw new StudioError("VALIDATION_ERROR", 422, t("lib.talk.html"), { field: "body" });
  if (/^\s{0,3}#{1,6}\s/m.test(body)) throw new StudioError("VALIDATION_ERROR", 422, t("lib.talk.heading"), { field: "body" });
  if (!body.replace(/[\s#>*_`\-\[\]()!]/g, "")) throw new StudioError("VALIDATION_ERROR", 422, t("lib.talk.bodyText"), { field: "body" });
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
