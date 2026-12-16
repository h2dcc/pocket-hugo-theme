/* pocket-studio plugin · Talk composer for /talks/
   The page ships an empty hidden mount. It probes /admin/api/session, which is
   protected by Cloudflare Access (GitHub IdP) plus the tiny Worker; only an
   author with a valid Access session gets the composer. Publishing asks the
   Worker for a short-lived GitHub App token and does ONE atomic commit via the
   GitHub API which triggers GitHub Actions. */
import { createClient } from "./api.js";
import { optimizeImageFile } from "./lib/optimize-image.js";

(() => {
  "use strict";
  const mount = document.getElementById("pocket-talk-composer");
  if (!mount) return;
  const demo = mount.dataset.demo === "true";
  const $ = (selector, scope = document) => scope.querySelector(selector);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const lang = (mount.dataset.lang || "zh-cn").toLowerCase().startsWith("en") ? "en" : "zh-cn";
  const en = lang === "en";
  const urls = {
    session: mount.dataset.sessionUrl || "/admin/api/session",
    talk: mount.dataset.talkUrl || "/admin/api/talks",
    verify: mount.dataset.verifyUrl || "/admin/api/verify",
    admin: mount.dataset.adminUrl || "/admin/",
  };
  const author = mount.dataset.author || document.title || (en ? "Author" : "作者");
  const avatar = mount.dataset.avatar || "";
  const api = demo ? null : createClient({
    repo: mount.dataset.repo,
    branch: mount.dataset.branch,
    workflow: mount.dataset.workflow,
    siteBaseUrl: mount.dataset.siteBaseUrl,
    workerBase: mount.dataset.workerBase,
    authorName: author,
    authorEmail: mount.dataset.authorEmail,
  });
  const MAX_N = 6, MAX_ONE = 2 * 1024 * 1024, MAX_ALL = 8 * 1024 * 1024, MAX_SOURCE = 20 * 1024 * 1024;
  const STORAGE_KEY = `pocket-talk-draft-v2:${lang}`;
  const DB_NAME = "pocket-talk-assets";
  const DB_KEY = `drafts:${lang}`;

  const paths = {
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m4 18 5-5 4 3 3.5-3 4 4"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
    check: '<path d="m4.5 12.2 5 5L19.5 6.8"/>',
    refresh: '<path d="M19 8a7 7 0 0 0-12-4L4 7M5 16a7 7 0 0 0 12 4l3-3M4 3v4h4M20 21v-4h-4"/>',
  };
  const icon = (name, cls = "") => `<svg class="pocket-talk-icon${cls ? ` ${cls}` : ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ""}</svg>`;

  let model = { title: "", body: "", language: lang, assets: [] };
  let dirty = false, busy = false, successLock = false, imageWorking = false, timer = null;
  let sessionUser = null;
  let remoteMode = false;
  const waitText = () => remoteMode ? (en ? "Waiting for GitHub Actions to build & deploy…" : "正在等待 GitHub Actions 构建部署…") : (en ? "Rebuilding the /talks page…" : "正在等待 /talks 页面重建…");

  function needsLogin(result) {
    return [302, 401].includes(result?.status) || ["AUTH_REQUIRED", "ACCESS_TOKEN_INVALID"].includes(result?.data?.error?.code);
  }
  function call(url, options = {}) {
    if (!api) return Promise.resolve({ ok: false, status: 0, network: true, data: { ok: false, error: { code: "DEMO_MODE", message: "演示模式：未配置后台。" } } });
    return api.request(url, options);
  }
  function requestErrorText(result) {
    const message = result?.data?.error?.message;
    if (message) return message;
    if (result?.status === 413) return en ? "The content is too large. Reduce images or text." : "提交的内容过大，请减少图片或正文后重试。";
    if (result?.status === 429) return en ? "Too many requests. Please wait a moment." : "操作有些频繁，请稍后再试。";
    if (result?.status === 0) return en ? "Could not reach the publishing service. Check your connection and try again." : "无法连接写作台服务，请检查网络后再试。";
    return en ? "The Talk was not published. Please try again." : "发布没有完成，请稍后再试。";
  }
  function safeUrl(value) {
    try { const url = new URL(value, location.origin); return ["http:", "https:"].includes(url.protocol) ? url.href : `${location.origin}/talks/`; } catch { return `${location.origin}/talks/`; }
  }

  // ---- IndexedDB image bytes for the Talk draft ----------------------------
  let dbPromise = null;
  function openDb() {
    if (!("indexedDB" in window)) return Promise.resolve(null);
    if (!dbPromise) dbPromise = new Promise((resolve) => {
      let request;
      try { request = indexedDB.open(DB_NAME, 1); } catch { resolve(null); return; }
      request.onupgradeneeded = () => { const db = request.result; if (!db.objectStoreNames.contains("drafts")) db.createObjectStore("drafts"); };
      request.onsuccess = () => { const db = request.result; db.onversionchange = () => { db.close(); dbPromise = null; }; resolve(db); };
      request.onerror = () => { dbPromise = null; resolve(null); };
      request.onblocked = () => { dbPromise = null; resolve(null); };
    });
    return dbPromise;
  }
  async function storeImages(mode, value) {
    const db = await openDb();
    if (!db) return mode === "get" ? [] : false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction("drafts", mode === "get" ? "readonly" : "readwrite"), store = tx.objectStore("drafts");
        if (mode === "get") { const req = store.get(DB_KEY); req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []); req.onerror = () => resolve([]); return; }
        if (mode === "put") { if (value.length) store.put(value, DB_KEY); else store.delete(DB_KEY); }
        else store.delete(DB_KEY);
        tx.oncomplete = () => resolve(true); tx.onerror = () => resolve(false); tx.onabort = () => resolve(false);
      } catch { resolve(mode === "get" ? [] : false); }
    });
  }
  let storeQueue = Promise.resolve();
  const queueImages = (assets) => {
    const snapshot = assets.map((a) => ({ name: a.name, mimeType: a.mimeType, size: a.size, base64: a.base64 }));
    storeQueue = storeQueue.then(() => storeImages("put", snapshot)).catch(() => {});
    return storeQueue;
  };

  // ---- Image helpers -------------------------------------------------------
  async function readImage(file) {
    if (file.type && !/^image\/(png|jpeg|webp|gif)$/i.test(file.type || "")) throw new Error(en ? `${file.name} is not a supported image.` : `${file.name} 不是支持的图片格式。`);
    if (!file.size) throw new Error(en ? `${file.name} is empty.` : `${file.name} 为空文件。`);
    if (file.size > MAX_SOURCE) throw new Error(en ? `${file.name} is over 20 MB.` : `${file.name} 原始文件超过 20 MB。`);
    let optimized;
    try {
      optimized = await optimizeImageFile(file);
    } catch (error) {
      throw new Error(en ? `${file.name}: ${error?.message || "could not be read."}` : `${file.name}：${error?.message || "无法读取图片。"}`);
    }
    if (optimized.bytes.length > MAX_ONE) throw new Error(en ? `${file.name} is still over 2 MB after optimisation.` : `${file.name} 优化后仍超过单张 2 MB。`);
    return { mimeType: optimized.mimeType, ext: optimized.ext, base64: optimized.base64, size: optimized.bytes.length, optimized: optimized.optimized };
  }
  function galleryEntries() { const entries = []; for (let i = 0; i < model.assets.length; i++) entries.push(model.assets[i]); return entries; }

  // ---- Render --------------------------------------------------------------
  function renderForm() {
    mount.innerHTML = `<section class="pocket-talk-card" aria-label="${en ? "Talk composer" : "说说发布窗口"}">
      <div class="pocket-talk-head">
        ${avatar ? `<span class="pocket-talk-avatar" aria-hidden="true"><img src="${esc(avatar)}" alt="" width="38" height="38"></span>` : ""}
        <button type="button" class="pocket-talk-close" data-compose-close aria-label="${en ? "Collapse composer" : "收起说说写作窗口"}" title="${en ? "Collapse" : "收起"}">${icon("close")}</button>
      </div>
      ${demo ? `<div class="pocket-talk-demo" role="note"><strong>${en ? "Demo mode" : "演示模式"}</strong><span>${en ? "This demo site has no backend configured (Cloudflare Access, Worker and GitHub App), so the Talk composer is shown for preview only and cannot publish." : "演示站未配置后台（Cloudflare Access、Worker 与 GitHub App），这里只展示说说发布窗口，无法发布说说。"}</span></div>` : ""}
      <form class="pocket-talk-form" novalidate autocomplete="off">
        <input class="pocket-talk-title" id="pocket-talk-title" name="title" type="text" maxlength="90" aria-label="${en ? "Talk title" : "说说标题"}">
        <textarea class="pocket-talk-body" id="pocket-talk-body" name="body" rows="4" spellcheck="false" aria-label="${en ? "Talk body" : "说说正文"}"></textarea>
        <div class="pocket-talk-images">
          <div class="pocket-talk-image-list" data-talk-image-list hidden></div>
          <div class="pocket-talk-image-bar">
            <label class="pocket-talk-pick" for="pocket-talk-images">${icon("image")}<span>${en ? "Add images" : "添加图片"}</span></label>
            <input class="pocket-talk-file" id="pocket-talk-images" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple tabindex="-1">
          </div>
        </div>
        <div class="pocket-talk-image-status" data-talk-image-status hidden role="status" aria-live="polite"></div>
        <div class="pocket-talk-message" role="alert" hidden></div>
        <div class="pocket-talk-bottom">
          <span class="pocket-talk-save" role="status"></span>
          <button type="submit" class="pocket-talk-submit">${en ? "Publish Talk" : "发布说说"} ${icon("arrow")}</button>
        </div>
        <div class="pocket-talk-result" role="status" aria-live="polite" hidden></div>
      </form>
    </section>`;
    bindForm();
  }

  function bindForm() {
    const form = $("form.pocket-talk-form", mount), title = $("#pocket-talk-title", mount), body = $("#pocket-talk-body", mount), fileInput = $("#pocket-talk-images", mount), imageList = $("[data-talk-image-list]", mount), imageStatus = $("[data-talk-image-status]", mount), saveStatus = $(".pocket-talk-save", mount), message = $(".pocket-talk-message", mount), submit = $(".pocket-talk-submit", mount), resultBox = $(".pocket-talk-result", mount);
    title.value = model.title; body.value = model.body;
    const setSave = (text) => { if (saveStatus) saveStatus.textContent = text; };
    const setImageMsg = (text = "", kind = "") => { imageStatus.textContent = text; imageStatus.hidden = !text; imageStatus.dataset.kind = kind || ""; };
    const persist = () => {
      const empty = !title.value.trim() && !body.value.trim() && model.assets.length === 0;
      try {
        if (empty) localStorage.removeItem(STORAGE_KEY);
        else localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 3, savedAt: new Date().toISOString(), published: false, data: { title: title.value, body: body.value, language: lang, assets: model.assets.map((a) => ({ name: a.name, mimeType: a.mimeType, size: a.size })) } }));
        if (empty) storeImages("clear"); else queueImages(model.assets);
        dirty = false; return true;
      } catch { return false; }
    };
    const save = () => {
      clearTimeout(timer); timer = null; dirty = true;
      const okay = persist();
      setSave(okay ? `${en ? "Saved only on this device" : "草稿已保存在此浏览器"} · ${new Date().toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" })}` : (en ? "Could not save the draft. Copy your text to be safe." : "未能保存草稿，请手动备份文字。"));
      return okay;
    };
    const queueSave = () => {
      if (busy) return; dirty = true; message.hidden = true; title.removeAttribute("aria-invalid"); body.removeAttribute("aria-invalid");
      setSave(en ? "Saving draft…" : "正在保存草稿…"); clearTimeout(timer); timer = setTimeout(save, 650);
    };
    const onUnload = (event) => { if (busy || dirty) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", onUnload);
    mount._onUnload = onUnload;

    const setImageBusy = (on) => {
      imageWorking = on; submit.disabled = busy || on || successLock; fileInput.disabled = busy || on;
      imageList.querySelectorAll("button").forEach((b) => { b.disabled = busy || on; });
    };
    const insertImageRef = (name) => {
      const text = `\n\n![${name.replace(/\.[^.]+$/, "")}](${name})\n\n`;
      const start = body.selectionStart ?? body.value.length, end = body.selectionEnd ?? start;
      body.value = body.value.slice(0, start) + text + body.value.slice(end);
      body.focus(); body.setSelectionRange(start + text.length, start + text.length);
      body.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const renderImages = () => {
      imageList.innerHTML = "";
      model.assets.forEach((asset, index) => {
        const item = document.createElement("div"); item.className = "pocket-talk-image-item"; item.dataset.talkAsset = asset.name;
        const img = document.createElement("img"); img.src = `data:${asset.mimeType};base64,${asset.base64}`; img.alt = en ? `Attached picture ${index + 1}` : `随说说附带的图片 ${index + 1}`; img.width = 62; img.height = 62; img.draggable = false;
        const remove = document.createElement("button"); remove.type = "button"; remove.className = "pocket-talk-image-remove"; remove.dataset.removeTalkImage = asset.name; remove.setAttribute("aria-label", en ? `Remove ${asset.name}` : `移除图片 ${asset.name}`); remove.title = en ? "Remove image" : "移除图片"; remove.innerHTML = icon("close");
        item.append(img, remove); imageList.append(item);
      });
      imageList.hidden = model.assets.length === 0;
    };
    const addImages = async (files) => {
      if (busy || imageWorking || successLock) return;
      const list = Array.from(files || []); if (!list.length) return;
      if (list.length + model.assets.length > MAX_N) { setImageMsg(en ? `At most ${MAX_N} images per Talk. Remove one first.` : `每条说说最多 ${MAX_N} 张图片，请先移除一些。`, "error"); fileInput.value = ""; return; }
      setImageBusy(true); setImageMsg(en ? "Reading and checking images…" : "正在读取并校验图片…", "busy");
      let total = model.assets.reduce((n, a) => n + a.size, 0), added = 0, optimizedCount = 0, error = "";
      for (const file of list) {
        try {
          const parsed = await readImage(file);
          if (total + parsed.size > MAX_ALL) throw new Error(en ? "Images total over 8 MB." : "图片合计超过 8 MB。");
          const stem = String(file.name || "image").replace(/\.[^.]+$/, "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "image";
          let name = `${stem}.${parsed.ext}`, n = 2;
          while (model.assets.some((a) => a.name === name)) { name = `${stem}-${n}.${parsed.ext}`; n++; }
          model.assets.push({ name, mimeType: parsed.mimeType, size: parsed.size, base64: parsed.base64 });
          total += parsed.size; added++; if (parsed.optimized) optimizedCount++; renderImages(); insertImageRef(name);
        } catch (e) { error = String(e.message || e); }
      }
      fileInput.value = ""; setImageBusy(false); renderImages();
      if (added) queueSave();
      const doneText = added ? (en ? `Added ${added} image${added === 1 ? "" : "s"}${optimizedCount ? " (converted to WebP)" : ""}.` : `已添加 ${added} 张图片${optimizedCount ? "（已转为 WebP · 80% 质量 · 宽度 ≤ 1280px）" : "（GIF 保持原样）"}。`) : "";
      setImageMsg(error || doneText, error ? "error" : added ? "ok" : "");
    };

    renderImages();
    form.addEventListener("input", (event) => { if (!event.target.closest("input[type=file]")) queueSave(); });
    form.addEventListener("submit", (event) => { event.preventDefault(); if (!submit.disabled) publish(); });
    title.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); body.focus(); } });
    body.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); if (!submit.disabled) publish(); }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); save(); }
    });
    fileInput.addEventListener("change", () => addImages(fileInput.files));
    imageList.addEventListener("click", (event) => {
      const button = event.target.closest("[data-remove-talk-image]"); if (!button || busy || imageWorking) return;
      const name = button.dataset.removeTalkImage; model.assets = model.assets.filter((a) => a.name !== name); renderImages(); setImageMsg(""); save();
      const still = body.value.includes("](" + name + ")") || body.value.includes("](./" + name + ")") || body.value.includes("](" + name + " ") || body.value.includes("](./" + name + " ");
      if (still) setImageMsg(en ? "The image was removed, but its Markdown reference is still in the text." : `已移除 ${name}，请同时删除正文中的对应引用，发布时会检查。`, "error");
      const pick = $(".pocket-talk-pick", mount); if (pick) pick.focus(); else submit.focus();
    });
    $("[data-compose-close]", mount).addEventListener("click", () => {
      if (busy) return; if (dirty) save(); window.removeEventListener("beforeunload", onUnload);
      mount.innerHTML = `<div class="pocket-talk-reopen"><button type="button">${en ? "Write a Talk" : "写一条说说"}</button></div>`;
      const reopen = $(".pocket-talk-reopen button", mount);
      if (reopen) reopen.addEventListener("click", () => { renderForm(); });
    });

    // ---- verification panel (same behaviour as /admin) ----
    const fmtTime = (date = new Date()) => date.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
    function createVerifyPanel() {
      const wrap = document.createElement("div");
      wrap.className = "pocket-verify";
      wrap.innerHTML = `<div class="pocket-verify-head"><strong>${en ? "Publish verification" : "发布验证"}</strong><span class="pocket-verify-state is-pending" data-verify-state><span class="pocket-talk-spinner" aria-hidden="true"></span>${en ? "Verifying…" : "正在验证…"}</span></div><ul class="pocket-verify-list" data-verify-list></ul><div class="pocket-verify-foot"><span data-verify-time>${waitText()}</span><button type="button" data-verify-again>${icon("refresh")}${en ? "Verify again" : "重新验证"}</button></div>`;
      return wrap;
    }
    const VERIFY_MAX_TRIES = 45;
    async function runVerify(panel, verifyId) {
      if (panel._running) return; panel._running = true;
      const state = $("[data-verify-state]", panel), list = $("[data-verify-list]", panel), time = $("[data-verify-time]", panel), again = $("[data-verify-again]", panel);
      state.className = "pocket-verify-state is-pending"; state.innerHTML = `<span class="pocket-talk-spinner" aria-hidden="true"></span>${en ? "Verifying…" : "正在验证…"}`;
      again.disabled = true; time.textContent = waitText();
      let result;
      try { result = await call(urls.verify, { method: "POST", body: { id: verifyId }, timeout: 45000 }); }
      finally { panel._running = false; again.disabled = false; }
      if (!result.ok || result.data?.ok === false) {
        panel._tries = 0;
        state.className = "pocket-verify-state is-failed"; state.textContent = en ? "Verification incomplete" : "验证未完成";
        const msg = needsLogin(result) ? (en ? "The session has expired. Sign in again and retry." : "登录会话已过期，请重新登录后再试。") : requestErrorText(result);
        list.innerHTML = `<li class="pocket-verify-item is-fail"><span class="pocket-verify-mark">!</span><span><span class="pocket-verify-label">${esc(msg)}</span></span></li>`;
        time.textContent = `${en ? "Checked at" : "核对时间"} ${fmtTime()}`; return;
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
          state.className = "pocket-verify-state is-pending"; state.innerHTML = `<span class="pocket-talk-spinner" aria-hidden="true"></span>${remoteMode ? (en ? "Building & deploying…" : "构建部署中…") : (en ? "Rebuilding…" : "等待重建…")}`;
          time.textContent = `${waitText()} · ${en ? "check" : "第"} ${panel._tries} ${en ? "" : "次检查"} · ${fmtTime()}`.replace(/\s+/g, " ");
          panel._timer = setTimeout(() => { if (panel.isConnected) runVerify(panel, verifyId); }, 4000);
        } else {
          state.className = "pocket-verify-state is-failed"; state.textContent = en ? "Timed out" : "等待超时";
          time.textContent = `${en ? "Still waiting. Click Verify again to keep checking." : "已等待较长时间，可点击「重新验证」继续检查"} · ${fmtTime()}`;
        }
        return;
      }
      clearTimeout(panel._timer);
      panel._tries = 0;
      if (data.verified) { state.className = "pocket-verify-state is-passed"; state.textContent = `✓ ${en ? "All checks passed" : "全部通过"}`; }
      else { state.className = "pocket-verify-state is-failed"; state.textContent = en ? "Needs attention" : "有待确认项"; }
      time.textContent = `${en ? "Checked at" : "核对时间"} ${fmtTime()} · ${checks.length} ${en ? "checks" : "项"}`;
    }
    function attachVerify(slot, verifyId) {
      const panel = createVerifyPanel(); slot.append(panel);
      $("[data-verify-again]", panel).addEventListener("click", () => { panel._tries = 0; clearTimeout(panel._timer); runVerify(panel, verifyId); });
      runVerify(panel, verifyId);
    }

    async function publish() {
      if (busy || imageWorking || successLock) return;
      message.hidden = true; title.removeAttribute("aria-invalid"); body.removeAttribute("aria-invalid");
      if (demo) {
        resultBox.hidden = true;
        message.textContent = en ? "Demo mode: no backend is configured on this demo site, so this Talk cannot be published." : "演示模式：演示站没有配置后台，无法发布说说。";
        message.hidden = false;
        return;
      }
      const clean = (v) => String(v).replace(/\r\n?/g, "\n");
      const titleText = clean(title.value).trim(), bodyText = clean(body.value).trim();
      let problem = "", bad = null;
      const refs = new Set();
      if (Array.from(titleText).length < 2 || Array.from(titleText).length > 90 || /[\u0000-\u001f\u007f]/.test(titleText)) { problem = en ? "Write a title of 2–90 characters, on one line." : "给说说写一个 2–90 个字的标题（不要换行）。"; bad = title; }
      else if (Array.from(bodyText).length < 2 || Array.from(bodyText).length > 5000) { problem = en ? "A Talk should be 2–5000 characters." : "说说正文应为 2–5000 个字符。"; bad = body; }
      else if (/\{\{[<%]/.test(bodyText) || bodyText.includes("\u0000") || /^\s{0,3}#{1,6}\s/m.test(bodyText)) { problem = en ? "No shortcodes or Markdown headings in a Talk." : "说说正文不支持短代码或以 # 开头的标题。"; bad = body; }
      else {
        for (const m of bodyText.matchAll(/!\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)\n]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g)) {
          const dest = m[1].replace(/^<|>$/g, "");
          if (/^https?:\/\//i.test(dest)) continue;
          const name = dest.replace(/^\.\//, "");
          if (!model.assets.some((a) => a.name === name)) { problem = en ? `The Talk references ${dest}, but that image is not attached.` : `正文引用的图片「${dest}」不在本条说说的图片里；请移除引用或重新添加这张图片。`; bad = body; break; }
          refs.add(name);
        }
        if (!problem && !refs.size && bodyText.replace(/[\s#>*_`.!?~\-—\[\]()]/g, "").length === 0) { problem = en ? "Add some words to this Talk." : "请在说说正文里写下一点文字。"; bad = body; }
      }
      if (problem) { message.textContent = problem; message.hidden = false; bad.setAttribute("aria-invalid", "true"); bad.focus(); return; }
      model.title = titleText; model.body = bodyText;
      const payload = { mode: "talk", title: titleText, body: bodyText, language: lang, assets: model.assets.map((a) => ({ name: a.name, contentBase64: a.base64 })), imageReferences: [...refs] };
      save(); busy = true; setImageBusy(true); submit.disabled = true;
      submit.innerHTML = `<span class="pocket-talk-spinner" aria-hidden="true"></span>${en ? "Publishing…" : "正在发布说说…"}`; setSave(en ? "Submitting to GitHub…" : "正在提交到 GitHub…"); resultBox.hidden = true;
      let result;
      try { result = await call(urls.talk, { method: "POST", body: payload, timeout: 90000 }); } finally {
        busy = false; setImageBusy(false); submit.disabled = false;
        submit.innerHTML = `${en ? "Publish Talk" : "发布说说"} ${icon("arrow")}`;
      }
      if (needsLogin(result)) {
        message.innerHTML = `${en ? "The session has expired. Text and images are still saved in this browser." : "登录状态已过期，文字和图片仍保存在这个浏览器里。"} <a href="${esc(urls.admin)}">${en ? "Verify again" : "去写作台登录"}</a>`;
        message.hidden = false; setSave(en ? "Not published" : "未发布 · 草稿仍在此浏览器"); return;
      }
      if (result.ok && result.data?.ok && result.data.post) { success(result.data); return; }
      const reason = requestErrorText(result);
      message.textContent = reason; message.hidden = false; setSave(en ? "Not published · draft still here" : "未发布 · 草稿仍在此浏览器");
    }

    function persistCleared() { model = { title: "", body: "", language: lang, assets: [] }; try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ } storeImages("clear"); }
    function success(data) {
      const post = data.post; persistCleared(); successLock = true;
      title.value = ""; body.value = ""; model = { title: "", body: "", language: lang, assets: [] }; renderImages();
      message.hidden = true; setImageMsg("");
      const link = safeUrl(post.url);
      const deployText = data.deployment?.message || (remoteMode
        ? (en ? "Committed to GitHub. GitHub Actions is building and deploying the site; the new Talk will appear at the top once deployed." : "已提交到 GitHub，GitHub Actions 正在构建并部署站点；部署完成后新说说会显示在最上方。")
        : (en ? "It has been written into the Talks page. Hugo is rebuilding /talks now; the new Talk will appear at the top." : "已写入 content/page/talks，Hugo 正在重建 /talks 页面；新说说会显示在最上方。"));
      resultBox.className = "pocket-talk-result";
      resultBox.innerHTML = `<strong>${icon("check")} ${en ? "Talk published." : "说说已发布。"}</strong><p>${esc(deployText)}${post.commitSha ? ` <span class="pocket-talk-commit">${en ? "Commit" : "提交"} ${esc(String(post.commitSha).slice(0, 7))}</span>` : ""}</p><p class="pocket-talk-result-link"><a href="${esc(link)}">${en ? "Reload /talks to see it" : "刷新 /talks 页面查看这条说说"} ${icon("arrow")}</a></p><div data-verify-slot></div>`;
      resultBox.hidden = false; submit.textContent = en ? "Published" : "已发布"; submit.disabled = true;
      setSave(en ? "Published · local draft cleared" : "已发布 · 本地草稿已清空");
      window.removeEventListener("beforeunload", onUnload);
      const slot = $("[data-verify-slot]", resultBox);
      if (data.verifyId) attachVerify(slot, data.verifyId);
      else slot.innerHTML = `<p>${en ? "No verification id was returned." : "本次发布没有返回验证编号。"}</p>`;
    }
  }

  // ---- Bootstrap: only render for a verified author ------------------------
  (async () => {
    if (demo) { renderForm(); mount.hidden = false; return; }
    const session = await call(urls.session, { timeout: 15000 });
    if (!session.ok || !session.data?.ok || !session.data.studio) { mount.remove(); return; }
    sessionUser = session.data.user;
    remoteMode = session.data.studio?.mode === "github";
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved?.version === 3 && !saved.published && Array.isArray(saved.data?.assets)) {
        const stored = await storeImages("get");
        const assets = saved.data.assets.filter((a) => a && typeof a.name === "string").slice(0, MAX_N).map((a) => {
          const got = stored.find((x) => x && x.name === a.name);
          return got && got.base64 ? { name: a.name, mimeType: a.mimeType || got.mimeType || "image/webp", size: Number(a.size) || got.size || 0, base64: got.base64 } : null;
        }).filter(Boolean);
        model = { title: String(saved.data.title || ""), body: String(saved.data.body || ""), language: lang, assets };
      }
    } catch { /* damaged or absent local draft */ }
    renderForm();
    mount.hidden = false;
  })();
})();
