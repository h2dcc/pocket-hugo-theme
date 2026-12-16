/* pocket-studio plugin · article studio (/admin/)
   Static page protected by Cloudflare Access (GitHub IdP, single-author email
   policy). A tiny same-origin Worker verifies the Access JWT and mints a
   short-lived GitHub App installation token on demand. Drafts stay in this
   browser (localStorage metadata + IndexedDB image bytes); publishing does ONE
   atomic commit through the GitHub API which triggers GitHub Actions. */
import { createClient } from "./api.js";
import { optimizeImageFile } from "./lib/optimize-image.js";
import { configureMessages, t } from "./lib/i18n.js";

(() => {
  "use strict";
  window.__pocketStudioLoaded = true;
  const root = document.getElementById("pocket-studio-root");
  if (!root) return;
  const page = root.closest("[data-pocket-studio]");
  if (!page) return;
  try {
    const payload = JSON.parse(document.getElementById("pocket-studio-i18n")?.textContent || "{}");
    const messages = {};
    if (Array.isArray(payload)) for (const item of payload) if (item && typeof item.key === "string") messages[item.key] = item.value;
    configureMessages({ lang: page.dataset.language || "zh-cn", messages });
  } catch { /* keep built-in messages */ }
  const $ = (selector, scope = document) => scope.querySelector(selector);
  const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const lines = (value) => String(value ?? "").replace(/\r\n?/g, "\n").trim();
  const len = (value) => Array.from(value).length;

  const urls = {
    session: page.dataset.sessionUrl || "/admin/api/session",
    publish: page.dataset.publishUrl || "/admin/api/publish",
    verify: page.dataset.verifyUrl || "/admin/api/verify",
    home: page.dataset.home || "/",
    talks: page.dataset.talksUrl || "/talks/",
    admin: page.dataset.adminUrl || "/admin/",
  };
  const siteTitle = page.dataset.siteTitle || document.title || t("admin.title");
  const demo = page.dataset.demo === "true";
  const STUDIO_KEY = "pocket-studio-draft-v1";
  const ASSET_DB = "pocket-studio-assets";
  const MAX_IMAGES = 6;
  const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
  const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024;
  const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;

  const paths = {
    arrowRight: '<path d="M4 12h15M13 6l6 6-6 6"/>', arrowLeft: '<path d="M20 12H5M11 6l-6 6 6 6"/>',
    arrowUpRight: '<path d="M7 17 17 7M8 7h9v9"/>', lock: '<path d="M6 10h12v10H6ZM8 10V7a4 4 0 1 1 8 0v3M12 14v2"/>',
    pen: '<path d="m15.5 4.5 4 4M4 20l1.1-5L16 4.2a1.5 1.5 0 0 1 2.1 0l1.7 1.7a1.5 1.5 0 1 1 0 2.1L9 19Z"/>',
    spark: '<path d="M12 2.8v18.4M2.8 12h18.4M5.5 5.5l13 13M18.5 5.5l-13 13"/>', check: '<path d="m4.5 12.2 5 5L19.5 6.8"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9M10 5H5v14h14v-5"/>', image: '<rect x="3.5" y="4" width="17" height="16" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m4 18 5-5 4 3 3.5-3 4 4"/>',
    refresh: '<path d="M19 8a7 7 0 0 0-12-4L4 7M5 16a7 7 0 0 0 12 4l3-3M4 3v4h4M20 21v-4h-4"/>',
  };
  const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ""}</svg>`;

  let studio = null;
  let user = null;
  let model = fresh();
  let dirty = false;
  let busy = false;
  let saveTimer = null;
  let successLock = false;

  function fresh() {
    const categories = studio?.categories?.length ? studio.categories : [t("admin.defaultCategory")];
    return { title: "", slug: "", description: "", category: categories[0], tags: "", body: "", assets: [], cover: null };
  }

  const api = demo ? null : createClient({
    repo: page.dataset.repo,
    branch: page.dataset.branch,
    workflow: page.dataset.workflow,
    siteBaseUrl: page.dataset.siteBaseUrl,
    workerBase: page.dataset.workerBase,
    categories: String(page.dataset.categories || "").split(",").map((item) => item.trim()).filter(Boolean),
    authorName: page.dataset.author,
    authorEmail: page.dataset.authorEmail,
    siteTitle: page.dataset.siteTitle,
    language: page.dataset.language,
  });
  // ---- Network -----------------------------------------------------------
  // Publishing/verification run in this page (see api.js); only the session
  // check and the short-lived GitHub App token come from the same-origin Worker.
  function call(url, options = {}) {
    if (!api) return Promise.resolve({ ok: false, status: 0, network: true, data: { ok: false, error: { code: "DEMO_MODE", message: t("request.demoNoBackend") } } });
    return api.request(url, options);
  }
  const needsLogin = (result) => [302, 401].includes(result?.status) || ["AUTH_REQUIRED", "ACCESS_TOKEN_INVALID"].includes(result?.data?.error?.code);

  function requestErrorText(result) {
    const message = result?.data?.error?.message;
    if (message) return message;
    if (result?.status === 413) return t("request.tooLarge");
    if (result?.status === 429) return t("request.tooMany");
    if (result?.status === 0) return t("request.cannotConnect");
    return t("request.notCompleted");
  }

  // ---- Draft persistence (localStorage metadata + IndexedDB image bytes) ---
  let dbPromise = null;
  function openDb() {
    if (!("indexedDB" in window)) return Promise.resolve(null);
    if (!dbPromise) dbPromise = new Promise((resolve) => {
      let request;
      try { request = indexedDB.open(ASSET_DB, 1); } catch { resolve(null); return; }
      request.onupgradeneeded = () => { const db = request.result; if (!db.objectStoreNames.contains("drafts")) db.createObjectStore("drafts", { keyPath: "draftKey" }); };
      request.onsuccess = () => { const db = request.result; db.onversionchange = () => { db.close(); dbPromise = null; }; db.onclose = () => { dbPromise = null; }; resolve(db); };
      request.onerror = () => { dbPromise = null; resolve(null); };
      request.onblocked = () => { dbPromise = null; resolve(null); };
    });
    return dbPromise;
  }
  async function readStoredMedia() {
    const db = await openDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction("drafts", "readonly");
        const req = tx.objectStore("drafts").get(STUDIO_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
  }
  async function writeStoredMedia(assets, cover) {
    const db = await openDb();
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction("drafts", "readwrite");
        const store = tx.objectStore("drafts");
        if ((assets && assets.length) || cover) store.put({ draftKey: STUDIO_KEY, assets: assets || [], cover: cover || null, savedAt: Date.now() });
        else store.delete(STUDIO_KEY);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch { resolve(false); }
    });
  }
  let storeQueue = Promise.resolve();
  function queueStoreMedia(assets, cover) {
    const assetSnapshot = (assets || []).map((a) => ({ name: a.name, base64: a.base64, mimeType: a.mimeType, size: a.size }));
    const coverSnapshot = cover && cover.base64 ? { name: cover.name, base64: cover.base64, mimeType: cover.mimeType, size: cover.size } : null;
    storeQueue = storeQueue.then(() => writeStoredMedia(assetSnapshot, coverSnapshot)).catch(() => {});
    return storeQueue;
  }
  async function restoreStoredMedia(draft) {
    const assetMeta = draft.assets || [];
    const coverMeta = draft.cover || null;
    if (!assetMeta.length && !coverMeta) return { assets: [], cover: null };
    const stored = await readStoredMedia();
    const restored = [];
    if (stored && Array.isArray(stored.assets)) {
      for (const meta of assetMeta) {
        const bytes = stored.assets.find((a) => a && a.name === meta.name);
        if (bytes?.base64) restored.push(bindImagePreview({ name: meta.name, mimeType: meta.mimeType || bytes.mimeType || "image/webp", size: meta.size || bytes.size || 0, base64: bytes.base64 }));
      }
    }
    let restoredCover = null;
    if (coverMeta && stored?.cover?.base64 && stored.cover.name === coverMeta.name) {
      restoredCover = bindImagePreview({ name: coverMeta.name, mimeType: coverMeta.mimeType || stored.cover.mimeType || "image/webp", size: coverMeta.size || stored.cover.size || 0, base64: stored.cover.base64 });
      if (coverMeta.fromAsset) restoredCover.fromAsset = true;
    }
    return { assets: restored, cover: restoredCover };
  }
  function loadDraft(categories) {
    try {
      const saved = JSON.parse(localStorage.getItem(STUDIO_KEY) || "null");
      if (!saved || saved.version !== 1 || !saved.data || saved.published) return null;
      const data = saved.data;
      if (typeof data.body !== "string" || typeof data.title !== "string") return null;
      if (!categories.includes(data.category)) data.category = categories[0];
      data.assets = (Array.isArray(data.assets) ? data.assets : []).filter((a) => a && typeof a.name === "string").map((a) => ({ name: a.name, mimeType: a.mimeType || "image/webp", size: Number(a.size) || 0 }));
      data.cover = data.cover && typeof data.cover.name === "string" ? { name: data.cover.name, mimeType: data.cover.mimeType || "image/webp", size: Number(data.cover.size) || 0, fromAsset: Boolean(data.cover.fromAsset) } : null;
      return { ...fresh(), ...data };
    } catch { return null; }
  }

  // ---- Text / Markdown helpers --------------------------------------------
  function parseTags(value) {
    const out = [], seen = new Set();
    for (const raw of String(value || "").split(/[,，、\s]+/)) {
      const tag = raw.trim().replace(/^#+/, "").trim();
      if (!tag) continue;
      const key = tag.toLocaleLowerCase();
      if (!seen.has(key)) { seen.add(key); out.push(tag); }
    }
    return out;
  }
  function plainExcerpt(markdown) {
    const plain = String(markdown || "").replace(/```[\s\S]*?```/g, " ").replace(/!\[[^\]]*\]\([^)]*\)/g, " ").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/<[^>]+>/g, " ").replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "").replace(/[*_~`|]/g, "").replace(/\s+/g, " ").trim();
    return len(plain) > 96 ? `${Array.from(plain).slice(0, 95).join("")}…` : plain;
  }
  function renderInline(text, assets = model.assets || []) {
    const codes = [];
    let html = esc(text).replace(/`([^`]+)`/g, (_, code) => { codes.push(code); return `\u0000CODE${codes.length - 1}\u0000`; });
    const localImage = (label, href) => {
      const name = href.replace(/^\.\//, "");
      const asset = assets.find((a) => a.name === name);
      if (!asset) return /^https:\/\//i.test(href) ? `<img src="${esc(href)}" alt="${esc(label)}" loading="lazy" decoding="async">` : esc(`![${label}](${href})`);
      return `<img src="${esc(asset.previewUrl || `data:${asset.mimeType};base64,${asset.base64}`)}" alt="${esc(label)}" loading="lazy" decoding="async">`;
    };
    html = html.replace(/!\[([^\]]*)\]\(\s*([^\s)]+)(?:\s+"([^"]*)")?\s*\)/g, (_, label, href) => localImage(label, href));
    html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (whole, label, href) => {
      try { const url = new URL(href); if (!["https:", "http:"].includes(url.protocol)) return whole; return `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`; } catch { return whole; }
    });
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/~~([^~]+)~~/g, "<del>$1</del>").replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>");
    return html.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  }
  function previewMarkdown(markdown, assets = model.assets || []) {
    const source = lines(markdown);
    if (!source) return `<p class="preview-empty">${esc(t("preview.empty"))}</p>`;
    const out = [], blocks = source.split("\n");
    let i = 0;
    while (i < blocks.length) {
      const line = blocks[i];
      if (/^```/.test(line)) { const code = []; i++; while (i < blocks.length && !/^```/.test(blocks[i])) code.push(blocks[i++]); i++; out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`); continue; }
      if (/^\s*$/.test(line)) { i++; continue; }
      if (/^\s{0,3}(---+|\*\*\*+|___+)\s*$/.test(line)) { out.push("<hr>"); i++; continue; }
      const heading = line.match(/^(#{1,4})\s+(.+)$/);
      if (heading) { const level = Math.min(heading[1].length + 1, 4); out.push(`<h${level}>${renderInline(heading[2], assets)}</h${level}>`); i++; continue; }
      if (/^\s{0,3}>\s?/.test(line)) { const q = []; while (i < blocks.length && /^\s{0,3}>\s?/.test(blocks[i])) q.push(blocks[i++].replace(/^\s{0,3}>\s?/, "")); out.push(`<blockquote>${q.map((x) => renderInline(x, assets)).join("<br>")}</blockquote>`); continue; }
      if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) { const ordered = /^\s*\d+[.)]\s+/.test(line), items = []; while (i < blocks.length && /^\s*([-*+]|\d+[.)])\s+/.test(blocks[i])) items.push(blocks[i++].replace(/^\s*([-*+]|\d+[.)])\s+/, "")); out.push(`<${ordered ? "ol" : "ul"}>${items.map((x) => `<li>${renderInline(x, assets)}</li>`).join("")}</${ordered ? "ol" : "ul"}>`); continue; }
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < blocks.length && /^\s*\|?\s*:?-{2,}/.test(blocks[i + 1])) {
        const cells = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((x) => x.trim());
        const head = cells(line); i += 2; const rows = [];
        while (i < blocks.length && /^\s*\|.*\|\s*$/.test(blocks[i])) rows.push(cells(blocks[i++]));
        out.push(`<div style="overflow-x:auto"><table><thead><tr>${head.map((x) => `<th>${renderInline(x, assets)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((x) => `<td>${renderInline(x, assets)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`); continue;
      }
      const para = [line]; i++;
      while (i < blocks.length && !/^\s*$/.test(blocks[i]) && !/^(#{1,4}\s|```|\s*([-*+]|\d+[.)])\s+|>\s?|---+$)/.test(blocks[i])) para.push(blocks[i++]);
      out.push(`<p>${para.map((x) => renderInline(x, assets)).join("<br>")}</p>`);
    }
    return out.join("");
  }
  function checkReferences(body, assets) {
    const names = new Set((assets || []).map((a) => a.name));
    const codeFree = body.replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]{0,3}\1[ \t]*$/gm, "").replace(/`+[^`\n]*`+/g, "");
    const pattern = /!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^\s)\n]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g;
    const missing = [], refs = new Set();
    for (const m of codeFree.matchAll(pattern)) {
      const dest = m[2].replace(/^<|>$/g, "");
      if (/^https?:\/\//i.test(dest)) continue;
      const n = dest.replace(/^\.\//, "");
      if (!names.has(n)) missing.push(dest); else refs.add(n);
    }
    return { missing, references: [...refs] };
  }
  function validate(payload, withImages) {
    const fields = []; let message = "", field = "";
    if (len(payload.title) < 2 || len(payload.title) > 90) { field = "title"; message = t("validate.title"); fields.push("title"); }
    else if (payload.description && (len(payload.description) < 2 || len(payload.description) > 200)) { field = "description"; message = t("validate.description"); fields.push("description"); }
    else if (!(studio?.categories || []).includes(payload.category)) { field = "category"; message = t("validate.category"); fields.push("category"); }
    else if (payload.slug && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(payload.slug)) { field = "slug"; message = t("validate.slug"); fields.push("slug"); }
    else if (payload.tags.length > 5) { field = "tags"; message = t("validate.tagsMax"); fields.push("tags"); }
    else if (payload.tags.some((tag) => len(tag) > 20 || !/^[\p{L}\p{N}][\p{L}\p{N}_ -]*$/u.test(tag))) { field = "tags"; message = t("validate.tagsFormat"); fields.push("tags"); }
    else if (len(lines(payload.body)) < 20) { field = "body"; message = t("validate.bodyMin"); fields.push("body"); }
    else if (len(lines(payload.body)) > 30000) { field = "body"; message = t("validate.bodyMax"); fields.push("body"); }
    else if (/\{\{[<%]/.test(payload.body)) { field = "body"; message = t("validate.bodyShortcodes"); fields.push("body"); }
    else if (withImages && checkReferences(payload.body, payload.assets).missing.length) { field = "body"; message = t("validate.bodyImageRefs"); fields.push("body"); }
    return { fields, message, field };
  }

  // ---- Image helpers -------------------------------------------------------
  function sanitizeImageName(name, ext) {
    const baseName = String(name || "image").replace(/\.[^.]+$/, "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "image";
    return `${baseName}${ext}`;
  }
  function uniqueImageName(name, taken) {
    const lower = new Set(taken.map((item) => (typeof item === "string" ? item : item.name)).map((item) => item.toLowerCase()));
    if (!lower.has(name.toLowerCase())) return name;
    const match = name.match(/^(.*?)(\.[a-z0-9]+)$/i);
    const stem = match ? match[1] : name, ext = match ? match[2] : "";
    let i = 2;
    while (lower.has(`${stem}-${i}${ext}`.toLowerCase())) i++;
    return `${stem}-${i}${ext}`;
  }
  function bindImagePreview(asset) { asset.previewUrl = `data:${asset.mimeType};base64,${asset.base64}`; return asset; }
  function formatBytes(bytes) { return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`; }

  // ---- Splash / login gate -------------------------------------------------
  function splash(title, { detail = "", action = "", retry = false, spinner = false } = {}) {
    root.innerHTML = `<div class="pocket-studio-splash"><div class="pocket-studio-splash-card">${spinner ? '<span class="pocket-spinner" aria-hidden="true"></span>' : `<span class="pocket-glyph" aria-hidden="true">${icon("lock")}</span>`}<div><h1>${esc(title)}</h1>${detail ? `<p>${detail}</p>` : ""}${action}</div></div>${retry ? `<button type="button" class="primary-btn" data-retry-connection style="margin-top:16px">${esc(t("common.retry"))} ${icon("refresh")}</button>` : ""}</div>`;
    const again = $("[data-retry-connection]", root);
    if (again) again.addEventListener("click", boot);
  }

  function showLogin(message = "", forbidden = false) {
    const title = forbidden ? t("login.forbiddenTitle") : t("login.expiredTitle");
    const detail = forbidden
      ? t("login.forbiddenDetail")
      : t("login.expiredDetail");
    root.innerHTML = `<div class="pocket-studio-splash">
      <div class="pocket-studio-splash-card"><span class="pocket-glyph" aria-hidden="true">${icon("lock")}</span><div style="flex:1;min-width:0">
        <h1>${esc(title)}</h1>
        <p>${esc(detail)}</p>
        ${message ? `<p class="pocket-login-error" role="alert">${esc(message)}</p>` : ""}
        <div class="pocket-login">
          <a class="primary-btn" href="${esc(urls.admin)}">${esc(t("login.cta"))} ${icon("arrowRight")}</a>
          <p class="pocket-login-hint">${esc(t("login.hint"))}</p>
        </div>
      </div></div>
    </div>`;
  }

  async function afterAuth() {
    const draft = loadDraft(studio.categories);
    if (draft) {
      model = draft;
      const restored = await restoreStoredMedia(draft);
      model.assets = restored.assets;
      model.cover = restored.cover;
      draw({ restored: true });
    } else {
      model = fresh();
      draw({ restored: false });
    }
  }

  async function boot() {
    if (demo) {
      window.__pocketStudioBooted = true;
      const categories = String(page.dataset.categories || "").split(",").map((item) => item.trim()).filter(Boolean);
      studio = {
        ready: false, githubReady: false, mode: "demo", deployMode: "none", deployReady: false,
        repo: "", branch: page.dataset.branch || "main", deployWorkflow: page.dataset.workflow || "deploy.yml",
        categories: categories.length ? categories : [t("admin.defaultCategory")], language: page.dataset.language || "zh-cn",
        authorName: page.dataset.author || siteTitle, siteTitle, missing: ["repo"],
      };
      user = { name: studio.authorName, email: "", login: "", provider: "github" };
      await afterAuth();
      return;
    }
    splash(t("admin.splashTitle"), { spinner: true, detail: esc(t("admin.splashDetail")) });
    window.__pocketStudioBooted = true;
    const session = await call(urls.session, { timeout: 15000 });
    if (session.ok && session.data?.ok) {
      user = session.data.user; studio = session.data.studio;
      if (!Array.isArray(studio.categories) || !studio.categories.length) studio.categories = [t("admin.defaultCategory")];
      if (location.search) { try { history.replaceState(null, "", location.pathname + location.hash); } catch { /* ignore */ } }
      await afterAuth();
      return;
    }
    if (session.status === 401 || session.data?.error?.code === "AUTH_REQUIRED") {
      const notice = session.data?.error?.message && session.status !== 401 ? session.data.error.message : "";
      if (location.search) { try { history.replaceState(null, "", location.pathname + location.hash); } catch { /* ignore */ } }
      showLogin(notice);
      return;
    }
    if (session.status === 403) {
      if (location.search) { try { history.replaceState(null, "", location.pathname + location.hash); } catch { /* ignore */ } }
      showLogin(requestErrorText(session), true);
      return;
    }
    splash(t("boot.connectionTitle"), { detail: esc(requestErrorText(session)), retry: true, action: `<p>${esc(t("boot.connectionDetail"))}</p>` });
  }

  // ---- Main editor ---------------------------------------------------------
  function draw({ restored = false } = {}) {
    const categories = studio.categories;
    root.innerHTML = `
      <section aria-label="${esc(t("editor.sectionAria"))}">
        ${demo ? `<div class="pocket-studio-demo-note" role="note"><strong>${esc(t("demo.noteTitle"))}</strong><span>${esc(t("demo.noteAdmin"))}</span></div>` : ""}
        <div class="editor-card">
          <div class="editor-top">
            <div class="editor-tabs" role="tablist" aria-label="${esc(t("editor.tabsAria"))}">
              <button type="button" class="editor-tab is-active" id="write-tab" role="tab" aria-selected="true" aria-controls="post-body" data-mode="write">${esc(t("editor.writeTab"))}</button>
              <button type="button" class="editor-tab" id="preview-tab" role="tab" aria-selected="false" aria-controls="body-preview" data-mode="preview">${esc(t("editor.previewTab"))}</button>
            </div>
          </div>
          <form class="studio-form" id="studio-editor" novalidate autocomplete="off">
            <div class="editor-fields">
              <div class="editor-field field-title"><label for="post-title" class="sr-only">${esc(t("editor.titleLabel"))}</label><input id="post-title" name="title" type="text" maxlength="90" required></div>
              <div class="field-row">
                <div class="editor-field"><label for="post-category">${esc(t("editor.category"))}</label><select id="post-category" name="category">${categories.map((category) => `<option ${category === model.category ? "selected" : ""}>${esc(category)}</option>`).join("")}</select></div>
                <div class="editor-field"><label for="post-slug">${esc(t("editor.slug"))}</label><div class="slug-input-wrap"><span>/article/</span><input id="post-slug" name="slug" type="text" maxlength="64" spellcheck="false"></div></div>
              </div>
              <div class="editor-field"><label for="post-description">${esc(t("editor.description"))}</label><textarea id="post-description" name="description" rows="2" maxlength="200"></textarea></div>
              <div class="editor-field"><label for="post-tags">${esc(t("editor.tags"))}</label><input id="post-tags" name="tags" type="text"></div>
              <div class="editor-field cover-field">
                <label>${esc(t("editor.cover"))}</label>
                <div class="cover-picker" data-cover-picker>
                  <div class="cover-preview" data-cover-preview hidden><img alt="${esc(t("editor.coverPreviewAlt"))}"></div>
                  <div class="cover-placeholder" data-cover-placeholder>${icon("image")}</div>
                  <div class="cover-side">
                    <div class="cover-actions-row">
                      <button type="button" class="mini-btn" data-cover-choose>${icon("image")}${esc(t("editor.chooseCover"))}</button>
                      <button type="button" class="mini-btn is-danger" data-cover-remove hidden>${esc(t("editor.removeCover"))}</button>
                    </div>
                    <span class="cover-meta is-empty" data-cover-meta></span>
                  </div>
                  <input id="post-cover" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
                </div>
              </div>
              <div class="editor-field" data-write-field>
                <div class="body-toolbar" role="toolbar" aria-label="${esc(t("editor.toolbarAria"))}">
                  <button class="md-tool" type="button" data-md="heading" title="${esc(t("editor.headingTitle"))}" aria-label="${esc(t("editor.headingAria"))}">H<sub>2</sub></button>
                  <button class="md-tool" type="button" data-md="bold" title="${esc(t("editor.bold"))}" aria-label="${esc(t("editor.bold"))}"><strong>B</strong></button>
                  <button class="md-tool" type="button" data-md="italic" title="${esc(t("editor.italic"))}" aria-label="${esc(t("editor.italic"))}"><em>I</em></button>
                  <span class="md-divider" aria-hidden="true"></span>
                  <button class="md-tool" type="button" data-md="quote" title="${esc(t("editor.quote"))}" aria-label="${esc(t("editor.quoteAria"))}">“</button>
                  <button class="md-tool" type="button" data-md="list" title="${esc(t("editor.list"))}" aria-label="${esc(t("editor.listAria"))}">≡</button>
                  <button class="md-tool" type="button" data-md="link" title="${esc(t("editor.link"))}" aria-label="${esc(t("editor.linkAria"))}">↗</button>
                  <button class="md-tool" type="button" data-md="divider" title="${esc(t("editor.divider"))}" aria-label="${esc(t("editor.dividerAria"))}">—</button>
                  <button class="md-tool md-upload-tool" type="button" data-image-trigger title="${esc(t("editor.addImage"))}" aria-label="${esc(t("editor.addImage"))}">${icon("image")}${esc(t("editor.addImage"))}</button>
                </div>
                <div class="body-editor-wrap"><textarea id="post-body" name="body" rows="16" spellcheck="false"></textarea><div class="body-meta"><span class="body-count" data-body-count></span></div></div>
                <div class="upload-controls" data-upload-controls>
                  <label class="upload-button" for="post-images">${icon("image")}<span>${esc(t("editor.addBodyImage"))}</span></label>
                  <input id="post-images" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple>
                </div>
                <div class="image-status" data-image-status hidden role="status" aria-live="polite"></div>
                <div class="image-tray" data-image-tray></div>
              </div>
              <div class="body-preview" id="body-preview" role="tabpanel" aria-labelledby="preview-tab" tabindex="0" hidden></div>
            </div>
          </form>
          <div class="publish-bar" aria-label="${esc(t("editor.publishBarAria"))}">
            <div class="publish-main">
              <button type="button" class="publish-primary" data-publish>${icon("arrowUpRight")}<span>${esc(t("editor.publish"))}</span></button>
              <button type="button" class="new-draft-btn" data-new>${icon("pen")}${esc(t("editor.saveDraft"))}</button>
            </div>
            <div class="publish-result" data-result hidden role="status" aria-live="polite"></div>
          </div>
        </div>
      </section>`;
    setupEditor({ restored });
  }

  function setupEditor({ restored = false } = {}) {
    const remote = studio?.mode === "github";
    const form = $("#studio-editor"), title = $("#post-title"), slug = $("#post-slug"), description = $("#post-description"), category = $("#post-category"), tags = $("#post-tags"), body = $("#post-body"), preview = $("#body-preview"), fileInput = $("#post-images"), tray = $("[data-image-tray]", root), uploadControls = $("[data-upload-controls]", root), imageStatus = $("[data-image-status]", root);
    const coverInput = $("#post-cover"), coverPicker = $("[data-cover-picker]", root), coverPreview = $("[data-cover-preview]", root), coverPlaceholder = $("[data-cover-placeholder]", root), coverRemove = $("[data-cover-remove]", root), coverChoose = $("[data-cover-choose]", root), coverMeta = $("[data-cover-meta]", root);
    const resultBox = $("[data-result]", root), publishBtn = $("[data-publish]", root), newBtn = $("[data-new]", root), writeField = $("[data-write-field]", root), label = $("span", publishBtn), bodyCount = $("[data-body-count]", root);
    title.value = model.title; slug.value = model.slug; description.value = model.description; tags.value = model.tags; body.value = model.body;
    if (studio.categories.includes(model.category)) category.value = model.category;
    let imageWorking = false, publishTimer = null, draftTimer = null;

    const setImageStatus = (text, kind = "") => { if (imageStatus) { imageStatus.textContent = text || ""; imageStatus.hidden = !text; imageStatus.className = `image-status${kind ? ` is-${kind}` : ""}`; } };
    const coverSrc = () => model.cover ? (model.cover.previewUrl || `data:${model.cover.mimeType};base64,${model.cover.base64}`) : "";
    const renderCover = () => {
      const hasCover = Boolean(model.cover);
      coverPreview.hidden = !hasCover;
      coverPlaceholder.hidden = hasCover;
      coverRemove.hidden = !hasCover;
      if (hasCover) {
        const img = $("img", coverPreview);
        img.src = coverSrc();
        img.alt = t("cover.alt", { name: model.cover.name });
        coverMeta.textContent = t("cover.current", { name: model.cover.name, size: formatBytes(model.cover.size || 0) }) + (model.cover.fromAsset ? t("cover.fromAsset") : "");
      } else {
        coverMeta.textContent = "";
      }
      coverMeta.classList.toggle("is-empty", !hasCover);
    };
    const refreshPreview = () => {
      const coverHtml = model.cover ? `<p style="margin:0 0 16px"><img src="${esc(coverSrc())}" alt="${esc(t("cover.previewAlt"))}" style="width:100%;max-height:230px;object-fit:cover;border-radius:10px;border:1px solid var(--border);display:block"></p>` : "";
      preview.innerHTML = `<h1>${esc(model.title || t("preview.noTitle"))}</h1>${coverHtml}${previewMarkdown(model.body)}`;
    };
    const updateCount = () => { if (bodyCount) bodyCount.textContent = t("body.count", { count: len(lines(body.value)) }); };
    const read = () => {
      model.title = title.value; model.slug = slug.value; model.description = description.value;
      model.category = category.value; model.tags = tags.value; model.body = body.value;
      refreshPreview(); updateCount();
    };
    const showError = (message) => {
      let box = $(".editor-error", root);
      if (!message) { box?.remove(); return; }
      if (!box) { box = document.createElement("p"); box.className = "editor-error"; box.id = "studio-error"; box.setAttribute("role", "alert"); form.after(box); }
      box.textContent = message;
    };
    const clearErrors = () => { $$("[aria-invalid]", form).forEach((el) => el.removeAttribute("aria-invalid")); showError(""); };
    const snapshotDraft = () => ({
      title: model.title, slug: model.slug, description: model.description, category: model.category, tags: model.tags, body: model.body,
      assets: (model.assets || []).map((a) => ({ name: a.name, mimeType: a.mimeType, size: a.size })),
      cover: model.cover ? { name: model.cover.name, mimeType: model.cover.mimeType, size: model.cover.size, fromAsset: Boolean(model.cover.fromAsset) } : null,
    });
    const saveDraft = () => {
      clearTimeout(saveTimer); saveTimer = null; read();
      if (imageWorking) return false;
      const now = new Date().toISOString();
      const empty = !lines(model.title) && !lines(model.body) && !(model.assets || []).length && !model.cover;
      let ok = true;
      try {
        if (empty) localStorage.removeItem(STUDIO_KEY);
        else localStorage.setItem(STUDIO_KEY, JSON.stringify({ version: 1, savedAt: now, published: false, data: snapshotDraft() }));
      } catch { ok = false; }
      if (ok) { queueStoreMedia(empty ? [] : model.assets, empty ? null : model.cover); dirty = false; }
      return ok;
    };
    const scheduleSave = () => { dirty = true; clearTimeout(saveTimer); saveTimer = setTimeout(saveDraft, 650); };
    const setMode = (mode) => {
      $$(".editor-tab", root).forEach((tab) => { const active = tab.dataset.mode === mode; tab.classList.toggle("is-active", active); tab.setAttribute("aria-selected", String(active)); tab.tabIndex = active ? 0 : -1; });
      writeField.hidden = mode === "preview"; preview.hidden = mode !== "preview"; read();
    };
    const setBusy = (value) => {
      busy = value;
      $$("input, select, textarea, button", form).forEach((el) => { el.disabled = value; });
      $$(".editor-tab, .md-tool, [data-cover-choose], [data-cover-remove], [data-image-trigger]", root).forEach((el) => { el.disabled = value; });
      newBtn.disabled = value; publishBtn.disabled = value || successLock;
      uploadControls?.classList.toggle("is-disabled", value || imageWorking); fileInput.disabled = value || imageWorking;
    };
    const disarmPublish = () => {
      clearTimeout(publishTimer); publishTimer = null;
      if (publishBtn.dataset.armed !== "1") return;
      delete publishBtn.dataset.armed;
      publishBtn.classList.remove("is-armed");
      if (!busy && !successLock) label.textContent = t("editor.publish");
    };
    const clearResult = () => { resultBox.hidden = true; resultBox.innerHTML = ""; resultBox.className = "publish-result"; };
    const safeHref = (value) => { try { const url = new URL(value, location.origin); return ["http:", "https:"].includes(url.protocol) ? url.href : urls.home; } catch { return urls.home; } };
    const link = (href, text, name = "external") => `<a href="${esc(href)}"${/^https?:/.test(href) ? ' target="_blank" rel="noopener noreferrer"' : ""}>${esc(text)} ${icon(name)}</a>`;

    const insertAtCursor = (inserted) => {
      const start = body.selectionStart, end = body.selectionEnd;
      body.value = body.value.slice(0, start) + inserted + body.value.slice(end);
      body.focus(); body.setSelectionRange(start + inserted.length, start + inserted.length);
      body.dispatchEvent(new Event("input", { bubbles: true }));
    };

    // ---- body image tray ----
    const renderTray = () => {
      tray.innerHTML = "";
      if (!(model.assets || []).length) return;
      const header = document.createElement("div");
      header.className = "image-tray-head";
      header.innerHTML = `<span>${esc(t("tray.heading", { count: model.assets.length, max: MAX_IMAGES }))}</span>`;
      tray.append(header);
      const list = document.createElement("ul"); list.className = "image-tray-list";
      model.assets.forEach((asset) => {
        const item = document.createElement("li"); item.className = "image-tray-item"; item.dataset.assetName = asset.name;
        const img = document.createElement("img"); img.src = asset.previewUrl || `data:${asset.mimeType};base64,${asset.base64}`; img.alt = asset.name; img.loading = "lazy"; img.width = 74; img.height = 58;
        const actions = document.createElement("div"); actions.className = "image-tray-actions";
        const insert = document.createElement("button"); insert.className = "image-insert"; insert.type = "button"; insert.textContent = t("tray.insert"); insert.dataset.insertImage = ""; insert.title = `![${asset.name}…](${asset.name})`;
        const coverBtn = document.createElement("button"); coverBtn.className = "image-cover"; coverBtn.type = "button"; coverBtn.dataset.setCover = ""; coverBtn.textContent = model.cover && model.cover.name === asset.name ? t("tray.currentCover") : t("tray.setCover");
        const remove = document.createElement("button"); remove.className = "image-remove"; remove.type = "button"; remove.textContent = t("tray.remove"); remove.dataset.removeImage = "";
        actions.append(insert, coverBtn, remove);
        const meta = document.createElement("span"); meta.className = "image-meta"; meta.textContent = `${asset.name} · ${formatBytes(asset.size)}`; meta.title = meta.textContent;
        item.append(img, actions, meta); list.append(item);
      });
      tray.append(list);
    };
    const syncImageControls = () => { setBusy(busy); };

    async function addImageFiles(fileList) {
      if (busy || imageWorking) return;
      const files = Array.from(fileList || []); if (!files.length) return;
      if (files.length + (model.assets?.length || 0) > MAX_IMAGES) { setImageStatus(t("image.maxPerPost", { max: MAX_IMAGES, available: Math.max(0, MAX_IMAGES - (model.assets?.length || 0)) }), "error"); fileInput.value = ""; return; }
      imageWorking = true; setImageStatus(t("image.reading"), "busy"); syncImageControls();
      let totalBytes = (model.assets || []).reduce((n, a) => n + (a.size || 0), 0);
      let accepted = 0, lastError = "";
      try {
        for (const file of files) {
          if (file.type && !/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) { lastError = t("image.unsupported", { name: file.name }); continue; }
          if (file.size <= 0) { lastError = t("image.empty", { name: file.name }); continue; }
          if (file.size > MAX_SOURCE_IMAGE_BYTES) { lastError = t("image.sourceTooLarge", { name: file.name }); continue; }
          let optimized;
          try { optimized = await optimizeImageFile(file); } catch (error) { lastError = t("image.readFailed", { name: file.name, reason: error?.message || t("image.readFallback") }); continue; }
          if (optimized.bytes.length > MAX_IMAGE_BYTES) { lastError = t("image.tooLargeAfter", { name: file.name }); continue; }
          if (totalBytes + optimized.bytes.length > MAX_TOTAL_IMAGE_BYTES) { lastError = t("image.totalTooLarge"); break; }
          const rawStem = String(file.name || "image").replace(/\.[^.]+$/, "");
          const rawFileName = `${rawStem}.${optimized.ext}`;
          const unique = uniqueImageName(sanitizeImageName(rawFileName, `.${optimized.ext}`), model.assets || []);
          const asset = bindImagePreview({ name: unique, mimeType: optimized.mimeType, base64: optimized.base64, size: optimized.bytes.length });
          model.assets = [...(model.assets || []), asset]; totalBytes += optimized.bytes.length; accepted++;
          insertAtCursor(`\n\n![${(rawStem || "image").replace(/[\[\]\n]/g, "").slice(0, 90) || "image"}](${unique})\n\n`);
        }
      } catch { lastError = t("image.processError"); }
      fileInput.value = ""; imageWorking = false; read(); renderTray(); syncImageControls();
      if (accepted) {
        scheduleSave();
        const base = accepted === 1 ? t("image.acceptedOne") : t("image.acceptedMany", { count: accepted });
        if (lastError) setImageStatus(`${base}；${lastError}`, "error");
        else setImageStatus(`${base}。`, "ok");
      } else if (lastError) setImageStatus(lastError, "error");
    }

    // ---- cover image ----
    async function addCoverFile(file) {
      if (busy || imageWorking || !file) return;
      if (file.type && !/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) { setImageStatus(t("cover.imageUnsupported"), "error"); return; }
      if (file.size <= 0) { setImageStatus(t("cover.imageEmpty"), "error"); return; }
      if (file.size > MAX_SOURCE_IMAGE_BYTES) { setImageStatus(t("cover.sourceTooLarge"), "error"); return; }
      imageWorking = true; setImageStatus(t("cover.optimizing"), "busy"); syncImageControls();
      let optimized;
      try { optimized = await optimizeImageFile(file); } catch (error) {
        imageWorking = false; syncImageControls();
        setImageStatus(t("cover.readFailed", { reason: error?.message || t("common.unknownError") }), "error"); return;
      }
      imageWorking = false; syncImageControls();
      if (optimized.bytes.length > MAX_IMAGE_BYTES) { setImageStatus(t("cover.tooLargeAfter"), "error"); return; }
      const rawStem = String(file.name || "cover").replace(/\.[^.]+$/, "");
      const rawName = `${rawStem}.${optimized.ext}`;
      const name = uniqueImageName(sanitizeImageName(rawName, `.${optimized.ext}`), [...(model.assets || []), ...(model.cover ? [{ name: model.cover.name }] : [])]);
      model.cover = bindImagePreview({ name, mimeType: optimized.mimeType, base64: optimized.base64, size: optimized.bytes.length, fromAsset: false });
      renderCover(); scheduleSave(); read();
      setImageStatus(t("cover.added", { name, size: formatBytes(optimized.bytes.length) }), "ok");
    }
    coverChoose.addEventListener("click", () => { if (!busy && !imageWorking) coverInput.click(); });
    coverPreview.addEventListener("click", () => { if (!busy && !imageWorking) coverInput.click(); });
    coverInput.addEventListener("change", async () => { const file = coverInput.files && coverInput.files[0]; coverInput.value = ""; if (file) await addCoverFile(file); });
    coverRemove.addEventListener("click", () => {
      if (busy || imageWorking) return;
      model.cover = null; renderCover(); scheduleSave(); refreshPreview();
      setImageStatus(t("cover.removed"), "ok");
    });

    tray.addEventListener("click", (event) => {
      if (busy || imageWorking) return;
      const item = event.target.closest(".image-tray-item"); if (!item) return;
      const name = item.dataset.assetName; const asset = (model.assets || []).find((a) => a.name === name); if (!asset) return;
      if (event.target.closest("[data-insert-image]")) {
        if (writeField.hidden) setMode("write");
        insertAtCursor(`\n\n![${name.replace(/\.[^.]+$/, "").replace(/[\[\]\n]/g, "")}](${name})\n\n`);
        setImageStatus(t("tray.inserted", { name }), "ok");
      }
      if (event.target.closest("[data-set-cover]")) {
        model.cover = bindImagePreview({ name: asset.name, mimeType: asset.mimeType, size: asset.size, base64: asset.base64, fromAsset: true });
        renderCover(); renderTray(); scheduleSave(); refreshPreview();
        setImageStatus(t("tray.coverSet", { name: asset.name }), "ok");
      }
      if (event.target.closest("[data-remove-image]")) {
        model.assets = model.assets.filter((a) => a.name !== name);
        if (model.cover && model.cover.fromAsset && model.cover.name === name) model.cover = null;
        read(); renderTray(); renderCover(); scheduleSave();
        const stillReferenced = checkReferences(body.value, model.assets).missing.includes(name) || body.value.includes(`](${name})`) || body.value.includes(`](./${name})`);
        setImageStatus(stillReferenced ? t("tray.removedReferenced", { name }) : t("tray.removed", { name }), stillReferenced ? "error" : "ok");
        syncImageControls();
      }
    });
    fileInput.addEventListener("change", () => addImageFiles(fileInput.files));
    $("[data-image-trigger]", root)?.addEventListener("click", () => { if (!busy && !imageWorking) fileInput.click(); });
    form.addEventListener("input", () => { if (busy) return; disarmPublish(); clearErrors(); read(); scheduleSave(); });
    form.addEventListener("submit", (event) => event.preventDefault());
    $$(".editor-tab", root).forEach((tab) => tab.addEventListener("click", () => setMode(tab.dataset.mode)));
    $$(".md-tool[data-md]", root).forEach((button) => button.addEventListener("click", () => {
      if (busy) return;
      const action = button.dataset.md; const start = body.selectionStart, end = body.selectionEnd, chosen = body.value.slice(start, end);
      const wraps = { heading: ["## ", ""], bold: ["**", "**"], italic: ["*", "*"], quote: ["> ", ""] };
      let inserted;
      if (wraps[action]) inserted = `${wraps[action][0]}${chosen || (action === "heading" ? t("toolbar.defaultHeading") : action === "quote" ? t("toolbar.defaultQuote") : t("toolbar.defaultEmphasis"))}${wraps[action][1]}`;
      else if (action === "list") inserted = chosen ? chosen.split("\n").map((line) => `- ${line}`).join("\n") : `- ${t("toolbar.defaultFirstItem")}\n- ${t("toolbar.defaultSecondItem")}`;
      else if (action === "link") inserted = `[${chosen || t("toolbar.defaultLinkText")}](https://)`;
      else if (action === "divider") inserted = "\n---\n";
      else return;
      const replacement = action === "divider" ? `\n${inserted.trim()}\n` : inserted;
      body.setRangeText(replacement, start, end, "end");
      if (action === "link" && !chosen) body.setSelectionRange(start + 1, start + 3);
      else body.setSelectionRange(start + replacement.length, start + replacement.length);
      body.focus(); body.dispatchEvent(new Event("input", { bubbles: true }));
    }));
    title.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); body.focus(); } });
    body.addEventListener("keydown", (event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); if (!imageWorking && saveDraft()) read(); } });
    body.addEventListener("dragover", (event) => { if (Array.from(event.dataTransfer?.types || []).includes("Files")) event.preventDefault(); });
    body.addEventListener("drop", (event) => { const files = Array.from(event.dataTransfer?.files || []); if (!files.length) return; event.preventDefault(); addImageFiles(files); });

    newBtn.addEventListener("click", () => {
      if (busy || imageWorking) return;
      disarmPublish();
      const ok = saveDraft();
      clearTimeout(draftTimer);
      newBtn.classList.toggle("is-saved", ok);
      newBtn.innerHTML = ok ? `${icon("check")}${esc(t("editor.saved"))}` : `${icon("pen")}${esc(t("editor.saveFailed"))}`;
      draftTimer = setTimeout(() => {
        if (!newBtn.isConnected) return;
        newBtn.classList.remove("is-saved");
        newBtn.innerHTML = `${icon("pen")}${esc(t("editor.saveDraft"))}`;
      }, 2000);
    });

    const clearErrorsForValidation = (invalid) => {
      $$("[aria-invalid]", form).forEach((el) => el.removeAttribute("aria-invalid"));
      for (const name of invalid.fields) { const input = $(`#post-${name}`, root); if (input) input.setAttribute("aria-invalid", "true"); }
      showError(invalid.message); setMode("write");
      const first = $(`#post-${invalid.field}`, root); if (first && first.focus) first.focus();
    };

    function createVerifyPanel() {
      const wrap = document.createElement("div");
      wrap.className = "pocket-verify"; wrap.dataset.verify = "";
      const waiting = remote ? t("verify.waitingRemote") : t("verify.waitingHugo");
      wrap.innerHTML = `<div class="pocket-verify-head"><strong>${esc(t("verify.title"))}</strong><span class="pocket-verify-state is-pending" data-verify-state><span class="pocket-spinner"></span>${esc(t("verify.verifying"))}</span></div><ul class="pocket-verify-list" data-verify-list></ul><div class="pocket-verify-foot"><span data-verify-time>${esc(waiting)}</span><button type="button" data-verify-again>${icon("refresh")}${esc(t("verify.again"))}</button></div>`;
      return wrap;
    }
    const fmtTime = (date = new Date()) => date.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const VERIFY_MAX_TRIES = 45;

    async function runVerify(panel, verifyId) {
      if (panel._running) return;
      panel._running = true;
      const state = $("[data-verify-state]", panel), list = $("[data-verify-list]", panel), time = $("[data-verify-time]", panel), again = $("[data-verify-again]", panel);
      state.className = "pocket-verify-state is-pending"; state.innerHTML = `<span class="pocket-spinner"></span>${esc(t("verify.verifying"))}`;
      again.disabled = true; time.textContent = remote ? t("verify.waitingRemote") : t("verify.waitingPage");
      let result;
      try { result = await call(urls.verify, { method: "POST", body: { id: verifyId }, timeout: 45000 }); }
      finally { panel._running = false; again.disabled = false; }
      if (!result.ok || result.data?.ok === false) {
        panel._tries = 0;
        state.className = "pocket-verify-state is-failed"; state.textContent = t("verify.incomplete");
        const msg = needsLogin(result) ? (remote ? t("verify.sessionExpiredAccess") : t("verify.sessionExpiredLocal")) : requestErrorText(result);
        list.innerHTML = `<li class="pocket-verify-item is-fail"><span class="pocket-verify-mark">!</span><span><span class="pocket-verify-label">${esc(msg)}</span></span></li>`;
        time.textContent = t("verify.checkedAt", { time: fmtTime() }); return;
      }
      const data = result.data; const checks = Array.isArray(data.checks) ? data.checks : [];
      list.innerHTML = checks.map((check) => {
        const cls = check.pending ? "is-pending" : check.ok ? "is-ok" : "is-fail";
        const mark = check.pending ? "…" : check.ok ? "✓" : "!";
        return `<li class="pocket-verify-item ${cls}"><span class="pocket-verify-mark">${mark}</span><span><span class="pocket-verify-label">${esc(check.label)}</span><span class="pocket-verify-detail">${esc(check.detail || "")}</span></span></li>`;
      }).join("");
      if (data.pending) {
        clearTimeout(panel._timer);
        panel._tries = (panel._tries || 0) + 1;
        if (panel._tries <= VERIFY_MAX_TRIES) {
          state.className = "pocket-verify-state is-pending"; state.innerHTML = `<span class="pocket-spinner"></span>${esc(remote ? t("verify.buildingDeploying") : t("verify.rebuilding"))}`;
          time.textContent = t("verify.progress", { phase: remote ? t("verify.phaseRemote") : t("verify.phaseLocal"), n: panel._tries, time: fmtTime() });
          panel._timer = setTimeout(() => { if (panel.isConnected) runVerify(panel, verifyId); }, 4000);
        } else {
          state.className = "pocket-verify-state is-failed"; state.textContent = t("verify.timedOut");
          time.textContent = t("verify.timedOutDetail", { time: fmtTime() });
        }
        return;
      }
      clearTimeout(panel._timer);
      panel._tries = 0;
      if (data.verified) { state.className = "pocket-verify-state is-passed"; state.textContent = t("verify.allPassed"); }
      else { state.className = "pocket-verify-state is-failed"; state.textContent = t("verify.needsAttention"); }
      time.textContent = t("verify.checkedSummary", { time: fmtTime(), count: checks.length });
    }
    function attachVerify(slot, verifyId) {
      const panel = createVerifyPanel(); slot.append(panel);
      $("[data-verify-again]", panel).addEventListener("click", () => { panel._tries = 0; clearTimeout(panel._timer); runVerify(panel, verifyId); });
      runVerify(panel, verifyId);
    }

    publishBtn.addEventListener("click", async () => {
      if (busy || imageWorking || successLock) return;
      if (demo) {
        disarmPublish(); clearErrors(); clearResult();
        resultBox.className = "publish-result is-demo";
        resultBox.innerHTML = `<strong>${esc(t("demo.publishTitle"))}</strong><p>${esc(t("demo.publishBody"))}</p>`;
        resultBox.hidden = false;
        return;
      }
      read();
      const assets = model.assets || [];
      const { references } = checkReferences(lines(model.body), assets);
      const payload = { title: lines(model.title), category: model.category, tags: parseTags(model.tags), body: lines(model.body), mode: "post", assets: assets.map((a) => ({ name: a.name, contentBase64: a.base64 })), imageReferences: references };
      if (model.description.trim()) payload.description = lines(model.description);
      if (model.slug.trim()) payload.slug = model.slug.trim().toLowerCase();
      if (model.cover) payload.cover = { name: model.cover.name, contentBase64: model.cover.base64 };
      const invalid = validate(payload, true);
      if (invalid.message) { disarmPublish(); clearErrorsForValidation(invalid); return; }
      if (publishBtn.dataset.armed !== "1") {
        clearErrors();
        publishBtn.dataset.armed = "1";
        publishBtn.classList.add("is-armed");
        label.textContent = t("editor.armed");
        clearTimeout(publishTimer);
        publishTimer = setTimeout(disarmPublish, 6000);
        return;
      }
      clearTimeout(publishTimer); publishTimer = null;
      delete publishBtn.dataset.armed;
      publishBtn.classList.remove("is-armed");
      clearErrors(); saveDraft(); clearResult();
      setBusy(true); label.textContent = t("editor.publishing");
      let result;
      try { result = await call(urls.publish, { method: "POST", body: payload, timeout: 90000 }); } finally { setBusy(false); }
      if (result.ok && result.data?.ok && result.data.post) { success(result.data); return; }
      if (needsLogin(result)) {
        label.textContent = t("editor.publish"); publishBtn.style.opacity = "";
        try { if (localStorage.getItem(STUDIO_KEY)) { /* draft kept */ } } catch { /* ignore */ }
        showLogin(t("publish.sessionExpiredFlash"));
        return;
      }
      resultBox.className = "publish-result is-failed";
      resultBox.innerHTML = `<strong>${esc(t("publish.failedTitle"))}</strong><p>${esc(requestErrorText(result))}</p><p>${esc(t("publish.failedKeep"))}</p><div class="publish-result-links">${link(urls.admin, t("publish.reopen"), "arrowRight")}</div>`;
      resultBox.hidden = false; label.textContent = t("editor.publish"); publishBtn.style.opacity = "";
      const errField = result.data?.error?.field;
      if (errField) { const target = $(`#post-${errField}`, root); if (target) target.setAttribute("aria-invalid", "true"); if (errField === "slug") slug.setAttribute("aria-invalid", "true"); }
      if (result.status === 409) slug.setAttribute("aria-invalid", "true");
    });

    function success(data) {
      const post = data.post; successLock = true;
      clearTimeout(publishTimer); publishTimer = null; clearTimeout(draftTimer); draftTimer = null;
      delete publishBtn.dataset.armed; publishBtn.classList.remove("is-armed");
      clearTimeout(saveTimer); saveTimer = null; dirty = false;
      try { localStorage.removeItem(STUDIO_KEY); } catch { /* ignore */ }
      queueStoreMedia([], null);
      model = fresh(); title.value = ""; slug.value = ""; description.value = ""; tags.value = ""; body.value = "";
      setImageStatus(""); renderTray(); renderCover(); setMode("write"); refreshPreview(); setBusy(false);
      label.textContent = t("editor.published"); publishBtn.style.opacity = ".55";
      newBtn.classList.remove("is-saved"); newBtn.innerHTML = `${icon("pen")}${esc(t("editor.saveDraft"))}`;
      const bits = [`${esc(t("success.location"))} <code>${esc(post.path)}</code>`];
      if (post.cover) bits.push(`${esc(t("success.cover"))} <code>${esc(post.cover)}</code>`);
      bits.push(t("success.bodyImages", { count: post.imageCount || 0 }));
      if (post.commitSha) bits.push(`${esc(t("success.commit"))} <code>${esc(String(post.commitSha).slice(0, 7))}</code>`);
      const deployMessage = data.deployment?.message || t("success.deployMessage");
      resultBox.className = "publish-result";
      resultBox.innerHTML = `<strong>${icon("check")} ${esc(t("success.title"))}</strong><p>${esc(deployMessage)}</p><p>${bits.join(" · ")}</p><div class="publish-result-links">${link(safeHref(post.url), t("success.viewPost"), "arrowUpRight")}${link(urls.admin, t("success.refresh"), "arrowRight")}</div><div data-verify-slot style="margin-top:8px"></div>`;
      resultBox.hidden = false;
      const slot = $("[data-verify-slot]", resultBox);
      if (data.verifyId) attachVerify(slot, data.verifyId);
      else slot.innerHTML = `<p>${esc(t("success.noVerifyId"))}</p>`;
    }

    refreshPreview(); renderTray(); renderCover(); setBusy(false);
    if (restored) setImageStatus(t("image.restoredDraft"), "ok");
    imageStatus?.closest(".editor-card")?.addEventListener("dragstart", (e) => { if (e.target.closest(".image-tray")) e.preventDefault(); });
    if (location.hash === "#compose") title.focus({ preventScroll: true });
  }

  window.addEventListener("beforeunload", (event) => { if (busy || dirty) { event.preventDefault(); event.returnValue = ""; } });
  window.addEventListener("pageshow", (event) => { if (event.persisted && !busy) boot(); });
  boot();
})();
