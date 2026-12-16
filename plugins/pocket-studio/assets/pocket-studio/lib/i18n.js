/**
 * Tiny i18n helper for the pocket-studio browser modules.
 *
 * The theme ships the plugin messages inside its normal i18n TOML files
 * (`i18n/en.toml`, `i18n/zh-cn.toml`, ...). Templates pass the messages for
 * the current language to the page, and the scripts configure this helper
 * before rendering. Messages provided for the page win; anything a language
 * does not translate falls back to English. Languages other than zh-cn therefore
 * show the English UI instead of raw keys. Before configuration (unit tests,
 * early boot) the built-in zh-cn dictionary keeps the original wording.
 */
import en from "./locales/en.js";
import zhCn from "./locales/zh-cn.js";

let primary = zhCn;
let fallback = en;

/** Configure messages for the current page. Unknown keys fall back to English. */
export function configureMessages({ lang = "zh-cn", messages } = {}) {
  fallback = en;
  const provided = messages && typeof messages === "object" && !Array.isArray(messages) ? messages : {};
  // English is the base; the active language's translated messages (emitted by
  // the Hugo template via T) override it key by key.
  const merged = { ...en };
  for (const [key, value] of Object.entries(provided)) {
    if (typeof value === "string" && value !== "" && Object.prototype.hasOwnProperty.call(en, key)) merged[key] = value;
  }
  primary = merged;
  try { primary.__lang = String(lang || "en"); } catch { /* frozen dictionary */ }
}

/** Reset to the built-in zh-cn messages (mainly for tests). */
export function resetMessages() {
  primary = zhCn;
  fallback = en;
}

/** Look up a translated message and fill `{name}` placeholders. */
export function t(key, params) {
  let text = primary[key];
  if (typeof text !== "string") text = fallback[key];
  if (typeof text !== "string") text = en[key];
  if (typeof text !== "string") text = key;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name) => (
    Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined && params[name] !== null
      ? String(params[name])
      : whole
  ));
}

/** The language preference for locale-aware formatting such as times. */
export function formatTime(date = new Date()) {
  return date.toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
