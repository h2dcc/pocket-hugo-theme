/**
 * Browser-side API for the pocket-studio plugin.
 *
 * The public site is static; Cloudflare Access protects /admin and /admin/*
 * with GitHub as the identity provider (single-author email policy). A tiny
 * same-origin Cloudflare Worker (see worker/worker.js) verifies the Access
 * JWT and mints a short-lived GitHub App installation token. This module:
 *  - session: asks the Worker who is signed in (Cloudflare Access identity)
 *  - token  : gets a 1-hour installation token from the Worker (never stored)
 *  - publish: one atomic Git Data API commit on the configured branch, which
 *             triggers the site's GitHub Actions build & deploy workflow
 *  - verify : polls the Actions run for that commit, then checks the live page
 * Drafts stay in this browser (localStorage metadata + IndexedDB image bytes);
 * no GitHub credential is persisted anywhere on the device.
 */
import { StudioError } from "./lib/errors.js";
import { GitHubRepo, GitHubError } from "./lib/github.js";
import { GitHubStore } from "./lib/store.js";
import { t } from "./lib/i18n.js";

const VERIFY_KEY = "pocket-studio-verify-v1";
const AUTH_MODE = { mode: "access", provider: "github" };
const TOKEN_SAFETY_MS = 60 * 1000;

function randomId(bytes = 10) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createClient(config = {}) {
  const storage = config.storage || (typeof localStorage !== "undefined" ? localStorage : null);
  const locationOrigin = config.locationOrigin || (typeof location !== "undefined" ? location.origin : "");
  const fetchImpl = config.fetchImpl || ((...args) => fetch(...args));
  const repoSlug = String(config.repo || "").trim();
  const [owner, repo] = repoSlug.split("/");
  const branch = String(config.branch || "main").trim();
  const workflow = String(config.workflow || "deploy.yml").trim();
  const categories = Array.isArray(config.categories) && config.categories.length ? config.categories : [t("admin.defaultCategory")];
  const authorName = String(config.authorName || "").trim();
  const authorEmail = String(config.authorEmail || "pocket-studio@users.noreply.github.com").trim();
  const siteTitle = String(config.siteTitle || "").trim();
  const siteBaseUrl = String(config.siteBaseUrl || "").trim();
  const workerBase = String(config.workerBase || "").trim().replace(/\/+$/, "");

  if (!owner || !repo) throw new Error(t("api.repoFormat"));

  const github = new GitHubRepo({
    owner, repo, branch,
    apiBase: config.apiBase,
    webBase: config.webBase,
    fetchImpl,
    now: config.now,
  });
  const store = new GitHubStore({
    github, branch, siteBaseUrl, categories, authorName, authorEmail,
    deployWorkflow: workflow,
    fetchImpl,
    locationOrigin,
    now: config.now,
  });

  const memoryRecords = new Map();
  let tokenCache = null;

  // ---- verify-record storage ----------------------------------------------

  function readVerifyMap() {
    try {
      const parsed = JSON.parse(storage?.getItem(VERIFY_KEY) || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  function saveVerifyRecord(id, record) {
    const expiresAt = Date.now() + 2 * 60 * 60 * 1000;
    memoryRecords.set(id, { record, expiresAt });
    try {
      const now = Date.now();
      const map = readVerifyMap();
      for (const [key, entry] of Object.entries(map)) {
        if (!entry || Number(entry.expiresAt) <= now) delete map[key];
      }
      const keys = Object.keys(map);
      if (keys.length >= 20) delete map[keys[0]];
      map[id] = { record, expiresAt };
      storage?.setItem(VERIFY_KEY, JSON.stringify(map));
    } catch { /* non-fatal: the in-memory record still works until reload */ }
  }
  function readVerifyRecord(id) {
    const local = memoryRecords.get(id);
    if (local && local.expiresAt > Date.now()) return local;
    const entry = readVerifyMap()[id];
    if (entry && entry.record && Number(entry.expiresAt) > Date.now()) {
      memoryRecords.set(id, entry);
      return entry;
    }
    return null;
  }

  // ---- result helpers -----------------------------------------------------

  const failure = (status, code, message, field, extra = {}) => ({
    ok: false,
    status,
    data: { ok: false, error: { code, message, ...(field ? { field } : {}) }, ...extra },
  });

  /**
   * The Worker answers with its own Chinese messages (it has no notion of the
   * site language). Map its error codes back to the active UI language here,
   * keeping the original detail where it helps; unknown codes keep their text.
   */
  function localizeWorkerError(error) {
    if (!error || typeof error !== "object") return error;
    const code = String(error.code || "");
    let message = null;
    if (code === "FORBIDDEN_ACCOUNT") {
      const email = typeof error.message === "string" ? error.message.match(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/)?.[0] : "";
      message = email ? t("api.workerForbiddenEmail", { email }) : t("api.workerNoEmail");
    } else if (code === "WORKER_MISCONFIGURED") {
      const detail = typeof error.message === "string" ? error.message.replace(/^Worker\s*/, "").replace(/[。.]$/, "") : "";
      message = detail ? t("api.workerConfigDetail", { detail }) : t("api.workerMisconfigured");
    } else if (code === "GITHUB_TOKEN_FAILED") {
      const status = typeof error.message === "string" ? error.message.match(/HTTP\s+(\d+)/)?.[1] : "";
      message = status ? t("api.workerTokenDetail", { status }) : t("api.workerGithubFailed");
    } else if (code === "ACCESS_CERTS_FAILED") message = t("api.workerCertsFailed");
    else if (code === "INTERNAL_ERROR") message = t("api.workerInternal");
    else if (code === "AUTH_REQUIRED") message = error.message?.includes("过期") ? t("api.authExpired") : t("api.workerAuthRequired");
    else if (code === "METHOD_NOT_ALLOWED") message = t("api.methodNotAllowed");
    else if (code === "ORIGIN_FORBIDDEN") message = t("api.workerOrigin");
    else if (code === "BAD_REQUEST") message = t("api.workerBadRequest");
    else if (code === "NOT_FOUND") message = t("api.endpointNotFound");
    if (!message) {
      if (config.language && !String(config.language).toLowerCase().startsWith("zh")) message = t("api.workerError");
    }
    return message ? { ...error, message } : error;
  }

  const authRequired = (message) => failure(401, "AUTH_REQUIRED", message || t("api.authRequiredDefault"), "", { auth: AUTH_MODE });

  function mapError(error) {
    if (error instanceof StudioError) return failure(error.status || 500, error.code || "ERROR", error.message, error.extra?.field);
    if (error instanceof GitHubError) {
      if (error.status === 401 || error.code === "TOKEN_INVALID") {
        return failure(401, "AUTH_REQUIRED", t("api.tokenExpired"), "", { auth: AUTH_MODE });
      }
      if (error.status === 0 || error.code === "GITHUB_UNREACHABLE") {
        return { ok: false, status: 0, network: true, data: { ok: false, error: { code: "NETWORK_ERROR", message: t("api.githubUnreachable") } } };
      }
      if (error.status === 403) {
        return failure(403, "GITHUB_FORBIDDEN", t("api.githubForbidden", { reason: error.message }));
      }
      if (error.status === 404) {
        return failure(404, "GITHUB_NOT_FOUND", t("api.githubNotFound", { reason: error.message }));
      }
      if (error.status === 409 || error.status === 422) {
        return failure(error.status, "GITHUB_CONFLICT", t("api.githubConflict", { reason: error.message }));
      }
      return failure(502, error.code || "GITHUB_API_ERROR", t("api.githubApiError", { reason: error.message }));
    }
    return failure(500, "INTERNAL_ERROR", t("api.internalError"));
  }

  function studioStatus() {
    return {
      ready: true, githubReady: true, mode: "github", deployMode: "actions", deployReady: true,
      repo: repoSlug, branch, deployWorkflow: workflow,
      categories: [...categories], language: "zh-cn", authorName, siteTitle, missing: [],
    };
  }

  function profile(user) {
    return {
      name: user?.name || user?.email || t("composer.authorFallback"),
      email: user?.email || "",
      login: user?.login || "",
      id: user?.id,
      avatar: user?.avatar || user?.avatar_url || "",
      provider: "github",
    };
  }

  // ---- Worker: session + GitHub App token ---------------------------------

  async function requestWorker(endpoint, { method = "GET", body, headers = {}, timeout = 20000 } = {}) {
    const url = `${workerBase}${endpoint}`;
    const requestHeaders = { accept: "application/json", ...headers };
    const init = {
      method,
      headers: requestHeaders,
      credentials: "include",
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    };
    if (body !== undefined) {
      requestHeaders["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      return {
        ok: false, status: 0, network: true, timedOut: error?.name === "TimeoutError" || error?.name === "AbortError",
        data: { ok: false, error: { code: "NETWORK_ERROR", message: t("api.networkError") } },
      };
    }
    // An Access redirect (unauthenticated session) comes back as an opaque
    // redirect when redirect: "manual" is used in a browser.
    if (response.type === "opaqueredirect") return authRequired(t("api.accessRequired"));

    let text = "";
    try { text = await response.text(); } catch { text = ""; }
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
    if (!payload || typeof payload !== "object") {
      if (response.status === 401 || response.status === 403 || response.ok) {
        return authRequired(t("api.authExpired"));
      }
      return failure(502, "BAD_RESPONSE", t("api.badResponse"));
    }
    if (!response.ok || payload.ok === false) {
      const error = payload.error && typeof payload.error === "object"
        ? payload.error
        : { code: response.status === 401 ? "AUTH_REQUIRED" : "WORKER_ERROR", message: t("api.workerError") };
      const localized = localizeWorkerError(error);
      return {
        ok: false,
        status: response.status,
        data: { ...payload, ok: false, error: localized, ...(localized.code === "AUTH_REQUIRED" ? { auth: AUTH_MODE } : {}) },
      };
    }
    return { ok: true, status: response.status, data: payload };
  }

  async function handleSession(method) {
    if (method !== "GET") return failure(405, "METHOD_NOT_ALLOWED", t("api.methodNotAllowed"));
    const result = await requestWorker("/admin/api/session", { method: "GET", timeout: 15000 });
    if (!result.ok) return result;
    return {
      ok: true, status: 200,
      data: {
        ok: true, authenticated: true,
        user: profile(result.data.user),
        studio: studioStatus(),
        auth: result.data.auth || AUTH_MODE,
      },
    };
  }

  async function getGitHubToken(force = false) {
    if (!force && tokenCache && tokenCache.expiresAt - TOKEN_SAFETY_MS > Date.now()) {
      return { ok: true, token: tokenCache.token };
    }
    const result = await requestWorker("/admin/api/github-token", {
      method: "POST", body: {}, headers: { "x-pocket-studio": "1" }, timeout: 20000,
    });
    if (!result.ok) return result;
    const token = typeof result.data.token === "string" ? result.data.token.trim() : "";
    if (!token) return failure(502, "TOKEN_MISSING", t("api.tokenMissing"));
    const parsedExpiry = Date.parse(result.data.expiresAt || "");
    const maxExpiry = Date.now() + 55 * 60 * 1000;
    const expiresAt = Number.isFinite(parsedExpiry) ? Math.min(parsedExpiry, maxExpiry) : maxExpiry;
    tokenCache = { token, expiresAt };
    return { ok: true, token };
  }

  /** Run a GitHub task with a fresh installation token; retry once on 401. */
  async function withToken(task) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const tokenResult = await getGitHubToken(attempt > 0);
      if (!tokenResult.ok) return tokenResult;
      github.setToken(tokenResult.token);
      try {
        return await task();
      } catch (error) {
        if (attempt === 0 && error instanceof GitHubError && (error.status === 401 || error.code === "TOKEN_INVALID")) {
          tokenCache = null;
          github.setToken("");
          continue;
        }
        throw error;
      }
    }
    return authRequired(t("api.tokenExpired"));
  }

  // ---- endpoints ----------------------------------------------------------

  async function handlePublish(body) {
    if (body?.mode != null && body.mode !== "post") {
      return failure(422, "VALIDATION_ERROR", t("api.publishOnlyPost"), "mode");
    }
    return withToken(async () => {
      const { post, record } = await store.savePost(body);
      const verifyId = randomId();
      saveVerifyRecord(verifyId, record);
      return {
        ok: true, status: 202,
        data: { ok: true, post, verifyId, deployment: store.deploymentInfo(), author: authorName },
      };
    });
  }

  async function handleTalk(body) {
    if (body?.mode != null && body.mode !== "talk") {
      return failure(422, "VALIDATION_ERROR", t("api.publishOnlyTalk"), "mode");
    }
    return withToken(async () => {
      const { post, record } = await store.saveTalk(body);
      const verifyId = randomId();
      saveVerifyRecord(verifyId, record);
      return {
        ok: true, status: 202,
        data: { ok: true, post, verifyId, deployment: store.deploymentInfo(), author: authorName },
      };
    });
  }

  async function handleVerify(body) {
    const id = typeof body?.id === "string" ? body.id : "";
    const entry = id ? readVerifyRecord(id) : null;
    if (!entry) return failure(404, "VERIFY_NOT_FOUND", t("api.verifyNotFound"));
    return withToken(async () => {
      const result = await store.verify(entry.record);
      return { ok: true, status: 200, data: { ok: true, ...result } };
    });
  }

  async function handleDeploy() {
    return withToken(async () => {
      const deployment = await store.triggerDeploy();
      return { ok: true, status: 200, data: { ok: true, deployment: { ...deployment, verifyId: null } } };
    });
  }

  async function request(url, { method = "GET", body } = {}) {
    const verb = String(method || "GET").toUpperCase();
    let pathname;
    try { pathname = new URL(url, "https://pocket-studio.local").pathname.replace(/\/+$/, ""); } catch { pathname = String(url || ""); }
    try {
      if (pathname.endsWith("/admin/api/session")) return await handleSession(verb, body);
      if (pathname.endsWith("/admin/api/publish")) return verb === "POST" ? await handlePublish(body) : failure(405, "METHOD_NOT_ALLOWED", t("api.methodNotAllowed"));
      if (pathname.endsWith("/admin/api/talks")) return verb === "POST" ? await handleTalk(body) : failure(405, "METHOD_NOT_ALLOWED", t("api.methodNotAllowed"));
      if (pathname.endsWith("/admin/api/verify")) return verb === "POST" ? await handleVerify(body) : failure(405, "METHOD_NOT_ALLOWED", t("api.methodNotAllowed"));
      if (pathname.endsWith("/admin/api/deploy")) return verb === "POST" ? await handleDeploy() : failure(405, "METHOD_NOT_ALLOWED", t("api.methodNotAllowed"));
      if (pathname.endsWith("/admin/api/health")) return { ok: true, status: 200, data: { ok: true, mode: "github", auth: "access" } };
      return failure(404, "NOT_FOUND", t("api.endpointNotFound"));
    } catch (error) {
      return mapError(error);
    }
  }

  return { request, studioStatus };
}
