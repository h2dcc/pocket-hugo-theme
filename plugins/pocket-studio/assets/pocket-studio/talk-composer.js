/* pocket-studio plugin · Talk composer for /talks/
   The page ships an empty hidden mount. It probes /admin/api/session, which is
   protected by Cloudflare Access (GitHub IdP) plus the tiny Worker; only an
   author with a valid Access session gets the composer. Publishing asks the
   Worker for a short-lived GitHub App token and does ONE atomic commit via the
   GitHub API which triggers GitHub Actions. */
import { createClient } from "./api.js";
import { optimizeImageFile } from "./lib/optimize-image.js";
import { configureMessages, t } from "./lib/i18n.js";

(() => {
  "use strict";
  const mount = document.getElementById("pocket-talk-composer");
  if (!mount) return;
  const demo = mount.dataset.demo === "true";
  const $ = (selector, scope = document) => scope.querySelector(selector);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const lang = (mount.dataset.lang || "zh-cn").toLowerCase().startsWith("en") ? "en" : "zh-cn";
  try {
    const payload = JSON.parse(document.getElementById("pocket-studio-i18n")?.textContent || "{}");
    const messages = {};
    if (Array.isArray(payload)) for (const item of payload) if (item && typeof item.key === "string") messages[item.key] = item.value;
    configureMessages({ lang: mount.dataset.lang || lang, messages });
  } catch { /* keep built-in messages */ }
  const urls = {
    session: mount.dataset.sessionUrl || "/admin/api/session",
    talk: mount.dataset.talkUrl || "/admin/api/talks",
    verify: mount.dataset.verifyUrl || "/admin/api/verify",
    admin: mount.dataset.adminUrl || "/admin/",
  };
  const author = mount.dataset.author || document.title || t("composer.authorFallback");
  const avatar = mount.dataset.avatar || "";
  const api = demo ? null : createClient({
    repo: mount.dataset.repo,
    branch: mount.dataset.branch,
    workflow: mount.dataset.workflow,
    siteBaseUrl: mount.dataset.siteBaseUrl,
    workerBase: mount.dataset.workerBase,
    authorName: author,
    authorEmail: mount.dataset.authorEmail,
    language: mount.dataset.lang,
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
  const waitText = () => remoteMode ? t("composer.waitRemote") : t("composer.waitLocal");

  function needsLogin(result) {
    return [302, 401].includes(result?.status) || ["AUTH_REQUIRED", "ACCESS_TOKEN_INVALID"].includes(result?.data?.error?.code);
  }
  function call(url, options = {}) {
    if (!api) return Promise.resolve({ ok: false, status: 0, network: true, data: { ok: false, error: { code: "DEMO_MODE", message: t("composer.demoNoBackend") } } });
    return api.request(url, options);
  }
  function requestErrorText(result) {
    const message = result?.data?.error?.message;
    if (message) return message;
    if (result?.status === 413) return t("composer.requestTooLarge");
    if (result?.status === 429) return t("composer.requestTooMany");
    if (result?.status === 0) return t("composer.cannotConnect");
    return t("composer.notCompleted");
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
    if (file.type && !/^image\/(png|jpeg|webp|gif)$/i.test(file.type || "")) throw new Error(t("composer.imageUnsupported", { name: file.name }));
    if (!file.size) throw new Error(t("composer.imageEmpty", { name: file.name }));
    if (file.size > MAX_SOURCE) throw new Error(t("composer.imageSourceTooLarge", { name: file.name }));
    let optimized;
    try {
      optimized = await optimizeImageFile(file);
    } catch (error) {
      throw new Error(t("composer.imageReadFailed", { name: file.name, reason: error?.message || t("composer.imageReadFallback") }));
    }
    if (optimized.bytes.length > MAX_ONE) throw new Error(t("composer.imageTooLargeAfter", { name: file.name }));
    return { mimeType: optimized.mimeType, ext: optimized.ext, base64: optimized.base64, size: optimized.bytes.length, optimized: optimized.optimized };
  }
  function galleryEntries() { const entries = []; for (let i = 0; i < model.assets.length; i++) entries.push(model.assets[i]); return entries; }

  // ---- Render --------------------------------------------------------------
  function renderForm() {
    mount.innerHTML = `<section class="pocket-talk-card" aria-label="${esc(t("composer.sectionAria"))}">
      <div class="pocket-talk-head">
        ${avatar ? `<span class="pocket-talk-avatar" aria-hidden="true"><img src="${esc(avatar)}" alt="" width="38" height="38"></span>` : ""}
        <button type="button" class="pocket-talk-close" data-compose-close aria-label="${esc(t("composer.collapseAria"))}" title="${esc(t("composer.collapseTitle"))}">${icon("close")}</button>
      </div>
      ${demo ? `<div class="pocket-talk-demo" role="note"><strong>${esc(t("composer.demoTitle"))}</strong><span>${esc(t("composer.demoNote"))}</span></div>` : ""}
      <form class="pocket-talk-form" novalidate autocomplete="off">
        <input class="pocket-talk-title" id="pocket-talk-title" name="title" type="text" maxlength="90" aria-label="${esc(t("composer.titleAria"))}">
        <textarea class="pocket-talk-body" id="pocket-talk-body" name="body" rows="4" spellcheck="false" aria-label="${esc(t("composer.bodyAria"))}"></textarea>
        <div class="pocket-talk-images">
          <div class="pocket-talk-image-list" data-talk-image-list hidden></div>
          <div class="pocket-talk-image-bar">
            <label class="pocket-talk-pick" for="pocket-talk-images">${icon("image")}<span>${esc(t("composer.addImages"))}</span></label>
            <input class="pocket-talk-file" id="pocket-talk-images" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple tabindex="-1">
          </div>
        </div>
        <div class="pocket-talk-image-status" data-talk-image-status hidden role="status" aria-live="polite"></div>
        <div class="pocket-talk-message" role="alert" hidden></div>
        <div class="pocket-talk-bottom">
          <span class="pocket-talk-save" role="status"></span>
          <button type="submit" class="pocket-talk-submit">${esc(t("composer.publish"))} ${icon("arrow")}</button>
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
      setSave(okay ? t("composer.savedAt", { time: new Date().toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit" }) }) : t("composer.saveFailed"));
      return okay;
    };
    const queueSave = () => {
      if (busy) return; dirty = true; message.hidden = true; title.removeAttribute("aria-invalid"); body.removeAttribute("aria-invalid");
      setSave(t("composer.saving")); clearTimeout(timer); timer = setTimeout(save, 650);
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
        const img = document.createElement("img"); img.src = `data:${asset.mimeType};base64,${asset.base64}`; img.alt = t("composer.attachedAlt", { index: index + 1 }); img.width = 62; img.height = 62; img.draggable = false;
        const remove = document.createElement("button"); remove.type = "button"; remove.className = "pocket-talk-image-remove"; remove.dataset.removeTalkImage = asset.name; remove.setAttribute("aria-label", t("composer.removeImageAria", { name: asset.name })); remove.title = t("composer.removeImageTitle"); remove.innerHTML = icon("close");
        item.append(img, remove); imageList.append(item);
      });
      imageList.hidden = model.assets.length === 0;
    };
    const addImages = async (files) => {
      if (busy || imageWorking || successLock) return;
      const list = Array.from(files || []); if (!list.length) return;
      if (list.length + model.assets.length > MAX_N) { setImageMsg(t("composer.maxImages", { max: MAX_N }), "error"); fileInput.value = ""; return; }
      setImageBusy(true); setImageMsg(t("composer.readingImages"), "busy");
      let total = model.assets.reduce((n, a) => n + a.size, 0), added = 0, optimizedCount = 0, error = "";
      for (const file of list) {
        try {
          const parsed = await readImage(file);
          if (total + parsed.size > MAX_ALL) throw new Error(t("composer.totalTooLarge"));
          const stem = String(file.name || "image").replace(/\.[^.]+$/, "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "image";
          let name = `${stem}.${parsed.ext}`, n = 2;
          while (model.assets.some((a) => a.name === name)) { name = `${stem}-${n}.${parsed.ext}`; n++; }
          model.assets.push({ name, mimeType: parsed.mimeType, size: parsed.size, base64: parsed.base64 });
          total += parsed.size; added++; if (parsed.optimized) optimizedCount++; renderImages(); insertImageRef(name);
        } catch (e) { error = String(e.message || e); }
      }
      fileInput.value = ""; setImageBusy(false); renderImages();
      if (added) queueSave();
      const doneText = added ? t("composer.addedImages", { count: added, note: optimizedCount ? t("composer.noteWebp") : t("composer.noteGif") }) : "";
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
      if (still) setImageMsg(t("composer.removedStillReferenced", { name }), "error");
      const pick = $(".pocket-talk-pick", mount); if (pick) pick.focus(); else submit.focus();
    });
    $("[data-compose-close]", mount).addEventListener("click", () => {
      if (busy) return; if (dirty) save(); window.removeEventListener("beforeunload", onUnload);
      mount.innerHTML = `<div class="pocket-talk-reopen"><button type="button">${esc(t("composer.writeTalk"))}</button></div>`;
      const reopen = $(".pocket-talk-reopen button", mount);
      if (reopen) reopen.addEventListener("click", () => { renderForm(); });
    });

    // ---- verification panel (same behaviour as /admin) ----
    const fmtTime = (date = new Date()) => date.toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
    function createVerifyPanel() {
      const wrap = document.createElement("div");
      wrap.className = "pocket-verify";
      wrap.innerHTML = `<div class="pocket-verify-head"><strong>${esc(t("composer.verifyTitle"))}</strong><span class="pocket-verify-state is-pending" data-verify-state><span class="pocket-talk-spinner" aria-hidden="true"></span>${esc(t("composer.verifying"))}</span></div><ul class="pocket-verify-list" data-verify-list></ul><div class="pocket-verify-foot"><span data-verify-time>${esc(waitText())}</span><button type="button" data-verify-again>${icon("refresh")}${esc(t("composer.verifyAgain"))}</button></div>`;
      return wrap;
    }
    const VERIFY_MAX_TRIES = 45;
    async function runVerify(panel, verifyId) {
      if (panel._running) return; panel._running = true;
      const state = $("[data-verify-state]", panel), list = $("[data-verify-list]", panel), time = $("[data-verify-time]", panel), again = $("[data-verify-again]", panel);
      state.className = "pocket-verify-state is-pending"; state.innerHTML = `<span class="pocket-talk-spinner" aria-hidden="true"></span>${esc(t("composer.verifying"))}`;
      again.disabled = true; time.textContent = waitText();
      let result;
      try { result = await call(urls.verify, { method: "POST", body: { id: verifyId }, timeout: 45000 }); }
      finally { panel._running = false; again.disabled = false; }
      if (!result.ok || result.data?.ok === false) {
        panel._tries = 0;
        state.className = "pocket-verify-state is-failed"; state.textContent = t("composer.verifyIncomplete");
        const msg = needsLogin(result) ? t("composer.sessionExpired") : requestErrorText(result);
        list.innerHTML = `<li class="pocket-verify-item is-fail"><span class="pocket-verify-mark">!</span><span><span class="pocket-verify-label">${esc(msg)}</span></span></li>`;
        time.textContent = t("composer.checkedAt", { time: fmtTime() }); return;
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
          state.className = "pocket-verify-state is-pending"; state.innerHTML = `<span class="pocket-talk-spinner" aria-hidden="true"></span>${esc(remoteMode ? t("composer.buildingDeploying") : t("composer.rebuilding"))}`;
          time.textContent = t("composer.progress", { wait: waitText(), n: panel._tries, time: fmtTime() });
          panel._timer = setTimeout(() => { if (panel.isConnected) runVerify(panel, verifyId); }, 4000);
        } else {
          state.className = "pocket-verify-state is-failed"; state.textContent = t("composer.timedOut");
          time.textContent = t("composer.timedOutDetail", { time: fmtTime() });
        }
        return;
      }
      clearTimeout(panel._timer);
      panel._tries = 0;
      if (data.verified) { state.className = "pocket-verify-state is-passed"; state.textContent = t("composer.allPassed"); }
      else { state.className = "pocket-verify-state is-failed"; state.textContent = t("composer.needsAttention"); }
      time.textContent = t("composer.checkedSummary", { time: fmtTime(), count: checks.length });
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
        message.textContent = t("composer.demoBlocked");
        message.hidden = false;
        return;
      }
      const clean = (v) => String(v).replace(/\r\n?/g, "\n");
      const titleText = clean(title.value).trim(), bodyText = clean(body.value).trim();
      let problem = "", bad = null;
      const refs = new Set();
      if (Array.from(titleText).length < 2 || Array.from(titleText).length > 90 || /[\u0000-\u001f\u007f]/.test(titleText)) { problem = t("composer.titleInvalid"); bad = title; }
      else if (Array.from(bodyText).length < 2 || Array.from(bodyText).length > 5000) { problem = t("composer.bodyInvalid"); bad = body; }
      else if (/\{\{[<%]/.test(bodyText) || bodyText.includes("\u0000") || /^\s{0,3}#{1,6}\s/m.test(bodyText)) { problem = t("composer.bodyMarkdownInvalid"); bad = body; }
      else {
        for (const m of bodyText.matchAll(/!\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)\n]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g)) {
          const dest = m[1].replace(/^<|>$/g, "");
          if (/^https?:\/\//i.test(dest)) continue;
          const name = dest.replace(/^\.\//, "");
          if (!model.assets.some((a) => a.name === name)) { problem = t("composer.imageRefMissing", { name: dest }); bad = body; break; }
          refs.add(name);
        }
        if (!problem && !refs.size && bodyText.replace(/[\s#>*_`.!?~\-—\[\]()]/g, "").length === 0) { problem = t("composer.bodyEmpty"); bad = body; }
      }
      if (problem) { message.textContent = problem; message.hidden = false; bad.setAttribute("aria-invalid", "true"); bad.focus(); return; }
      model.title = titleText; model.body = bodyText;
      const payload = { mode: "talk", title: titleText, body: bodyText, language: lang, assets: model.assets.map((a) => ({ name: a.name, contentBase64: a.base64 })), imageReferences: [...refs] };
      save(); busy = true; setImageBusy(true); submit.disabled = true;
      submit.innerHTML = `<span class="pocket-talk-spinner" aria-hidden="true"></span>${esc(t("composer.publishing"))}`; setSave(t("composer.submitting")); resultBox.hidden = true;
      let result;
      try { result = await call(urls.talk, { method: "POST", body: payload, timeout: 90000 }); } finally {
        busy = false; setImageBusy(false); submit.disabled = false;
        submit.innerHTML = `${esc(t("composer.publish"))} ${icon("arrow")}`;
      }
      if (needsLogin(result)) {
        message.innerHTML = `${esc(t("composer.sessionExpiredSaved"))} <a href="${esc(urls.admin)}">${esc(t("composer.goLogin"))}</a>`;
        message.hidden = false; setSave(t("composer.notPublishedDraft")); return;
      }
      if (result.ok && result.data?.ok && result.data.post) { success(result.data); return; }
      const reason = requestErrorText(result);
      message.textContent = reason; message.hidden = false; setSave(t("composer.notPublishedDraft"));
    }

    function persistCleared() { model = { title: "", body: "", language: lang, assets: [] }; try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ } storeImages("clear"); }
    function success(data) {
      const post = data.post; persistCleared(); successLock = true;
      title.value = ""; body.value = ""; model = { title: "", body: "", language: lang, assets: [] }; renderImages();
      message.hidden = true; setImageMsg("");
      const link = safeUrl(post.url);
      const deployText = data.deployment?.message || (remoteMode ? t("composer.deployRemote") : t("composer.deployLocal"));

      resultBox.className = "pocket-talk-result";
      resultBox.innerHTML = `<strong>${icon("check")} ${esc(t("composer.publishedTitle"))}</strong><p>${esc(deployText)}${post.commitSha ? ` <span class="pocket-talk-commit">${esc(t("composer.commitLabel"))} ${esc(String(post.commitSha).slice(0, 7))}</span>` : ""}</p><p class="pocket-talk-result-link"><a href="${esc(link)}">${esc(t("composer.reload"))} ${icon("arrow")}</a></p><div data-verify-slot></div>`;
      resultBox.hidden = false; submit.textContent = t("composer.publishedButton"); submit.disabled = true;
      setSave(t("composer.publishedCleared"));
      window.removeEventListener("beforeunload", onUnload);
      const slot = $("[data-verify-slot]", resultBox);
      if (data.verifyId) attachVerify(slot, data.verifyId);
      else slot.innerHTML = `<p>${esc(t("composer.noVerifyId"))}</p>`;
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
