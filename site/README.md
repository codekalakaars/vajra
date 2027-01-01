# Vajra site (Astro)

One Astro site serves every public page. There is no second static site and
nothing is copied in at build time: the home page, the download page, the
404 page and every documentation page are Astro routes in `src/pages/`, and
the Markdown, `llms.txt`/`llms-full.txt`, search index and site-config files
are generated from the same sources by Astro endpoints.

| Address | Source |
|---------|--------|
| `/` | `src/pages/index.astro` |
| `/download` | `src/pages/download.astro` (through `src/layouts/PageLayout.astro`) |
| `/changelog` | `src/pages/changelog.astro` (through `PageLayout`) |
| `/404.html` | `src/pages/404.astro` (through `PageLayout`) |
| `/docs/<name>` | `src/pages/docs/[slug].astro` rendering `src/content/docs/<name>.html` through `src/layouts/DocsLayout.astro` |
| `/docs/<name>.md`, `/llms.txt`, `/llms-full.txt`, `/robots.txt` | Endpoints in `src/pages/` (`docs/[slug].md.ts`, `llms.txt.ts`, `llms-full.txt.ts`, `robots.txt.ts`), generated from the article fragments by `src/lib/markdown.mjs` |
| `/assets/search-index.js`, `/assets/site-config.js` | Endpoints in `src/pages/assets/`, generated from the page list/article fragments (`src/lib/search-index.mjs`) and from `src/config/site-config.mjs` |
| `/assets/logo.svg`, `/assets/og-card.png`, `/favicon.svg`, `/_headers` | Hand-kept committed files in `public/` |

`site/` has its own `package.json`/`package-lock.json` and is deliberately
outside the pnpm workspace: nothing here is part of the Vajra packages, and
the deployment needs only `npm` (Node ≥ 22, see `engines` in `package.json`).

## How the pieces fit

- **One page list** — `src/data/pages.mjs` (`DOCS_PAGES`: slug, sidebar label,
  title, meta description, search keywords, in sidebar order) drives the docs
  sidebar, the previous/next chain, the search index and the generated
  Markdown/llms files. It is the only place the order lives.
- **One source per docs page's content** — the article body is the HTML
  fragment in `src/content/docs/<slug>.html` (back-to-home line, `h1`, and
  the article). `[slug].astro` renders it verbatim inside `DocsLayout`
  (sidebar left, article, previous/next after it), so its element structure,
  class names (`docs-content`, `codeblock`, `callout`, `table-wrap`,
  `on-this-page`, …) and heading ids are exactly the authored ones. The
  Markdown and search-index endpoints read the same fragment through
  `src/lib/docs-content.mjs`, so HTML, Markdown and search cannot drift.
- **Shared chrome** — every page uses the home page's `Layout`, `Header` and
  `Footer`. `Layout` gained optional props for the docs/download pages
  (`keywords` → the search-keywords meta, `markdownHref` → the
  `rel="alternate"` Markdown link, `docsSkip` → the second skip link); the
  home page passes none of them and looks exactly as before. There is no
  theme toggle and no light theme: the site is dark only.
- **Link previews come from the shared layout.** Every page's `<head>`
  (`src/layouts/Layout.astro`) carries a canonical link plus Open Graph and
  Twitter card tags (`twitter:card: summary_large_image`) with the page's
  title and description and the shared 1200×630 card
  `public/assets/og-card.png` (served at `/assets/og-card.png`). Crawlers
  need absolute URLs, so `src/config/site-url.mjs` takes the origin from
  `SITE_URL` (pin a custom domain) or `CF_PAGES_URL` (set automatically on
  Cloudflare Pages builds); with neither (local builds, plain CI) the tags
  fall back to root-relative URLs. Replace the card at the same path if the
  design changes and keep it 1200×630 PNG. It names no version, so a release
  leaves it alone.
- **Docs styling** lives solely in `src/styles/docs.css`, imported by
  `DocsLayout` and `PageLayout` only. No docs styling lives anywhere else.
- **Internal links are absolute and extensionless** (`/`, `/download`,
  `/docs/quickstart`), matching the home page's header. `astro.config.mjs`
  sets `build.format: 'file'`, so the build still emits `download.html`,
  `docs/quickstart.html`, … into `dist/`, which Cloudflare Pages and
  `astro preview` serve at the extensionless addresses (and the `.html`
  addresses work too). Because every page is a real Astro route,
  extensionless links work in `astro dev` natively — no URL-rewriting
  middleware is needed.
- **Behaviour is progressive enhancement.** `src/scripts/site.js` is bundled
  by Astro into an external module script on the docs/download/404 pages:
  docs search (over the generated `/assets/search-index.js`), the mobile
  docs menu collapse, copy buttons on code blocks, and filling in the
  config-held links. Those two generated script files are loaded with plain
  external `<script src>` tags (`is:inline` in the layouts only stops Astro
  trying to bundle a URL that is an endpoint, not a source file — the tags
  carry no inline code). The pages are fully readable without JavaScript,
  which the layouts note in a `<noscript>` where features are hidden.
- **External release links are configured in one place** —
  `src/config/site-config.mjs` (repository, changelog, release notes,
  checksums, SBOM, npm package and version). The `site-config.js` endpoint
  serves those values and `site.js` fills the pages' `data-config-href`
  links from them, exactly as the old static site did. For a release, edit
  that one module (and the version text on the download page), rebuild, and
  run the check.
- **The 404 page needs no base-path script.** Every link and asset is
  root-relative now, so a missing deep URL (`/docs/nope`) resolves them
  correctly without probing for a config file. The old inline script (and
  its CSP hash) is gone.

## Run it locally

```bash
cd site
npm ci            # install from package-lock.json (Node ≥ 22)
npm run dev       # astro dev — every page at its extensionless URL
npm run build     # astro build → dist/
npm run check     # verify the built site in dist/ (see "Check" below)
npm run preview   # serve the built dist/ (extensionless URLs work here too)
```

Occasionally a build goes to a scratch directory instead of `dist/`:

```bash
npx astro build --outDir /tmp/vajra-deploy
node scripts/check.mjs /tmp/vajra-deploy   # or: npm run check -- /tmp/vajra-deploy
```

(Keep `--outDir` on the same filesystem as `site/`; Astro renames the bundled
fonts into it, and a rename across filesystems fails with `EXDEV`.)

## Edit the documentation

To change a docs page's text, edit its fragment in `src/content/docs/`.
Titles, descriptions, labels, order and search keywords live in
`src/data/pages.mjs` — edit them there. Then rebuild: the sidebar,
previous/next chain, search index, Markdown page, `llms.txt` and
`llms-full.txt` all regenerate from those two sources; there are no
generated files to edit or commit by hand.

To add a docs page:

1. Add `src/content/docs/<slug>.html`: the back-to-home line, one `h1`, then
   the article, giving every `h2`/`h3` an `id`. Keep the class vocabulary the
   stylesheet expects (`codeblock` around `pre` code, `table-wrap` around
   tables, `callout`/`warn`/`note`, `lead`, `steps`, `card`, `grid`,
   `facts`, `diagram`). If the page has 4 or more `h2` sections, add an
   `on-this-page` nav near the top listing those section ids (the checker
   requires it, in order).
2. Add the page to `DOCS_PAGES` in `src/data/pages.mjs` in the position it
   should have — the only place the order lives. The route, sidebar entry,
   previous/next neighbours, search entry and Markdown/llms entries follow
   from it automatically.
3. Add a `Content-Type: text/markdown; charset=utf-8` block for
   `/docs/<slug>.md` to `public/_headers` (the checker fails until it
   exists).
4. Run `npm run build && npm run check`.

Headings that begin with `vajra <word>` are checked against the built CLI's
`--help` when that CLI is present (see "Check"): use a listed command name,
or reword the heading (for example the man page section is headed simply
"Man page").

## Check

`npm run check` (`scripts/check.mjs`, no dependencies beyond the site's own
sources) checks the built `dist/` and fails if:

- any page has a `style=""` attribute, an inline `<script>` or `<style>`
  (the deployment CSP allows only `'self'` styles and scripts, and there is
  no hashed-inline-script exception any more), or a fetched resource
  requesting another host — plain `<a href>` links may leave the origin
  (GitHub, npm), because following one is a navigation;
- a local link or asset on any page does not exist in `dist/` — checked as a
  file, an extensionless page (`/download` → `download.html`), or a
  directory index, with relative references resolved against the page's
  canonical URL, a `#fragment` required to name a real `id`, Markdown links
  in the generated `.md`/`.txt` files and `url(…)` references in dist
  stylesheets checked by the same rules, and search-index entry URLs and
  heading ids checked against their pages;
- the changelog page does not list the releases in the repository's
  `CHANGELOG.md`, or its newest one is not the configured version;
- a docs, download, changelog or 404 page lacks `lang`, title, meta description, a
  `<main id="main">` landmark, exactly one `h1`, or a `<noscript>` note, or
  has unbalanced tags;
- any page lacks its canonical link or matching Open Graph/Twitter card tags,
  points `og:image` at a missing or non-1200×630 PNG, or uses URLs that
  disagree with the configured origin (absolute when `SITE_URL` or
  `CF_PAGES_URL` is set, root-relative otherwise);
- `dist/assets/search-index.js` or any generated Markdown/llms file differs
  byte for byte from what the generators derive from
  `src/content/docs/*.html` + `src/data/pages.mjs`;
- a docs page's sidebar does not link every docs page, mark its own link
  with `aria-current="page"`, give every `h2`/`h3` an `id`, list its h2 ids
  in "On this page" where there are 4+ sections, chain previous/next to its
  neighbours in page-list order, carry the docs skip link, or carry exactly
  one alternate-Markdown link — or its Markdown headings differ from its
  HTML headings, `llms.txt` does not link its Markdown page, or
  `llms-full.txt` titles are out of order;
- `robots.txt` does not allow crawling (or invents a Sitemap URL);
- `dist/_headers` weakens the `/*` security headers (a hash, `unsafe-*`, or a
  wildcard in the CSP now fails), or a generated text file lacks its
  Content-Type block, or a text-file block sets anything besides
  Content-Type;
- built text output still references the old static site's build;
- a `data-config`/`data-placeholder` key named in a page is missing from
  `src/config/site-config.mjs`, or a content page/generated file mentions an
  unsupported platform/agent, or `src/scripts/site.js` grows a `fetch()` or
  an external `url(…)`; or
- a `vajra <command>` docs heading names a command the built CLI's `--help`
  does not list (skipped, with a message, when the CLI is not built).

CI runs install, build and check for `site/` on every push/pull request
(the `site` job in `.github/workflows/ci.yml`), and the main check job runs
the same check after building the CLI, so the command-heading check runs
there.

## Headers

`public/_headers` is a real, committed file — edit it there. It sets the
strict security headers modelled on the old site's, with two changes: the
old 404 inline script's `sha256-…` hash is dropped (no page carries inline
code now), and `font-src 'self'` is present so the self-hosted Geist fonts
Astro bundles into `_astro/*.woff2` load under `default-src 'none'` —
`'self'` allows only this origin's fonts, so nothing is loosened to another
host. The same file sets `Cache-Control` for `/assets/*` and `/_astro/*`
(both now serve first-party files) and a `Content-Type` for every generated
text file (`llms.txt`, `llms-full.txt`, `robots.txt`, and one block per
`/docs/<name>.md`); the `/*` security headers still apply to those paths
because matching `_headers` rules inherit together, and `npm run check`
fails if a text-file block sets anything besides its Content-Type.

## Deploy to Cloudflare Pages

One Pages project, with these settings (point the existing project at
`site/`; there is no second deployment):

| Setting | Value |
|---------|-------|
| Framework preset | None (custom build) |
| Root directory | `site` |
| Build command | `npm ci && npm run build` |
| Build output directory | `dist` |
| Production branch | `main` |
| Environment variable | `NODE_VERSION` = `22` (Node ≥ 22 is required; CI uses 24) |
| Environment variable (optional) | `SITE_URL` = your public origin, for example `https://vajra.example` — pins canonical and link-preview URLs to a custom domain; without it the build uses Cloudflare's `CF_PAGES_URL` automatically |

Build watch paths (Settings → Builds & deployments → Build watch paths),
one per line — just `site/*`:

```
site/*
```

Every source the deployment reads lives under `site/`, so nothing outside
it can stale the output. The build output directory is relative to the root
directory, so it is entered as `dist`, not `site/dist`. No secrets are
needed; `SITE_URL` is optional and only pins the public origin. `dist/` then
contains every page, the
Markdown/llms/robots files, the generated `assets/` scripts, the bundled
`_astro/` styles/scripts/fonts and `_headers` — which Pages applies,
including the custom 404 page and the text-file Content-Types. Pull-request
previews use the same settings.

## Layout

```
astro.config.mjs            Astro config (site origin from SITE_URL/CF_PAGES_URL,
                            no inlined styles/scripts; format: 'file')
package.json                Scripts: dev, build, check, preview
package-lock.json           npm lockfile for `npm ci` (Cloudflare and CI use it)
scripts/check.mjs           Post-build checker for the whole dist/ output (above)
src/data/pages.mjs          The one docs page list: order, labels, titles,
                            descriptions, search keywords (+ home/download entries
                            for llms.txt)
src/content/docs/*.html     Article bodies, one fragment per docs page
src/config/site-config.mjs  Release values (external links, version) — one place
src/config/site-url.mjs     Public origin for canonical / social-preview URLs
src/lib/docs-content.mjs    Loads the article fragments (build/dev time only)
src/lib/search-index.mjs    Derives the search index from fragments + page list
src/lib/markdown.mjs        Derives docs/*.md, llms.txt, llms-full.txt from fragments
src/scripts/site.js         Bundled enhancement script (search, copy buttons,
                            mobile docs menu, config link filling; no theme toggle)
src/layouts/Layout.astro    Shared <head> shell (canonical, Open Graph/Twitter
                            tags, fonts) and skip links on every page
src/layouts/DocsLayout.astro  Docs chrome: sidebar, article, prev/next (imports docs.css)
src/layouts/PageLayout.astro  Download/404 chrome (imports docs.css)
src/pages/index.astro       Home page
src/pages/download.astro    Download page
src/pages/changelog.astro   Changelog page: the main changes, one section per release
src/pages/404.astro         404 page
src/pages/docs/[slug].astro One docs page per DOCS_PAGES entry
src/pages/docs/[slug].md.ts Markdown endpoint per docs page
src/pages/llms.txt.ts       Generated llms.txt endpoint
src/pages/llms-full.txt.ts  Generated llms-full.txt endpoint
src/pages/robots.txt.ts     Generated robots.txt endpoint
src/pages/assets/search-index.js.ts   Generated search-index endpoint
src/pages/assets/site-config.js.ts    Generated site-config endpoint
src/components/             Home page components; Header/Footer are shared by all pages
src/styles/global.css       Design tokens and home-page base styles
src/styles/docs.css         All docs/download/404 styling (imported by the two layouts above)
public/favicon.svg          Favicon (also served at assets/logo.svg, below)
public/assets/logo.svg      Logo file at its old address
public/assets/og-card.png   Committed 1200x630 link-preview card
public/_headers             Security/cache/Content-Type headers (committed; above)
DESIGN.md                   Design rules for the home page components
README.md                   This file
```
