---
title: "Pocket Studio: Browser Publishing Built into the Theme"
date: 2026-12-16T18:00:00+08:00
draft: false
slug: "pocket-studio"
description: "pocket-studio is an optional authoring plugin bundled with pocket-hugo-theme 2.0.0, adding an /admin/ writing studio and a Talk composer on /talks. This guide explains the configuration switch and why this demo site shows both pages without being able to publish."
image: "cover.webp"
comments: false
tags: ["pocket-studio", "publishing", "plugin", "configuration"]
categories: ["Demo"]
---

Pocket Hugo Theme 2.0.0 ships with **pocket-studio**, an optional authoring plugin that lives inside the theme instead of in a separate application. Once enabled it adds an article writing studio at `/admin/` and a lightweight Talk composer at the top of `/talks/`. This demo site runs it with a backend-free demo mode, so you can look at both pages right now even though publishing is not configured here.

<!--more-->

## What the plugin adds

The plugin is a self-contained folder under `plugins/pocket-studio/` in the theme repository. It contributes two interfaces on top of the theme's existing pages:

- **Article studio (`/admin/`)** — a full editor for title, category, slug, summary, tags, cover image and Markdown body. Drafts live in your own browser (`localStorage` for text and `IndexedDB` for image bytes), and publishing commits the Markdown plus images to your GitHub repository.
- **Talk composer (`/talks/`)** — a compact card above the Talk feed for short updates. Published Talks are prepended to `content/page/talks/index.md` (or the English page for the English language site) in the same commit as any attached images.

Both interfaces reuse the theme's colours, typography and layout tokens, so they follow every palette, light/dark switch and Minimal mode automatically.

![The article studio at /admin on this demo site](studio-demo.png)

## Turning it on in hugo.toml

Starting with 2.0.0 the whole feature is behind one switch in the theme's configuration. The theme default is off, so upgrading the theme alone changes nothing on an existing site. To enable it, add this block to your site's `hugo.toml` (a site configuration file, never the theme repository):

```toml
[params.pocketStudio]
  enabled = true
  # Publish target: commits go to this repository and branch, and the commit
  # triggers the site's existing build workflow (for example deploy.yml).
  repo = "your-name/your-site"
  workflow = "deploy.yml"
  branch = "main"
  authorName = "Your Name"
  authorEmail = "you@example.com"
  categories = ["Notes", "Tech", "Life"]
```

When `enabled = true` and `repo` is set, the theme renders the studio page, the composer mount, the small footer entry that links to `/admin/`, and the assets they need. When `enabled` is `false` (or omitted, since the theme default is off), none of those partials output anything and the plugin assets are not loaded into the pages.

Real publishing additionally needs a backend that the static site itself does not contain: a Cloudflare Access application guarding `/admin` and `/admin/*` with GitHub as the identity provider, a Cloudflare Worker that verifies the Access JWT and mints a one-hour GitHub App installation token, and a GitHub App with Contents read/write and Actions read-only installed on the site repository. The plugin README in `plugins/pocket-studio/` walks through that deployment.

## Why this demo shows /admin and /talks without a backend

This demo site has no Cloudflare Access, no Worker and no GitHub App. To still let visitors see what the feature looks like, `exampleSite/hugo.toml` (and `hugo.zh-cn.toml`) sets an extra demo flag next to the switch:

```toml
[params.pocketStudio]
  enabled = true
  demo = true
  authorName = "Pocket Hugo"
  authorEmail = "demo@example.org"
  categories = ["Demo", "Notes", "Writing"]
```

With `demo = true`, the studio at `/admin/` and the composer card at `/talks/` render their full interface and you can type, preview and keep local drafts. A dashed note at the top of each interface explains that no backend is configured. Attempting to publish is stopped in the browser and shows a "demo mode" message instead of contacting GitHub. Switch `demo` off and provide `repo` plus the Cloudflare and GitHub App pieces to make publishing real.

![The Talk composer on the demo /talks page](composer-demo.png)

The theme default for `enabled` is `false`, and the default for `demo` is `false`. The main lawtee.com site is a real deployment with its own Cloudflare Access and Worker configuration, so it sets `enabled = true` and leaves `demo` unset; the theme-level default switch here is what makes a fresh site opt out of the plugin until its owner asks for it.

## How a publish actually runs

When the backend is in place, one publish takes three steps, all of them existing services:

1. **Cloudflare Access** guards `/admin/`, so only the author's GitHub account can reach the studio. The page asks the same-origin session endpoint whether the visitor is signed in.
2. **A single-file Cloudflare Worker** verifies the Access JWT and, when you press publish, exchanges the configured GitHub App key for a short-lived installation token restricted to the site repository. The key never reaches the browser.
3. **GitHub** receives one atomic commit through the Git Data API: the article's `index.md`, inline images and cover image for an article, or the updated Talks page plus images for a Talk. The commit triggers the repository's normal GitHub Actions build and deploy, and the studio then polls the workflow and checks the live page.

There is no database and no server to maintain, so the published site stays fully static.

## What changed in 2.0.0

Version 1.0.4 was tagged at the last commit before the plugin was added. Version 2.0.0 is the release that introduces pocket-studio as a whole, gated by the `[params.pocketStudio]` switch described above. The studio and Talk composer follow the site language through the theme's i18n files: English and Simplified Chinese are bundled, other languages fall back to English, and any `pocketStudio.*` key can be overridden in a site's own `i18n/<lang>.toml`. The plugin is deliberately removable: uninstall instructions are in `plugins/pocket-studio/README.md`, covering the module mounts, the small hooks and the plugin folder.

If you write in a browser and want short updates beside long essays, turn the switch on and give it a backend. If you only want the theme's reading experience, leave it at the default and nothing changes.
