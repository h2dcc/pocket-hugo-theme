import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configureMessages, resetMessages, t } from "../assets/pocket-studio/lib/i18n.js";
import enLocale from "../assets/pocket-studio/lib/locales/en.js";
import zhLocale from "../assets/pocket-studio/lib/locales/zh-cn.js";
import { prepareArticle } from "../assets/pocket-studio/lib/article.js";
import { prepareTalk } from "../assets/pocket-studio/lib/talk.js";
import { prepareImages } from "../assets/pocket-studio/lib/images.js";
import { createClient } from "../assets/pocket-studio/api.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const themeRoot = path.resolve(here, "../../..");

function readPocketStudioToml(lang) {
  const text = fs.readFileSync(path.join(themeRoot, "i18n", `${lang}.toml`), "utf8").replace(/^\uFEFF/, "");
  const entries = {};
  const re = /^\[pocketStudio\.([^\]]+)\]\s*\r?\n\s*other\s*=\s*"((?:[^"\\]|\\.)*)"/gm;
  let match;
  while ((match = re.exec(text))) {
    entries[match[1]] = match[2].replace(/\\(["\\nrt])/g, (_, c) => ({ '"': '"', "\\": "\\", n: "\n", r: "\r", t: "\t" }[c]));
  }
  return entries;
}

test("pocket-studio i18n: en and zh-cn TOML bundles have the same keys and cover the JS dictionaries", () => {
  const enToml = readPocketStudioToml("en");
  const zhToml = readPocketStudioToml("zh-cn");
  assert.ok(Object.keys(enToml).length > 300, "expected a full pocketStudio bundle");
  assert.deepEqual(Object.keys(enToml).sort(), Object.keys(zhToml).sort(), "en and zh-cn keys must stay in sync");
  assert.deepEqual(enLocale, enToml, "lib/locales/en.js must be generated from i18n/en.toml");
  assert.deepEqual(zhLocale, zhToml, "lib/locales/zh-cn.js must be generated from i18n/zh-cn.toml");
  for (const key of ["admin.title", "editor.publish", "composer.publish", "lib.check.workflow.success"]) {
    assert.ok(enToml[key] && zhToml[key], key);
  }
});

test("pocket-studio i18n: unknown language uses English messages, never raw keys", () => {
  resetMessages();
  configureMessages({ lang: "ja", messages: {} });
  assert.equal(t("editor.publish"), "Publish article");
  assert.equal(t("admin.splashTitle"), "Verifying access…");
  configureMessages({ lang: "zh-tw", messages: {} });
  assert.equal(t("editor.publish"), "Publish article");
});

test("pocket-studio i18n: site-level messages override and placeholders interpolate", () => {
  resetMessages();
  configureMessages({ lang: "en", messages: { "editor.publish": "Publish now", "admin.defaultCategory": "Notes" } });
  assert.equal(t("editor.publish"), "Publish now");
  assert.equal(t("admin.defaultCategory"), "Notes");
  assert.equal(t("composer.maxImages", { max: 6 }), "At most 6 images per Talk. Remove one first.");
  assert.equal(t("verify.checkedSummary", { time: "12:00", count: 3 }), "Checked at 12:00 · 3 checks");
  assert.equal(t("does.not.exist"), "does.not.exist");
  resetMessages();
});

test("pocket-studio i18n: English validators and image checks report English messages", () => {
  resetMessages();
  configureMessages({ lang: "en", messages: {} });
  assert.throws(() => prepareArticle({ title: "x", category: "Notes", body: "too short" }, { categories: ["Notes"] }), /Title must be 2–90 characters/);
  assert.throws(() => prepareArticle({ title: "A valid title", slug: "Bad Slug", category: "Notes", body: "This is a sufficiently long body text." }, { categories: ["Notes"] }), /link slug may only contain lowercase/);
  assert.throws(() => prepareArticle({ title: "A valid title", category: "Notes", body: "A short body." }, { categories: ["Notes"] }), /at least 20 characters/);
  assert.throws(() => prepareTalk({ title: "A Talk", body: "# heading" }), /Put the Talk title in the title field/);
  assert.throws(() => prepareTalk({ title: "A Talk", body: "A fine Talk." }, { language: "ja" }), /only support Chinese or English/);
  assert.throws(() => prepareImages([{ name: "Pic.PNG", contentBase64: "AAAA" }]), /Image file names may only contain lowercase/);
  const prepared = prepareArticle({ title: "A valid title", category: "Notes", body: "This is a sufficiently long body text." }, { categories: ["Notes"] });
  assert.equal(prepared.category, "Notes");
  resetMessages();
});

test("pocket-studio i18n: Worker error messages follow the interface language, not the Worker's Chinese text", async () => {
  resetMessages();
  configureMessages({ lang: "en", messages: {} });
  const make = (body, status) => createClient({
    repo: "author/site", branch: "main", language: "en",
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetchImpl: async () => new Response(JSON.stringify(body), { status: status || 200 }),
  });
  const forbidden = await make({ ok: false, error: { code: "FORBIDDEN_ACCOUNT", message: "当前登录账号 someone@example.com 不在写作台允许名单中。" } }, 403).request("/admin/api/session");
  assert.equal(forbidden.status, 403);
  assert.match(forbidden.data.error.message, /someone@example\.com/);
  assert.match(forbidden.data.error.message, /not on the studio allow list/);

  const misconfigured = await make({ ok: false, error: { code: "WORKER_MISCONFIGURED", message: "Worker 缺少 APP_ID 配置。" } }, 500).request("/admin/api/session");
  assert.match(misconfigured.data.error.message, /missing required configuration/);
  assert.match(misconfigured.data.error.message, /APP_ID/);

  const expired = await make({ ok: false, error: { code: "AUTH_REQUIRED", message: "Cloudflare Access 登录已过期，请重新登录。" } }, 401).request("/admin/api/session");
  assert.match(expired.data.error.message, /expired/i);
  resetMessages();
});

test("pocket-studio i18n: Chinese remains the default when nothing is configured", () => {
  resetMessages();
  assert.equal(t("editor.publish"), "发布文章");
  assert.throws(() => prepareTalk({ title: "说说", body: "## 小标题" }), /小标题/);
  assert.throws(() => prepareArticle({ title: "短", category: "生活", body: "正文太短" }), /标题/);
  configureMessages({ lang: "zh-cn", messages: { "editor.publish": "立即发布", "lib.article.provideInput": "请填写文章。" } });
  assert.equal(t("editor.publish"), "立即发布");
  assert.throws(() => prepareArticle(null), /请填写文章。/);
  resetMessages();
});
