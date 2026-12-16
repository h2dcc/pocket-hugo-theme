import test from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey } from "node:crypto";
import worker from "../worker/worker.js";

const ORIGIN = "https://example.com";
const TEAM = "example.cloudflareaccess.com";
const AUD = "aud-tag-123";
const encoder = new TextEncoder();

const b64url = (value) => Buffer.from(value).toString("base64url");

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

async function generateRsaPair() {
  return crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
}

function toPem(der, label) {
  const body = Buffer.from(der).toString("base64").match(/.{1,64}/g).join("\n");
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;
}

async function exportKeyPair(pair) {
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return { publicJwk: { kty: publicJwk.kty, n: publicJwk.n, e: publicJwk.e, kid: "test-key" }, pem: toPem(pkcs8, "PRIVATE KEY") };
}

const accessPair = await generateRsaPair();
const appPair = await generateRsaPair();
const attackerPair = await generateRsaPair();
const accessMaterial = await exportKeyPair(accessPair);
const appMaterial = await exportKeyPair(appPair);

async function signJwt(privateKey, header, payload) {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, encoder.encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}

async function makeAccessJwt(overrides = {}, { key = accessPair.privateKey, header = { alg: "RS256", typ: "JWT", kid: "test-key" } } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: `https://${TEAM}`,
    aud: [AUD],
    email: "author@example.com",
    name: "author",
    iat: now,
    exp: now + 3600,
    ...overrides,
  };
  return signJwt(key, header, payload);
}

function makeFetch({ githubStatus = 200, githubBody, certError = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const headers = {};
    for (const [key, value] of Object.entries(init.headers || {})) headers[key.toLowerCase()] = String(value);
    calls.push({ url: target, method: (init.method || "GET").toUpperCase(), headers, body: init.body });
    if (target === `https://${TEAM}/cdn-cgi/access/certs`) {
      if (certError) return json({}, 500);
      return json({ keys: [accessMaterial.publicJwk] });
    }
    if (target.startsWith("https://api.github.com/app/installations/")) {
      if (githubStatus !== 200) return json(githubBody || { message: "Bad credentials" }, githubStatus);
      return json(githubBody || { token: "ghs_test_token", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    throw new TypeError(`unexpected fetch: ${target}`);
  };
  return { fetchImpl, calls, githubCalls: () => calls.filter((call) => call.url.startsWith("https://api.github.com")) };
}

let appCounter = 1000;
function makeEnv(fetchImpl, overrides = {}) {
  appCounter += 1;
  return {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ALLOWED_EMAILS: "author@example.com,alias@example.com",
    APP_ID: String(appCounter),
    APP_INSTALLATION_ID: String(appCounter + 5000),
    APP_PRIVATE_KEY_B64: Buffer.from(appMaterial.pem).toString("base64"),
    GITHUB_REPO: "owner/repo",
    __fetch: fetchImpl,
    ...overrides,
  };
}

function request(path, { token, method = "GET", headers = {}, origin = ORIGIN, base = ORIGIN } = {}) {
  const allHeaders = new Headers(headers);
  if (token) allHeaders.set("cf-access-jwt-assertion", token);
  if (origin) allHeaders.set("origin", origin);
  return new Request(`${base}${path}`, { method, headers: allHeaders });
}

test("session: rejects missing, tampered, expired and wrong-audience Access JWTs", async () => {
  const fake = makeFetch();
  const env = makeEnv(fake.fetchImpl);

  const missing = await worker.fetch(request("/admin/api/session"), env);
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).error.code, "AUTH_REQUIRED");

  const forged = await makeAccessJwt({}, { key: attackerPair.privateKey });
  const badSig = await worker.fetch(request("/admin/api/session", { token: forged }), env);
  assert.equal(badSig.status, 401);

  const expired = await makeAccessJwt({ exp: Math.floor(Date.now() / 1000) - 120 });
  const expiredRes = await worker.fetch(request("/admin/api/session", { token: expired }), env);
  assert.equal(expiredRes.status, 401);
  assert.match((await expiredRes.json()).error.message, /过期/);

  const wrongAud = await makeAccessJwt({ aud: ["another-app-aud"] });
  const wrongAudRes = await worker.fetch(request("/admin/api/session", { token: wrongAud }), env);
  assert.equal(wrongAudRes.status, 401);

  const wrongIss = await makeAccessJwt({ iss: "https://other.cloudflareaccess.com" });
  assert.equal((await worker.fetch(request("/admin/api/session", { token: wrongIss }), env)).status, 401);

  const malformed = await worker.fetch(request("/admin/api/session", { token: "not-a-jwt" }), env);
  assert.equal(malformed.status, 401);
  assert.equal(fake.githubCalls().length, 0);
});

test("session: both allowed emails (primary and GitHub alias) pass; other accounts get 403", async () => {
  const fake = makeFetch();
  const env = makeEnv(fake.fetchImpl);

  for (const email of ["author@example.com", "Alias@Example.com"]) {
    const token = await makeAccessJwt({ email });
    const response = await worker.fetch(request("/admin/api/session", { token }), env);
    assert.equal(response.status, 200, email);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.user.email, email.toLowerCase());
    assert.equal(data.auth.mode, "access");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }

  const strangerToken = await makeAccessJwt({ email: "stranger@example.com" });
  const forbidden = await worker.fetch(request("/admin/api/session", { token: strangerToken }), env);
  assert.equal(forbidden.status, 403);
  const body = await forbidden.json();
  assert.equal(body.error.code, "FORBIDDEN_ACCOUNT");
  assert.match(body.error.message, /stranger@example\.com/);
});

test("github-token: mints an installation token with a signed GitHub App JWT and caches it", async () => {
  const fake = makeFetch({ githubBody: { token: "ghs_install_abc", expires_at: new Date(Date.now() + 3600_000).toISOString() } });
  const env = makeEnv(fake.fetchImpl);
  const token = await makeAccessJwt();

  const unauthorized = await worker.fetch(request("/admin/api/github-token", { method: "POST", token }), env);
  assert.equal(unauthorized.status, 400, "studio header is required");

  const response = await worker.fetch(request("/admin/api/github-token", {
    method: "POST", token, headers: { "x-pocket-studio": "1" },
  }), env);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.token, "ghs_install_abc");
  assert.ok(Date.parse(data.expiresAt) > Date.now());
  assert.equal(data.repository, "owner/repo");

  const githubCalls = fake.githubCalls();
  assert.equal(githubCalls.length, 1);
  assert.equal(githubCalls[0].url, `https://api.github.com/app/installations/${env.APP_INSTALLATION_ID}/access_tokens`);
  assert.equal(githubCalls[0].method, "POST");
  const bearer = githubCalls[0].headers.authorization || "";
  assert.match(bearer, /^Bearer [^.]+\.[^.]+\.[^.]+$/);
  const jwt = bearer.slice("Bearer ".length);
  const [headerPart, payloadPart, signaturePart] = jwt.split(".");
  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  assert.equal(header.alg, "RS256");
  assert.equal(payload.iss, env.APP_ID);
  assert.ok(payload.exp - payload.iat >= 500 && payload.exp - payload.iat <= 600);
  const verified = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    appPair.publicKey,
    Buffer.from(signaturePart, "base64url"),
    encoder.encode(`${headerPart}.${payloadPart}`),
  );
  assert.equal(verified, true, "App JWT signature must verify with the App public key");

  // Second call for the same installation must reuse the in-memory token.
  const again = await worker.fetch(request("/admin/api/github-token", {
    method: "POST", token, headers: { "x-pocket-studio": "1" },
  }), env);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).token, "ghs_install_abc");
  assert.equal(fake.githubCalls().length, 1);
});

test("github-token: also accepts a PKCS#1 RSA PRIVATE KEY PEM", async () => {
  const pkcs1Pem = createPrivateKey({ key: appMaterial.pem, format: "pem" }).export({ type: "pkcs1", format: "pem" });
  assert.match(pkcs1Pem, /BEGIN RSA PRIVATE KEY/);
  const fake = makeFetch({ githubBody: { token: "ghs_pkcs1_token", expires_at: new Date(Date.now() + 3600_000).toISOString() } });
  const env = makeEnv(fake.fetchImpl, { APP_PRIVATE_KEY_B64: Buffer.from(pkcs1Pem).toString("base64") });
  const token = await makeAccessJwt();

  const response = await worker.fetch(request("/admin/api/github-token", {
    method: "POST", token, headers: { "x-pocket-studio": "1" },
  }), env);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).token, "ghs_pkcs1_token");
  assert.equal(fake.githubCalls().length, 1);
});

test("github-token: GitHub failure returns 502 without leaking configuration", async () => {
  const fake = makeFetch({ githubStatus: 401, githubBody: { message: "Bad credentials" } });
  const env = makeEnv(fake.fetchImpl);
  const token = await makeAccessJwt();
  const response = await worker.fetch(request("/admin/api/github-token", {
    method: "POST", token, headers: { "x-pocket-studio": "1" },
  }), env);
  assert.equal(response.status, 502);
  const text = await response.text();
  assert.match(text, /GITHUB_TOKEN_FAILED/);
  assert.ok(!text.includes("BEGIN PRIVATE KEY"));
  assert.ok(!text.includes(env.APP_PRIVATE_KEY_B64));
});

test("origin checks and method guards block cross-site and unknown routes", async () => {
  const fake = makeFetch();
  const env = makeEnv(fake.fetchImpl);
  const token = await makeAccessJwt();

  const evil = await worker.fetch(request("/admin/api/session", { token, origin: "https://evil.example" }), env);
  assert.equal(evil.status, 403);
  assert.equal((await evil.json()).error.code, "ORIGIN_FORBIDDEN");

  const getToken = await worker.fetch(request("/admin/api/github-token", { method: "GET", token }), env);
  assert.equal(getToken.status, 405);

  const postSession = await worker.fetch(request("/admin/api/session", { method: "POST", token }), env);
  assert.equal(postSession.status, 405);

  const missing = await worker.fetch(request("/admin/api/nope", { token }), env);
  assert.equal(missing.status, 404);

  const health = await worker.fetch(request("/admin/api/health"), env);
  assert.equal(health.status, 200);
});

test("dev bypass only applies to loopback hosts and adds dev CORS headers", async () => {
  const fake = makeFetch({ githubBody: { token: "ghs_dev_token", expires_at: new Date(Date.now() + 3600_000).toISOString() } });
  const env = makeEnv(fake.fetchImpl, {
    DEV_BYPASS: "1",
    DEV_EMAIL: "author@example.com",
    DEV_ORIGINS: "http://localhost:1313",
  });

  // Same env on the production hostname must still require Access.
  const prod = await worker.fetch(request("/admin/api/session", { origin: ORIGIN }), env);
  assert.equal(prod.status, 401);

  const base = "http://localhost:8787";
  const devOrigin = "http://localhost:1313";
  const session = await worker.fetch(request("/admin/api/session", { base, origin: devOrigin }), env);
  assert.equal(session.status, 200);
  assert.equal((await session.json()).user.email, "author@example.com");
  assert.equal(session.headers.get("access-control-allow-origin"), devOrigin);
  assert.equal(session.headers.get("access-control-allow-credentials"), "true");

  const preflight = await worker.fetch(new Request(`${base}/admin/api/github-token`, {
    method: "OPTIONS",
    headers: { origin: devOrigin, "access-control-request-method": "POST", "access-control-request-headers": "content-type, x-pocket-studio" },
  }), env);
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers") || "", /x-pocket-studio/);

  const tokenRes = await worker.fetch(request("/admin/api/github-token", {
    method: "POST", base, origin: devOrigin, headers: { "x-pocket-studio": "1" },
  }), env);
  assert.equal(tokenRes.status, 200);
  assert.equal((await tokenRes.json()).token, "ghs_dev_token");

  const otherOrigin = await worker.fetch(request("/admin/api/session", { base, origin: "http://evil.example" }), env);
  assert.equal(otherOrigin.status, 403);
});
