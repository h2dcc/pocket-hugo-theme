# pocket-studio · 独立写作插件（静态站点 + Cloudflare Access + Worker 令牌兑换）

挂载在 `pocket-hugo-theme` 里的可选插件：文章写作台 `/admin/` 与 `/talks/` 页面的说说发布窗口。插件本身不含任何站点/个人配置；所有个性化参数与部署凭据都留在**使用它的站点仓库**和 Cloudflare / GitHub 后台中。

站点仍然是纯静态的（GitHub Pages / Vercel / 任意静态托管 / VPS + nginx 均可）。**登录与账号限制交给 Cloudflare Access**（GitHub 身份源，保护 `/admin` 与 `/admin/*`）；插件只额外带一个单文件、无依赖的 Cloudflare Worker（`worker/worker.js`），负责两件小事：

1. 校验 Access 的 `Cf-Access-Jwt-Assertion`（团队公钥验签 + `iss` + `aud` + 过期时间 + 邮箱白名单）；
2. 用 GitHub App 私钥换一个 **1 小时有效、仅限安装仓库的 installation token** 交给页面，由页面直接调用 GitHub API 提交。

浏览器端没有登录按钮、弹窗或持久化令牌：GitHub 令牌只在内存里短暂存在。

| 环节 | 实现 |
| --- | --- |
| 登录 | 访问 `/admin/` → **Cloudflare Access** 拦截 → GitHub 账号登录；Access 策略只放行站点作者邮箱 |
| 身份校验 | `/admin/` 加载后请求同源 `GET /admin/api/session`；Worker 验签 Access JWT 后返回当前作者 |
| 令牌 | 发布时页面请求 `POST /admin/api/github-token`（同源、`x-pocket-studio: 1`）；Worker 再验一次 Access JWT，用已配置的 **GitHub App** 换 1 小时 installation token（Contents 读写、Actions 只读） |
| 草稿 | 只保存在当前浏览器：文字在 `localStorage`，图片字节在 IndexedDB；关闭页面/断网都不丢，直到点「发布」并成功 |
| 图片 | 上传时在浏览器内解码、缩放到宽度 ≤ 1280px，再按 80% 质量编码为 WebP；GIF 原样保留以保住动画 |
| 发布 | 浏览器直接调用 GitHub Git Data API，把文章（`index.md` + 图片 + 封面）或说说（`index.md` 更新 + 图片）作为**单个 commit** 提交到配置的分支 |
| 构建部署 | 该 commit 触发站点已有的构建工作流，Hugo 构建后按站点现有方式部署 |
| 验证 | 发布后面板每 4 秒轮询：提交存在 → 该提交的 Actions 运行状态 → 成功后核对线上页面标题、封面图、说说图片；工作流失败会显示失败状态与运行链接 |

## 目录结构

```
plugins/pocket-studio/
  layouts/
    admin/studio.html                   /admin/ 写作台页面
    partials/pocket-studio/
      footer-link.html                  首页页脚写作台入口
      talk-composer.html                /talks 页面顶部的说说发布窗口挂载点
  assets/pocket-studio/
    api.js                              浏览器端 API：session / 令牌获取 / publish / talks / verify / deploy
    lib/
      errors.js  images.js  article.js  talk.js   内容校验、front matter/说说 Markdown 生成（可单测）
      optimize-image.js                 浏览器图片优化：WebP 80%、宽 ≤ 1280px、GIF 原样保留
      github.js                         GitHub REST 客户端（Git Data API 原子提交、Contents、Actions）
      store.js                          保存文章/说说、发布后验证的逻辑
    studio.js  studio.css               /admin/ 写作台
    talk-composer.js  composer.css      /talks 说说窗口
  worker/
    worker.js                          Access JWT 校验 + GitHub App 令牌签发（无依赖）
    wrangler.toml                      通用部署模板（占位值，复制/替换后使用）
    .dev.vars.example                  本地调试环境示例（复制成 .dev.vars，不提交）
  tests/
    static-flow.test.mjs               离线测试：会话、令牌刷新、发布、验证
    optimize-image.test.mjs            离线测试：缩放尺寸、WebP 编码、GIF 保留、回退
    worker.test.mjs                    离线测试：Access JWT 验签/拒绝、App JWT、令牌缓存、CORS/Origin
  README.md
```

主题的 `hugo.toml` 已通过 `module.mounts` 挂载插件的 `layouts` 与 `assets`，`layouts/_default/baseof.html`、`layouts/_default/talk.html`、`layouts/partials/site-footer.html` 只保留少量 hook。主题在自身的 `hugo.toml` 里给了整个插件一个默认关闭的总开关：`[params.pocketStudio]` 的 `enabled = false`；站点没有显式设置 `enabled = true`（或只设置了 `repo` 却仍保持 `enabled = false`）时，`/admin/` 只显示「写作台已关闭」的说明，`/talks/` 和页脚不会输出任何插件内容，也不会加载插件的样式与脚本。

## 一、站点配置（`hugo.toml`）

整个功能由主题配置里的一个开关控制，主题默认关闭。把下面的配置写在**站点仓库**的 `hugo.toml`（不要写进主题仓库）即可打开：

```toml
[params.pocketStudio]
  # 功能总开关（主题默认 false）。只有在站点配置里显式设为 true 才会启用写作台与说说窗口
  enabled = true
  # 可选演示模式（默认 false）：不配置后台也能在 /admin/ 与 /talks/ 看到界面，
  # 可以编辑、预览和保存本地草稿，但发布会显示「演示模式」提示，不会发出任何请求
  # demo = true
  # 发布目标仓库与构建工作流（提交到该分支后触发 Actions）
  repo = "your-name/your-site"
  branch = "main"
  workflow = "deploy.yml"
  # 写作台/说说窗口显示与提交使用的作者信息
  authorName = "Your Name"
  authorEmail = "you@example.com"      # 建议用 GitHub noreply 或站点公开邮箱
  categories = ["未分类", "技术", "生活"]
  # 可选：说说窗口头像 URL；不填则使用站点侧栏头像（如已配置）
  # avatar = "/img/avatar.webp"
  # 可选：本地开发时指向 `npx wrangler dev` 的地址；生产留空，走同域 /admin/api/*
  # workerBase = "http://localhost:8787"
  # 可选：线上站点地址，不填取站点 baseURL；用于部署后核对线上页面
  # siteBaseUrl = "https://example.com"
```

这些参数只渲染成页面的 `data-*` 属性，**不包含任何密钥**。

### 演示模式（没有后台时预览界面）

演示站（开源仓库的 `exampleSite/`）没有 Cloudflare Access、Worker 与 GitHub App，它用 `enabled = true` + `demo = true` 让访客能看到 `/admin/` 写作台和 `/talks/` 的说说窗口：

```toml
[params.pocketStudio]
  enabled = true
  demo = true
  authorName = "Pocket Hugo"
  authorEmail = "demo@example.org"
  categories = ["Demo", "Notes", "Writing"]
```

`demo = true` 时：界面顶部会出现「演示模式」提示；`/admin/` 的编辑器可以正常输入、预览、保存本地草稿，点击「发布文章」只显示演示提示；`/talks/` 顶部渲染说说窗口，点击「发布说说」也只显示演示提示。浏览器不会请求 `/admin/api/session`、GitHub 或任何后台地址。去掉 `demo` 并填好 `repo` 与后台配置后，才是真正的发布。

`content/admin/_index.md` 保持如下即可（可按站点语言调整标题/描述）：

```yaml
---
title: "写作台"
type: "admin"
layout: "studio"
url: "/admin/"
description: "站点写作台：验证后发布文章、封面图与图片。"
outputs:
  - HTML
sitemap:
  disable: true
---
```

#### 样式适配

`studio.css` / `composer.css` 直接使用主题的颜色与布局 tokens（`--background`、`--foreground`、`--muted`、`--card`、`--card-muted`、`--border`、`--accent`、`--accent-contrast`、`--danger`、`--shadow` 等），因此会自动跟随主题的全部配色方案、浅色/深色模式与 Minimal 模式（窄栏 720px、暖色卡片、Noto Sans 字体、表单输入样式），无需额外写定制 CSS。`/admin/` 复用主题的站点头部，写作台卡片与 `/talks` 的说说卡片分别对齐主题的 `.article-page` 与 `.post-card--moment`；Minimal 模式浅色下页面底色为纯白。

## 二、前置条件

- 站点域名在 Cloudflare 上开启代理（橙云），Access 与 Worker 路由都依赖它。
- **Cloudflare Access** 应用保护 `example.com/admin` 与 `example.com/admin/*`（替换为你的域名），身份源为 GitHub，策略只允许作者邮箱（可添加多个指向同一 GitHub 账号的邮箱）。
- **GitHub App** 安装到站点仓库，权限：Contents = Read and write、Actions = Read-only（Metadata 自动 Read-only）。记下 App ID、Installation ID，并生成/保存私钥 PEM。

## 三、部署 Worker

需要 Node.js 与 Cloudflare 账号（`npx wrangler login` 浏览器授权即可，免费套餐足够）。

### 1. 准备专属部署配置

`worker/wrangler.toml` 是开源通用模板。请复制为你自己的部署配置（放在站点仓库或本地，不要提交真实参数），并填写：

```toml
name = "pocket-studio"
main = "worker.js"
compatibility_date = "2025-06-01"
workers_dev = false

routes = [{ pattern = "example.com/admin/api/*", zone_name = "example.com" }]

[vars]
ACCESS_TEAM_DOMAIN = "your-team.cloudflareaccess.com"
ACCESS_AUD = "REPLACE_WITH_ACCESS_AUD"
ALLOWED_EMAILS = "author@example.com,author-alias@example.com"
APP_ID = "REPLACE_WITH_APP_ID"
APP_INSTALLATION_ID = "REPLACE_WITH_INSTALLATION_ID"
GITHUB_REPO = "your-name/your-site"
```

- `ACCESS_TEAM_DOMAIN`：Zero Trust → Settings → Custom Pages 里的团队域名（只填团队名时 Worker 会自动补 `.cloudflareaccess.com`）。
- `ACCESS_AUD`：Zero Trust → Access → Applications → 应用 → Overview 的 Application Audience (AUD) Tag。
- `ALLOWED_EMAILS`：允许进入写作台的邮箱，逗号分隔（Worker 再次校验，不盲信 Access 边缘）。

### 2. 写入 GitHub App 私钥 Secret

把 PEM 转成单行 Base64：

```bash
openssl base64 -A -in path/to/private-key.pem
# 或：base64 -w0 path/to/private-key.pem
```

PowerShell：

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("path\to\private-key.pem"))
```

写入 Secret（不会进仓库、不会出现在前端）：

```bash
npx wrangler secret put APP_PRIVATE_KEY_B64 -c path/to/wrangler.toml
```

也可以改用 `npx wrangler secret put APP_PRIVATE_KEY` 直接粘贴完整 PEM；Worker 同时支持 PKCS#8（`BEGIN PRIVATE KEY`）与 PKCS#1（`BEGIN RSA PRIVATE KEY`）。

### 3. 部署并确认路由

```bash
npx wrangler deploy -c path/to/wrangler.toml
```

成功后 Cloudflare 控制台 → Workers Routes 应出现 `example.com/admin/api/*` → `pocket-studio`。Worker 已设 `workers_dev = false`，只能通过站点域名访问。

### 4. 验证

1. 打开 `https://example.com/admin/`（未登录会被 Access 重定向到 GitHub 登录，登录后回到写作台）；应直接看到站点头部与写作台编辑器。
2. 打开 `/talks/`：已登录状态下顶部出现说说窗口；未登录访客看不到（探测 `/admin/api/session` 被 Access 拦截，前端据此不渲染）。
3. 先发一篇测试文章（例如 slug `test-studio`），面板应依次显示：提交到 GitHub → Actions 构建部署 → 线上页面与封面核对 → 全部通过；确认后可手动删除或 revert 该提交。

### 说明与安全边界

- **Access 是第一道门**：`/admin`、`/admin/*` 的未授权请求在 Cloudflare 边缘就被拦截，写作台 HTML/JS 都不会下发。
- **Worker 不盲信 Access 边缘**：即使路由顺序或配置有误，Worker 也会用团队公钥校验 `Cf-Access-Jwt-Assertion` 的 RS256 签名、`iss`、`aud`、`exp`，并再次核对邮箱在 `ALLOWED_EMAILS` 内；缺失或无效一律 401/403，不会签发令牌。Worker 只接受同源 `Origin`（本地调试白名单除外），令牌接口还要求 `x-pocket-studio: 1`。
- **最小权限、短时效**：GitHub App 只安装到站点仓库，令牌 1 小时过期、仅 Contents 读写 + Actions 只读；Worker 内存缓存到期前 5 分钟自动重取，浏览器只放在内存、不写入 `localStorage`。过期或 401 时页面自动重取一次。
- **草稿**：只存本机浏览器（文章 `pocket-studio-draft-v1` + IndexedDB `pocket-studio-assets`；说说 `pocket-talk-draft-v2:<lang>` + IndexedDB `pocket-talk-assets`），不含任何令牌。
- **换托管不影响**：Worker 是挂在站点域名区域路由上的独立 Worker，不依赖源站类型；只要域名仍经 Cloudflare 代理即可。
- **退出/收回访问**：在 Cloudflare Access 清除会话（或等会话过期）即可；写权限来自 GitHub App，随时可在 GitHub 撤销 App 安装或删除私钥。

## 四、写作与发布

- **文章**：`/admin/`（或首页页脚写作台入口；页面复用站点头部与页脚）→ Access 登录 → 填标题、栏目、slug、摘要、标签、封面图与正文（支持 Markdown 预览、正文图片、封面图）→ 草稿自动保存在浏览器（也可点「存储为草稿」手动保存）→ 点「发布文章」，并在 6 秒内再次点击确认发布。发布后写入 `content/post/<YYYY-MM-DD>-<slug>/index.md`（当前北京日期前缀，与站点原有文章目录结构一致；文章 URL 仍为 `/article/<slug>/`），正文图片、封面图存入同一目录并作为一次 commit 提交；若该日期目录已存在会返回冲突并提示换 slug。
- **说说**：Access 已登录后打开 `/talks/`，页面顶部出现「写一条说说」窗口；发布时把新说说以 `## 标题` + 时间戳插到 `content/page/talks/index.md` 最前面（英文页面对应 `index.en.md`），图片存入同目录，也是一次 commit。未登录的访客看不到说说窗口。
- **图片优化**：文章正文图片、封面图与说说图片在选取后立即在浏览器内处理：
  - 用 `createImageBitmap`（失败回退 `<img>`）解码，保持纵横比缩放到宽度不超过 **1280px**（不放大原图）；
  - 通过 `OffscreenCanvas`（不支持时回退 `<canvas>`）重新编码为 **WebP，质量 0.8（80%）**；文件名扩展名同步改为 `.webp`；
  - **GIF 原样保留**（canvas 编码会丢失动画帧），仍按原格式校验与上传；
  - 浏览器不支持 WebP 编码或编码失败时自动回退原图，不阻断上传；
  - 限制：单次最多 6 张；原始文件每张 ≤ 20 MB；优化后每张 ≤ 2 MB、一次发布合计 ≤ 8 MB。界面会提示 X 张已转为 WebP 或 GIF 保持原样。
- **验证面板**：发布成功后显示检查项：`commit`（提交已在仓库）、`workflow`（`deploy.yml` 对应运行成功）、`page`（线上页面包含标题/新说说）、`cover-page`（文章封面图可访问）、`page-images`（说说图片已显示）。工作流排队/进行中会标记 `pending` 并每 4 秒自动重试（最多约 3 分钟，之后可点「重新验证」）。
- **跨源预览**（如本地 `localhost:1313` 读写线上部署）：无法读取线上 HTML 时，页面项会显示「跳过」，以 GitHub Actions 构建成功为准。

## 五、本地测试

需要 Hugo extended（主题 `hugo.toml` 已声明 `extended = true` 与最低版本；`js.Build` 负责把 ES 模块打成浏览器 bundle）。

```bash
cd <站点根目录>
hugo server            # 或 npm run build
```

- 纯本地 `hugo server` 没有 Cloudflare Access，`/admin/api/session` 会落到静态站点返回 404，写作台只显示「暂时连接不上」，不会渲染编辑器；这是预期行为。
- **想本地走完整流程**：复制 `worker/.dev.vars.example` 为 `worker/.dev.vars`，填入 GitHub App 参数（或只填 `DEV_BYPASS=1` 先看界面），`cd worker && npx wrangler dev`（默认 `localhost:8787`），并在站点 `hugo.toml` 临时加 `workerBase = "http://localhost:8787"`。Worker 仅在请求主机为 `localhost / 127.0.0.1` 且 `DEV_BYPASS="1"` 时放行并允许 `http://localhost:1313` 跨域；**线上域名永远不生效**。
- **注意**：`DEV_BYPASS` 只跳过 Access 身份；一旦 `.dev.vars` 填了真实 App 参数，点「发布」仍会真的向仓库提交 commit 并触发构建。建议发测试文章后手动删除，或临时把 `branch` 改成测试分支。

离线测试（无需网络、无需令牌，内存里的假 Worker + 假 GitHub + 假 Access 公钥）：

```bash
cd plugins/pocket-studio    # 在主题仓库中
node --test tests/*.test.mjs
```

覆盖：Access JWT 缺失/篡改/过期/错误 AUD 或 ISS 的拒绝、多个允许邮箱通过、非白名单账号 403、GitHub App JWT 签名与 Claims、PKCS#8 与 PKCS#1 私钥、installation token 缓存、GitHub 失败不泄露配置、Origin/方法校验、仅回环地址启用 DEV_BYPASS 与开发 CORS；前端会话与账号拒绝、令牌过期自动重取且不落盘、文章与说说单次提交、重复 slug、Actions pending/成功/失败、同源与跨源验证；图片缩放尺寸计算、WebP 80% 编码、GIF 原样保留、编码失败回退与解码失败提示。

## 六、接口与代码约定

- `api.js` 导出 `createClient(config)`，其 `request(url, { method, body })` 的 JSON 契约：
  - `GET /admin/api/session`：向 Worker 询问 Access 身份，返回 `{ user, studio, auth: { mode: "access", provider: "github" } }`
  - `POST /admin/api/github-token`：Worker 接口，返回 `{ token, expiresAt }`（仅由 `api.js` 内部调用，不会暴露给页面脚本调用方）
  - `POST /admin/api/publish`：校验并提交文章，返回 `{ ok, post, verifyId, deployment }`
  - `POST /admin/api/talks`：校验并提交说说，返回结构同上
  - `POST /admin/api/verify`：读取本地保存的验证记录，查询 Actions 并核对线上页面
  - `POST /admin/api/deploy`：手动 `workflow_dispatch` 触发 `deploy.yml`
- `worker/worker.js`：
  - `GET /admin/api/session` → 200 `{ ok, authenticated, user: { name, email }, auth }`；401 `AUTH_REQUIRED`；403 `FORBIDDEN_ACCOUNT`
  - `POST /admin/api/github-token`（`x-pocket-studio: 1`）→ 200 `{ ok, token, expiresAt, repository, userEmail }`；502 `GITHUB_TOKEN_FAILED`
  - `GET /admin/api/health` → `{ ok, service, auth: "cloudflare-access" }`（仅作存活探测，无敏感信息）
- 验证记录（2 小时有效）保存在 `localStorage` 的 `pocket-studio-verify-v1`，只含 slug/标题/路径/commit sha，不含令牌或正文。
- 校验规则（标题/摘要/标签/slug/正文长度、图片真实格式与大小、Markdown 图片引用、说说正文限制）全部在 `assets/pocket-studio/lib/` 中，浏览器与测试共用同一份代码。

### 界面多语言（i18n）

写作台（`/admin/`）与说说窗口（`/talks/`）的界面文案不走 `data-lang` 硬编码，而是读取当前站点语言的 Hugo i18n 词条：

- 词条位于主题 `i18n/en.toml` 与 `i18n/zh-cn.toml`，键名统一为 `pocketStudio.*`（共 349 条，中英键集一致）；模板通过 `T "pocketStudio.xxx"` 取当前语言文案，再用 `partials/pocket-studio/i18n-data.html` 以 JSON 传给页面脚本。
- 浏览器端 `assets/pocket-studio/lib/i18n.js` 的 `t(key, params)` 负责插值（如 `{max}`、`{count}`、`{time}`）；`lib/locales/en.js` 与 `zh-cn.js` 是从 TOML 生成的 JS 词表（离线测试与脚本默认值用）。修改 TOML 后请同步重新生成这两个文件，`tests/i18n.test.mjs` 会校验三者一致。
- 站点可在自己的 `i18n/<lang>.toml` 里用同名 `pocketStudio.*` 覆盖任意词条，例如加入下面的配置即可把发布按钮改成「立即发布」；页面脚本优先使用模板注入的当前语言词条。

  ```toml
  [pocketStudio.editor.publish]
    other = "立即发布"
  ```
- 目前随主题提供完整中文（`zh-cn`）与英文（`en`）两套词条；其他语言若没有提供 `pocketStudio.*` 翻译，页面会自动回退为英文界面（不会显示原始 key），可按需在 `i18n/<lang>.toml` 中补译。
- 模板里的关闭提示、noscript、初始“正在验证访问权限…”、6 秒兜底脚本和页脚写作台入口的 `title`/`aria-label` 也全部走 i18n。
- 校验错误、GitHub/Worker 请求错误和发布后的验证检查项（commit / workflow / page / cover / 图片）同样本地化：库层统一调用 `t()`，因此 `requestErrorText` 和验证面板直接显示当前语言。

## 七、常见问题

| 现象 | 排查 |
| --- | --- |
| 打开 `/admin/` 一直在 Cloudflare 登录页循环 | Access 应用路径要同时覆盖 `/admin` 与 `/admin/*`；检查 GitHub 登录后的邮箱是否在 Access 策略与 Worker `ALLOWED_EMAILS` 中 |
| 页面显示「当前账号没有写作台权限」 | Access 放行了该账号但 Worker 的 `ALLOWED_EMAILS` 没列它；把邮箱加进 Worker 变量后重新部署 |
| 页面显示「写作台暂时连接不上」/ 404 | Worker 未部署或路由未生效：确认 Workers Routes 有 `example.com/admin/api/*` → `pocket-studio`，且 `workers_dev = false` 时仍能通过站点域名访问 |
| 页面显示「需要重新验证访问权限」 | Access 会话过期；点击按钮重新登录。若刚部署完仍如此，检查 Worker 的 `ACCESS_TEAM_DOMAIN`、`ACCESS_AUD` 是否填对 |
| 页面一直停在「正在验证访问权限…」 | 6 秒兜底脚本会提示强制刷新；仍失败时打开浏览器控制台看脚本/接口报错，确认 `pocket-studio` 资源正常构建且 `[params.pocketStudio]` 已配置 `enabled = true` 与 `repo` |
| `/admin/` 显示「写作台已关闭」说明 | 主题默认 `enabled = false`；请在站点 `hugo.toml` 的 `[params.pocketStudio]` 中设置 `enabled = true` |
| `/admin/` 显示「写作台尚未启用」提示 | 已启用开关，但缺少 `repo = "owner/repo"`（或临时设置 `demo = true` 预览界面） |
| 看到「演示模式」提示、点发布只出现提示 | 站点配置了 `demo = true`，只展示界面不会发布；去掉 `demo` 并配置 `repo` 与后台后即可发布 |
| 发布提示 502 `GITHUB_TOKEN_FAILED` | 检查 Worker 的 `APP_ID`、`APP_INSTALLATION_ID`、`APP_PRIVATE_KEY_B64`；私钥是否与 App 匹配、App 是否已安装到站点仓库；`wrangler tail` 可看 Worker 日志 |
| 发布提示 403 / GitHub 拒绝 | GitHub App 权限不足（需要 Contents 读写、Actions 只读）或未安装到 `repo` 指定的仓库 |
| 发布提示 404 | `repo` 或 `branch` 配置与实际仓库不一致，或 App 安装范围不含该仓库 |
| 发布提示 slug 已存在 | 换一个 slug；或先处理仓库里当天已有的 `content/post/<YYYY-MM-DD>-<slug>/` |
| 发布提示「访问 GitHub 的临时令牌已失效」 | 正常会自动重取一次；仍失败时刷新页面重试，并确认 Worker 正常运行 |
| `/talks/` 上看不到说说窗口 | 需要先在 `/admin/` 完成 Access 登录，同一浏览器再回 `/talks/`；未登录时探测 `/admin/api/session` 被 Access 拦截，前端按设计不渲染 |
| 验证一直 pending / 不到构建记录 | 仓库 Actions 被禁用、`branch` 与工作流触发分支不一致、`workflow` 文件名不对；到仓库 Actions 页看对应工作流是否被这次 commit 触发 |
| 验证「文章页已上线」失败 | `siteBaseUrl` 是否可达；刚部署完可稍后点「重新验证」；CDN 缓存需等回源 |
| 部署成功但线上页面没更新 | 检查该 commit 是否在你的实际部署方式里生效（rsync 目标目录 / Pages / Vercel 的构建分支与输出目录） |
| 换设备要重新登录，草稿也没了 | Access 登录与草稿都属于本机浏览器；换设备重新登录，草稿需手动导出正文 |
| 本地 `hugo server` 不显示编辑器 | 预期：本地没有 Access/Worker。按第五节用 `wrangler dev` + `workerBase` 调试 |
| 上传的 PNG/JPG 变成了 WebP | 预期行为：浏览器端自动缩放并转为 WebP（80% 质量，宽 ≤ 1280px）；GIF 保持原样。不支持 WebP 编码的旧浏览器会回退原图 |

## 八、卸载插件

1. 删除主题 `hugo.toml` 中两段 `pocket-studio` 的 `module.mounts`、主题默认的 `[params.pocketStudio]` 开关，以及 `layouts/partials/site-footer.html`、`layouts/_default/talk.html`、`layouts/_default/baseof.html` 中对应的 hook（`head-extra` block 可保留）；
2. 删除站点 `hugo.toml` 的 `[params.pocketStudio]` 与 `content/admin/_index.md`；
3. 删除 `plugins/pocket-studio/` 目录；
4. 在 Cloudflare 控制台删除 Worker 与 Access 应用，在 GitHub 设置里删除 GitHub App。
