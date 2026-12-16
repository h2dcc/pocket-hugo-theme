/* pocket-studio plugin · article studio (/admin/)
   Static page protected by Cloudflare Access (GitHub IdP, single-author email
   policy). A tiny same-origin Worker verifies the Access JWT and mints a
   short-lived GitHub App installation token on demand. Drafts stay in this
   browser (localStorage metadata + IndexedDB image bytes); publishing does ONE
   atomic commit through the GitHub API which triggers GitHub Actions. */
import { createClient } from "./api.js";
import { optimizeImageFile } from "./lib/optimize-image.js";

(() => {
  "use strict";
  window.__pocketStudioLoaded = true;
  const root = document.getElementById("pocket-studio-root");
  if (!root) return;
  const page = root.closest("[data-pocket-studio]");
  if (!page) return;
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
  const siteTitle = page.dataset.siteTitle || document.title || "写作台";
  const brandMark = page.dataset.brandMark || "S";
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
  const brandHtml = `<div class="pocket-studio-brand"><span class="pocket-mark" aria-hidden="true">${esc(brandMark)}</span><div><strong>${esc(siteTitle)} <i>/</i> 写作台</strong><span>STUDIO · ${esc(siteTitle)} · 写作台</span></div></div>`;

  let studio = null;
  let user = null;
  let model = fresh();
  let dirty = false;
  let busy = false;
  let saveTimer = null;
  let successLock = false;

  function fresh() {
    const categories = studio?.categories?.length ? studio.categories : ["未分类"];
    return { title: "", slug: "", description: "", category: categories[0], tags: "", body: "", assets: [], cover: null };
  }

  const api = createClient({
    repo: page.dataset.repo,
    branch: page.dataset.branch,
    workflow: page.dataset.workflow,
    siteBaseUrl: page.dataset.siteBaseUrl,
    workerBase: page.dataset.workerBase,
    categories: String(page.dataset.categories || "").split(",").map((item) => item.trim()).filter(Boolean),
    authorName: page.dataset.author,
    authorEmail: page.dataset.authorEmail,
    siteTitle: page.dataset.siteTitle,
  });
  // ---- Network -----------------------------------------------------------
  // Publishing/verification run in this page (see api.js); only the session
  // check and the short-lived GitHub App token come from the same-origin Worker.
  function call(url, options = {}) {
    return api.request(url, options);
  }
  const needsLogin = (result) => [302, 401].includes(result?.status) || ["AUTH_REQUIRED", "ACCESS_TOKEN_INVALID"].includes(result?.data?.error?.code);

  function requestErrorText(result) {
    const message = result?.data?.error?.message;
    if (message) return message;
    if (result?.status === 413) return "提交的内容过大，请减少图片或正文后重试。";
    if (result?.status === 429) return "操作有些频繁，请稍后再试。";
    if (result?.status === 0) return "无法连接写作台服务，请检查网络后再试。";
    return "提交没有完成，请稍后再试。";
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
    if (!source) return `<p class="preview-empty">还没有正文。先在左边慢慢写，效果会出现在这里。</p>`;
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
    if (len(payload.title) < 2 || len(payload.title) > 90) { field = "title"; message = "请写一个标题，2–90 个字符。"; fields.push("title"); }
    else if (payload.description && (len(payload.description) < 2 || len(payload.description) > 200)) { field = "description"; message = "摘要应为 2–200 个字符；也可以留空，让正文自动生成。"; fields.push("description"); }
    else if (!(studio?.categories || []).includes(payload.category)) { field = "category"; message = "请选择一个有效的栏目。"; fields.push("category"); }
    else if (payload.slug && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(payload.slug)) { field = "slug"; message = "链接 slug 只能包含小写字母、数字和连字符；或留空自动生成。"; fields.push("slug"); }
    else if (payload.tags.length > 5) { field = "tags"; message = "最多添加 5 个话题标签。"; fields.push("tags"); }
    else if (payload.tags.some((tag) => len(tag) > 20 || !/^[\p{L}\p{N}][\p{L}\p{N}_ -]*$/u.test(tag))) { field = "tags"; message = "标签为 1–20 个汉字、字母或数字，可含空格和连字符。"; fields.push("tags"); }
    else if (len(lines(payload.body)) < 20) { field = "body"; message = "文章正文至少需要 20 个字符。"; fields.push("body"); }
    else if (len(lines(payload.body)) > 30000) { field = "body"; message = "正文最多 30000 个字符，请精简后再发布。"; fields.push("body"); }
    else if (/\{\{[<%]/.test(payload.body)) { field = "body"; message = "新文章暂不支持 Hugo 短代码，请使用普通 Markdown。"; fields.push("body"); }
    else if (withImages && checkReferences(payload.body, payload.assets).missing.length) { field = "body"; message = "正文里有图片引用尚未对应当前上传的图片，请从下方图片列表重新插入，或删除引用。"; fields.push("body"); }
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
    root.innerHTML = `<div class="pocket-studio-splash">${brandHtml}<div class="pocket-studio-splash-card">${spinner ? '<span class="pocket-spinner" aria-hidden="true"></span>' : `<span class="pocket-glyph" aria-hidden="true">${icon("lock")}</span>`}<div><h1>${esc(title)}</h1>${detail ? `<p>${detail}</p>` : ""}${action}</div></div><a class="pocket-studio-back" href="${esc(urls.home)}">← 返回首页</a>${retry ? `<button type="button" class="primary-btn" data-retry-connection style="margin-top:16px">再试一次 ${icon("refresh")}</button>` : ""}</div>`;
    const again = $("[data-retry-connection]", root);
    if (again) again.addEventListener("click", boot);
  }

  function showLogin(message = "", forbidden = false) {
    const title = forbidden ? "当前账号没有写作台权限。" : "需要重新验证访问权限。";
    const detail = forbidden
      ? "请退出当前 Cloudflare Access 会话，换用作者 GitHub 账号重新登录后再打开写作台。"
      : "写作台由 Cloudflare Access 保护，并使用 GitHub 账号登录。若长时间未操作，访问会话可能已经过期；重新验证后草稿会恢复。";
    root.innerHTML = `<div class="pocket-studio-splash">${brandHtml}
      <div class="pocket-studio-splash-card"><span class="pocket-glyph" aria-hidden="true">${icon("lock")}</span><div style="flex:1;min-width:0">
        <h1>${esc(title)}</h1>
        <p>${esc(detail)}</p>
        ${message ? `<p class="pocket-login-error" role="alert">${esc(message)}</p>` : ""}
        <div class="pocket-login">
          <a class="primary-btn" href="${esc(urls.admin)}">重新验证并进入写作台 ${icon("arrowRight")}</a>
          <p class="pocket-login-hint">登录由 Cloudflare Access 托管，并通过 GitHub 完成；本站不接触你的 GitHub 密码。</p>
        </div>
      </div></div>
      <a class="pocket-studio-back" href="${esc(urls.home)}">← 返回${esc(siteTitle)}首页</a>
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
    splash("正在验证访问权限…", { spinner: true, detail: "验证通过后才会加载文章写作台。" });
    window.__pocketStudioBooted = true;
    const session = await call(urls.session, { timeout: 15000 });
    if (session.ok && session.data?.ok) {
      user = session.data.user; studio = session.data.studio;
      if (!Array.isArray(studio.categories) || !studio.categories.length) studio.categories = ["未分类"];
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
    splash("写作台暂时连接不上。", { detail: esc(requestErrorText(session)), retry: true, action: `<p>文章不会在这个状态下被提交。请检查网络后重试，草稿仍保存在浏览器中。</p>` });
  }

  // ---- Main editor ---------------------------------------------------------
  function draw({ restored = false } = {}) {
    const categories = studio.categories;
    const remote = studio?.mode === "github";
    const userLabel = user?.email || user?.name || user?.login || "作者";
    root.innerHTML = `
      <header class="studio-topbar" aria-label="写作台导航">
        <div class="pocket-studio-brand"><span class="pocket-mark" aria-hidden="true">${esc(brandMark)}</span><div><strong>${esc(siteTitle)} <i>/</i> 写作台</strong><span>STUDIO · 文章写作</span></div></div>
        <div class="studio-topbar-actions">
          <span class="studio-user">${icon("lock")}<span>${esc(userLabel)}</span></span>
          <span class="studio-verify">${remote ? "Access 已验证" : "本地已验证"}</span>
          <a class="studio-link-btn" href="${esc(urls.talks)}">${icon("spark")} 说说发布窗口</a>
          <a class="studio-back-btn" href="${esc(urls.home)}">${icon("arrowLeft")} 返回首页</a>
        </div>
      </header>
      <section aria-labelledby="studio-title">
        <div class="studio-heading">
          <div><span class="eyebrow">WRITE IT DOWN · ${esc(siteTitle)}</span><h1 id="studio-title">此刻，写一篇文章。</h1><p>${remote ? "独立写作台：正文、封面与图片提交到 GitHub 仓库，由 GitHub Actions 自动构建部署并验证上线结果。" : "独立写作台：正文、封面与图片发布后写入 content/post，并立即验证结果。"}</p></div>
          <span>${remote ? "GITHUB ACTIONS · AUTO DEPLOY" : "LOCAL MODE · HUGO REBUILD"}</span>
        </div>
        <div class="editor-card">
          <div class="editor-top">
            <div class="editor-tabs" role="tablist" aria-label="编辑方式">
              <button type="button" class="editor-tab is-active" id="write-tab" role="tab" aria-selected="true" aria-controls="post-body" data-mode="write">写文章</button>
              <button type="button" class="editor-tab" id="preview-tab" role="tab" aria-selected="false" aria-controls="body-preview" data-mode="preview">预览效果</button>
            </div>
            <span class="editor-hint">草稿仅保存在当前浏览器 · Ctrl/⌘+S 保存</span>
          </div>
          <form class="studio-form" id="studio-editor" novalidate autocomplete="off">
            <div class="editor-fields">
              <div class="editor-field field-title"><label for="post-title" class="sr-only">文章标题</label><input id="post-title" name="title" type="text" placeholder="给这篇文章，起个标题…" maxlength="90" required></div>
              <div class="field-row">
                <div class="editor-field"><label for="post-category">栏目</label><select id="post-category" name="category">${categories.map((category) => `<option ${category === model.category ? "selected" : ""}>${esc(category)}</option>`).join("")}</select></div>
                <div class="editor-field"><label for="post-slug">链接 slug <span>留空自动生成</span></label><div class="slug-input-wrap"><span>/article/</span><input id="post-slug" name="slug" type="text" placeholder="my-thought" maxlength="64" spellcheck="false"></div></div>
              </div>
              <div class="editor-field"><label for="post-description">摘要 <span>选填，留空自动摘取正文开头</span></label><textarea id="post-description" name="description" rows="2" maxlength="200" placeholder="用一两句话概括这篇文章…"></textarea></div>
              <div class="editor-field"><label for="post-tags">话题标签 <span>最多 5 个，用逗号或空格分隔</span></label><input id="post-tags" name="tags" type="text" placeholder="日常, 法律"></div>
              <div class="editor-field cover-field">
                <label>封面图 <span>选填 · 用于文章列表卡片、文章头图与分享图</span></label>
                <div class="cover-picker" data-cover-picker>
                  <div class="cover-preview" data-cover-preview hidden><img alt="封面图预览"></div>
                  <div class="cover-placeholder" data-cover-placeholder>${icon("image")}<span>还没有封面图</span></div>
                  <div class="cover-side">
                    <div class="cover-actions-row">
                      <button type="button" class="mini-btn" data-cover-choose>${icon("image")}选择封面图</button>
                      <button type="button" class="mini-btn is-danger" data-cover-remove hidden>移除封面</button>
                    </div>
                    <span class="cover-meta is-empty" data-cover-meta>尚未设置封面（可选）</span>
                    <span class="cover-hint">PNG / JPG / WebP / GIF · 上传时自动转为 WebP（宽 ≤ 1280px · 80% 质量）· 优化后 ≤ 2 MB · 建议横图（约 2:1）。也可以在下方图片列表里点「设为封面」。</span>
                  </div>
                  <input id="post-cover" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
                </div>
              </div>
              <div class="editor-field" data-write-field>
                <div class="body-toolbar" role="toolbar" aria-label="Markdown 格式与图片工具">
                  <button class="md-tool" type="button" data-md="heading" title="二级小标题" aria-label="插入小标题">H<sub>2</sub></button>
                  <button class="md-tool" type="button" data-md="bold" title="加粗" aria-label="加粗"><strong>B</strong></button>
                  <button class="md-tool" type="button" data-md="italic" title="斜体" aria-label="斜体"><em>I</em></button>
                  <span class="md-divider" aria-hidden="true"></span>
                  <button class="md-tool" type="button" data-md="quote" title="引用" aria-label="插入引用">“</button>
                  <button class="md-tool" type="button" data-md="list" title="列表" aria-label="插入列表">≡</button>
                  <button class="md-tool" type="button" data-md="link" title="链接" aria-label="插入链接">↗</button>
                  <button class="md-tool" type="button" data-md="divider" title="分隔线" aria-label="插入分隔线">—</button>
                  <button class="md-tool md-upload-tool" type="button" data-image-trigger title="添加图片" aria-label="添加图片">${icon("image")}添加图片</button>
                  <span class="md-label">MARKDOWN</span>
                </div>
                <div class="body-editor-wrap"><textarea id="post-body" name="body" rows="16" spellcheck="false" placeholder="在这里写下正文，支持 Markdown：## 小标题、**加粗**、> 引用、列表、链接与图片…"></textarea><div class="body-meta"><span class="body-count" data-body-count></span></div></div>
                <div class="upload-controls" data-upload-controls>
                  <label class="upload-button" for="post-images">${icon("image")}<span>添加正文图片</span></label>
                  <input id="post-images" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple>
                  <span class="upload-hint">PNG / JPG / WebP / GIF · 上传时自动转为 WebP（宽 ≤ 1280px · 80% 质量）· 优化后每张 ≤ 2 MB · 最多 6 张</span>
                </div>
                <div class="image-status" data-image-status hidden role="status" aria-live="polite"></div>
                <div class="image-tray" data-image-tray></div>
              </div>
              <div class="body-preview" id="body-preview" role="tabpanel" aria-labelledby="preview-tab" tabindex="0" hidden></div>
            </div>
          </form>
          <div class="publish-bar" aria-label="发布操作">
            <div class="publish-main">
              <button type="button" class="publish-primary" data-publish>${icon("arrowUpRight")}<span>发布文章</span></button>
              <button type="button" class="new-draft-btn" data-new>${icon("pen")}写一篇新的</button>
            </div>
            <p class="publish-footnote">提交后会自动做一次发布验证：核对源文件、正文图片、封面图以及重建后的文章页面是否可访问。</p>
            <div class="publish-result" data-result hidden role="status" aria-live="polite"></div>
          </div>
        </div>
      </section>`;
    setupEditor({ restored });
  }

  function setupEditor({ restored = false } = {}) {
    const form = $("#studio-editor"), title = $("#post-title"), slug = $("#post-slug"), description = $("#post-description"), category = $("#post-category"), tags = $("#post-tags"), body = $("#post-body"), preview = $("#body-preview"), fileInput = $("#post-images"), tray = $("[data-image-tray]", root), uploadControls = $("[data-upload-controls]", root), imageStatus = $("[data-image-status]", root);
    const coverInput = $("#post-cover"), coverPicker = $("[data-cover-picker]", root), coverPreview = $("[data-cover-preview]", root), coverPlaceholder = $("[data-cover-placeholder]", root), coverRemove = $("[data-cover-remove]", root), coverChoose = $("[data-cover-choose]", root), coverMeta = $("[data-cover-meta]", root);
    const resultBox = $("[data-result]", root), publishBtn = $("[data-publish]", root), newBtn = $("[data-new]", root), writeField = $("[data-write-field]", root), label = $("span", publishBtn), bodyCount = $("[data-body-count]", root);
    title.value = model.title; slug.value = model.slug; description.value = model.description; tags.value = model.tags; body.value = model.body;
    if (studio.categories.includes(model.category)) category.value = model.category;
    let imageWorking = false;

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
        img.alt = `封面图：${model.cover.name}`;
        coverMeta.textContent = `当前封面：${model.cover.name} · ${formatBytes(model.cover.size || 0)}${model.cover.fromAsset ? "（使用正文图片）" : ""}`;
      } else {
        coverMeta.textContent = "尚未设置封面（可选）";
      }
      coverMeta.classList.toggle("is-empty", !hasCover);
    };
    const refreshPreview = () => {
      const coverHtml = model.cover ? `<p style="margin:0 0 16px"><img src="${esc(coverSrc())}" alt="封面图" style="width:100%;max-height:230px;object-fit:cover;border-radius:10px;border:1px solid var(--border);display:block"></p>` : "";
      preview.innerHTML = `<h1>${esc(model.title || "（还没有标题）")}</h1>${coverHtml}${previewMarkdown(model.body)}`;
    };
    const updateCount = () => { if (bodyCount) bodyCount.textContent = `正文 ${len(lines(body.value))} 字符`; };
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
      header.innerHTML = `<span>本篇的正文图片 · ${model.assets.length} / ${MAX_IMAGES}</span><span>发布时随文章一起写入文章目录</span>`;
      tray.append(header);
      const list = document.createElement("ul"); list.className = "image-tray-list";
      model.assets.forEach((asset) => {
        const item = document.createElement("li"); item.className = "image-tray-item"; item.dataset.assetName = asset.name;
        const img = document.createElement("img"); img.src = asset.previewUrl || `data:${asset.mimeType};base64,${asset.base64}`; img.alt = asset.name; img.loading = "lazy"; img.width = 74; img.height = 58;
        const actions = document.createElement("div"); actions.className = "image-tray-actions";
        const insert = document.createElement("button"); insert.className = "image-insert"; insert.type = "button"; insert.textContent = "插入正文"; insert.dataset.insertImage = ""; insert.title = `![${asset.name}…](${asset.name})`;
        const coverBtn = document.createElement("button"); coverBtn.className = "image-cover"; coverBtn.type = "button"; coverBtn.dataset.setCover = ""; coverBtn.textContent = model.cover && model.cover.name === asset.name ? "当前封面" : "设为封面";
        const remove = document.createElement("button"); remove.className = "image-remove"; remove.type = "button"; remove.textContent = "移除"; remove.dataset.removeImage = "";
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
      if (files.length + (model.assets?.length || 0) > MAX_IMAGES) { setImageStatus(`每篇文章最多 ${MAX_IMAGES} 张正文图片；请先移除一些，或只选择前 ${Math.max(0, MAX_IMAGES - (model.assets?.length || 0))} 张。`, "error"); fileInput.value = ""; return; }
      imageWorking = true; setImageStatus("正在读取并优化图片…", "busy"); syncImageControls();
      let totalBytes = (model.assets || []).reduce((n, a) => n + (a.size || 0), 0);
      let accepted = 0, optimizedCount = 0, lastError = "";
      try {
        for (const file of files) {
          if (file.type && !/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) { lastError = `${file.name} 不是支持的 PNG / JPG / WebP / GIF，已跳过。`; continue; }
          if (file.size <= 0) { lastError = `${file.name} 是空文件，已跳过。`; continue; }
          if (file.size > MAX_SOURCE_IMAGE_BYTES) { lastError = `${file.name} 原始文件超过 20 MB，已跳过。`; continue; }
          let optimized;
          try { optimized = await optimizeImageFile(file); } catch (error) { lastError = `${file.name}：${error?.message || "无法读取图片。"}`; continue; }
          if (optimized.bytes.length > MAX_IMAGE_BYTES) { lastError = `${file.name} 优化后仍超过单张 2 MB 的限制，已跳过。`; continue; }
          if (totalBytes + optimized.bytes.length > MAX_TOTAL_IMAGE_BYTES) { lastError = "图片合计超过 8 MB，后面的图片已跳过。"; break; }
          const rawStem = String(file.name || "image").replace(/\.[^.]+$/, "");
          const rawFileName = `${rawStem}.${optimized.ext}`;
          const unique = uniqueImageName(sanitizeImageName(rawFileName, `.${optimized.ext}`), model.assets || []);
          const asset = bindImagePreview({ name: unique, mimeType: optimized.mimeType, base64: optimized.base64, size: optimized.bytes.length });
          model.assets = [...(model.assets || []), asset]; totalBytes += optimized.bytes.length; accepted++;
          if (optimized.optimized) optimizedCount++;
          insertAtCursor(`\n\n![${(rawStem || "image").replace(/[\[\]\n]/g, "").slice(0, 90) || "image"}](${unique})\n\n`);
        }
      } catch { lastError = "处理图片时出现错误，请重试。"; }
      fileInput.value = ""; imageWorking = false; read(); renderTray(); syncImageControls();
      if (accepted) {
        scheduleSave();
        const detail = optimizedCount > 0 ? "（已转为 WebP · 80% 质量 · 宽度 ≤ 1280px）" : "（GIF 保持原样）";
        const base = accepted === 1 ? "图片已加入草稿并插入正文引用" : `已加入 ${accepted} 张图片，并在正文中插入引用`;
        if (lastError) setImageStatus(`${base}${detail}；${lastError}`, "error");
        else setImageStatus(`${base}${detail}。`, "ok");
      } else if (lastError) setImageStatus(lastError, "error");
    }

    // ---- cover image ----
    async function addCoverFile(file) {
      if (busy || imageWorking || !file) return;
      if (file.type && !/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) { setImageStatus("封面图需要是 PNG / JPG / WebP / GIF 格式。", "error"); return; }
      if (file.size <= 0) { setImageStatus("封面图文件为空。", "error"); return; }
      if (file.size > MAX_SOURCE_IMAGE_BYTES) { setImageStatus("封面图原始文件不能超过 20 MB。", "error"); return; }
      imageWorking = true; setImageStatus("正在优化封面图…", "busy"); syncImageControls();
      let optimized;
      try { optimized = await optimizeImageFile(file); } catch (error) {
        imageWorking = false; syncImageControls();
        setImageStatus(`无法读取封面图：${error?.message || "未知错误"}`, "error"); return;
      }
      imageWorking = false; syncImageControls();
      if (optimized.bytes.length > MAX_IMAGE_BYTES) { setImageStatus("封面图优化后仍超过 2 MB 的限制，请换一张更小的图片。", "error"); return; }
      const rawStem = String(file.name || "cover").replace(/\.[^.]+$/, "");
      const rawName = `${rawStem}.${optimized.ext}`;
      const name = uniqueImageName(sanitizeImageName(rawName, `.${optimized.ext}`), [...(model.assets || []), ...(model.cover ? [{ name: model.cover.name }] : [])]);
      model.cover = bindImagePreview({ name, mimeType: optimized.mimeType, base64: optimized.base64, size: optimized.bytes.length, fromAsset: false });
      renderCover(); scheduleSave(); read();
      const detail = optimized.optimized ? " · 已转为 WebP（80% 质量 · 宽度 ≤ 1280px）" : " · GIF 保持原样";
      setImageStatus(`封面图已加入草稿：${name} · ${formatBytes(optimized.bytes.length)}${detail}。`, "ok");
    }
    coverChoose.addEventListener("click", () => { if (!busy && !imageWorking) coverInput.click(); });
    coverPreview.addEventListener("click", () => { if (!busy && !imageWorking) coverInput.click(); });
    coverInput.addEventListener("change", async () => { const file = coverInput.files && coverInput.files[0]; coverInput.value = ""; if (file) await addCoverFile(file); });
    coverRemove.addEventListener("click", () => {
      if (busy || imageWorking) return;
      model.cover = null; renderCover(); scheduleSave(); refreshPreview();
      setImageStatus("已移除封面图；文章将使用主题默认封面样式。", "ok");
    });

    tray.addEventListener("click", (event) => {
      if (busy || imageWorking) return;
      const item = event.target.closest(".image-tray-item"); if (!item) return;
      const name = item.dataset.assetName; const asset = (model.assets || []).find((a) => a.name === name); if (!asset) return;
      if (event.target.closest("[data-insert-image]")) {
        if (writeField.hidden) setMode("write");
        insertAtCursor(`\n\n![${name.replace(/\.[^.]+$/, "").replace(/[\[\]\n]/g, "")}](${name})\n\n`);
        setImageStatus(`已插入 ${name}，正文现在引用了这张图片。`, "ok");
      }
      if (event.target.closest("[data-set-cover]")) {
        model.cover = bindImagePreview({ name: asset.name, mimeType: asset.mimeType, size: asset.size, base64: asset.base64, fromAsset: true });
        renderCover(); renderTray(); scheduleSave(); refreshPreview();
        setImageStatus(`已把 ${asset.name} 设为封面图。`, "ok");
      }
      if (event.target.closest("[data-remove-image]")) {
        model.assets = model.assets.filter((a) => a.name !== name);
        if (model.cover && model.cover.fromAsset && model.cover.name === name) model.cover = null;
        read(); renderTray(); renderCover(); scheduleSave();
        const stillReferenced = checkReferences(body.value, model.assets).missing.includes(name) || body.value.includes(`](${name})`) || body.value.includes(`](./${name})`);
        setImageStatus(stillReferenced ? `已从正文图片中移除 ${name}，但正文里还留有引用。请删除那一行，或重新上传同名图片，否则无法发布。` : `已移除正文图片 ${name}，未发布的图片不会提交。`, stillReferenced ? "error" : "ok");
        syncImageControls();
      }
    });
    fileInput.addEventListener("change", () => addImageFiles(fileInput.files));
    $("[data-image-trigger]", root)?.addEventListener("click", () => { if (!busy && !imageWorking) fileInput.click(); });
    form.addEventListener("input", () => { if (busy) return; clearErrors(); read(); scheduleSave(); });
    form.addEventListener("submit", (event) => event.preventDefault());
    $$(".editor-tab", root).forEach((tab) => tab.addEventListener("click", () => setMode(tab.dataset.mode)));
    $$(".md-tool[data-md]", root).forEach((button) => button.addEventListener("click", () => {
      if (busy) return;
      const action = button.dataset.md; const start = body.selectionStart, end = body.selectionEnd, chosen = body.value.slice(start, end);
      const wraps = { heading: ["## ", ""], bold: ["**", "**"], italic: ["*", "*"], quote: ["> ", ""] };
      let inserted;
      if (wraps[action]) inserted = `${wraps[action][0]}${chosen || (action === "heading" ? "小标题" : action === "quote" ? "记下一句喜欢的话" : "强调这一句")}${wraps[action][1]}`;
      else if (action === "list") inserted = chosen ? chosen.split("\n").map((line) => `- ${line}`).join("\n") : "- 第一件小事\n- 第二件小事";
      else if (action === "link") inserted = `[${chosen || "文字"}](https://)`;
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
      const hasContent = title.value.trim() || body.value.trim() || model.title || model.body || (model.assets || []).length || model.cover;
      if (hasContent && newBtn.dataset.confirm !== "1") {
        newBtn.dataset.confirm = "1"; newBtn.innerHTML = `${icon("spark")}再点一次，清空当前草稿`;
        setTimeout(() => { if (newBtn.isConnected && newBtn.dataset.confirm === "1") { newBtn.dataset.confirm = ""; newBtn.innerHTML = `${icon("pen")}写一篇新的`; } }, 4800);
        return;
      }
      clearTimeout(saveTimer); dirty = false; model = fresh(); successLock = false; queueStoreMedia([], null);
      try { localStorage.removeItem(STUDIO_KEY); } catch { /* ignore */ }
      draw({ restored: false }); $("#post-title")?.focus();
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
      const waiting = remote ? "正在等待 GitHub Actions 构建部署并核对…" : "正在等待 Hugo 重建并核对…";
      wrap.innerHTML = `<div class="pocket-verify-head"><strong>发布验证</strong><span class="pocket-verify-state is-pending" data-verify-state><span class="pocket-spinner"></span>正在验证…</span></div><ul class="pocket-verify-list" data-verify-list></ul><div class="pocket-verify-foot"><span data-verify-time>${waiting}</span><button type="button" data-verify-again>${icon("refresh")}重新验证</button></div>`;
      return wrap;
    }
    const fmtTime = (date = new Date()) => date.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const VERIFY_MAX_TRIES = 45;

    async function runVerify(panel, verifyId) {
      if (panel._running) return;
      panel._running = true;
      const state = $("[data-verify-state]", panel), list = $("[data-verify-list]", panel), time = $("[data-verify-time]", panel), again = $("[data-verify-again]", panel);
      state.className = "pocket-verify-state is-pending"; state.innerHTML = `<span class="pocket-spinner"></span>正在验证…`;
      again.disabled = true; time.textContent = remote ? "正在等待 GitHub Actions 构建部署并核对…" : "正在等待页面重建并核对…";
      let result;
      try { result = await call(urls.verify, { method: "POST", body: { id: verifyId }, timeout: 45000 }); }
      finally { panel._running = false; again.disabled = false; }
      if (!result.ok || result.data?.ok === false) {
        panel._tries = 0;
        state.className = "pocket-verify-state is-failed"; state.textContent = "验证未完成";
        const msg = needsLogin(result) ? (remote ? "Access 登录已过期，请重新登录后再试。" : "验证会话已过期，请重新验证后再试。") : requestErrorText(result);
        list.innerHTML = `<li class="pocket-verify-item is-fail"><span class="pocket-verify-mark">!</span><span><span class="pocket-verify-label">${esc(msg)}</span></span></li>`;
        time.textContent = `核对时间 ${fmtTime()}`; return;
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
          state.className = "pocket-verify-state is-pending"; state.innerHTML = `<span class="pocket-spinner"></span>${remote ? "构建部署中…" : "等待重建…"}`;
          time.textContent = `正在等待${remote ? " GitHub Actions 构建部署" : "页面重建"} · 第 ${panel._tries} 次检查 · ${fmtTime()}`;
          panel._timer = setTimeout(() => { if (panel.isConnected) runVerify(panel, verifyId); }, 4000);
        } else {
          state.className = "pocket-verify-state is-failed"; state.textContent = "等待超时";
          time.textContent = `已等待较长时间，可点击「重新验证」继续检查 · ${fmtTime()}`;
        }
        return;
      }
      clearTimeout(panel._timer);
      panel._tries = 0;
      if (data.verified) { state.className = "pocket-verify-state is-passed"; state.textContent = "✓ 全部通过"; }
      else { state.className = "pocket-verify-state is-failed"; state.textContent = "有待确认项"; }
      time.textContent = `核对时间 ${fmtTime()} · 共 ${checks.length} 项`;
    }
    function attachVerify(slot, verifyId) {
      const panel = createVerifyPanel(); slot.append(panel);
      $("[data-verify-again]", panel).addEventListener("click", () => { panel._tries = 0; clearTimeout(panel._timer); runVerify(panel, verifyId); });
      runVerify(panel, verifyId);
    }

    publishBtn.addEventListener("click", async () => {
      if (busy || imageWorking || successLock) return;
      read();
      const assets = model.assets || [];
      const { references } = checkReferences(lines(model.body), assets);
      const payload = { title: lines(model.title), category: model.category, tags: parseTags(model.tags), body: lines(model.body), mode: "post", assets: assets.map((a) => ({ name: a.name, contentBase64: a.base64 })), imageReferences: references };
      if (model.description.trim()) payload.description = lines(model.description);
      if (model.slug.trim()) payload.slug = model.slug.trim().toLowerCase();
      if (model.cover) payload.cover = { name: model.cover.name, contentBase64: model.cover.base64 };
      const invalid = validate(payload, true);
      if (invalid.message) { clearErrorsForValidation(invalid); return; }
      clearErrors(); saveDraft(); clearResult();
      setBusy(true); label.textContent = "正在发布…";
      let result;
      try { result = await call(urls.publish, { method: "POST", body: payload, timeout: 90000 }); } finally { setBusy(false); }
      if (result.ok && result.data?.ok && result.data.post) { success(result.data); return; }
      if (needsLogin(result)) {
        label.textContent = "发布文章"; publishBtn.style.opacity = "";
        try { if (localStorage.getItem(STUDIO_KEY)) { /* draft kept */ } } catch { /* ignore */ }
        showLogin("访问权限已过期，请重新通过 Cloudflare Access 验证。草稿仍保存在当前浏览器中，重新登录后会恢复。");
        return;
      }
      resultBox.className = "publish-result is-failed";
      resultBox.innerHTML = `<strong>文章没有发布。</strong><p>${esc(requestErrorText(result))}</p><p>正文、封面与图片仍保存在当前页面和浏览器草稿中，不会丢失。</p><div class="publish-result-links">${link(urls.admin, "重新打开写作台", "arrowRight")}</div>`;
      resultBox.hidden = false; label.textContent = "发布文章"; publishBtn.style.opacity = "";
      const errField = result.data?.error?.field;
      if (errField) { const target = $(`#post-${errField}`, root); if (target) target.setAttribute("aria-invalid", "true"); if (errField === "slug") slug.setAttribute("aria-invalid", "true"); }
      if (result.status === 409) slug.setAttribute("aria-invalid", "true");
    });

    function success(data) {
      const post = data.post; successLock = true;
      clearTimeout(saveTimer); saveTimer = null; dirty = false;
      try { localStorage.removeItem(STUDIO_KEY); } catch { /* ignore */ }
      queueStoreMedia([], null);
      model = fresh(); title.value = ""; slug.value = ""; description.value = ""; tags.value = ""; body.value = "";
      setImageStatus(""); renderTray(); renderCover(); setMode("write"); refreshPreview(); setBusy(false);
      label.textContent = "已发布"; publishBtn.style.opacity = ".55";
      newBtn.dataset.confirm = ""; newBtn.innerHTML = `${icon("pen")}写下一篇`;
      const bits = [`位置 <code>${esc(post.path)}</code>`];
      if (post.cover) bits.push(`封面 <code>${esc(post.cover)}</code>`);
      bits.push(`正文图片 ${post.imageCount || 0} 张`);
      if (post.commitSha) bits.push(`提交 <code>${esc(String(post.commitSha).slice(0, 7))}</code>`);
      const deployMessage = data.deployment?.message || "已提交到 GitHub，GitHub Actions 正在构建并部署站点；部署完成后可通过下方验证确认页面已上线。";
      resultBox.className = "publish-result";
      resultBox.innerHTML = `<strong>${icon("check")} 文章已发布。</strong><p>${esc(deployMessage)}</p><p>${bits.join(" · ")}</p><div class="publish-result-links">${link(safeHref(post.url), "查看文章", "arrowUpRight")}${link(urls.admin, "刷新写作台", "arrowRight")}</div><div data-verify-slot style="margin-top:8px"></div>`;
      resultBox.hidden = false;
      const slot = $("[data-verify-slot]", resultBox);
      if (data.verifyId) attachVerify(slot, data.verifyId);
      else slot.innerHTML = `<p>本次发布没有返回验证编号。</p>`;
    }

    refreshPreview(); renderTray(); renderCover(); setBusy(false);
    if (restored) setImageStatus("已恢复上次未发布的草稿（含封面与图片）。", "ok");
    imageStatus?.closest(".editor-card")?.addEventListener("dragstart", (e) => { if (e.target.closest(".image-tray")) e.preventDefault(); });
    if (location.hash === "#compose") title.focus({ preventScroll: true });
  }

  window.addEventListener("beforeunload", (event) => { if (busy || dirty) { event.preventDefault(); event.returnValue = ""; } });
  window.addEventListener("pageshow", (event) => { if (event.persisted && !busy) boot(); });
  boot();
})();
