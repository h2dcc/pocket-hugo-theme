/**
 * pocket-studio · Cloudflare Access identity gate + GitHub App token broker.
 *
 * The site is static; Cloudflare Access protects /admin and /admin/* with
 * GitHub as the identity provider. This Worker sits on the same zone route
 * (/admin/api/*) and does only two things:
 *
 *   GET  /admin/api/session
 *        Verify the Cf-Access-Jwt-Assertion header (RS256 against the team's
 *        Access certs, issuer and AUD) and return the signed-in author.
 *
 *   POST /admin/api/github-token   (header: x-pocket-studio: 1)
 *        Same verification, then mint a 1-hour GitHub App installation token
 *        (Contents: write, Actions: read for the installed repository only).
 *        Tokens are cached in memory per isolate until shortly before expiry.
 *
 * Access itself performs the GitHub login and the single-author policy; this
 * Worker never handles GitHub user OAuth, never stores anything, and never
 * returns a long-lived credential. Requests without a valid Access JWT are
 * rejected even if the Access route were misconfigured.
 *
 * Environment (wrangler.toml [vars] / `wrangler secret put`):
 *   ACCESS_TEAM_DOMAIN   e.g. "your-team.cloudflareaccess.com" (or team name)
 *   ACCESS_AUD           Access application Audience (AUD) tag
 *   ALLOWED_EMAILS       comma separated Access emails allowed to write
 *   APP_ID               GitHub App ID
 *   APP_INSTALLATION_ID  GitHub App installation ID (repository installation)
 *   APP_PRIVATE_KEY_B64  base64 of the App private key PEM (secret)
 *   APP_PRIVATE_KEY      alternative: PEM text directly (secret)
 *   GITHUB_REPO          optional, returned to the client for display
 *
 * Local development only (never set in production):
 *   DEV_BYPASS = "1" + DEV_EMAIL + DEV_ORIGINS in .dev.vars; ignored unless
 *   the request hostname is localhost / 127.0.0.1.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ACCESS_CERT_TTL_MS = 60 * 60 * 1000;
const APP_JWT_LIFETIME_SEC = 9 * 60;
const APP_JWT_BACKDATE_SEC = 30;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const DEFAULT_DEV_ORIGINS = "http://localhost:1313,http://127.0.0.1:1313";

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

// ---- encoding helpers ------------------------------------------------------

function concatBytes(...chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const cleaned = String(value || "").replace(/\s+/g, "");
  const binary = atob(cleaned);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function b64urlEncode(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlEncodeText(text) {
  return b64urlEncode(encoder.encode(text));
}

function b64urlDecodeBytes(value) {
  const raw = String(value || "");
  const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return base64ToBytes(padded);
}

function b64urlDecodeJson(value) {
  return JSON.parse(decoder.decode(b64urlDecodeBytes(value)));
}

function safeBase64DecodeText(value) {
  try {
    return decoder.decode(base64ToBytes(value));
  } catch {
    return "";
  }
}

// ---- PEM / PKCS#8 (GitHub App keys are usually PKCS#1 PEM) -----------------

function derLength(length) {
  if (length < 0x80) return Uint8Array.of(length);
  const parts = [];
  let n = length;
  while (n > 0) {
    parts.unshift(n & 0xff);
    n >>= 8;
  }
  return Uint8Array.of(0x80 | parts.length, ...parts);
}

function derTlv(tag, content) {
  return concatBytes(Uint8Array.of(tag), derLength(content.length), content);
}

/** Wrap a PKCS#1 RSAPrivateKey DER in a PKCS#8 PrivateKeyInfo envelope. */
function pkcs1ToPkcs8(pkcs1Der) {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  // AlgorithmIdentifier: rsaEncryption (1.2.840.113549.1.1.1) + NULL
  const algorithm = Uint8Array.of(
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  );
  const octet = derTlv(0x04, pkcs1Der);
  return derTlv(0x30, concatBytes(version, algorithm, octet));
}

function readPrivateKeyPem(env) {
  const candidates = [env.APP_PRIVATE_KEY_B64, env.APP_PRIVATE_KEY].filter((value) => typeof value === "string" && value.trim());
  for (const candidate of candidates) {
    const direct = candidate.replace(/\\n/g, "\n").trim();
    if (direct.includes("-----BEGIN")) return direct;
    const decoded = safeBase64DecodeText(candidate).replace(/\\n/g, "\n").trim();
    if (decoded.includes("-----BEGIN")) return decoded;
  }
  throw new HttpError(500, "WORKER_MISCONFIGURED", "Worker 缺少 APP_PRIVATE_KEY_B64（GitHub App 私钥）配置。");
}

function parsePrivateKeyDer(pem) {
  const match = String(pem).match(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----([\s\S]*?)-----END \1-----/);
  if (!match) throw new HttpError(500, "WORKER_MISCONFIGURED", "APP_PRIVATE_KEY 不是有效的 PEM 私钥。");
  const label = match[1];
  const der = base64ToBytes(match[2]);
  if (label === "RSA PRIVATE KEY") return pkcs1ToPkcs8(der);
  if (label === "PRIVATE KEY") return der;
  throw new HttpError(500, "WORKER_MISCONFIGURED", `不支持的私钥格式：${label}（请使用 GitHub App 下载的 RSA 私钥）。`);
}

// ---- caches ---------------------------------------------------------------

let certCache = { url: "", keys: new Map(), expiresAt: 0 };
let signingKeyCache = { source: "", key: null };
const installationTokenCache = new Map();

// ---- Access JWT -----------------------------------------------------------

function accessSettings(env) {
  let team = String(env.ACCESS_TEAM_DOMAIN || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!team) throw new HttpError(500, "WORKER_MISCONFIGURED", "Worker 缺少 ACCESS_TEAM_DOMAIN 配置。");
  if (!team.includes(".")) team = `${team}.cloudflareaccess.com`;
  if (!/^[a-z0-9.-]+$/i.test(team)) throw new HttpError(500, "WORKER_MISCONFIGURED", "ACCESS_TEAM_DOMAIN 格式不正确。");
  const aud = String(env.ACCESS_AUD || env.POLICY_AUD || "").trim();
  if (!aud) throw new HttpError(500, "WORKER_MISCONFIGURED", "Worker 缺少 ACCESS_AUD（Access 应用的 AUD 标签）配置。");
  return {
    issuer: `https://${team}`,
    certsUrl: `https://${team}/cdn-cgi/access/certs`,
    aud,
  };
}

async function loadAccessKeys(certsUrl, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(certsUrl, { headers: { accept: "application/json" } });
  } catch {
    throw new HttpError(502, "ACCESS_CERTS_FAILED", "无法连接 Cloudflare Access 公钥地址。");
  }
  if (!response.ok) throw new HttpError(502, "ACCESS_CERTS_FAILED", `无法获取 Cloudflare Access 公钥（HTTP ${response.status}）。`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new HttpError(502, "ACCESS_CERTS_FAILED", "Cloudflare Access 公钥响应无法解析。");
  }
  const keys = new Map();
  for (const jwk of Array.isArray(payload?.keys) ? payload.keys : []) {
    if (!jwk || jwk.kty !== "RSA" || !jwk.n || !jwk.e) continue;
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      keys.set(String(jwk.kid || `key-${keys.size}`), key);
    } catch {
      // ignore malformed key entries, other keys may still work
    }
  }
  if (!keys.size) throw new HttpError(502, "ACCESS_CERTS_FAILED", "Cloudflare Access 公钥集合为空。");
  certCache = { url: certsUrl, keys, expiresAt: Date.now() + ACCESS_CERT_TTL_MS };
  return keys;
}

async function getAccessKeys(certsUrl, fetchImpl, { force = false } = {}) {
  if (!force && certCache.url === certsUrl && certCache.expiresAt > Date.now() && certCache.keys.size) return certCache.keys;
  return loadAccessKeys(certsUrl, fetchImpl);
}

export async function verifyAccessJwt(token, { issuer, aud, certsUrl, fetchImpl = fetch, now = Date.now() } = {}) {
  const raw = String(token || "").trim();
  const parts = raw.split(".");
  if (parts.length !== 3) throw new HttpError(401, "AUTH_REQUIRED", "缺少有效的 Cloudflare Access 会话，请重新登录。");
  const [headerPart, payloadPart, signaturePart] = parts;
  let header;
  let payload;
  try {
    header = b64urlDecodeJson(headerPart);
    payload = b64urlDecodeJson(payloadPart);
  } catch {
    throw new HttpError(401, "AUTH_REQUIRED", "Cloudflare Access 会话格式无法识别，请重新登录。");
  }
  if (!header || header.alg !== "RS256") throw new HttpError(401, "AUTH_REQUIRED", "Cloudflare Access 会话签名算法不受支持。");
  if (!payload || typeof payload !== "object") throw new HttpError(401, "AUTH_REQUIRED", "Cloudflare Access 会话内容为空。");

  const kid = String(header.kid || "");
  let keys = await getAccessKeys(certsUrl, fetchImpl);
  let key = kid ? keys.get(kid) : null;
  if (!key && keys.size === 1 && !kid) key = [...keys.values()][0];
  if (!key) {
    keys = await getAccessKeys(certsUrl, fetchImpl, { force: true });
    key = kid ? keys.get(kid) : (keys.size === 1 ? [...keys.values()][0] : null);
  }
  if (!key) throw new HttpError(401, "AUTH_REQUIRED", "找不到匹配的 Cloudflare Access 公钥，请重新登录。");

  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      b64urlDecodeBytes(signaturePart),
      encoder.encode(`${headerPart}.${payloadPart}`),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new HttpError(401, "AUTH_REQUIRED", "Cloudflare Access 会话签名校验失败，请重新登录。");

  const nowSec = Math.floor(now / 1000);
  if (typeof payload.exp !== "number" || payload.exp + 30 <= nowSec) {
    throw new HttpError(401, "AUTH_REQUIRED", "Cloudflare Access 登录已过期，请重新登录。");
  }
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + 60) {
    throw new HttpError(401, "AUTH_REQUIRED", "Cloudflare Access 会话尚未生效。");
  }
  if (payload.iss !== issuer) throw new HttpError(401, "AUTH_REQUIRED", "Cloudflare Access 签发方不匹配。");
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(aud)) throw new HttpError(401, "AUTH_REQUIRED", "Cloudflare Access 应用标签不匹配。");
  return payload;
}

function allowedEmails(env) {
  const list = String(env.ALLOWED_EMAILS || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) throw new HttpError(500, "WORKER_MISCONFIGURED", "Worker 缺少 ALLOWED_EMAILS 配置。");
  return list;
}

function isLoopback(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

export async function authenticate(request, env, url, { fetchImpl = fetch, now = Date.now() } = {}) {
  const allowed = allowedEmails(env);
  if (env.DEV_BYPASS === "1" && isLoopback(url.hostname)) {
    const email = String(env.DEV_EMAIL || allowed[0]).trim().toLowerCase();
    return { name: email, email, login: "", dev: true };
  }
  const token = request.headers.get("cf-access-jwt-assertion") || "";
  if (!token) throw new HttpError(401, "AUTH_REQUIRED", "请通过 Cloudflare Access 使用 GitHub 账号登录。");
  const settings = accessSettings(env);
  const payload = await verifyAccessJwt(token, { ...settings, fetchImpl, now });
  const email = String(payload.email || "").trim().toLowerCase();
  if (!email) throw new HttpError(403, "FORBIDDEN_ACCOUNT", "Cloudflare Access 会话中没有邮箱信息，无法确认作者身份。");
  if (!allowed.includes(email)) {
    throw new HttpError(403, "FORBIDDEN_ACCOUNT", `当前登录账号 ${email} 不在写作台允许名单中。`);
  }
  return {
    name: String(payload.name || payload.nickname || email),
    email,
    login: String(payload.login || payload.preferred_username || ""),
    dev: false,
  };
}

// ---- GitHub App installation token ----------------------------------------

async function getSigningKey(env) {
  const pem = readPrivateKeyPem(env);
  if (signingKeyCache.source === pem && signingKeyCache.key) return signingKeyCache.key;
  const der = parsePrivateKeyDer(pem);
  let key;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new HttpError(500, "WORKER_MISCONFIGURED", "无法解析 APP_PRIVATE_KEY，请确认它是 GitHub App 的 RSA 私钥。");
  }
  signingKeyCache = { source: pem, key };
  return key;
}

export async function createGitHubAppJwt(env, { now = Date.now() } = {}) {
  const appId = String(env.APP_ID || "").trim();
  if (!appId) throw new HttpError(500, "WORKER_MISCONFIGURED", "Worker 缺少 APP_ID 配置。");
  const nowSec = Math.floor(now / 1000);
  const header = b64urlEncodeText(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64urlEncodeText(JSON.stringify({
    iat: nowSec - APP_JWT_BACKDATE_SEC,
    exp: nowSec + APP_JWT_LIFETIME_SEC,
    iss: appId,
  }));
  const key = await getSigningKey(env);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64urlEncode(new Uint8Array(signature))}`;
}

export async function mintInstallationToken(env, { fetchImpl = fetch, now = Date.now() } = {}) {
  const appId = String(env.APP_ID || "").trim();
  const installationId = String(env.APP_INSTALLATION_ID || "").trim();
  if (!appId || !installationId) {
    throw new HttpError(500, "WORKER_MISCONFIGURED", "Worker 缺少 APP_ID 或 APP_INSTALLATION_ID 配置。");
  }
  const cacheKey = `${appId}:${installationId}`;
  const cached = installationTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs - TOKEN_REFRESH_MARGIN_MS > now) {
    return { token: cached.token, expiresAt: cached.expiresAtMs, expiresAtIso: cached.expiresAtIso };
  }

  const jwt = await createGitHubAppJwt(env, { now });
  let response;
  try {
    response = await fetchImpl(`https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "pocket-studio-worker",
      },
      body: "{}",
    });
  } catch {
    throw new HttpError(502, "GITHUB_TOKEN_FAILED", "无法连接 GitHub 签发安装令牌，请稍后重试。");
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok || typeof data?.token !== "string" || !data.token) {
    throw new HttpError(
      502,
      "GITHUB_TOKEN_FAILED",
      `GitHub App 令牌签发失败（HTTP ${response.status}），请检查 Worker 的 APP_ID、APP_INSTALLATION_ID 与 APP_PRIVATE_KEY 配置。`,
    );
  }
  const parsedExpiry = Date.parse(data.expires_at || "");
  const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : now + 55 * 60 * 1000;
  const expiresAtIso = new Date(expiresAtMs).toISOString();
  installationTokenCache.set(cacheKey, { token: data.token, expiresAtMs, expiresAtIso });
  return { token: data.token, expiresAt: expiresAtMs, expiresAtIso };
}

// ---- HTTP -----------------------------------------------------------------

function baseHeaders(extra = {}) {
  return {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...extra,
  };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: baseHeaders({ "content-type": "application/json; charset=utf-8", ...extraHeaders }),
  });
}

function errorResponse(error, extraHeaders = {}) {
  if (error instanceof HttpError) {
    return jsonResponse({ ok: false, error: { code: error.code, message: error.message } }, error.status, extraHeaders);
  }
  console.error("pocket-studio worker error:", error);
  return jsonResponse({ ok: false, error: { code: "INTERNAL_ERROR", message: "写作台服务暂时不可用，请稍后重试。" } }, 500, extraHeaders);
}

function devCorsOrigin(request, url, env) {
  if (env.DEV_BYPASS !== "1" || !isLoopback(url.hostname)) return "";
  const origin = request.headers.get("origin") || "";
  if (!origin) return "";
  const allowed = String(env.DEV_ORIGINS || DEFAULT_DEV_ORIGINS)
    .split(",")
    .map((item) => item.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return allowed.includes(origin) ? origin : "";
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const fetchImpl = env.__fetch || fetch;

    const origin = request.headers.get("origin") || "";
    const devOrigin = devCorsOrigin(request, url, env);
    if (origin && origin !== url.origin && !devOrigin) {
      return jsonResponse({ ok: false, error: { code: "ORIGIN_FORBIDDEN", message: "请求来源不被允许。" } }, 403);
    }
    const cors = devOrigin
      ? { "access-control-allow-origin": devOrigin, "access-control-allow-credentials": "true", vary: "Origin" }
      : {};

    if (request.method === "OPTIONS") {
      if (!devOrigin) return jsonResponse({ ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "不支持这个请求方法。" } }, 405);
      return new Response(null, {
        status: 204,
        headers: baseHeaders({
          ...cors,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type, x-pocket-studio",
          "access-control-max-age": "600",
        }),
      });
    }

    try {
      if (pathname === "/admin/api/health" || pathname === "/health") {
        return jsonResponse({ ok: true, service: "pocket-studio", auth: "cloudflare-access" }, 200, cors);
      }

      if (pathname === "/admin/api/session" || pathname === "/session") {
        if (request.method !== "GET") {
          return jsonResponse({ ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "不支持这个请求方法。" } }, 405, cors);
        }
        const user = await authenticate(request, env, url, { fetchImpl });
        return jsonResponse({
          ok: true,
          authenticated: true,
          user: { name: user.name, email: user.email, login: user.login, provider: "github" },
          auth: { mode: "access", provider: "github", via: user.dev ? "dev" : "cloudflare-access" },
        }, 200, cors);
      }

      if (pathname === "/admin/api/github-token" || pathname === "/token") {
        if (request.method !== "POST") {
          return jsonResponse({ ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "不支持这个请求方法。" } }, 405, cors);
        }
        if (request.headers.get("x-pocket-studio") !== "1") {
          return jsonResponse({ ok: false, error: { code: "BAD_REQUEST", message: "缺少写作台请求标识。" } }, 400, cors);
        }
        const user = await authenticate(request, env, url, { fetchImpl });
        const installation = await mintInstallationToken(env, { fetchImpl });
        const repo = String(env.GITHUB_REPO || "").trim();
        return jsonResponse({
          ok: true,
          token: installation.token,
          expiresAt: installation.expiresAtIso,
          ...(repo ? { repository: repo } : {}),
          userEmail: user.email,
        }, 200, cors);
      }

      return jsonResponse({ ok: false, error: { code: "NOT_FOUND", message: "接口不存在。" } }, 404, cors);
    } catch (error) {
      return errorResponse(error, cors);
    }
  },
};
