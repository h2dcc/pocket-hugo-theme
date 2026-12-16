---
title: "Pocket Studio：做进主题里的浏览器写作台"
date: 2026-12-16T18:00:00+08:00
draft: false
slug: "pocket-studio"
description: "pocket-studio 是随 pocket-hugo-theme 2.0.0 一起提供的可选写作插件，为 /admin/ 带来文章写作台，并在 /talks/ 页面顶部加入说说发布窗口。本文介绍它的配置开关，也说明为什么演示站没有配置后台，却仍能看到这两个页面。"
image: "cover.webp"
comments: false
tags: ["pocket-studio", "发布", "插件", "配置"]
categories: ["Demo"]
---

Pocket Hugo Theme 2.0.0 内置了 **pocket-studio** 写作插件。它不是另一个独立应用，而是主题仓库里的一个可选插件：开启之后，博客会多出 `/admin/` 文章写作台和 `/talks/` 页面顶部的说说发布窗口。演示站目前以无后台的演示模式运行，所以你不需要配置任何东西，就能直接看到这两个页面的样子，只是在这里无法真正发布。

<!--more-->

## 插件加了什么

插件代码全部放在主题仓库的 `plugins/pocket-studio/` 目录里，在主题原有页面之上提供两个界面：

- **文章写作台（`/admin/`）**：可以填写标题、栏目、slug、摘要、话题标签，选择封面图并用 Markdown 写正文。草稿保存在当前浏览器里（文字在 `localStorage`，图片字节在 `IndexedDB`）；点发布时，把 `index.md`、正文图片和封面图作为一次提交写到你的 GitHub 仓库。
- **说说发布窗口（`/talks/`）**：位于说说列表上方的紧凑卡片，用来发简短的近况。发布时会把新说说插到 `content/page/talks/index.md` 最前面（英文站对应英文页面），附带的图片也一起提交。

两个界面都复用主题已有的颜色、字体和圆角等设计变量，所以切换配色、浅色/深色模式或 Minimal 模式时，它们会跟着一起变化。

![演示站 /admin/ 上的文章写作台](studio-demo.png)

## 在 hugo.toml 里打开功能开关

从 2.0.0 开始，整个功能由主题配置里的一个开关控制。主题默认关闭，所以仅升级主题不会改变旧站点的行为。要启用时，在站点自己的 `hugo.toml` 里加上这一段：

```toml
[params.pocketStudio]
  enabled = true
  # 发布目标：提交到该仓库与分支后，会触发站点原有的构建工作流（例如 deploy.yml）
  repo = "your-name/your-site"
  workflow = "deploy.yml"
  branch = "main"
  authorName = "你的名字"
  authorEmail = "you@example.com"
  categories = ["未分类", "技术", "生活"]
```

当 `enabled = true` 且填了 `repo` 时，主题才会渲染写作台页面、说说窗口挂载点、页脚指向 `/admin/` 的入口，以及它们需要的资源。如果 `enabled` 为 `false`（或者干脆不写，主题默认就是关闭），这些挂载点不会输出任何内容，页面也不会加载插件脚本和样式。

真正能够发布还缺少不了静态站点之外的几件事：用 Cloudflare Access 保护 `/admin` 和 `/admin/*`（身份源为 GitHub）、一个校验 Access JWT 并用 GitHub App 签发一小时安装令牌的 Cloudflare Worker，以及安装到站点仓库、拥有 Contents 读写和 Actions 只读权限的 GitHub App。这些步骤都写在插件的 `plugins/pocket-studio/README.md` 里。

## 为什么演示站没有后台也能看到 /admin 和 /talks

演示站没有配置 Cloudflare Access、Worker 或 GitHub App。为了让访客仍能看到功能界面，`exampleSite/hugo.toml`（以及中文的 `hugo.zh-cn.toml`）在开关旁边多设置了一个演示标记：

```toml
[params.pocketStudio]
  enabled = true
  demo = true
  authorName = "Pocket Hugo"
  authorEmail = "demo@example.org"
  categories = ["Demo", "Notes", "Writing"]
```

设置 `demo = true` 后，`/admin/` 的写作台和 `/talks/` 的说说窗口会完整渲染出来，可以输入、预览并保留本地草稿；两个界面顶部各有一条虚线提示，说明当前是演示模式、没有配置后台。点击发布会在浏览器内被拦下并显示「演示模式」提示，不会向任何仓库提交。去掉 `demo`、填上 `repo` 并完成 Cloudflare 与 GitHub App 的配置后，才是真正的发布。

![演示站 /talks 页面顶部的说说发布窗口](composer-demo.png)

主题里 `enabled` 默认是 `false`，`demo` 默认也是 `false`。lawtee.com 主站是已有真实后台配置的站点，它自己设置了 `enabled = true` 且不写 `demo`；而主题层的默认关闭，让一个刚接入主题的新站点默认不会启用插件，需要站长主动打开。

## 一次发布是怎么跑通的

后台配置好之后，整个流程只有三步，全部交给现成服务：

1. **Cloudflare Access** 守住 `/admin/`，只有作者本人的 GitHub 账号能进入写作台。页面加载时会先问同源的会话接口是否已登录。
2. **一个无依赖的 Cloudflare Worker** 校验 Access 的 JWT，并在点击发布时用配置好的 GitHub App 私钥换取一小时有效、只限站点仓库的安装令牌。私钥不会进入浏览器。
3. **GitHub** 通过 Git Data API 接收一次原子提交：文章对应 `index.md`、正文图片和封面图，说说对应更新后的说说页面与图片。提交触发仓库原有的 GitHub Actions 构建部署，写作台随后轮询工作流并核对线上页面。

整个过程没有数据库，也不需要维护服务器，发布出去的仍然是纯静态站点。

## 2.0.0 带来了哪些变化

1.0.4 标记在加入插件之前的最后一个提交上；2.0.0 则是首次包含 pocket-studio 的大版本，并按照上面的方式用 `[params.pocketStudio]` 开关控制整个功能。写作台与说说窗口的界面文案跟随站点语言，通过主题的 i18n 词条本地化：当前随主题提供英文与简体中文两套完整词条，其他语言自动回退英文，站点也可以在自己的 `i18n/<lang>.toml` 中覆盖任意 `pocketStudio.*` 键。插件被有意设计成可卸载的：`plugins/pocket-studio/README.md` 里有卸载说明，包括两段模块挂载、几处很小的钩子和插件目录。

如果你习惯在浏览器里写作，又想在长文之外随手发几条短更新，可以打开开关并补齐后台。如果你只需要主题的阅读体验，保持默认即可，什么都不会改变。
