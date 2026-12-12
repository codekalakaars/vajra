#!/usr/bin/env node
/* Regenerate the parts every page shares, the search index, and the
   agent-readable Markdown files. No dependencies.

     node build.mjs            rewrite the shared header, footer, documentation sidebar and
                               previous/next links of every page from pages.json, then rewrite
                               assets/search-index.js and the Markdown files
                               (build-markdown.mjs: docs/<page>.md, llms.txt, llms-full.txt)
     node build.mjs --check    change nothing; exit 1 and name the files that are out of date

   The page content between the sidebar and the previous/next links is never touched. To add
   or reorder a documentation page, edit pages.json only. */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex, renderIndex } from './build-search-index.mjs';
import { buildMarkdownFiles } from './build-markdown.mjs';

const root = dirname(fileURLToPath(import.meta.url));

const LOGO = '<svg viewBox="0 0 48 48" role="img" aria-hidden="true" focusable="false" class="logo"><path d="M24 3 40 9v15c0 10-7 17-16 21C15 41 8 34 8 24V9Z" fill="#0f766e"/><path d="M24 11 34 24 24 37 14 24Z" fill="#ecfdf5"/><path d="M24 18.5 28.5 24 24 29.5 19.5 24Z" fill="#0f766e"/></svg>';

export function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function readPages() {
  const manifest = JSON.parse(readFileSync(join(root, 'pages.json'), 'utf8'));
  if (!Array.isArray(manifest.docs) || manifest.docs.length === 0) throw new Error('pages.json: "docs" must be a non-empty array');
  for (const entry of manifest.docs) {
    if (!/^[a-z0-9-]+\.html$/.test(entry.file) || typeof entry.label !== 'string' || entry.label === '') {
      throw new Error('pages.json: every docs entry needs a "file" like "overview.html" and a non-empty "label"');
    }
  }
  return manifest.docs;
}

/** kind: 'home' | 'download' | 'docs' | 'other'; prefix: '' for the site root, '../' inside docs/. */
export function renderHeader(prefix, kind) {
  const current = (k) => (kind === k ? ' aria-current="page"' : '');
  const noscript = kind === 'docs'
    ? ''
    : '\n<noscript><span class="noscript-note">Theme toggle and copy buttons need JavaScript; your system colour scheme is used and all text works without it.</span></noscript>';
  return '<header class="site-header"><div class="container header-inner">\n'
    + '<a class="brand" href="' + prefix + 'index.html">' + LOGO + '<span>Vajra<small>Confined coding agents</small></span></a>\n'
    + '<nav class="main-nav" aria-label="Main"><ul>\n'
    + '<li><a href="' + prefix + 'index.html"' + current('home') + '>Home</a></li>\n'
    + '<li><a href="' + prefix + 'download.html"' + current('download') + '>Download</a></li>\n'
    + '<li><a href="' + prefix + 'docs/overview.html"' + current('docs') + '>Documentation</a></li>\n'
    + '</ul></nav>\n'
    + '<button id="theme-toggle" class="theme-toggle" type="button" hidden aria-label="Switch color theme">Dark theme</button>'
    + noscript + '\n</div></header>';
}

export function renderFooter(prefix) {
  return '<footer class="site-footer"><div class="container footer-inner">\n'
    + '<div><p><strong>Vajra</strong> — free software under the <span>Apache License 2.0</span>.</p>\n'
    + '<p>Linux only. <a href="#" data-config-href="repositoryUrl">source repository</a> <span class="pill" data-placeholder="repositoryUrl">Placeholder</span></p></div>\n'
    + '<nav aria-label="Footer"><ul>\n'
    + '<li><a href="' + prefix + 'index.html">Home</a></li>\n'
    + '<li><a href="' + prefix + 'download.html">Download</a></li>\n'
    + '<li><a href="' + prefix + 'docs/overview.html">Documentation</a></li>\n'
    + '</ul></nav>\n</div></footer>';
}

export function renderSidebarList(docs, file) {
  const items = docs.map((d) => '<li><a href="' + d.file + '"' + (d.file === file ? ' aria-current="page"' : '') + '>' + escapeHtml(d.label) + '</a></li>');
  return '<ul class="docs-nav">\n' + items.join('\n') + '\n</ul>';
}

export function renderPrevNext(docs, file) {
  const i = docs.findIndex((d) => d.file === file);
  const prev = i > 0 ? '<a href="' + docs[i - 1].file + '">← ' + escapeHtml(docs[i - 1].label) + '</a>' : '<span class="spacer"></span>';
  const next = i < docs.length - 1 ? '<a href="' + docs[i + 1].file + '">' + escapeHtml(docs[i + 1].label) + ' →</a>' : '<span class="spacer"></span>';
  return '<nav class="prev-next" aria-label="Previous and next documentation pages">' + prev + next + '</nav>';
}

function replaceOnce(html, pattern, replacement, what, file) {
  if (!pattern.test(html)) throw new Error(file + ': ' + what + ' not found');
  return html.replace(pattern, () => replacement);
}

/** The page's HTML with its shared parts regenerated. */
export function syncPage(file, html, docs) {
  const inDocs = file.startsWith('docs/');
  const prefix = inDocs ? '../' : '';
  const kind = inDocs ? 'docs' : file === 'index.html' ? 'home' : file === 'download.html' ? 'download' : 'other';
  let out = replaceOnce(html, /<header class="site-header">[\s\S]*?<\/header>/, renderHeader(prefix, kind), 'the site header', file);
  out = replaceOnce(out, /<footer class="site-footer">[\s\S]*?<\/footer>/, renderFooter(prefix), 'the site footer', file);
  if (inDocs) {
    const name = file.slice('docs/'.length);
    if (!docs.some((d) => d.file === name)) throw new Error(file + ': not listed in pages.json');
    out = replaceOnce(out, /<ul class="docs-nav">[\s\S]*?<\/ul>/, renderSidebarList(docs, name), 'the documentation sidebar list', file);
    out = replaceOnce(out, /<nav class="prev-next"[^>]*>[\s\S]*?<\/nav>/, renderPrevNext(docs, name), 'the previous/next links', file);
    // Discovery for agents and crawlers: the Markdown version of this page,
    // generated beside it by build-markdown.mjs. Any existing alternate link
    // is replaced, so hand edits cannot leave a stale or duplicate one.
    out = out.replace(/<link\b(?=[^>]*\brel="alternate")(?=[^>]*\btype="text\/markdown")[^>]*>\n?/g, '');
    out = replaceOnce(out, /<\/head>/, '<link rel="alternate" type="text/markdown" href="' + name.replace(/\.html$/, '.md') + '">\n</head>', 'the closing </head> tag', file);
  }
  return out;
}

export function pageFiles(docs) {
  const onDisk = readdirSync(join(root, 'docs')).filter((n) => n.endsWith('.html')).sort();
  const listed = docs.map((d) => d.file).sort();
  if (JSON.stringify(onDisk) !== JSON.stringify(listed)) {
    throw new Error('docs/ and pages.json disagree: on disk [' + onDisk.join(', ') + '], listed [' + listed.join(', ') + ']');
  }
  return ['index.html', 'download.html', '404.html', ...docs.map((d) => 'docs/' + d.file)];
}

/** Every generated file whose committed text differs from what the generator would write:
 *  the HTML pages (shared parts), and the Markdown files derived from the docs HTML. */
export function pendingChanges() {
  const docs = readPages();
  const changed = [];
  for (const file of pageFiles(docs)) {
    const path = join(root, file);
    const html = readFileSync(path, 'utf8');
    const next = syncPage(file, html, docs);
    if (next !== html) changed.push({ file, path, next });
  }
  for (const generated of buildMarkdownFiles()) {
    const path = join(root, generated.file);
    let current = '';
    try { current = readFileSync(path, 'utf8'); } catch (e) { current = ''; }
    if (current !== generated.text) changed.push({ file: generated.file, path, next: generated.text });
  }
  return changed;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const check = process.argv.includes('--check');
  const changed = pendingChanges();
  const indexPath = join(root, 'assets', 'search-index.js');
  const indexText = renderIndex(buildIndex());
  const indexStale = readFileSync(indexPath, 'utf8') !== indexText;
  if (check) {
    for (const c of changed) console.error('build: ' + c.file + ' is out of date; run node build.mjs');
    if (indexStale) console.error('build: assets/search-index.js is out of date; run node build.mjs');
    process.exit(changed.length > 0 || indexStale ? 1 : 0);
  }
  for (const c of changed) writeFileSync(c.path, c.next);
  // The search index is read from the pages as they are now, so it follows any change above.
  writeFileSync(indexPath, renderIndex(buildIndex()));
  console.log('build: updated ' + changed.length + ' file(s); search index rewritten');
}
