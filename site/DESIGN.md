# Design rules for the Vajra home page

Read this whole file before writing a component.

## Character

Quiet, exact, expensive. It should feel like the logo: monochrome, geometric,
a lot of air, nothing decorative that does not mean something. Think of a
well-printed technical monograph, not a startup landing page.

## Rules

- **Monochrome only.** Use the tokens in `src/styles/global.css`. No new
  colours, no gradients on text, no glows, no shadows, no blur, no emoji, no
  icon libraries, no stock illustrations.
- **Lines, not boxes.** Separate things with 1px `var(--line)` rules and space.
  A bordered panel is for code and diagrams; use `.cut` on at most the main
  panel of a section.
- **No rounded corners.** The logo has none.
- **Type.** Sans (Geist) for reading, mono (Geist Mono) for code, labels and
  numbers. Headings use the sizes in global.css; weight 500, never bold-black.
  Body text in `var(--ink-2)`, at most about 40rem wide.
- **Alignment.** Every section uses `.wrap`. On wide screens prefer a 12-column
  grid: eyebrow and heading in the left 5 columns, content in the right 7, or
  heading above a full-width composition. Left aligned; do not centre body text.
- **Sections** are `<section class="section" aria-labelledby="...">` with an
  `.eyebrow`, one `h2`, an optional `.lede`, then content. (The hero differs.)
- **Motion** is restrained: CSS only, short, opacity or transform, and off under
  `prefers-reduced-motion`. No scroll-jacking. The page must be complete
  without JavaScript.
- **Responsive** from 360px to 1600px with no sideways scrolling. Stack to one
  column below 60rem.
- **Accessibility:** semantic HTML, one `h1` (in the hero), visible focus, text
  contrast at least 4.5:1 (`--ink-3` only for small labels on `--bg`).
- **Content-Security-Policy:** no `style=""` attributes, no inline event
  handlers, no `is:inline`. Component `<style>` and `<script>` blocks are fine
  (Astro extracts them). No requests to other hosts.

## Truth

Every claim comes from the repository's `README.md`, `docs/` or
`docs/threat-model.md`. Read them. Never invent numbers, users, testimonials,
logos, benchmarks or features. Vajra 0.0.3 is **experimental**; say so.
Do not call it unbreakable, secure or complete.

## Links

- Install: `npm install -g @codekalakaars/vajra`, then `vajra doctor`
- Commands: `vajra claude`, `vajra opencode`, `vajra codex`, `vajra run -- <command>`
- `/download`, `/docs/overview`, `/docs/quickstart`, `/docs/threat-model`
- `https://github.com/codekalakaars/vajra`
- `https://www.npmjs.com/package/@codekalakaars/vajra`

## Working rules for agents

Edit only the files your task names. Do not change `global.css`, `Layout.astro`,
`index.astro`, `Mark.astro` or `Wordmark.astro`; if you need something there,
say so in your report. Other agents are working in this checkout at the same
time: build only with `npx astro build --outDir /tmp/<your-own-folder>` from
`site/`. Do not commit, push or install packages.

## Tagline

The product tagline is **Security Layer for CLI Agents**, written exactly so.

## One site: docs, download and 404

These pages are Astro pages in this project, in the same design as the home
page. There is no second site and nothing is copied in from elsewhere.

- **Dark only.** No light theme and no theme toggle. No teal, no second accent.
- **One header and footer** on every page, the home page's. Documentation adds a
  sidebar (left), the article (at most about 44rem) and "on this page" (right,
  wide screens only). Below 60rem the sidebar is a disclosure above the article.
- **Docs type is for reading.** Smaller headings than the home page: h1 about
  2.25rem, h2 about 1.5rem, h3 about 1.125rem. A 1px rule above each h2.
- **Code blocks** are `--bg-sunken` with a 1px border and square corners.
  **Tables** have horizontal rules only. **Callouts** are a left rule in
  `--ink` (warnings) or `--line-strong` (notes) with a mono label, no fill.
- **Current page** in the sidebar: `--ink` text and the logo's small diamond.

### Contract between the structure and the style work

The ported pages keep the old pages' element structure and class names
(`docs-layout`, `docs-sidebar`, `docs-nav`, `docs-content`, `docs-search`,
`search-results`, `docs-menu`, `on-this-page`, `prev-next`, `codeblock`,
`prompt`, `table-wrap`, `callout`, `note`, `warn`, `lead`, `steps`, `card`,
`grid`, `facts`, `download-card`, `terminal`, `diagram`, `btn`, `btn-primary`,
`btn-ghost`, `skip-link`). All their styling is in `src/styles/docs.css`,
scoped so that it cannot change the home page.
