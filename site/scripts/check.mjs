#!/usr/bin/env node
// Check the built site in dist (or a passed build directory). No dependencies.
// Usage: node scripts/check.mjs [distDir]   (default: ./dist, i.e. after `npm run build`;
// pass a directory for a build made with a different --outDir)
//
// Fails when:
// - any page has a style="" attribute, an inline <script> or <style>, or a
//   request to another host (see below) — there is no hashed-inline-script
//   exception any more, because no page carries inline code;
// - a fetched resource on any page in dist requests another host — any
//   src, stylesheet/icon href, poster, srcset, … pointing at http(s)://…
//   or //…. Plain <a href> links may point at another host (GitHub, npm)
//   because following one is a navigation, not a request the page makes;
// - a local link or asset referenced by any HTML page does not exist in
//   dist, checked as a file, an extensionless page (/download ->
//   download.html, /docs/overview -> docs/overview.html, as the home page
//   links them and Cloudflare Pages serves them), or a directory index —
//   and a #fragment must name a real id in the page it lands on. Relative
//   references resolve against the page's own canonical (extensionless)
//   URL, so ../index.html, quickstart.html and overview.md from a docs
//   page are checked from /docs/…, exactly as a browser resolves them.
//   A fragment on a .md target is checked against the ids of the sibling
//   HTML page, which is where its headings live;
// - a Markdown link in a dist .md/.txt file (docs/*.md, llms.txt,
//   llms-full.txt) is broken by the same rules (a bare #fragment in a
//   .txt file is checked against every docs page's ids together, because
//   llms-full.txt aggregates them);
// - a url(…) in a dist stylesheet points at a local file that does not
//   exist, or at another host;
// - an entry in assets/search-index.js (the docs search results link to
//   entry.url and entry.url#heading.id) does not resolve, or names a
//   heading id that is not in its page;
// - every page carries a canonical link and matching Open Graph / Twitter
//   card tags (summary_large_image) pointing at the shared 1200x630 PNG card
//   at /assets/og-card.png, with absolute URLs when SITE_URL/CF_PAGES_URL is
//   configured and root-relative URLs otherwise;
// - the checks ported from the old static site's checker still apply, over
//   dist/: every docs page has a title, meta description, lang, a main
//   landmark, exactly one h1 and (where JavaScript-only features are hidden)
//   a noscript note; the search index and every Markdown/llms file in dist
//   are exactly what the generators derive from src/content/docs/*.html and
//   src/data/pages.mjs; sidebars link every docs page and mark the current
//   one, previous/next follows the page list, every h2/h3 has an id,
//   "On this page" lists the h2 ids where there are 4+ sections, each docs
//   page carries exactly one alternate Markdown link and its Markdown
//   headings match its HTML headings; robots.txt allows crawling; _headers
//   keeps the strict security headers (no hash, no unsafe-inline) and sets a
//   Content-Type, and nothing else, for every generated text file; no docs,
//   download, changelog or 404 page (or generated text file) mentions an unsupported
//   platform/agent; placeholder/config keys named in pages exist in
//   src/config/site-config.mjs; and "vajra <command>" headings match the
//   built CLI's --help when that CLI is present.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCS_PAGES } from '../src/data/pages.mjs';
import { SITE_CONFIG } from '../src/config/site-config.mjs';
import { siteOrigin } from '../src/config/site-url.mjs';
import { buildIndex, headingText, renderIndex } from '../src/lib/search-index.mjs';
import { buildMarkdownFiles } from '../src/lib/markdown.mjs';

const siteRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distArg = process.argv.slice(2).find((arg) => !arg.startsWith('-'));
const distDir = distArg ? resolve(process.cwd(), distArg) : join(siteRoot, 'dist');
const indexPath = join(distDir, 'index.html');
const relToDist = (path) => relative(distDir, path).split(sep).join('/');

const problems = [];
const fail = (msg) => problems.push(msg);
let refsChecked = 0;

if (!existsSync(indexPath)) {
  console.error(`check: ${indexPath} does not exist — run \`npm run build\` first (or pass the build's output directory).`);
  process.exit(1);
}

function walkFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walkFiles(path));
    else out.push(path);
  }
  return out;
}
const allFiles = walkFiles(distDir);
const htmlPages = allFiles.filter((path) => path.endsWith('.html'));

function idsIn(text) {
  const ids = new Set();
  for (const m of text.matchAll(/\bid\s*=\s*"([^"]+)"/gi)) ids.add(m[1]);
  for (const m of text.matchAll(/\bid\s*=\s*'([^']+)'/gi)) ids.add(m[1]);
  return ids;
}
const idsByFile = new Map();
function idsOfFile(path) {
  if (!idsByFile.has(path)) idsByFile.set(path, idsIn(readFileSync(path, 'utf8')));
  return idsByFile.get(path);
}

function parseAttrs(attrText) {
  const attrs = new Map();
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    attrs.set(m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? null);
  }
  return attrs;
}

// Resolve a local path part (no query/fragment) to a file in dist, or null.
function resolveLocal(pathPart) {
  const target = pathPart.startsWith('/') ? resolve(distDir, '.' + pathPart) : resolve(distDir, pathPart);
  if (target !== distDir && !target.startsWith(distDir + sep)) return null;
  const candidates = pathPart.endsWith('/')
    ? [join(target, 'index.html')]
    : [target, target + '.html', join(target, 'index.html')];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function safeDecode(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

// The URL a browser sees for a page file, in dev, preview and on
// Cloudflare Pages: index.html files at their directory, others
// extensionless (every page is an Astro route, so no rewriting is needed).
function canonicalBase(pageFile) {
  const rel = relToDist(pageFile);
  if (rel === 'index.html') return '/';
  if (rel.endsWith('/index.html')) return '/' + rel.slice(0, -'index.html'.length);
  return '/' + rel.slice(0, -'.html'.length);
}

// Absolute path a reference resolves to from a page at basePath, decoded.
function resolveAgainst(pathPart, basePath) {
  return safeDecode(new URL(pathPart, 'http://local' + basePath).pathname);
}

// Ids a fragment on `found` must name, or null when fragments do not
// apply to that kind of file (images, stylesheets, … and .md targets
// whose sibling HTML page is missing are handled by the caller).
function fragmentIds(found) {
  if (found.endsWith('.html')) return { ids: idsOfFile(found), file: found };
  if (found.endsWith('.md')) {
    const sibling = found.slice(0, -'.md'.length) + '.html';
    return existsSync(sibling) ? { ids: idsOfFile(sibling), file: sibling } : null;
  }
  return null;
}

let where = 'dist/index.html';
let currentBase = '/';
let currentIds = new Set();

function checkRef(tag, attr, rawValue, allowOtherHost) {
  const value = rawValue.trim();
  if (value === '') return;
  const label = `<${tag} ${attr}="${value}">`;

  if (value.startsWith('#')) {
    refsChecked += 1;
    const frag = safeDecode(value.slice(1));
    if (frag && !currentIds.has(frag)) fail(`${where}: ${label} — no id "${frag}" in this page`);
    return;
  }
  // Schemes that make no request to a host. data:/blob: resources are
  // governed by the CSP directives that name them; mailto:/tel: only ever
  // appear on plain links. A javascript: URL is an inline script in all but
  // spelling, so it fails like one.
  if (/^javascript:/i.test(value)) {
    fail(`${where}: ${label} — a javascript: URL is inline script`);
    return;
  }
  if (/^(data|blob|mailto|tel|sms|magnet):/i.test(value)) return;

  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(value)) {
    if (!allowOtherHost) fail(`${where}: ${label} — requests another host (only plain <a> links may leave this origin)`);
    return;
  }

  refsChecked += 1;
  const hashAt = value.indexOf('#');
  const pathPart = (hashAt === -1 ? value : value.slice(0, hashAt)).split('?')[0];
  const frag = hashAt === -1 ? '' : safeDecode(value.slice(hashAt + 1));
  if (pathPart === '') {
    if (frag && !currentIds.has(frag)) fail(`${where}: ${label} — no id "${frag}" in this page`);
    return;
  }
  const found = resolveLocal(resolveAgainst(pathPart, currentBase));
  if (!found) {
    fail(`${where}: ${label} — local reference does not exist in ${distDir}`);
    return;
  }
  if (frag && (found.endsWith('.html') || found.endsWith('.md'))) {
    const target = fragmentIds(found);
    if (!target || !target.ids.has(frag)) {
      fail(`${where}: ${label} — no id "${frag}" in ${target ? relToDist(target.file) : relToDist(found).replace(/\.md$/, '.html') + ' (missing)'}`);
    }
  }
}

function checkSrcset(tag, attr, value) {
  for (const candidate of value.split(',')) {
    const url = candidate.trim().split(/\s+/)[0];
    if (url) checkRef(tag, attr, url, false);
  }
}

const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
for (const pageFile of htmlPages) {
  const html = readFileSync(pageFile, 'utf8');
  where = 'dist/' + relToDist(pageFile);
  currentBase = canonicalBase(pageFile);
  currentIds = idsOfFile(pageFile);
  for (const m of html.matchAll(tagRe)) {
    if (m[1]) continue; // closing tag
    const tag = m[2].toLowerCase();
    const attrs = parseAttrs(m[3]);
    // A canonical link names this page's own URL and is metadata, not a
    // resource the browser fetches, so it may carry the absolute origin.
    const canonicalLink = tag === 'link' && (attrs.get('rel') || '').toLowerCase().split(/\s+/).includes('canonical');

    // The deployment CSP allows only 'self' styles and scripts, with no
    // inline exception on any page (Astro extracts component styles and
    // scripts into files; the generated config/search scripts are external).
    if (attrs.has('style')) fail(`${where}: <${tag}> has a style="" attribute (style-src 'self' allows no inline style)`);
    if (tag === 'style') fail(`${where}: inline <style> element (styles must come from a file under style-src 'self')`);
    if (tag === 'script' && !(attrs.get('src') || '').trim()) fail(`${where}: inline <script> element (script-src 'self' allows no inline script here)`);

    // Links that leave the site open in a new tab. The config placeholders
    // count: site.js points them at another host.
    if (tag === 'a' && (/^(https?:)?\/\//i.test(attrs.get('href') || '') || attrs.has('data-config-href'))) {
      if (attrs.get('target') !== '_blank' || !/\bnoopener\b/.test(attrs.get('rel') || '')) {
        fail(`${where}: external link "${attrs.get('href')}" needs target="_blank" rel="noopener noreferrer"`);
      }
    }

    for (const [name, value] of attrs) {
      if (value === null) continue;
      // A plain link whose target another host is fine: the browser only goes
      // there when the reader follows it. Anything that is fetched on load —
      // scripts, styles, images, media, forms, even a link's ping — must stay
      // on this host.
      const plainLink = (tag === 'a' || tag === 'area') && name === 'href';
      if (name === 'href' || name === 'src' || name === 'poster' || name === 'action' || name === 'background' || name === 'ping' || (name === 'data' && tag === 'object')) {
        checkRef(tag, name, value, plainLink || (canonicalLink && name === 'href'));
      } else if (name === 'srcset' || name === 'imagesrcset') {
        checkSrcset(tag, name, value);
      }
    }
  }
}

// Markdown links in the generated .md/.txt files, by the same rules.
// Fenced and inline code are removed first so bracketed code such as
// [--agent <name>] is never mistaken for a link.
{
  const allHtmlIds = new Set(htmlPages.flatMap((path) => [...idsOfFile(path)]));
  for (const file of allFiles.filter((path) => path.endsWith('.md') || path.endsWith('.txt'))) {
    const at = 'dist/' + relToDist(file);
    const basePath = '/' + relToDist(file);
    const kept = [];
    let inFence = false;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
      if (!inFence) kept.push(line);
    }
    const scannable = kept.join('\n').replace(/`[^`\n]*`/g, '');
    for (const m of scannable.matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)) {
      let raw = m[2];
      if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1);
      if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(raw) || /^(data|blob|mailto|tel|sms|magnet):/i.test(raw)) continue;
      if (/^javascript:/i.test(raw)) {
        fail(`${at}: markdown link "${raw}" — a javascript: URL is inline script`);
        continue;
      }
      refsChecked += 1;
      const hashAt = raw.indexOf('#');
      const pathPart = (hashAt === -1 ? raw : raw.slice(0, hashAt)).split('?')[0];
      const frag = hashAt === -1 ? '' : safeDecode(raw.slice(hashAt + 1));
      if (pathPart === '') {
        if (!frag) continue;
        const ids = file.endsWith('.md')
          ? (existsSync(file.slice(0, -'.md'.length) + '.html') ? idsOfFile(file.slice(0, -'.md'.length) + '.html') : new Set())
          : allHtmlIds;
        if (!ids.has(frag)) fail(`${at}: markdown link "${raw}" — no id "${frag}" in this file's page`);
        continue;
      }
      const found = resolveLocal(resolveAgainst(pathPart, basePath));
      if (!found) {
        fail(`${at}: markdown link "${raw}" — local reference does not exist in ${distDir}`);
        continue;
      }
      if (frag && (found.endsWith('.html') || found.endsWith('.md'))) {
        const target = fragmentIds(found);
        if (!target || !target.ids.has(frag)) {
          fail(`${at}: markdown link "${raw}" — no id "${frag}" in ${target ? relToDist(target.file) : relToDist(found).replace(/\.md$/, '.html') + ' (missing)'}`);
        }
      }
    }
  }
}

// url(…) references in dist stylesheets (the bundled fonts).
for (const file of allFiles.filter((path) => path.endsWith('.css'))) {
  const at = 'dist/' + relToDist(file);
  const basePath = '/' + relToDist(file);
  for (const m of readFileSync(file, 'utf8').matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/g)) {
    const value = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (value === '' || value.startsWith('#') || /^(data|blob):/i.test(value)) continue;
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(value)) {
      fail(`${at}: url("${value}") — requests another host (stylesheets may load only from this origin)`);
      continue;
    }
    refsChecked += 1;
    const pathPart = value.split('#')[0].split('?')[0];
    if (pathPart === '') continue;
    if (!resolveLocal(resolveAgainst(pathPart, basePath))) {
      fail(`${at}: url("${value}") — local reference does not exist in ${distDir}`);
    }
  }
}

// Docs-search results link to entry.url and entry.url#heading.id.
{
  const searchIndexPath = join(distDir, 'assets', 'search-index.js');
  if (existsSync(searchIndexPath)) {
    const at = 'dist/assets/search-index.js';
    let currentEntryFile = null;
    let currentEntryFailed = false;
    for (const m of readFileSync(searchIndexPath, 'utf8').matchAll(/(?:^|[\s,{])(url|id)\s*:\s*"([^"]+)"/g)) {
      refsChecked += 1;
      if (m[1] === 'url') {
        const pathPart = safeDecode(m[2]).split('#')[0].split('?')[0];
        currentEntryFile = resolveLocal(resolveAgainst(pathPart, '/'));
        currentEntryFailed = !currentEntryFile;
        if (!currentEntryFile) fail(`${at}: search entry url "${m[2]}" — local reference does not exist in ${distDir}`);
      } else if (currentEntryFailed) {
        // Already reported for this entry's url above.
      } else if (currentEntryFile) {
        const target = fragmentIds(currentEntryFile);
        if (!target || !target.ids.has(m[2])) {
          fail(`${at}: search heading id "${m[2]}" — no such id in ${target ? relToDist(target.file) : relToDist(currentEntryFile)}`);
        }
      } else {
        fail(`${at}: search heading id "${m[2]}" appears before any entry url`);
      }
    }
  }
}

// --- Checks ported from the old static site's checker, over dist/ --------
// (Basic landmarks, docs coverage, generated-file sync, robots/_headers and
// banned mentions. The old checks that no longer have a subject — a
// hand-maintained search index in sync with committed HTML, a shared-parts
// build step, theme-color metas for two colour schemes, and a README
// mentioning every file — are replaced by the exact-sync generation checks
// and the single page list below.)
{
  const docsSlugs = DOCS_PAGES.map((p) => p.slug);
  const distDocsHtml = new Set(
    allFiles.filter((f) => relToDist(f).startsWith('docs/') && f.endsWith('.html')).map((f) => relToDist(f).slice('docs/'.length, -'.html'.length)),
  );
  for (const slug of docsSlugs) {
    if (!distDocsHtml.has(slug)) fail(`dist/docs/${slug}.html: docs page from src/data/pages.mjs is missing in ${distDir}`);
  }
  for (const slug of distDocsHtml) {
    if (!docsSlugs.includes(slug)) fail(`dist/docs/${slug}.html: built docs page is not listed in src/data/pages.mjs`);
  }
  const distDocsMd = new Set(
    allFiles.filter((f) => relToDist(f).startsWith('docs/') && f.endsWith('.md')).map((f) => relToDist(f).slice('docs/'.length, -'.md'.length)),
  );
  for (const slug of docsSlugs) {
    if (!distDocsMd.has(slug)) fail(`dist/docs/${slug}.md: generated Markdown page is missing in ${distDir}`);
  }
  for (const slug of distDocsMd) {
    if (!docsSlugs.includes(slug)) fail(`dist/docs/${slug}.md: built Markdown page is not listed in src/data/pages.mjs`);
  }

  const contentPage = (name) => join(distDir, name);
  const contentPages = ['download.html', 'changelog.html', '404.html', ...docsSlugs.map((s) => `docs/${s}.html`)];
  const readDist = (rel) => (existsSync(contentPage(rel)) ? readFileSync(contentPage(rel), 'utf8') : '');

  // The changelog page has a section for every release in CHANGELOG.md, in the
  // same order, and the newest is the version the site offers.
  {
    const released = [...readFileSync(join(siteRoot, '..', 'CHANGELOG.md'), 'utf8').matchAll(/^## \[(\d+\.\d+\.\d+)\] - (\S+)/gm)].map((m) => `${m[1]} ${m[2]}`);
    const shown = [...readDist('changelog.html').matchAll(/<section class="log" id="v([^"]+)"[\s\S]*?<time datetime="([^"]+)"/g)].map((m) => `${m[1]} ${m[2]}`);
    if (shown.join() !== released.join()) fail(`changelog.html: releases must match CHANGELOG.md (${released.join(', ')}), found: ${shown.join(', ') || 'none'}`);
    if (shown[0]?.split(' ')[0] !== SITE_CONFIG.version) fail(`changelog.html: the newest release must be ${SITE_CONFIG.version}, the version in src/config/site-config.mjs`);
    // Code there never wraps, so a longer piece widens the whole page on a phone unless it says where it may break.
    for (const [, code] of readDist('changelog.html').matchAll(/<code>([\s\S]*?)<\/code>/g)) {
      const longest = Math.max(...code.split('<wbr>').map((part) => part.replace(/&[^;]+;/g, 'x').trim().length));
      if (longest > 30) fail(`changelog.html: "${code}" is too wide for a phone; put <wbr> where it may break`);
    }
  }

  // Every content page: lang, title, meta description, main landmark, one
  // h1, and a noscript note (search/copy/config links are JS-hidden there).
  for (const rel of contentPages) {
    const html = readDist(rel);
    if (!html) continue; // already reported missing above
    if (!/<html[^>]*\blang="en"/i.test(html)) fail(`${rel}: missing lang="en" on <html>`);
    if (!/<title>[^<]+<\/title>/i.test(html)) fail(`${rel}: missing <title>`);
    if (!/<meta[^>]*name="description"[^>]*content="[^"]+"/i.test(html)) fail(`${rel}: missing meta description`);
    if (!/<main\b[^>]*\bid="main"/i.test(html)) fail(`${rel}: missing <main id="main"> landmark`);
    const h1Count = (html.match(/<h1\b/gi) || []).length;
    if (h1Count !== 1) fail(`${rel}: expected exactly one <h1>, found ${h1Count}`);
    if (!/<noscript>[\s\S]*?<\/noscript>/i.test(html)) fail(`${rel}: missing <noscript> note for JavaScript-only features`);
    // Tags must nest and close (one stray closing tag once broke a page).
    const bare = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g, '');
    const open = [];
    const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
    for (const [, closing, name, attrsText] of bare.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g)) {
      const tag = name.toLowerCase();
      if (voidTags.has(tag) || attrsText.endsWith('/')) continue;
      if (!closing) open.push(tag);
      else if (open.pop() !== tag) { fail(`${rel}: </${tag}> does not match the open tag`); open.length = 0; break; }
    }
    if (open.length > 0) fail(`${rel}: never closed: ${open.join(', ')}`);
  }

  // Social previews: every built page carries its canonical URL and matching
  // Open Graph / Twitter card tags; the shared card exists in dist as a
  // 1200x630 PNG; and URLs are absolute under the configured origin when one
  // is set (root-relative only for local builds without SITE_URL/CF_PAGES_URL).
  {
    const origin = siteOrigin();
    const expectedWidth = 1200;
    const expectedHeight = 630;
    const cardPath = '/assets/og-card.png';
    const decode = (text) => text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity) => {
      const key = entity.toLowerCase();
      if (key === 'amp') return '&';
      if (key === 'lt') return '<';
      if (key === 'gt') return '>';
      if (key === 'quot') return '"';
      if (key === 'apos') return "'";
      const code = key.startsWith('#x') ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    });
    const tagAttrs = (html, tag) => [...html.matchAll(new RegExp(`<${tag}\\b((?:"[^"]*"|'[^']*'|[^'">])*)>`, 'gi'))].map((m) => parseAttrs(m[1]));
    const pngSizes = new Map();
    const pngSize = (file) => {
      if (pngSizes.has(file)) return pngSizes.get(file);
      const buf = readFileSync(file);
      const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      const size = buf.length >= 24 && signature.every((byte, i) => buf[i] === byte)
        ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
        : null;
      pngSizes.set(file, size);
      return size;
    };
    const requiredMetas = [
      'og:type', 'og:site_name', 'og:locale', 'og:title', 'og:description', 'og:url',
      'og:image', 'og:image:type', 'og:image:width', 'og:image:height', 'og:image:alt',
      'twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'twitter:image:alt',
    ];
    for (const pageFile of htmlPages) {
      const rel = relToDist(pageFile);
      const html = readFileSync(pageFile, 'utf8');
      const metas = new Map();
      for (const attrs of tagAttrs(html, 'meta')) {
        const key = (attrs.get('name') || attrs.get('property') || '').trim().toLowerCase();
        if (key) metas.set(key, (attrs.get('content') || '').trim());
      }
      for (const key of requiredMetas) {
        if (!metas.get(key)) fail(`${rel}: missing non-empty <meta ${key.startsWith('og:') ? 'property' : 'name'}="${key}">`);
      }
      if ((metas.get('og:type') || '') !== 'website') fail(`${rel}: og:type must be website`);
      if ((metas.get('og:site_name') || '') !== 'Vajra') fail(`${rel}: og:site_name must be Vajra`);
      if ((metas.get('og:locale') || '') !== 'en_US') fail(`${rel}: og:locale must be en_US`);
      if ((metas.get('twitter:card') || '') !== 'summary_large_image') fail(`${rel}: twitter:card must be summary_large_image`);
      if ((metas.get('og:image:type') || '') !== 'image/png') fail(`${rel}: og:image:type must be image/png`);
      for (const [og, twitter] of [['og:title', 'twitter:title'], ['og:description', 'twitter:description'], ['og:image', 'twitter:image'], ['og:image:alt', 'twitter:image:alt']]) {
        if (metas.get(og) !== metas.get(twitter)) fail(`${rel}: ${og} and ${twitter} must match`);
      }
      if (metas.get('og:description') !== metas.get('description')) fail(`${rel}: og:description must match the meta description`);
      const titleTag = html.match(/<title>([\s\S]*?)<\/title>/i);
      if (titleTag && decode(metas.get('og:title') || '') !== decode(titleTag[1]).trim()) {
        fail(`${rel}: og:title must match the page <title>`);
      }
      const route = rel === 'index.html' ? '/' : rel.endsWith('/index.html') ? '/' + rel.slice(0, -'index.html'.length) : '/' + rel.slice(0, -'.html'.length);
      const expectedCanonical = origin ? origin + route : route;
      const expectedImage = origin ? origin + cardPath : cardPath;
      const canonicals = tagAttrs(html, 'link')
        .filter((attrs) => (attrs.get('rel') || '').toLowerCase().split(/\s+/).includes('canonical'))
        .map((attrs) => (attrs.get('href') || '').trim());
      if (canonicals.length !== 1) fail(`${rel}: expected exactly one <link rel="canonical">, found ${canonicals.length}`);
      else if (canonicals[0] !== expectedCanonical) fail(`${rel}: canonical link must be ${expectedCanonical}, found ${canonicals[0] || '(empty)'}`);
      if (metas.get('og:url') !== expectedCanonical) fail(`${rel}: og:url must be ${expectedCanonical}, found ${metas.get('og:url') || '(missing)'}`);
      if (metas.get('og:image') !== expectedImage) fail(`${rel}: og:image must be ${expectedImage}, found ${metas.get('og:image') || '(missing)'}`);
      const imagePath = origin ? (metas.get('og:image') || '').startsWith(origin + '/') ? new URL(metas.get('og:image')).pathname : null : (metas.get('og:image') || '').startsWith('/') ? metas.get('og:image') : null;
      if (!imagePath) fail(`${rel}: og:image must be ${origin ? origin + cardPath : cardPath}`);
      else {
        const imageFile = resolveLocal(imagePath);
        if (!imageFile) fail(`${rel}: og:image ${metas.get('og:image')} does not exist in ${distDir}`);
        else {
          const size = pngSize(imageFile);
          if (!size) fail(`${rel}: og:image ${imagePath} is not a PNG file`);
          else {
            if (size.width !== expectedWidth || size.height !== expectedHeight) {
              fail(`${rel}: og:image ${imagePath} is ${size.width}x${size.height}, expected ${expectedWidth}x${expectedHeight}`);
            }
            if (Number(metas.get('og:image:width')) !== size.width || Number(metas.get('og:image:height')) !== size.height) {
              fail(`${rel}: og:image:width/height must match the ${size.width}x${size.height} card`);
            }
          }
        }
      }
    }
  }

  // Generated files in dist are exactly what the generators derive from the
  // sources — the search index (byte for byte) and every Markdown file.
  const fragments = {};
  for (const slug of docsSlugs) {
    const path = join(siteRoot, 'src', 'content', 'docs', slug + '.html');
    if (!existsSync(path)) { fail(`src/content/docs/${slug}.html: article fragment is missing`); continue; }
    fragments[slug] = readFileSync(path, 'utf8');
  }
  let generated = [];
  try {
    if (Object.keys(fragments).length === docsSlugs.length) {
      const expectedIndex = renderIndex(buildIndex(fragments));
      const actualIndexPath = join(distDir, 'assets', 'search-index.js');
      if (!existsSync(actualIndexPath)) fail(`dist/assets/search-index.js: generated search index is missing in ${distDir}`);
      else if (readFileSync(actualIndexPath, 'utf8') !== expectedIndex) {
        fail('dist/assets/search-index.js: out of sync with src/content/docs/*.html and src/data/pages.mjs — rebuild the site');
      }
      generated = buildMarkdownFiles(fragments);
    }
  } catch (e) {
    fail('generated files: ' + e.message);
  }
  const generatedByFile = new Map(generated.map((f) => [f.file, f.text]));
  for (const f of generated) {
    const path = join(distDir, f.file);
    if (!existsSync(path)) { fail(`dist/${f.file}: generated Markdown file is missing — rebuild the site`); continue; }
    if (readFileSync(path, 'utf8') !== f.text) fail(`dist/${f.file}: out of date with src/content/docs/*.html — rebuild the site`);
  }

  // Docs coverage in the built pages: sidebar, current page, heading ids,
  // "On this page", prev/next, the docs skip link, one alternate link.
  const hrefsIn = (html) => [...html.matchAll(/\bhref\s*=\s*"([^"]*)"/gi)].map((m) => m[1]);
  docsSlugs.forEach((slug, i) => {
    const rel = `docs/${slug}.html`;
    const html = readDist(rel);
    if (!html) return;
    const nav = html.match(/<nav aria-label="Documentation"[^>]*>([\s\S]*?)<\/nav>/);
    if (!nav) {
      fail(`${rel}: sidebar documentation nav not found`);
    } else {
      const linked = new Set(hrefsIn(nav[1]));
      for (const other of docsSlugs) {
        if (!linked.has('/docs/' + other)) fail(`${rel}: sidebar does not link to /docs/${other}`);
      }
      const currentHrefs = [...nav[1].matchAll(/<a\b[^>]*href="([^"]+)"[^>]*aria-current="page"[^>]*>/gi)].map((x) => x[1]);
      if (currentHrefs.length !== 1 || currentHrefs[0] !== '/docs/' + slug) {
        fail(`${rel}: sidebar aria-current="page" must mark exactly its own link (/docs/${slug}), found: ${currentHrefs.join(', ') || 'none'}`);
      }
    }
    for (const tag of [...html.matchAll(/<h[23]\b[^>]*>/gi)].map((x) => x[0])) {
      if (!/\bid="[^"]+"/.test(tag)) fail(`${rel}: heading without id anchor: ${tag}`);
    }
    const h2Ids = [...html.matchAll(/<h2\b[^>]*\bid="([^"]+)"/gi)].map((x) => x[1]);
    if (h2Ids.length >= 4) {
      const otp = html.match(/<nav class="on-this-page"[^>]*>([\s\S]*?)<\/nav>/);
      if (!otp) fail(`${rel}: has ${h2Ids.length} sections but no "On this page" list`);
      else if (JSON.stringify(hrefsIn(otp[1])) !== JSON.stringify(h2Ids.map((id) => '#' + id))) {
        fail(`${rel}: "On this page" links do not match its h2 ids in order`);
      }
    }
    const pn = html.match(/<nav class="prev-next"[^>]*>([\s\S]*?)<\/nav>/);
    if (!pn) fail(`${rel}: prev/next nav not found`);
    else {
      const expectedPn = [];
      if (i > 0) expectedPn.push('/docs/' + docsSlugs[i - 1]);
      if (i < docsSlugs.length - 1) expectedPn.push('/docs/' + docsSlugs[i + 1]);
      if (JSON.stringify(hrefsIn(pn[1])) !== JSON.stringify(expectedPn)) {
        fail(`${rel}: prev/next links [${hrefsIn(pn[1]).join(', ')}] do not match chain neighbours [${expectedPn.join(', ')}]`);
      }
    }
    if (!/<a class="skip-link skip-link-docs" href="#docs-nav"[^>]*>/.test(html) || !/id="docs-nav"[^>]*tabindex="-1"/.test(html)) {
      fail(`${rel}: missing working "Skip to documentation navigation" link/target`);
    }
    const alternates = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0])
      .filter((t) => /\brel="alternate"/i.test(t) && /\btype="text\/markdown"/i.test(t));
    if (alternates.length !== 1) fail(`${rel}: expected exactly one <link rel="alternate" type="text/markdown">, found ${alternates.length}`);
    else if (!new RegExp('\\bhref="' + slug + '\\.md"').test(alternates[0])) fail(`${rel}: alternate Markdown link must point at ${slug}.md (found: ${alternates[0]})`);
  });

  // Markdown headings match the HTML headings (levels and text), llms.txt
  // links every Markdown page, and llms-full.txt holds every title in order.
  const outsideFences = (text) => {
    let inFence = false;
    const kept = [];
    for (const line of (text || '').split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
      if (!inFence) kept.push(line);
    }
    return kept.join('\n');
  };
  const mdHeadingsOf = (text) => [...outsideFences(text).matchAll(/^(#{1,6})\s+(.+?)\s*$/gm)].map((m) => ({
    level: m[1].length,
    text: m[2].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\\([\\`*_[\]<>|~])/g, '$1').replace(/[*`]/g, '').replace(/\s+/g, ' ').trim(),
  }));
  for (const slug of docsSlugs) {
    const html = readDist(`docs/${slug}.html`);
    if (!html) continue;
    const expectedHeadings = [...html.matchAll(/<h([1-3])[^>]*>([\s\S]*?)<\/h[1-3]>/gi)]
      .map((m) => ({ level: Number(m[1]), text: headingText(m[2]) }));
    const actualHeadings = mdHeadingsOf(generatedByFile.get(`docs/${slug}.md`) || '');
    if (JSON.stringify(actualHeadings) !== JSON.stringify(expectedHeadings)) {
      fail(`dist/docs/${slug}.md: headings do not match dist/docs/${slug}.html (level and text, pills excluded)`);
    }
  }
  const llmsText = generatedByFile.get('llms.txt') || '';
  for (const slug of docsSlugs) {
    if (!llmsText.includes(`](docs/${slug}.md)`)) fail(`dist/llms.txt: does not link to docs/${slug}.md`);
  }
  try {
    const expectedTitles = buildIndex(fragments).map((e) => e.title);
    const fullTitles = mdHeadingsOf(generatedByFile.get('llms-full.txt') || '').filter((h) => h.level === 1).map((h) => h.text);
    if (JSON.stringify(fullTitles.slice(1)) !== JSON.stringify(expectedTitles)) {
      fail('dist/llms-full.txt: page headings are not every docs page title in page-list order');
    }
  } catch (e) {
    fail('dist/llms-full.txt: could not be checked against the docs titles (' + e.message + ')');
  }

  // robots.txt allows crawling and invents no absolute URL.
  const robotsPath = join(distDir, 'robots.txt');
  if (!existsSync(robotsPath)) {
    fail('dist/robots.txt: missing');
  } else {
    const robots = readFileSync(robotsPath, 'utf8');
    if (!/^\s*User-agent:\s*\*\s*$/im.test(robots)) fail('dist/robots.txt: must allow every crawler (User-agent: *)');
    if (!/^\s*Allow:\s*\/\s*$/im.test(robots)) fail('dist/robots.txt: must allow crawling of the site (Allow: /)');
    if (/^\s*Disallow:\s*\/\s*$/im.test(robots)) fail('dist/robots.txt: blanket Disallow prevents the crawling it is meant to allow');
    if (/^Sitemap:/im.test(robots)) fail('dist/robots.txt: a Sitemap line needs an absolute URL, and the site has no known domain — remove it');
  }

  // _headers: the /* security headers (with no inline-script hash and no
  // weakening), and each text file names only its Content-Type.
  const headersPath = join(distDir, '_headers');
  if (!existsSync(headersPath)) {
    fail('dist/_headers: missing (public/_headers is a committed file)');
  } else {
    const headersText = readFileSync(headersPath, 'utf8');
    const blocks = new Map();
    let current = null;
    for (const line of headersText.split('\n')) {
      if (/^\s*#/.test(line) || line.trim() === '') continue;
      if (/^\s/.test(line)) {
        if (!current) continue;
        const colon = line.indexOf(':');
        if (colon === -1) { fail(`dist/_headers: malformed header line "${line.trim()}"`); continue; }
        if (!blocks.has(current)) blocks.set(current, new Map());
        blocks.get(current).set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      } else current = line.trim();
    }
    const rootBlock = blocks.get('/*') || new Map();
    for (const name of ['content-security-policy', 'x-content-type-options', 'referrer-policy', 'permissions-policy', 'cross-origin-opener-policy']) {
      if (!rootBlock.has(name)) fail('dist/_headers: /* block no longer sets ' + name + ' (the text files inherit the security headers from it)');
    }
    const csp = rootBlock.get('content-security-policy') || '';
    for (const directive of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "img-src 'self' data:", "base-uri 'self'", "connect-src 'self'", "form-action 'none'", "frame-ancestors 'none'"]) {
      if (!csp.includes(directive)) fail(`dist/_headers: Content-Security-Policy no longer contains "${directive}"`);
    }
    if (/sha256-|unsafe-inline|unsafe-eval|\*/.test(csp.replace("default-src 'none'", ''))) {
      fail('dist/_headers: Content-Security-Policy widened beyond the strict policy (hash, unsafe-*, or a wildcard host)');
    }
    const requiredTypes = [['/llms.txt', 'text/plain; charset=utf-8'], ['/llms-full.txt', 'text/plain; charset=utf-8'], ['/robots.txt', 'text/plain; charset=utf-8']];
    for (const slug of docsSlugs) requiredTypes.push([`/docs/${slug}.md`, 'text/markdown; charset=utf-8']);
    for (const [pattern, type] of requiredTypes) {
      const block = blocks.get(pattern);
      if (!block) { fail(`dist/_headers: no block for ${pattern} — add its Content-Type`); continue; }
      if ((block.get('content-type') || '').toLowerCase() !== type) fail(`dist/_headers: ${pattern} must set Content-Type: ${type}`);
      for (const key of block.keys()) {
        if (key !== 'content-type') fail(`dist/_headers: ${pattern} block sets ${key} — text-file blocks set only Content-Type, so no security header can be weakened there`);
      }
    }
  }

  // No stale reference to the old static site in the built text output.
  for (const file of allFiles.filter((f) => /\.(html|md|txt|js)$/.test(f))) {
    const text = readFileSync(file, 'utf8');
    if (/website\/build|website\/check|\.\.\/website/.test(text)) {
      fail(`dist/${relToDist(file)}: still references the old website/ build`);
    }
  }

  // Placeholder pills and config-filled links must name config keys that
  // exist in the one config module.
  const configKeys = new Set(Object.keys(SITE_CONFIG));
  for (const rel of contentPages) {
    const html = readDist(rel);
    if (!html) continue;
    for (const m of html.matchAll(/<span class="pill"([^>]*)>/g)) {
      const dm = m[1].match(/data-placeholder="([^"]*)"/);
      if (!dm || !dm[1].trim()) { fail(`${rel}: pill without a data-placeholder marker`); continue; }
      for (const key of dm[1].split(',').map((s) => s.trim()).filter(Boolean)) {
        if (!configKeys.has(key)) fail(`${rel}: pill data-placeholder names unknown config key "${key}"`);
      }
    }
    for (const m of html.matchAll(/data-(?:config|config-href)="([^"]+)"/g)) {
      if (!configKeys.has(m[1])) fail(`${rel}: data-config names unknown config key "${m[1]}" (src/config/site-config.mjs)`);
    }
  }

  // No content page or generated text file may mention an unsupported
  // platform/agent. Patterns are assembled from fragments so this checker
  // does not itself contain them literally.
  const banned = [
    new RegExp('\\bmac' + 'os\\b', 'i'),
    new RegExp('anti' + 'gravity', 'i'),
    new RegExp('\\b' + 'agy' + '\\b', 'i'),
    new RegExp('\\bT3\\s+' + 'Code\\b', 'i'),
  ];
  for (const rel of contentPages) {
    const text = readDist(rel);
    for (const re of banned) if (re.test(text)) fail(`${rel}: mentions an unsupported platform/agent (${re.source})`);
  }
  for (const [file, text] of generatedByFile) {
    for (const re of banned) if (re.test(text)) fail(`dist/${file}: mentions an unsupported platform/agent (${re.source})`);
  }
  for (const rel of ['src/scripts/site.js', 'src/config/site-config.mjs', 'src/lib/search-index.mjs', 'src/lib/markdown.mjs']) {
    const path = join(siteRoot, rel);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    for (const re of banned) if (re.test(text)) fail(`${rel}: mentions an unsupported platform/agent (${re.source})`);
    if (/url\s*\(\s*['"]?\s*(https?:)?\/\//i.test(text)) fail(`${rel}: external url() reference`);
    if (/\bfetch\s*\(/.test(text)) fail(`${rel}: uses fetch() (the site enhancement must not need network requests beyond its own files)`);
  }

  // "vajra <command>" headings must match the built CLI help, when present.
  const cliPath = resolve(siteRoot, '..', 'packages', 'vajra', 'dist', 'cli', 'index.js');
  if (!existsSync(cliPath)) {
    console.log('check: built CLI not found at ../packages/vajra/dist/cli/index.js — skipping CLI command-heading check.');
  } else {
    try {
      const helpEnv = { ...process.env };
      delete helpEnv.DISPLAY; delete helpEnv.WAYLAND_DISPLAY; delete helpEnv.XAUTHORITY;
      const help = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8', env: helpEnv });
      const commandsSection = help.split(/Commands:/)[1] || '';
      const listed = new Set();
      for (const line of commandsSection.split('\n')) {
        if (/^Start here:/.test(line)) break;
        const mm = line.match(/^  ([a-z][a-z0-9-]*)(\s|$)/);
        if (mm) listed.add(mm[1]);
      }
      if (listed.size === 0) fail('check: could not parse any commands from CLI --help');
      for (const slug of docsSlugs) {
        const html = readDist(`docs/${slug}.html`);
        for (const m of html.matchAll(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/gi)) {
          const text = m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          const hm = text.match(/^vajra\s+([a-z][a-z0-9-]*)\b/);
          if (hm && !listed.has(hm[1])) {
            fail(`dist/docs/${slug}.html: heading "${text}" names command "${hm[1]}" which is not in CLI --help`);
          }
        }
      }
      console.log('check: CLI commands verified against --help (' + [...listed].sort().join(', ') + ')');
    } catch (e) {
      fail('check: CLI command-heading check failed (' + e.message + ')');
    }
  }
}

if (problems.length) {
  console.error(`check: FAILED with ${problems.length} problem(s) in ${distDir}:`);
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log(`check: OK — every page has no style="" attributes, no inline <script>/<style> and no requests to another host; all ${refsChecked} local link/asset reference(s) across ${htmlPages.length} HTML page(s) (plus Markdown, stylesheet and search-index references) exist in ${distDir}; docs sidebars, prev/next, search index, Markdown/llms files, robots.txt, _headers and social-preview tags are in sync with src/.`);
