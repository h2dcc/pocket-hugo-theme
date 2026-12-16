/**
 * GitHub-backed store for the browser studio.
 *
 * savePost / saveTalk turn one publish action into one atomic commit on the
 * configured branch, which triggers the site's GitHub Actions build & deploy
 * workflow. `verify` reports the workflow run state and checks the live page
 * once deployment succeeds (only when the studio and the site share an origin;
 * local previews skip the HTML check but still report the workflow state).
 */
import { StudioError } from "./errors.js";
import { prepareArticle, buildArticleSource, DEFAULT_CATEGORIES } from "./article.js";
import { prepareTalk } from "./talk.js";
import { prepareImages, prepareCover, validateArticleImages, replaceImageRefs, uniqueName, MAX_IMAGES } from "./images.js";
import { t } from "./i18n.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normalizeNewlines = (text) => String(text ?? "").replace(/\r\n?/g, "\n");

function htmlHasText(html, text) {
  if (!html || !text) return false;
  const variants = [text, text.replace(/&/g, "&amp;").replace(/</g, "&lt;"), text.replace(/"/g, "&#34;").replace(/'/g, "&#39;")];
  return variants.some((variant) => html.includes(variant));
}

function buildTalkSource(source, talk, language) {
  const section = `## ${talk.title}\n\n> ${talk.time}\n\n${talk.body}\n`;
  const fm = source.match(/^---\n[\s\S]*?\n---(?:\n|$)/);
  if (fm) {
    const prefix = fm[0].replace(/\n+$/, "");
    const remainder = source.slice(fm[0].length).replace(/^\n+/, "").replace(/\s+$/, "");
    return `${prefix}\n\n${section}${remainder ? `\n${remainder}\n` : ""}`;
  }
  if (language === "en") throw new StudioError("TALK_PAGE_INVALID", 500, t("lib.store.talkPageMissingFrontMatter"));
  const old = source.trim();
  return `---\nlayout: "talk"\ntitle: "说说"\nslug: "talks"\n---\n\n${section}${old ? `\n${old}\n` : ""}`;
}

export class GitHubStore {
  constructor({
    github,
    branch = "master",
    siteBaseUrl = "",
    categories = DEFAULT_CATEGORIES,
    authorName = "Author",
    authorEmail = "pocket-studio@users.noreply.github.com",
    deployWorkflow = "deploy.yml",
    fetchImpl = fetch,
    locationOrigin = "",
    runGraceMs = 150000,
    now = () => Date.now(),
  } = {}) {
    if (!github) throw new Error("GitHubStore: github client is required");
    this.github = github;
    this.branch = branch;
    this.siteBaseUrl = String(siteBaseUrl || "").replace(/\/+$/, "");
    this.categories = [...categories];
    this.authorName = authorName;
    this.authorEmail = authorEmail;
    this.deployWorkflow = deployWorkflow;
    this.fetchImpl = fetchImpl;
    this.locationOrigin = String(locationOrigin || "").replace(/\/+$/, "");
    this.runGraceMs = runGraceMs;
    this.now = now;
  }

  commitAuthor() {
    return { name: this.authorName, email: this.authorEmail, date: new Date(this.now()).toISOString() };
  }

  deploymentInfo() {
    return {
      triggered: true,
      mode: "actions",
      status: 202,
      message: t("lib.store.deployCommitted"),
    };
  }

  /** Live HTML checks need same-origin access; pure-static previews are cross-origin. */
  canReadSite() {
    if (!this.siteBaseUrl || !this.locationOrigin) return false;
    try { return new URL(this.siteBaseUrl).origin === new URL(this.locationOrigin).origin; } catch { return false; }
  }

  // ---- Publishing ---------------------------------------------------------

  async savePost(input) {
    const now = new Date(this.now());
    const article = prepareArticle(input, { categories: this.categories, now });
    const bundleRel = article.bundle;
    const images = prepareImages(input.assets, { prefixPath: `post/${article.dir}`, max: MAX_IMAGES });
    validateArticleImages(article.body, images);
    if (input.imageReferences != null && (!Array.isArray(input.imageReferences) || input.imageReferences.some((name) => !images.some((image) => image.name === name)))) {
      throw new StudioError("VALIDATION_ERROR", 422, t("lib.store.imagesMismatch"), { field: "assets" });
    }
    const cover = prepareCover(input.cover);
    let coverName = "";
    let coverFile = null;
    if (cover) {
      const sameName = images.find((image) => image.name === cover.name);
      if (sameName && sameName.contentBase64 === cover.contentBase64) {
        coverName = sameName.name;
      } else {
        const taken = new Set(images.map((image) => image.name.toLowerCase()));
        if (sameName) {
          taken.add(cover.name.toLowerCase());
          coverName = uniqueName(cover.name.replace(/(\.[a-z0-9]+)$/i, "-cover$1"), taken);
        } else {
          coverName = cover.name;
        }
        coverFile = { ...cover, name: coverName };
      }
    }
    const source = buildArticleSource(article, coverName);
    const files = [
      { path: `${bundleRel}/index.md`, content: source },
      ...images.map((image) => ({ path: `${bundleRel}/${image.name}`, bytes: image.bytes })),
      ...(coverFile ? [{ path: `${bundleRel}/${coverFile.name}`, bytes: coverFile.bytes }] : []),
    ];
    const result = await this.github.commitFiles({
      branch: this.branch,
      message: `publish: ${article.slug}`,
      author: this.commitAuthor(),
      compute: async ({ listDir }) => {
        const existing = await listDir(bundleRel);
        if (existing) throw new StudioError("SLUG_EXISTS", 409, t("lib.store.slugExists"), { field: "slug" });
        return files;
      },
    });
    const post = {
      mode: "post", title: article.title, slug: article.slug, url: article.url, path: article.path,
      category: article.category, tags: article.tags, description: article.description, date: article.date,
      readingTime: article.readingTime, imageCount: images.length, imageNames: images.map((image) => image.name),
      cover: coverName || null, saved: true,
      commitSha: result.commitSha, commitUrl: result.commitUrl,
    };
    const record = {
      kind: "post", slug: article.slug, title: article.title, url: article.url, coverName: coverName || "",
      imageNames: post.imageNames, path: article.path, commitSha: result.commitSha, commitUrl: result.commitUrl,
    };
    return { post, record };
  }

  async saveTalk(input) {
    const now = new Date();
    const baseTalk = prepareTalk(input, { language: input?.language, now });
    let final = null;
    const result = await this.github.commitFiles({
      branch: this.branch,
      message: `talk: ${baseTalk.title}`,
      author: this.commitAuthor(),
      compute: async ({ getText, listDir }) => {
        const talk = { ...baseTalk };
        const assets = prepareImages(input.assets, { prefixPath: "page/talks", max: MAX_IMAGES });
        validateArticleImages(talk.body, assets);
        if (input.imageReferences != null && (!Array.isArray(input.imageReferences) || input.imageReferences.some((name) => !assets.some((image) => image.name === name)))) {
          throw new StudioError("VALIDATION_ERROR", 422, t("lib.store.imagesMismatch"), { field: "assets" });
        }
        const entries = (await listDir("content/page/talks")) || [];
        const taken = new Set(entries.map((entry) => String(entry.name || "").toLowerCase()));
        const mapping = {};
        for (const asset of assets) {
          const next = uniqueName(asset.name, taken);
          if (next !== asset.name) {
            mapping[asset.name] = next;
            asset.name = next;
          }
          taken.add(asset.name.toLowerCase());
        }
        talk.body = replaceImageRefs(talk.body, mapping);
        validateArticleImages(talk.body, assets);
        const remoteSource = await getText(talk.file);
        if (remoteSource == null && talk.language === "en") {
          throw new StudioError("TALK_PAGE_MISSING", 500, t("lib.store.talkPageMissing"));
        }
        const nextSource = buildTalkSource(normalizeNewlines(remoteSource || ""), talk, talk.language);
        final = { talk, assets };
        return [
          { path: talk.file, content: nextSource },
          ...assets.map((asset) => ({ path: `content/page/talks/${asset.name}`, bytes: asset.bytes })),
        ];
      },
    });
    const { talk, assets } = final;
    const post = {
      mode: "talk", title: talk.title, slug: talk.anchor, anchor: talk.anchor, url: talk.url, language: talk.language,
      time: talk.time, publishedAt: talk.publishedAt, path: talk.file, imageCount: assets.length,
      imageNames: assets.map((asset) => asset.name), saved: true,
      commitSha: result.commitSha, commitUrl: result.commitUrl,
    };
    const record = {
      kind: "talk", title: talk.title, language: talk.language, url: talk.url, file: talk.file, time: talk.time,
      imageNames: post.imageNames, commitSha: result.commitSha, commitUrl: result.commitUrl,
    };
    return { post, record };
  }

  async triggerDeploy() {
    await this.github.dispatchWorkflow(this.deployWorkflow, this.branch);
    return { triggered: true, mode: "actions", message: t("lib.store.deployDispatched") };
  }

  // ---- Verification -------------------------------------------------------

  async verify(record) {
    if (!record || !["post", "talk"].includes(record.kind)) throw new StudioError("VALIDATION_ERROR", 422, t("lib.store.verifyMissingRecord"));
    if (!record.commitSha) throw new StudioError("VERIFY_NOT_FOUND", 409, t("lib.store.verifyMissingSha"));
    return record.kind === "post" ? this.verifyPost(record) : this.verifyTalk(record);
  }

  async workflowState(record) {
    const runs = await this.github.listWorkflowRunsForCommit(record.commitSha);
    const wanted = String(this.deployWorkflow || "deploy.yml").toLowerCase();
    const wantedStem = wanted.replace(/\.ya?ml$/, "");
    const matching = runs.filter((run) => {
      const path = String(run.path || "").toLowerCase();
      const name = String(run.name || "").toLowerCase();
      return path.endsWith(`/${wanted}`) || path === wanted || name.replace(/[\s_-]+/g, "-") === wantedStem;
    });
    const pool = matching.length ? matching : runs;
    if (!pool.length) return { state: "missing" };
    pool.sort((a, b) => (Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0)) || ((b.run_number || 0) - (a.run_number || 0)));
    const run = pool[0];
    if (run.status !== "completed") return { state: "pending", run };
    if (run.conclusion === "success") return { state: "success", run };
    return { state: "failure", run, conclusion: run.conclusion || "failure" };
  }

  async workflowCheck(record, checks, push) {
    let commit = null;
    try {
      commit = await this.github.getCommit(record.commitSha);
    } catch { commit = null; }
    push("commit", t("lib.check.commit.label"), Boolean(commit), commit ? `${this.branch}@${record.commitSha.slice(0, 7)} · ${record.path || ""}`.trim() : t("lib.check.commit.missing"));
    if (!commit) return { pending: false, deployed: false };

    const workflow = await this.workflowState(record);
    const run = workflow.run;
    const runLabel = run ? t("lib.store.runLabel", { name: run.name || this.deployWorkflow, number: run.run_number ?? "" }).trim() : "";
    if (workflow.state === "success") {
      push("workflow", t("lib.check.workflow.success"), true, `${runLabel}${run.html_url ? ` · ${run.html_url}` : ""}`);
      return { pending: false, deployed: true, run };
    }
    if (workflow.state === "pending") {
      push("workflow", t("lib.check.workflow.pending"), false, t("lib.check.workflow.running", { runLabel, status: run.status }), { pending: true });
      return { pending: true, deployed: false, run };
    }
    if (workflow.state === "missing") {
      const created = Date.parse(commit.committer?.date || commit.author?.date || 0);
      if (created && this.now() - created < this.runGraceMs) {
        push("workflow", t("lib.check.workflow.waiting"), false, t("lib.check.workflow.waitingDetail"), { pending: true });
        return { pending: true, deployed: false };
      }
      push("workflow", t("lib.check.workflow.failed"), false, t("lib.check.workflow.missingDetail", { sha: record.commitSha.slice(0, 7), branch: this.branch }));
      return { pending: false, deployed: false };
    }
    push("workflow", t("lib.check.workflow.failed"), false, t("lib.check.workflow.failedDetail", { runLabel, conclusion: workflow.conclusion, logHint: run.html_url ? t("lib.check.workflow.logHint", { url: run.html_url }) : "" }));
    return { pending: false, deployed: false, run };
  }

  pageUrl(recordUrl) {
    if (!this.siteBaseUrl) return "";
    // Strip the leading slash so sites hosted under a sub-path (e.g. GitHub
    // Pages project sites) resolve inside siteBaseUrl instead of its origin root.
    const target = new URL(String(recordUrl).replace(/^\/+/, ""), `${this.siteBaseUrl}/`);
    target.searchParams.set("_pocket_verify", String(this.now()));
    return target.href;
  }

  async fetchPage(url) {
    try {
      const response = await this.fetchImpl(url, {
        headers: { accept: "text/html,application/xhtml+xml", "cache-control": "no-cache" },
        cache: "no-store",
        credentials: "same-origin",
        signal: AbortSignal.timeout(10000),
      });
      return { ok: response.ok, status: response.status, text: await response.text() };
    } catch {
      return null;
    }
  }

  async pollPage(url, predicate, attempts = 3, intervalMs = 1500) {
    let last = null;
    for (let index = 0; index < attempts; index++) {
      last = await this.fetchPage(url);
      if (last && predicate(last)) return { ok: true, page: last };
      if (index < attempts - 1) await sleep(intervalMs);
    }
    return { ok: false, page: last };
  }

  async coverCheck(record, page, push) {
    if (!record.coverName) {
      push("cover-page", t("lib.check.cover.optional"), true, t("lib.check.cover.skipped"));
      return;
    }
    const pattern = new RegExp(`src="([^"]*${record.coverName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^"]*)"`);
    const match = page.text.match(pattern);
    if (!match) {
      push("cover-page", t("lib.check.cover.label"), false, t("lib.check.cover.notFound", { name: record.coverName }));
      return;
    }
    try {
      const imageUrl = new URL(match[1], `${this.siteBaseUrl}/`).href;
      const response = await this.fetchImpl(imageUrl, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      const bytes = (await response.arrayBuffer()).byteLength;
      const ok = response.ok && contentType.startsWith("image/") && bytes > 0;
      push("cover-page", t("lib.check.cover.label"), ok, ok ? t("lib.check.cover.accessible", { type: contentType, bytes }) : t("lib.check.cover.badStatus", { status: response.status }));
    } catch {
      push("cover-page", t("lib.check.cover.label"), false, t("lib.check.cover.unreachable"));
    }
  }

  async verifyPost(record) {
    const checks = [];
    const push = (id, label, ok, detail, extra = {}) => checks.push({ id, label, ok: Boolean(ok), detail: detail || "", ...extra });
    const stage = await this.workflowCheck(record, checks, push);
    const pending = stage.pending;
    if (stage.deployed) {
      if (!this.canReadSite()) {
        push("page", this.siteBaseUrl ? t("lib.check.page.onlineNoHtml") : t("lib.check.page.postNoSite"), true, this.siteBaseUrl ? t("lib.check.page.crossOriginPost") : t("lib.check.page.noSitePost"));
      } else {
        const url = this.pageUrl(record.url);
        const polled = await this.pollPage(url, (page) => page.ok && htmlHasText(page.text, record.title));
        const page = polled.page;
        const pageOk = Boolean(polled.ok && page?.ok);
        push("page", t("lib.check.page.postLabel"), pageOk, pageOk ? `HTTP ${page.status} · ${url}` : page ? t("lib.check.page.postDetailFail", { status: page.status }) : t("lib.check.page.unreachable"));
        if (pageOk) await this.coverCheck(record, page, push);
      }
    }
    return {
      verified: !pending && checks.every((check) => check.ok),
      pending,
      checks,
      url: record.url,
      checkedAt: new Date().toISOString(),
      workflow: stage.run ? { state: stage.run.status, conclusion: stage.run.conclusion || null, name: stage.run.name || "", runUrl: stage.run.html_url || "" } : null,
    };
  }

  async verifyTalk(record) {
    const checks = [];
    const push = (id, label, ok, detail, extra = {}) => checks.push({ id, label, ok: Boolean(ok), detail: detail || "", ...extra });
    const stage = await this.workflowCheck(record, checks, push);
    const pending = stage.pending;
    if (stage.deployed) {
      if (!this.canReadSite()) {
        push("page", this.siteBaseUrl ? t("lib.check.page.talkNoHtml") : t("lib.check.page.talkNoSite"), true, this.siteBaseUrl ? t("lib.check.page.crossOriginTalk") : t("lib.check.page.noSiteTalk"));
      } else {
        const url = this.pageUrl(record.url);
        const polled = await this.pollPage(url, (page) => page.ok && htmlHasText(page.text, record.title));
        const page = polled.page;
        const pageOk = Boolean(polled.ok && page?.ok);
        push("page", t("lib.check.page.talkLabel"), pageOk, pageOk ? `HTTP ${page.status} · ${url}` : page ? t("lib.check.page.talkDetailFail", { status: page.status }) : t("lib.check.page.unreachable"));
        if (pageOk && record.imageNames?.length) {
          const missingInPage = record.imageNames.filter((name) => !page.text.includes(name));
          push("page-images", t("lib.check.pageImages.label"), missingInPage.length === 0, missingInPage.length === 0 ? t("lib.check.pageImages.ok", { count: record.imageNames.length }) : t("lib.check.pageImages.missing", { names: missingInPage.join(", ") }));
        }
      }
    }
    return {
      verified: !pending && checks.every((check) => check.ok),
      pending,
      checks,
      url: record.url,
      checkedAt: new Date().toISOString(),
      workflow: stage.run ? { state: stage.run.status, conclusion: stage.run.conclusion || null, name: stage.run.name || "", runUrl: stage.run.html_url || "" } : null,
    };
  }
}
