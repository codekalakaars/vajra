# Vajra website

A client-side-only static website for Vajra: plain HTML, CSS and vanilla
JavaScript. No build step, no package manager, no framework, no CDN, no
external fonts, scripts, images or analytics — the pages make zero network
requests and work when `index.html` is opened straight from disk (`file://`).
Documentation is authored directly in HTML (never loaded with `fetch()`), and
the pages respect `prefers-color-scheme` and `prefers-reduced-motion`.
Search, the theme toggle and copy buttons are progressive enhancements:
with JavaScript disabled every page is fully readable, with a `<noscript>`
note where those features would otherwise be hidden.

This folder lives in the main Vajra repository (`website/`). It is not part of
any npm package and has no build step.

## Open it locally

- Double-click `index.html`, or open it with any browser. Everything works
  from `file://`, including search, copy buttons and the theme toggle.
- Or serve the folder with any static file server, for example:

  ```bash
  cd website
  python3 -m http.server 8000   # then open http://127.0.0.1:8000/
  ```

## Check the site

```bash
node build.mjs          # after editing pages.json or any docs page: regenerate the shared parts and the search index
node build.mjs --check  # change nothing; fail if something is out of date
node check.mjs          # the full site checker (it also runs build.mjs --check)
```

No dependencies. `check.mjs` verifies that every internal link and asset
resolves, every docs page is in the search index (and that the index is in
sync with the HTML headings), the sidebar and the prev/next chain, the
current page is marked with `aria-current="page"` in the sidebar, there are
no `http(s)://` resource references, no page mentions an unsupported
platform or agent, every file is mentioned in this README, every page has a
title, description, `lang`, a main landmark, exactly one `h1`, theme-color
metas for both colour schemes and a `<noscript>` note, and every
`vajra <command>` heading in the docs matches a command listed by the built
CLI's `--help` (skipped with a message when the built CLI is not present).

## File layout

```
index.html                  Home
download.html               Download placeholders
404.html                    Not-found page (see deployment notes)
docs/overview.html          Overview and concepts
docs/quickstart.html        Quickstart
docs/commands.html          Commands and flags
docs/agents.html            Agents: Claude Code, OpenCode, Codex
docs/configuration.html     Configuration, Git mode, ecosystems/caches
docs/network.html           Network policy and ecosystem presets
docs/limits.html            Resource limits and overload protection
docs/activity.html          Activity and tracing
docs/learn.html             Learn mode
docs/dashboard.html         Dashboard and control page
docs/threat-model.html      Threat model and limits
docs/troubleshooting.html   Troubleshooting and FAQ
docs/reference.html         Reference tables (exit codes, env vars, files, flags)
assets/style.css            All styles (one file, including print styles)
assets/site.js              Theme toggle, copy buttons, config filling, docs search
assets/site-config.js       Download/repository placeholders — fill in ONE place (plus siteBasePath for 404.html)
assets/search-index.js      Docs search index (generated — do not edit by hand)
assets/logo.svg             Logo (also inlined in the page headers)
_headers                    Security and cache headers (Cloudflare Pages and Netlify read this file)
pages.json                  The documentation pages, in sidebar and previous/next order, with their labels
build.mjs                   Regenerates the shared header, footer, sidebar and previous/next links, then the search index
build-search-index.mjs      The search-index builder build.mjs uses (also runnable alone)
check.mjs                   Site checker (above)
README.md                   This file
```

## Fill the download placeholders

Edit only `assets/site-config.js`. Every value starts empty; while a value is
empty the pages show the visible `PLACEHOLDER` text already in the HTML.
Fill in, when a release is published:

| Key | Used for |
|-----|----------|
| `repositoryUrl` | Footer "source repository" link and the from-source clone command |
| `changelogUrl` | The changelog placeholder link in Troubleshooting |
| `version` | Release version row on Download |
| `npmPackage` | `npm install -g …` command on Download |
| `installScriptUrl` | `curl -fsSL … \| sh` command on Download |
| `tarballX86_64Url`, `tarballX86_64File` | x86_64 tarball link and filename |
| `tarballArm64Url`, `tarballArm64File` | arm64 tarball link and filename |
| `checksumsUrl` | `SHA256SUMS` link on Download |
| `sbomUrl` | SBOM link on Download |

**Placeholder pills hide themselves.** Every visible `Placeholder` /
`Coming soon` pill in the HTML carries a `data-placeholder` attribute listing
the config keys it depends on, for example
`data-placeholder="tarballX86_64Url,tarballX86_64File"` or
`data-placeholder="repositoryUrl"`. `assets/site.js` hides a pill
automatically once **all** values it depends on are filled in
`assets/site-config.js` — so publishing a release edits only that one file,
never the HTML. `check.mjs` verifies that every pill has the marker and
names only real config keys.

No real version number, hash or download URL exists yet — do not invent one
in the HTML; fill the config instead and re-run `node check.mjs`.

## Add a docs page

1. Copy an existing page in `docs/` (only the content between the sidebar
   and the previous/next links is yours; the header, sidebar, previous/next
   links and footer are generated), give every `h2`/`h3` an `id`, and change
   the title, description and content. Add a `<meta name="search-keywords">`
   line with the terms search should find on that page (flags, variables,
   exit codes).
2. Add the page to `pages.json` in the position it should have in the
   sidebar and the previous/next chain, with the label to show there. This is
   the only place the order lives.
3. Run `node build.mjs`. It rewrites the shared header, footer, sidebar list
   (marking the current page) and previous/next links of every page, and
   regenerates `assets/search-index.js` from every page's title, `h2`/`h3`
   headings and search keywords. Never edit the generated parts by hand: the
   next `node build.mjs` overwrites them, and `check.mjs` fails until they
   match `pages.json`.
4. If the page has 4 or more `h2` sections, add an "On this page" list
   (plain HTML links to those section ids) near the top of the content.
5. Run `node check.mjs` — it fails until the generated parts are in sync, the
   page is in the search index, and this README's file layout above lists
   the new file.

To change the site-wide header or footer (links, wording), edit `build.mjs`
and run it: every page is rewritten the same way.

Headings that begin with `vajra <word>` are checked against the CLI's
`--help`: use a listed command name, or reword the heading (for example the
man page section is headed simply "Man page").

## Deploy to any static host

Upload the whole `website/` folder to any static file host (GitHub Pages,
Netlify, Cloudflare Pages, a plain web server, object storage with static
website hosting, …). There is nothing to build and nothing to configure:
serve the HTML as-is. The included `404.html` is picked up by hosts that
support a custom not-found page.

**Cloudflare Pages.** Connect the repository and set: production branch
`main`; root directory `website`; build command empty; build output directory
`/` (the root directory itself). Pull-request previews work as usual. The
`_headers` file is applied by Cloudflare Pages and Netlify and ignored
elsewhere; it sets a strict Content-Security-Policy (the page needs only its
own files, plus the one inline script in `404.html`, allowed by hash).
**If you edit that inline script, update the `sha256-…` value in `_headers`**:
`node check.mjs` compares them and fails when they differ. A site served from
the root of a domain or `*.pages.dev` keeps `siteBasePath` empty.

**Deep missing URLs and `siteBasePath`.** A host may serve `404.html` for a
missing URL deeper than the site root (for example `/docs/nope`), where its
relative asset links would otherwise resolve under `/docs/`. To handle
that, `404.html` carries a tiny inline script that, on a web server only,
walks up the URL's ancestors looking for `assets/site-config.js`, reads its
`siteBasePath` value, and sets a `<base href>` to the site root before the
stylesheet loads:

- `siteBasePath: ""` (the default) means "use the ancestor that actually
  held `assets/site-config.js` as the site root" — correct for a root
  deployment and for a subpath deployment such as `/vajra/`.
- Set `siteBasePath` in `assets/site-config.js` to the site's path within
  the host (for example `"/vajra/"`) only if that probing cannot find the
  config file on your host; it is the single value to change, in that one
  file, and then only for the 404 page's asset resolution.
- From `file://` the script does nothing and the relative links work as
  before. Without JavaScript the page still reads fine; its links simply
  stay relative to the served URL.
