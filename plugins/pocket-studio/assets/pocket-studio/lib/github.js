/**
 * Browser-side GitHub REST client for the pocket-studio plugin.
 *
 * Uses the short-lived GitHub App installation token fetched from the
 * same-origin Worker (kept in memory only by api.js) directly against
 * api.github.com, which supports CORS.
 * - Git Data API: commit text + binary files as ONE atomic commit
 * - Repository contents: read files / list directories at the branch head
 * - Actions: list workflow runs for a commit, dispatch a workflow
 */
import { bytesToBase64, utf8Bytes } from "./images.js";
import { t } from "./i18n.js";

const API_VERSION = "2022-11-28";
const DEFAULT_API_BASE = "https://api.github.com";
const DEFAULT_WEB_BASE = "https://github.com";

export class GitHubError extends Error {
  constructor(message, { status = 502, code = "GITHUB_ERROR", details } = {}) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function encodePath(pathname) {
  return String(pathname).replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
}

async function readError(response) {
  try {
    const text = await response.text();
    try {
      const data = JSON.parse(text);
      return { message: data.message || text, errors: data.errors };
    } catch {
      return { message: text };
    }
  } catch {
    return { message: "" };
  }
}

export class GitHubRepo {
  constructor({
    token = "",
    owner,
    repo,
    branch = "master",
    apiBase = DEFAULT_API_BASE,
    webBase = DEFAULT_WEB_BASE,
    fetchImpl = fetch,
    now = () => Date.now(),
  } = {}) {
    if (!owner || !repo) throw new Error("GitHubRepo: owner/repo is required");
    this.token = token;
    this.owner = owner;
    this.repo = repo;
    this.branch = branch;
    this.apiBase = String(apiBase).replace(/\/+$/, "");
    this.webBase = String(webBase).replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  setToken(token) { this.token = String(token || ""); }

  repoPath(suffix) {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  headers(accept = "application/vnd.github+json") {
    const headers = {
      accept,
      authorization: `Bearer ${this.token}`,
      "x-github-api-version": API_VERSION,
    };
    return headers;
  }

  async rawRequest(pathOrUrl, { method = "GET", body, accept = "application/vnd.github+json", timeout = 30000 } = {}) {
    const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${this.apiBase}${pathOrUrl}`;
    const headers = this.headers(accept);
    const init = { method, headers, cache: "no-store", signal: AbortSignal.timeout(timeout) };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      throw new GitHubError(t("lib.github.unreachable", { reason: error?.message || error }), { status: 0, code: "GITHUB_UNREACHABLE" });
    }
  }

  async request(pathOrUrl, options = {}) {
    const response = await this.rawRequest(pathOrUrl, options);
    if (response.status === 401) {
      const detail = await readError(response);
      throw new GitHubError(detail.message || "Bad credentials", { status: 401, code: "TOKEN_INVALID", details: detail });
    }
    if (!response.ok) {
      const detail = await readError(response);
      throw new GitHubError(detail.message || `HTTP ${response.status}`, { status: response.status, code: "GITHUB_API_ERROR", details: detail });
    }
    if (response.status === 204) return null;
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  // ---- Account -------------------------------------------------------------

  async getUser() {
    return this.request("/user");
  }

  // ---- Git refs / commits / trees -----------------------------------------

  async getBranchHead(branch = this.branch) {
    const data = await this.request(this.repoPath(`/git/ref/heads/${encodePath(branch)}`));
    const sha = data?.object?.sha;
    if (!sha) throw new GitHubError(t("lib.github.headMissing"), { status: 502, code: "GITHUB_REF_MISSING" });
    return sha;
  }

  async getCommit(sha) {
    return this.request(this.repoPath(`/git/commits/${encodeURIComponent(sha)}`));
  }

  async getCommitTreeSha(sha) {
    const commit = await this.getCommit(sha);
    if (!commit?.tree?.sha) throw new GitHubError(t("lib.github.treeMissing"), { status: 502, code: "GITHUB_TREE_MISSING" });
    return commit.tree.sha;
  }

  async createBlob(content) {
    const bytes = typeof content === "string" ? utf8Bytes(content) : content;
    const data = await this.request(this.repoPath("/git/blobs"), {
      method: "POST",
      body: { content: bytesToBase64(bytes), encoding: "base64" },
    });
    return data.sha;
  }

  async createTree({ baseTree, entries }) {
    const data = await this.request(this.repoPath("/git/trees"), {
      method: "POST",
      body: {
        ...(baseTree ? { base_tree: baseTree } : {}),
        tree: entries.map((entry) => ({ path: entry.path, mode: "100644", type: "blob", sha: entry.sha })),
      },
    });
    return data.sha;
  }

  async createCommit({ message, tree, parents, author }) {
    return this.request(this.repoPath("/git/commits"), {
      method: "POST",
      body: { message, tree, parents, ...(author ? { author } : {}) },
    });
  }

  async updateBranch(branch, sha) {
    return this.request(this.repoPath(`/git/refs/heads/${encodePath(branch)}`), {
      method: "PATCH",
      body: { sha, force: false },
    });
  }

  // ---- Repository contents ------------------------------------------------

  async getFileText(filePath, ref) {
    const response = await this.rawRequest(
      this.repoPath(`/contents/${encodePath(filePath)}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`),
      { accept: "application/vnd.github.raw+json" },
    );
    if (response.status === 404) return null;
    if (response.status === 401) throw new GitHubError("Bad credentials", { status: 401, code: "TOKEN_INVALID" });
    if (!response.ok) {
      const detail = await readError(response);
      throw new GitHubError(detail.message || filePath, { status: response.status, code: "GITHUB_READ_FAILED", details: detail });
    }
    return response.text();
  }

  async listDir(dirPath, ref) {
    const response = await this.rawRequest(
      this.repoPath(`/contents/${encodePath(dirPath)}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`),
      { accept: "application/vnd.github+json" },
    );
    if (response.status === 404) return null;
    if (response.status === 401) throw new GitHubError("Bad credentials", { status: 401, code: "TOKEN_INVALID" });
    if (!response.ok) {
      const detail = await readError(response);
      throw new GitHubError(detail.message || dirPath, { status: response.status, code: "GITHUB_READ_FAILED", details: detail });
    }
    const data = await response.json();
    return Array.isArray(data) ? data : null;
  }

  /**
   * Commit files as ONE commit on `branch`. `compute({ headSha, getText, listDir })`
   * returns [{ path, content: string } | { path, bytes: Uint8Array }] and is
   * re-run when another commit landed while building the tree.
   */
  async commitFiles({ message, author, compute, branch = this.branch, maxAttempts = 3 }) {
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const headSha = await this.getBranchHead(branch);
      const files = await compute({
        headSha,
        attempt,
        getText: (filePath) => this.getFileText(filePath, headSha),
        listDir: (dirPath) => this.listDir(dirPath, headSha),
      });
      if (!Array.isArray(files) || files.length === 0) throw new GitHubError(t("lib.github.emptyCommit"), { status: 500, code: "EMPTY_COMMIT" });
      const entries = [];
      for (const file of files) {
        const content = file.content !== undefined ? file.content : file.bytes;
        entries.push({ path: file.path, sha: await this.createBlob(content) });
      }
      const baseTree = await this.getCommitTreeSha(headSha);
      const tree = await this.createTree({ baseTree, entries });
      const commit = await this.createCommit({ message, tree, parents: [headSha], author });
      try {
        await this.updateBranch(branch, commit.sha);
      } catch (error) {
        if (error instanceof GitHubError && (error.status === 422 || error.status === 409) && attempt < maxAttempts) {
          lastError = error;
          continue;
        }
        throw error;
      }
      return {
        commitSha: commit.sha,
        commitUrl: commit.html_url || `${this.webBase}/${this.owner}/${this.repo}/commit/${commit.sha}`,
        branch,
        paths: files.map((file) => file.path),
      };
    }
    throw lastError || new GitHubError(t("lib.github.commitConflict"), { status: 409, code: "GITHUB_COMMIT_CONFLICT" });
  }

  // ---- Actions ------------------------------------------------------------

  async listWorkflowRunsForCommit(sha) {
    const data = await this.request(this.repoPath(`/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=30`));
    return Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
  }

  async dispatchWorkflow(workflowFile, ref = this.branch) {
    return this.request(this.repoPath(`/actions/workflows/${encodePath(workflowFile)}/dispatches`), {
      method: "POST",
      body: { ref },
    });
  }
}
