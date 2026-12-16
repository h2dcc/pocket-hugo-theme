# Pocket Hugo Theme

一款适合个人长期写作的 Hugo 主题，强调图文式阅读体验、多语言支持、轻量发布和较强的可配置性。

`pocket-hugo-theme` 原本就是为 [Pocket Hugo](https://github.com/h2dcc/pocket-hugo) 这套浏览器优先的写作流程而设计，但它本身也可以单独作为 Hugo 主题使用，适合个人博客、长文写作、说说流、友链页和多语言站点。

![Pocket Hugo Theme screenshot](https://raw.githubusercontent.com/h2dcc/pocket-hugo-theme/master/images/screenshot.png)

## 主题特点

- 支持多语言发布、翻译链接、`canonical` 与 `hreflang`
- 首页和列表页采用封面优先的卡片布局
- 支持本地搜索，并可选是否全文索引
- 内置说说页面、首页说说 widget、独立 RSS / JSON 输出
- 支持友链 shortcode、本地或远程头像图片
- 支持 Giscus 或 Twikoo 评论
- 支持摘要显示、Backlinks、目录、阅读时间、返回顶部等开关
- 内置多套配色方案，并支持访客在前端切换配色
- 支持单列表 / 双列表两种默认页宽模式
- 支持正文图片限高、图片亮度调节、响应式图像 pipeline
- 自带完整示例站，覆盖短代码、内容适配器、图片配置、说说流等功能

## 要求

- Hugo Extended `>= 0.149.0`
- 当前开发与测试环境：Hugo Extended `0.157.x` 和 `0.158.x`

## 安装

```bash
git submodule add https://github.com/h2dcc/pocket-hugo-theme.git themes/pocket-hugo-theme
```

```toml
theme = "pocket-hugo-theme"
```

## 快速开始

运行示例站：

```bash
hugo server --source exampleSite --themesDir ../..
```

仓库中提供了：

- `exampleSite/hugo.toml`：英文注释版配置
- `exampleSite/hugo.zh-cn.toml`：中文注释版配置

## 常用配置

一个典型站点通常至少会用到：

```toml
[params]
  favicon = "/img/logo-default.svg"
  appleTouchIcon = "/img/avatar.webp"
  summaryLength = 0
  articleWords = false
  backToTop = false
  viewTransitions = false

  [params.search]
    provider = "local"
    fullText = false

  [params.article]
    showSummary = true
    backlinks = true
    backlinksLimit = 5
    toc = true
    readingTime = true

  [params.layout]
    listMode = "double"

  [params.colorScheme]
    toggle = true
    default = "auto"
    preset = "morandi-mist"
    showPicker = true
```

## 列表布局设置

`[params.layout]`

- `listMode = "double"`
  - 使用较宽的 `1320px` 列表页宽，大屏时展示双列表布局。
- `listMode = "single"`
  - 使用较紧凑的 `1080px` 列表页宽，更适合偏单列阅读风格的首页和列表页。

## 配色方案设置

`[params.colorScheme]`

- `toggle`
  - 是否显示深浅色切换按钮。
- `default`
  - `auto`、`light`、`dark` 之一。
- `preset`
  - 选择默认配色方案。
- `showPicker`
  - 是否在头部显示配色预览切换按钮。

当前内置配色：

- `golden-summer-fields`
- `soft-pastel-shades`
- `black-gold-elegance`
- `fresh-greens`
- `light-steel`
- `deep-sea-blue`
- `morandi-mist`
- `monochrome-core`

示例：

```toml
[params.colorScheme]
  toggle = true
  default = "auto"
  preset = "deep-sea-blue"
  showPicker = true
```

## 极简模式设置

内置一套 Bear 风格的极简样式（`assets/css/min.css`），可在页面上直接切换，无需重新构建或手动替换 CSS。

`[params.minMode]`

- `enabled`
  - 是否显示头部“极简”切换按钮，默认 `true`。
- `default`
  - 首次访问时是否默认启用极简模式，默认 `false`（普通主题）。

访客的切换选择会保存在 `localStorage`（键名 `PocketMinMode`）中，并在下次访问时自动恢复。极简模式沿用原站的暖棕配色与排版习惯：窄栏单列、隐藏侧边栏、文章列表仅保留标题与日期、正文链接使用虚线下划线、代码高亮采用原站 chroma 色板。

示例：

```toml
[params.minMode]
  enabled = true
  default = false
```

## 搜索设置

`[params.search]`

- `provider`
  - 目前为 `local`。
- `fullText`
  - `false`：只索引标题、描述、slug、分类、标签等字段。
  - `true`：把正文纯文本也加入本地搜索索引。

## SEO 设置

`[params.seo]`

- `tagline`
  - 可选站点副标题，可用于标题结构。
- `homeDescription`
  - 首页元描述，用于搜索引擎结果和社交分享摘要。
- `descriptionLength`
  - SEO 描述的最大截断长度。
- `separator`
  - 页面标题结构中使用的分隔符。

`[params.seo.title]`

- `home`
- `post`
- `page`
- `group`
- `archive`

可用占位符：

- `[site_name]`
- `[tagline]`
- `[separator]`
- `[post_title]`
- `[page_title]`
- `[group_title]`
- `[archive_title]`

示例：

```toml
[params.seo]
  tagline = "一款适合个人长期写作的图文式主题"
  homeDescription = "Pocket Hugo Theme 是一款适合长文写作、说说流与多语言个人站的图文式 Hugo 主题。"
  descriptionLength = 180
  separator = " · "

  [params.seo.title]
    home = "[site_name]"
    post = "[post_title][separator][site_name]"
    page = "[page_title][separator][site_name]"
    group = "[group_title][separator][site_name]"
    archive = "[archive_title][separator][site_name]"
```

## 文章列表与摘要设置

`[params.article]`

- `showListSummary`
  - 是否在文章列表标题下方显示摘要。
  - 这里只影响首页、归档、分类、标签等文章卡片。
- `showPageDescription`
  - 是否在文章内页标题下方显示 `.Description`。
  - 这和首页/列表页摘要是分开的。
- `showSummary`
  - `showListSummary` 的旧兼容写法。
  - 目前仍然支持，但新配置建议直接使用 `showListSummary`。
- `backlinks`
  - 是否显示反向链接。
- `backlinksLimit`
  - 最多显示多少条反链。
- `toc`
  - 是否显示目录。
- `readingTime`
  - 是否显示阅读时长。

`[params]`

- `summaryLength`
  - 控制列表摘要的截断长度。
  - `summaryLength = 0` 表示“不自动截断，完整显示摘要”，不等于“隐藏摘要”，也不是“长度为 0”。

## 图片相关设置

### 封面图

`[params.images.cover]`

- `useFill`
  - 列表页封面是否使用 Hugo `Fill` 裁切。
  - 设为 `false` 时，会尽量保留原图，而不是生成裁切后的封面。
- `cardFill`
  - 首页和普通列表卡片封面图使用的 Hugo `Fill` 规格。
- `taxonomyFill`
  - 分类/标签页封面图使用的 Hugo `Fill` 规格。
- `openGraphVariant`
  - `og:image` 和 `twitter:image` 使用的封面变体。
  - 一般填 `card` 作为裁切后的分享图，或填 `single` 使用文章页原始封面。
- `useDefault`
- `listTitle`
  - 首页、分类、标签、归档等列表页里，渐变卡片是否显示外部标题。
  - 这个全站开关只影响自动生成的渐变卡片，不影响普通图片封面。
- `fallbackMode`
  - 当文章或页面没有设置封面图时，默认封面的展示方式。
  - 可选 `image`（默认图片）或 `gradient`（自动生成渐变标题卡片）。
- `openGraphUseDefault`
  - 当页面本身没有封面图时，是否仍把 `default` 作为 `og:image` / `twitter:image` 输出。
- `defaultMode`
  - 为兼容旧配置保留的别名。
- `default`
  - 当 `fallbackMode = "image"` 时使用的默认封面图地址，可写本地路径或远程链接。
- `titleFont.family`
  - 自动生成的渐变标题卡片里，`.cover-fallback__title` 使用的 CSS `font-family`。
- `titleFont.weight`
  - 自动生成的渐变标题卡片标题字重，默认 `900`。
- `titleFont.letterSpacing`
  - 自动生成的渐变标题卡片标题字间距，默认 `-0.03em`。

示例：

```toml
[params.images.cover]
  useFill = true
  cardFill = "640x300 Center q85"
  taxonomyFill = "640x300 Center q85"
  openGraphVariant = "card"
  useDefault = true
  fallbackMode = "gradient"
  openGraphUseDefault = true
  default = "/img/default-cover.webp"

  [params.images.cover.titleFont]
    family = "\"LXGW WenKai\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif"
    weight = "700"
    letterSpacing = "-0.01em"
```

### 单页标题卡片

即使页面已经设置了 `image`，你也可以在 front matter 里强制使用标题卡片。

最简单的写法：

```yaml
coverCard: "a"
```

- `a` 到 `h`：8 套浅色预设
- `A` 到 `H`：8 套深色预设
- 其他任意值：自动随机一套

只要设置了 `coverCard`，标题卡片就会优先于 `image`。

如果你想让标题只显示在卡片内部，可以在当前页面里再加：

```yaml
listTitle: false
```

- 在列表页里，这会隐藏卡片外部标题。
- 在文章内页里，如果当前页面使用的是标题卡片，也会隐藏单独的页面标题块。

如果你什么都不做，只要站点配置里开启了下面两项，主题也会自动生成标题卡片：

- `params.images.cover.useDefault = true`
- `params.images.cover.fallbackMode = "gradient"`

### 正文图片显示策略

`[params.images.content]`

- `enableMaxHeight`
  - 是否启用正文图片限高。
- `limitHeight`
  - 是否一键统一三端高度。
- `unifiedMaxHeight`
  - 统一高度值。
- `mobileMaxHeight`
- `tabletMaxHeight`
- `desktopMaxHeight`
  - 分别控制手机、平板、桌面的正文图片高度阈值。
- `fullWidthFit`
  - 当正文图片被判定为 full-width 时使用的 `object-fit` 策略，如 `cover` 或 `contain`。

示例：

```toml
[params.images.content]
  enableMaxHeight = true
  limitHeight = false
  unifiedMaxHeight = "320px"
  mobileMaxHeight = "160px"
  tabletMaxHeight = "250px"
  desktopMaxHeight = "350px"
  fullWidthFit = "cover"
```

### 浅色 / 深色主题下的图片亮度

`[params.images.brightness]`

- `light`
  - 浅色模式下图片使用的 CSS `brightness()` 值。
- `dark`
  - 深色模式下图片使用的 CSS `brightness()` 值。

示例：

```toml
[params.images.brightness]
  light = "1"
  dark = "0.92"
```

### Hugo 图片 Pipeline

`[params.images.pipeline]`

- `responsive`
  - 是否启用响应式派生图。
- `format`
  - 输出格式，如 `webp`。
- `quality`
  - 图像质量。
- `coverWidths`
  - 封面图生成宽度列表。
- `contentWidths`
  - 正文图片生成宽度列表。

## 评论系统

支持三种可选评论提供方：

- `giscus`
- `twikoo`
- `custom`

示例：

```toml
[params.comments]
  enabled = false
  provider = "giscus"

  [params.comments.giscus]
    mapping = "pathname"
    theme = "preferred_color_scheme"

  [params.comments.twikoo]
    # envId = "https://your-service.example.com"
```

## Custom 扩展接口

主题内置了 3 个空实现的 partial，方便用户在自己站点中覆盖，而不必直接修改主题源码：

- `layouts/partials/custom/fonts.html`
  - 用来接远程字体，例如 Google Fonts 或自托管字体加载代码
- `layouts/partials/custom/css.html`
  - 用来在主题 CSS 之后加载自定义样式表
- `layouts/partials/custom/comments.html`
  - 当 `provider = "custom"` 时，用来接入自定义评论系统

这 3 个文件可以视为主题预留的稳定扩展接口。

最小示例：

```html
<!-- layouts/partials/custom/fonts.html -->
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;700&display=swap" rel="stylesheet">
```

```html
<!-- layouts/partials/custom/css.html -->
<link rel="stylesheet" href="{{ "css/custom.css" | relURL }}">
```

```css
/* static/css/custom.css */
:root {
  --content-width: 1180px;
}
```

```toml
[params.comments]
  enabled = true
  provider = "custom"
```

```html
<!-- layouts/partials/custom/comments.html -->
<div id="custom-comments"></div>
<script src="https://example.com/comments.js" defer></script>
```

## 说说与轻量发布

主题内置了说说页面和首页说说 widget，适合轻量更新场景。

- 说说页可以单独输出 RSS 和 JSON
- 首页 widget 可以复用第一条说说
- 和 Pocket Hugo 的 timeline 式快速发布流程配合时尤其自然

## Pocket Studio 写作插件

2.0.0 在 `plugins/pocket-studio/` 内置了可选的 `pocket-studio` 写作插件。整个功能由一个开关控制，主题自身的 `hugo.toml` 里**默认关闭**，所以仅升级主题不会改变已有站点的行为，需要站长主动打开。

`[params.pocketStudio]`

- `enabled`
  - 主题默认 `false`。在**站点**的 `hugo.toml` 里设置 `enabled = true` 后才会启用整个功能：`/admin/` 文章写作台、`/talks/` 的说说发布窗口挂载点、指向 `/admin/` 的页脚入口，以及相关样式和脚本。
- `demo`
  - 主题默认 `false`。在 `enabled = true` 的前提下，`demo = true` 会在没有后台的情况下渲染写作台与说说窗口界面：可以输入、预览并保存本地草稿；点击发布会被拦下并显示「演示模式」提示，不会向 GitHub 或 Worker 发出请求。示例站就是用这种方式让访客看到两个页面。
- `repo`、`branch`、`workflow`、`authorName`、`authorEmail`、`categories`，以及可选的 `avatar`、`workerBase`、`siteBaseUrl`
  - 站点自己的发布参数，只会渲染成页面的 `data-*` 属性，不包含任何密钥。真正发布还需要：保护 `/admin` 与 `/admin/*` 的 Cloudflare Access 应用、校验 Access JWT 并签发短期 GitHub App 安装令牌的单文件 Cloudflare Worker，以及安装到站点仓库的 GitHub App；完整部署说明见 `plugins/pocket-studio/README.md`。

正式发布时最小的站点配置：

```toml
[params.pocketStudio]
  enabled = true
  repo = "your-name/your-site"
  branch = "main"
  workflow = "deploy.yml"
  authorName = "你的名字"
  authorEmail = "you@example.com"
  categories = ["未分类", "技术", "生活"]
```

写作台页面所需的 front matter（在站点里创建 `content/admin/_index.md`）：

```yaml
---
title: "写作台"
type: "admin"
layout: "studio"
url: "/admin/"
outputs:
  - HTML
sitemap:
  disable: true
---
```

要彻底移除插件，请删除主题 `hugo.toml` 中两段 `plugins/pocket-studio` 的 `module.mounts`、对应的钩子、`plugins/pocket-studio/` 目录，以及插件 README 里列出的站点配置与内容。

写作台与说说窗口的界面文案通过主题常规的 Hugo i18n 词条本地化：所有 `pocketStudio.*` 键都在 `i18n/en.toml` 与 `i18n/zh-cn.toml` 中（模板文案、校验错误、发布/验证检查项与无障碍标签）。站点可在自己的 `i18n/<lang>.toml` 中覆盖任意词条；没有对应翻译的语言会自动回退为英文。详见 `plugins/pocket-studio/README.md` 的「界面多语言（i18n）」一节。

## 示例站覆盖内容

`exampleSite/` 目前展示了：

- 多语言菜单与语言切换
- 文章页、说说页、友链页、关于页
- 标题卡片回退效果与 16 套标题卡片预设
- 各类 shortcode
- Content Adapter 示例
- 图片配置说明页
- 评论系统示例
- 配色切换与列表布局设置
- 以 `demo = true` 运行 pocket-studio 插件的示例：`/admin/` 写作台、`/talks/` 说说发布窗口，以及介绍该功能的 `pocket-studio` 文章（中英文）

## 仓库结构

- `theme.toml`：主题元数据
- `hugo.toml`：主题自身的最小 Hugo 要求
- `images/`：主题预览图
- `exampleSite/`：可直接运行的示例站

## 说明

- 这个主题更适合个人发布、博客写作和中长文阅读，不是门户型首页主题。
- 如果你使用 Pocket Hugo，它可以作为最匹配的一层展示主题。
