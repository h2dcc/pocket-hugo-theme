import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../assets/pocket-studio/api.js";
import { prepareArticle, buildArticleSource } from "../assets/pocket-studio/lib/article.js";
import { prepareTalk } from "../assets/pocket-studio/lib/talk.js";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    dump: () => Object.fromEntries(map),
  };
}

/**
 * In-memory fake of the same-origin Worker (/admin/api/session and
 * /admin/api/github-token), the GitHub REST endpoints the studio uses, and the
 * live site pages for verification. No network, no server.
 */
function createFakeGitHub() {
  let counter = 0;
  const nextSha = (prefix) => `${prefix}${++counter}`;
  const blobs = new Map();
  const trees = new Map();
  const commits = new Map();
  const files = new Map();
  const runs = [];
  let head = "base-commit";
  let tokenRequests = 0;
  let authState = "ok";
  let expireNext = false;
  const authUser = { name: "Author", email: "author@example.com", login: "", provider: "github" };

  commits.set(head, { sha: head, tree: { sha: "base-tree" }, commit: { committer: { date: new Date().toISOString() } }, committer: { date: new Date().toISOString() } });
  trees.set("base-tree", new Map([
    ["content/page/talks/index.md", { sha: "base-talk", bytes: new TextEncoder().encode("---\nlayout: \"talk\"\ntitle: \"说说\"\n---\n\n## 旧说说\n\n> 2026-12-01 08:00\n\n旧内容。\n") }],
  ]));
  files.set("content/page/talks/index.md", trees.get("base-tree").get("content/page/talks/index.md").bytes);

  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const text = (value, status = 200, type = "text/plain") => new Response(value, { status, headers: { "content-type": type } });

  async function worker(requestUrl, init = {}) {
    const url = new URL(String(requestUrl), "https://example.com");
    const method = (init.method || "GET").toUpperCase();
    const path = url.pathname.replace(/\/+$/, "");
    if (path.endsWith("/admin/api/session")) {
      if (method !== "GET") return json({ ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "不支持这个请求方法。" } }, 405);
      if (authState === "anonymous") return json({ ok: false, error: { code: "AUTH_REQUIRED", message: "请通过 Cloudflare Access 使用 GitHub 账号登录。" } }, 401);
      if (authState === "forbidden") return json({ ok: false, error: { code: "FORBIDDEN_ACCOUNT", message: "当前登录账号不在写作台允许名单中。" } }, 403);
      return json({ ok: true, authenticated: true, user: authUser, auth: { mode: "access", provider: "github" } });
    }
    if (path.endsWith("/admin/api/github-token")) {
      if (method !== "POST") return json({ ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "不支持这个请求方法。" } }, 405);
      if (!init.headers || init.headers["x-pocket-studio"] !== "1") return json({ ok: false, error: { code: "BAD_REQUEST", message: "缺少写作台请求标识。" } }, 400);
      if (authState === "anonymous") return json({ ok: false, error: { code: "AUTH_REQUIRED", message: "请通过 Cloudflare Access 使用 GitHub 账号登录。" } }, 401);
      if (authState === "forbidden") return json({ ok: false, error: { code: "FORBIDDEN_ACCOUNT", message: "当前登录账号不在写作台允许名单中。" } }, 403);
      tokenRequests += 1;
      return json({ ok: true, token: `ghs_token_${tokenRequests}`, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    }
    return json({ ok: false, error: { code: "NOT_FOUND", message: "not found" } }, 404);
  }

  async function github(requestUrl, init = {}) {
    const url = new URL(requestUrl);
    const path = decodeURIComponent(url.pathname);
    const method = (init.method || "GET").toUpperCase();
    const token = String(init.headers?.authorization || "").replace(/^Bearer\s+/i, "");
    if (!/^ghs_token_\d+$/.test(token)) return json({ message: "Bad credentials" }, 401);
    if (expireNext) {
      expireNext = false;
      return json({ message: "Bad credentials" }, 401);
    }
    const body = init.body ? JSON.parse(init.body) : {};

    // Git data API
    if (path.endsWith("/git/ref/heads/main") && method === "GET") return json({ object: { sha: head } });
    if (path.includes("/git/commits/") && method === "GET") {
      const sha = path.split("/git/commits/")[1];
      const commit = commits.get(sha);
      return commit ? json(commit) : json({ message: "Not Found" }, 404);
    }
    if (path.endsWith("/git/blobs") && method === "POST") {
      const sha = nextSha("blob");
      blobs.set(sha, Uint8Array.from(atob(body.content), (c) => c.charCodeAt(0)));
      return json({ sha });
    }
    if (path.endsWith("/git/trees") && method === "POST") {
      const sha = nextSha("tree");
      const base = body.base_tree && trees.get(body.base_tree) ? new Map(trees.get(body.base_tree)) : new Map();
      for (const entry of body.tree || []) base.set(entry.path, { sha: entry.sha });
      trees.set(sha, base);
      return json({ sha });
    }
    if (path.endsWith("/git/commits") && method === "POST") {
      if (body.parents?.[0] !== head) return json({ message: "not a fast forward" }, 422);
      const sha = nextSha("commit");
      const commit = { sha, tree: { sha: body.tree }, message: body.message, author: body.author, parents: body.parents, committer: { date: new Date().toISOString() }, html_url: `https://github.com/author/site/commit/${sha}` };
      commits.set(sha, commit);
      commit.pendingTree = body.tree;
      const failure = String(body.message || "").includes("will-fail");
      runs.unshift({ id: counter, run_number: counter, name: "Hugo CI & Deploy", path: ".github/workflows/deploy.yml", head_sha: sha, status: "in_progress", conclusion: null, created_at: new Date().toISOString(), html_url: `https://github.com/author/site/actions/runs/${counter}`, __failure: failure });
      return json(commit);
    }
    if (path.endsWith("/git/refs/heads/main") && method === "PATCH") {
      const commit = commits.get(body.sha);
      if (!commit || !commit.parents || commit.parents[0] !== head) return json({ message: "Update is not a fast forward" }, 422);
      head = body.sha;
      const entries = trees.get(commit.tree.sha) || new Map();
      for (const [filePath, entry] of entries) {
        if (blobs.has(entry.sha)) files.set(filePath, blobs.get(entry.sha));
        else if (entry.bytes) files.set(filePath, entry.bytes);
      }
      return json({ ref: "refs/heads/main", object: { sha: body.sha } });
    }

    // Contents API
    if (path.includes("/contents/")) {
      const rel = path.split("/contents/")[1];
      const wantRaw = String(init.headers?.accept || "").includes("raw");
      if (files.has(rel)) {
        const bytes = files.get(rel);
        return wantRaw ? text(new TextDecoder().decode(bytes)) : json({ type: "file", name: rel.split("/").pop(), path: rel });
      }
      const dir = rel.replace(/\/+$/, "");
      const children = [...files.keys()].filter((key) => key.startsWith(`${dir}/`));
      if (!children.length) return json({ message: "Not Found" }, 404);
      return json(children.map((key) => ({ type: "file", name: key.slice(dir.length + 1), path: key })));
    }

    // Actions
    if (path.endsWith("/actions/runs") && method === "GET") {
      const sha = url.searchParams.get("head_sha");
      return json({ workflow_runs: runs.filter((run) => !sha || run.head_sha === sha).map(({ __failure, ...rest }) => rest) });
    }
    if (path.includes("/actions/workflows/") && path.endsWith("/dispatches") && method === "POST") return text("", 204);
    return json({ message: `fake GitHub has no route for ${method} ${path}` }, 404);
  }

  function liveSite(requestUrl) {
    const url = new URL(requestUrl);
    if (url.origin !== "https://example.com") return null;
    if (/\.(png|jpg|jpeg|webp|gif)$/i.test(url.pathname)) {
      const bytes = new Uint8Array(atob(PNG_BASE64).split("").map((c) => c.charCodeAt(0)));
      return new Response(bytes, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url.pathname.startsWith("/article/")) {
      const title = [...files.entries()].filter(([key]) => key.startsWith("content/post/")).map(([key, bytes]) => (key.endsWith("/index.md") ? new TextDecoder().decode(bytes) : "")).join("\n");
      const match = title.match(/title: "(.*?)"/);
      const coverMatch = title.match(/image: "([^"]+)"/);
      const heading = match ? match[1] : "";
      const cover = coverMatch ? coverMatch[1] : "";
      return new Response(`<html><head><title>${heading}</title></head><body><h1>${heading}</h1>${cover ? `<img src="https://example.com/article/x/${cover}">` : ""}</body></html>`, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname.startsWith("/talks/")) {
      const talks = new TextDecoder().decode(files.get("content/page/talks/index.md") || new Uint8Array());
      const match = talks.match(/^## (.+)$/m);
      return new Response(`<html><body><h1>${match ? match[1] : ""}</h1><img src="./pic.png"></body></html>`, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response("not found", { status: 404 });
  }

  const fetchImpl = async (requestUrl, init = {}) => {
    const raw = String(requestUrl);
    if (raw.startsWith("https://api.github.com")) return github(raw, init);
    if (raw.startsWith("/admin/api/")) return worker(raw, init);
    const page = liveSite(raw);
    if (page) return page;
    throw new TypeError(`network disabled in tests: ${raw}`);
  };

  return {
    fetchImpl,
    runs,
    files,
    get head() { return head; },
    get tokenRequests() { return tokenRequests; },
    setAuth(state) { authState = state; },
    expireNextRequest() { expireNext = true; },
    completeRuns({ conclusion = "success" } = {}) {
      for (const run of runs) {
        run.status = "completed";
        run.conclusion = run.__failure ? "failure" : conclusion;
      }
    },
  };
}

function makeClient(fake, storage = memoryStorage(), overrides = {}) {
  return createClient({
    repo: "author/site",
    branch: "main",
    workflow: "deploy.yml",
    siteBaseUrl: "https://example.com",
    locationOrigin: "https://example.com",
    categories: ["未分类", "技术", "生活"],
    authorName: "Author",
    siteTitle: "Example Site",
    storage,
    fetchImpl: fake.fetchImpl,
    now: () => Date.parse("2026-12-16T04:00:00.000Z"),
    ...overrides,
  });
}

test("validation: article / talk rules still enforced in the browser modules", () => {
  const article = prepareArticle(
    { title: "测试文章标题", slug: "hello-world", category: "未分类", tags: ["测试"], body: "这是一段足够长的正文内容，用于校验文章可以正常生成。" },
    { now: new Date("2026-12-16T04:00:00.000Z") }
  );
  assert.equal(article.slug, "hello-world");
  assert.equal(article.dir, "2026-12-16-hello-world");
  assert.equal(article.path, "content/post/2026-12-16-hello-world/index.md");
  assert.equal(article.url, "/article/hello-world/");
  const source = buildArticleSource(article, "cover.png");
  assert.match(source, /title: "测试文章标题"/);
  assert.match(source, /image: "cover.png"/);
  assert.throws(() => prepareArticle({ title: "短", category: "生活", body: "太短" }), /标题/);
  assert.throws(() => prepareTalk({ title: "说说", body: "# 不允许的标题" }), /小标题/);
});

test("session: relies on the Cloudflare Access identity returned by the worker", async () => {
  const fake = createFakeGitHub();
  const api = makeClient(fake);

  fake.setAuth("anonymous");
  const anonymous = await api.request("/admin/api/session");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.data.error.code, "AUTH_REQUIRED");

  fake.setAuth("forbidden");
  const forbidden = await api.request("/admin/api/session");
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.data.error.code, "FORBIDDEN_ACCOUNT");

  fake.setAuth("ok");
  const good = await api.request("/admin/api/session");
  assert.equal(good.ok, true);
  assert.equal(good.data.user.email, "author@example.com");
  assert.equal(good.data.studio.mode, "github");
  assert.equal(good.data.studio.repo, "author/site");
  assert.equal(good.data.auth.mode, "access");

  const post = await api.request("/admin/api/session", { method: "POST", body: { token: "x" } });
  assert.equal(post.status, 405);
});

test("publish article: one atomic commit with markdown, images and cover; duplicate slug rejected", async () => {
  const fake = createFakeGitHub();
  const api = makeClient(fake);
  const before = fake.head;
  const result = await api.request("/admin/api/publish", {
    method: "POST",
    body: {
      title: "第一篇文章", slug: "first-post", category: "技术", tags: ["测试"],
      description: "一篇文章的摘要", body: "这是文章正文，包含一张图片：\n\n![配图](pic.png)\n\n以及更多足够长的文字。",
      assets: [{ name: "pic.png", contentBase64: PNG_BASE64 }],
      imageReferences: ["pic.png"],
      cover: { name: "cover.png", contentBase64: PNG_BASE64 },
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result.data));
  assert.equal(result.data.post.path, "content/post/2026-12-16-first-post/index.md");
  assert.equal(result.data.post.cover, "cover.png");
  assert.ok(fake.head !== before);
  assert.equal(fake.tokenRequests, 1, "one installation token is fetched per publish");
  const md = new TextDecoder().decode(fake.files.get("content/post/2026-12-16-first-post/index.md"));
  assert.match(md, /title: "第一篇文章"/);
  assert.match(md, /image: "cover\.png"/);
  assert.match(fake.files.get("content/post/2026-12-16-first-post/index.md").constructor.name, /Uint8Array/);
  assert.ok(fake.files.has("content/post/2026-12-16-first-post/pic.png"));
  assert.ok(fake.files.has("content/post/2026-12-16-first-post/cover.png"));
  assert.match(md, /slug: "first-post"/);
  assert.ok(result.data.verifyId);

  const duplicate = await api.request("/admin/api/publish", {
    method: "POST",
    body: { title: "重复的文章", slug: "first-post", category: "技术", body: "另一段足够长的正文，用来验证重复 slug 会被拒绝。" },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.error.code, "SLUG_EXISTS");
});

test("publish talk: new section prepended, images committed, verify goes pending -> passed", async () => {
  const fake = createFakeGitHub();
  const api = makeClient(fake);
  const result = await api.request("/admin/api/talks", {
    method: "POST",
    body: { title: "今天的说说", body: "随手记一条，附一张图。\n\n![图](pic.png)", language: "zh-cn", assets: [{ name: "pic.png", contentBase64: PNG_BASE64 }], imageReferences: ["pic.png"] },
  });
  assert.equal(result.ok, true, JSON.stringify(result.data));
  const talks = new TextDecoder().decode(fake.files.get("content/page/talks/index.md"));
  assert.match(talks, /## 今天的说说/);
  assert.ok(talks.indexOf("## 今天的说说") < talks.indexOf("## 旧说说"), "new talk must be inserted before the old one");
  assert.ok(fake.files.has("content/page/talks/pic.png"));

  const pending = await api.request("/admin/api/verify", { method: "POST", body: { id: result.data.verifyId } });
  assert.equal(pending.ok, true);
  assert.equal(pending.data.pending, true);
  assert.equal(pending.data.verified, false);

  fake.completeRuns({ conclusion: "success" });
  const done = await api.request("/admin/api/verify", { method: "POST", body: { id: result.data.verifyId } });
  assert.equal(done.ok, true);
  assert.equal(done.data.pending, false);
  assert.equal(done.data.verified, true, JSON.stringify(done.data.checks));
  const ids = done.data.checks.map((check) => check.id);
  assert.deepEqual(ids, ["commit", "workflow", "page", "page-images"]);
  assert.equal(done.data.workflow.conclusion, "success");
});

test("verify: failed workflow is reported instead of passed", async () => {
  const fake = createFakeGitHub();
  const api = makeClient(fake);
  const result = await api.request("/admin/api/publish", {
    method: "POST",
    body: { title: "构建会失败", slug: "will-fail", category: "生活", body: "这篇文章的提交信息包含 will-fail，用于验证工作流失败时的提示。" },
  });
  assert.equal(result.ok, true, JSON.stringify(result.data));
  fake.completeRuns();
  const done = await api.request("/admin/api/verify", { method: "POST", body: { id: result.data.verifyId } });
  assert.equal(done.ok, true);
  assert.equal(done.data.pending, false);
  assert.equal(done.data.verified, false);
  const workflow = done.data.checks.find((check) => check.id === "workflow");
  assert.equal(workflow.ok, false);
  assert.match(workflow.detail, /failure/);
});

test("article verify: live page title and cover image are checked on same origin", async () => {
  const fake = createFakeGitHub();
  const api = makeClient(fake);
  const result = await api.request("/admin/api/publish", {
    method: "POST",
    body: { title: "带封面的文章", slug: "with-cover", category: "生活", body: "带上封面图的正文内容，长度足够通过校验。", cover: { name: "cover.png", contentBase64: PNG_BASE64 } },
  });
  assert.equal(result.ok, true, JSON.stringify(result.data));
  fake.completeRuns({ conclusion: "success" });
  const done = await api.request("/admin/api/verify", { method: "POST", body: { id: result.data.verifyId } });
  assert.equal(done.data.verified, true, JSON.stringify(done.data.checks));
  assert.deepEqual(done.data.checks.map((check) => check.id), ["commit", "workflow", "page", "cover-page"]);
});

test("expired installation token is refreshed once automatically; nothing is persisted in storage", async () => {
  const fake = createFakeGitHub();
  const storage = memoryStorage();
  const api = makeClient(fake, storage);
  fake.expireNextRequest();
  const result = await api.request("/admin/api/publish", {
    method: "POST",
    body: { title: "令牌刷新测试", slug: "token-refresh", category: "生活", body: "第一次请求 GitHub 时模拟令牌过期，客户端应自动重新获取一次并完成提交。" },
  });
  assert.equal(result.ok, true, JSON.stringify(result.data));
  assert.ok(fake.tokenRequests >= 2, "a fresh installation token must be requested after the 401");
  const persisted = JSON.stringify(storage.dump());
  assert.ok(!persisted.includes("ghs_token_"), "GitHub tokens must never be persisted");
  assert.equal(storage.getItem("pocket-studio-token-v2"), null);
});

test("session expiry maps to AUTH_REQUIRED and blocks publishing", async () => {
  const fake = createFakeGitHub();
  const api = makeClient(fake);
  fake.setAuth("anonymous");
  const result = await api.request("/admin/api/publish", {
    method: "POST",
    body: { title: "没有会话", slug: "no-session", category: "生活", body: "访问会话失效时，发布请求应当在获取令牌阶段被拒绝，不向 GitHub 提交任何内容。" },
  });
  assert.equal(result.status, 401);
  assert.equal(result.data.error.code, "AUTH_REQUIRED");
  assert.equal(fake.head, "base-commit");
});

test("cross-origin preview skips live HTML check but still reports workflow success", async () => {
  const fake = createFakeGitHub();
  const api = makeClient(fake, memoryStorage(), { locationOrigin: "http://localhost:1313" });
  const result = await api.request("/admin/api/publish", {
    method: "POST",
    body: { title: "本地预览发布的文章", slug: "local-preview", category: "生活", body: "在本地预览环境发布，跳过线上页面 HTML 检查，只核对提交流水线。" },
  });
  assert.equal(result.ok, true, JSON.stringify(result.data));
  fake.completeRuns({ conclusion: "success" });
  const done = await api.request("/admin/api/verify", { method: "POST", body: { id: result.data.verifyId } });
  assert.equal(done.data.verified, true, JSON.stringify(done.data.checks));
  const page = done.data.checks.find((check) => check.id === "page");
  assert.ok(page && page.ok === true && page.detail.includes("跳过"), JSON.stringify(done.data.checks));
});
