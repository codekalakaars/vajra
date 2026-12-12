#!/usr/bin/env node
/* Vajra website checker. No dependencies. Run: node check.mjs
   Verifies internal links/assets, docs-page coverage (search index in sync
   with the HTML, sidebar, prev/next chain), placeholder pills, basic page
   accessibility landmarks, banned unsupported-platform mentions, README
   file coverage, and docs command headings against the built CLI help when
   that file exists. */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex, docsOrder } from './build-search-index.mjs';
import { pendingChanges } from './build.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const problems = [];
function fail(msg) { problems.push(msg); }

function htmlFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...htmlFiles(p));
    else if (name.endsWith('.html')) out.push(p);
  }
  return out;
}
function rel(p) { return relative(root, p) || p; }
function attrs(html, name) {
  const re = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*"([^"]*)"|(?:^|\\s)' + name + "\\s*=\\s*'([^']*)'", 'gi');
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}
function hasId(html, id) {
  return new RegExp('id\\s*=\\s*"' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"').test(html);
}
function loadWindowScript(path) {
  const text = readFileSync(path, 'utf8');
  const fn = new Function('window', text + '\nreturn window;');
  return fn({});
}

const pages = htmlFiles(root);
const pageText = new Map(pages.map((p) => [p, readFileSync(p, 'utf8')]));

// 1. Every page: lang, title, meta description, main landmark, one h1,
//    theme-color for both schemes, and a noscript note for JS-only features.
for (const p of pages) {
  const html = pageText.get(p);
  const at = rel(p);
  if (!/<html[^>]*\blang="en"/i.test(html)) fail(at + ': missing lang="en" on <html>');
  if (!/<title>[^<]+<\/title>/i.test(html)) fail(at + ': missing <title>');
  if (!/<meta[^>]*name="description"[^>]*content="[^"]+"/i.test(html)) fail(at + ': missing meta description');
  if (!/<main\b[^>]*\bid="main"/i.test(html)) fail(at + ': missing <main id="main"> landmark');
  const h1Count = (html.match(/<h1\b/gi) || []).length;
  if (h1Count !== 1) fail(at + ': expected exactly one <h1>, found ' + h1Count);
  if (!/<meta[^>]*name="theme-color"[^>]*media="[^"]*prefers-color-scheme:\s*light/i.test(html)
    || !/<meta[^>]*name="theme-color"[^>]*media="[^"]*prefers-color-scheme:\s*dark/i.test(html)) {
    fail(at + ': missing theme-color meta for both colour schemes');
  }
  if (!/<noscript>[\s\S]*?<\/noscript>/i.test(html)) fail(at + ': missing <noscript> note for JavaScript-only features');
}

// 2. Every internal link/asset resolves; fragments point at real ids; no http(s) resource references.
for (const p of pages) {
  const html = pageText.get(p);
  const at = rel(p);
  const refs = [...attrs(html, 'href'), ...attrs(html, 'src')];
  for (const ref of refs) {
    if (/^(https?:)?\/\//i.test(ref)) {
      fail(at + ': external resource reference "' + ref + '" (placeholder URLs belong only in assets/site-config.js)');
      continue;
    }
    if (ref.startsWith('data:') || ref.startsWith('mailto:')) continue;
    const hashAt = ref.indexOf('#');
    const pathPart = (hashAt === -1 ? ref : ref.slice(0, hashAt)).split('?')[0];
    const frag = hashAt === -1 ? '' : ref.slice(hashAt + 1);
    if (pathPart === '') {
      if (frag !== '' && !hasId(html, frag)) fail(at + ': fragment "#' + frag + '" has no matching id on this page');
      continue;
    }
    let decoded;
    try { decoded = decodeURIComponent(pathPart); } catch (e) { decoded = pathPart; }
    const target = resolve(dirname(p), decoded);
    if (!existsSync(target)) { fail(at + ': unresolved reference "' + ref + '"'); continue; }
    const targetFile = statSync(target).isDirectory() ? join(target, 'index.html') : target;
    if (!existsSync(targetFile)) { fail(at + ': reference "' + ref + '" resolves to a directory without index.html'); continue; }
    if (frag !== '' && targetFile.endsWith('.html')) {
      const targetHtml = pageText.get(targetFile) || readFileSync(targetFile, 'utf8');
      if (!hasId(targetHtml, frag)) fail(at + ': reference "' + ref + '" — no id "' + frag + '" in ' + rel(targetFile));
    }
  }
}

// CSS/JS must not pull external resources or use fetch().
for (const relPath of ['assets/style.css', 'assets/site.js', 'assets/site-config.js', 'assets/search-index.js']) {
  const p = join(root, relPath);
  if (!existsSync(p)) { fail(relPath + ': missing'); continue; }
  const text = readFileSync(p, 'utf8');
  if (/url\s*\(\s*['"]?\s*(https?:)?\/\//i.test(text)) fail(relPath + ': external url() reference');
  if (/\bfetch\s*\(/.test(text)) fail(relPath + ': uses fetch() (documentation must work from file://)');
}
if (!/@media\s+print/.test(readFileSync(join(root, 'assets/style.css'), 'utf8'))) {
  fail('assets/style.css: missing @media print stylesheet');
}

// 3. Docs coverage: every docs/*.html in the search index and in every docs sidebar,
//    with aria-current on the page's own sidebar link, stable heading anchors,
//    "On this page" lists where there are 4+ sections, and exactly one visit
//    in the prev/next chain (whose order is the sidebar order).
const docsDir = join(root, 'docs');
const docPages = readdirSync(docsDir).filter((n) => n.endsWith('.html')).sort();
const indexPath = join(root, 'assets/search-index.js');
const indexText = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : '';
for (const name of docPages) {
  if (!indexText.includes('"docs/' + name + '"')) fail('assets/search-index.js: missing entry for docs/' + name);
}
// Search index must be exactly what build-search-index.mjs derives from the HTML.
try {
  const actualIndex = loadWindowScript(indexPath).VAJRA_SEARCH_INDEX;
  const expectedIndex = buildIndex();
  if (JSON.stringify(actualIndex) !== JSON.stringify(expectedIndex)) {
    fail('assets/search-index.js: out of sync with the docs HTML headings/titles/keywords — run: node build.mjs');
  }
} catch (e) {
  fail('assets/search-index.js: could not be checked against the HTML (' + e.message + ')');
}
let chainOrder = null;
try {
  chainOrder = docsOrder();
} catch (e) {
  fail('pages.json: ' + e.message);
}
try {
  for (const c of pendingChanges()) fail(c.file + ': the shared header, footer, sidebar or previous/next links differ from pages.json — run: node build.mjs');
} catch (e) {
  fail('build.mjs: ' + e.message);
}
if (chainOrder) {
  const sortedDocs = [...docPages].sort();
  const sortedChain = [...chainOrder].sort();
  if (JSON.stringify(sortedChain) !== JSON.stringify(sortedDocs)) {
    fail('docs sidebar order does not list every docs page exactly once (sidebar: ' + chainOrder.join(', ') + ')');
  }
}
for (const name of docPages) {
  const html = pageText.get(join(docsDir, name)) || '';
  const at = 'docs/' + name;
  const m = html.match(/<nav aria-label="Documentation"[^>]*>([\s\S]*?)<\/nav>/);
  if (!m) { fail(at + ': sidebar documentation nav not found'); continue; }
  const linked = new Set(attrs(m[1], 'href'));
  for (const other of docPages) {
    if (!linked.has(other)) fail(at + ': sidebar does not link to docs/' + other);
  }
  const currentHrefs = [...m[1].matchAll(/<a\b[^>]*href="([^"]+)"[^>]*aria-current="page"[^>]*>/gi)].map((x) => x[1]);
  if (currentHrefs.length !== 1 || currentHrefs[0] !== name) {
    fail(at + ': sidebar aria-current="page" must mark exactly its own link (' + name + '), found: ' + (currentHrefs.join(', ') || 'none'));
  }
  // Every h2/h3 needs a stable id anchor (for "On this page", search and links).
  const headingTags = [...html.matchAll(/<h[23]\b[^>]*>/gi)].map((x) => x[0]);
  for (const tag of headingTags) {
    if (!/\bid="[^"]+"/.test(tag)) fail(at + ': heading without id anchor: ' + tag);
  }
  // "On this page" lists the h2s, where there are 4 or more of them.
  const h2Ids = [...html.matchAll(/<h2\b[^>]*\bid="([^"]+)"/gi)].map((x) => x[1]);
  if (h2Ids.length >= 4) {
    const otp = html.match(/<nav class="on-this-page"[^>]*>([\s\S]*?)<\/nav>/);
    if (!otp) {
      fail(at + ': has ' + h2Ids.length + ' sections but no "On this page" list');
    } else {
      const otpHrefs = attrs(otp[1], 'href');
      const expected = h2Ids.map((id) => '#' + id);
      if (JSON.stringify(otpHrefs) !== JSON.stringify(expected)) {
        fail(at + ': "On this page" links do not match its h2 ids in order');
      }
    }
  }
  // Prev/next chain: exactly the neighbours in sidebar order, each page once.
  if (chainOrder) {
    const i = chainOrder.indexOf(name);
    if (i === -1) { fail(at + ': not in the sidebar/prev-next chain order'); continue; }
    const pn = html.match(/<nav class="prev-next"[^>]*>([\s\S]*?)<\/nav>/);
    if (!pn) { fail(at + ': prev/next nav not found'); continue; }
    const pnHrefs = attrs(pn[1], 'href');
    const expectedPn = [];
    if (i > 0) expectedPn.push(chainOrder[i - 1]);
    if (i < chainOrder.length - 1) expectedPn.push(chainOrder[i + 1]);
    if (JSON.stringify(pnHrefs) !== JSON.stringify(expectedPn)) {
      fail(at + ': prev/next links [' + pnHrefs.join(', ') + '] do not match chain neighbours [' + expectedPn.join(', ') + ']');
    }
    if (!/<a class="skip-link skip-link-docs" href="#docs-nav">/.test(html) || !/id="docs-nav"[^>]*tabindex="-1"/.test(html)) {
      fail(at + ': missing working "Skip to documentation navigation" link/target');
    }
  }
}

// 4. Placeholder pills: every pill carries data-placeholder naming config keys,
//    and 404.html resolves assets from siteBasePath in assets/site-config.js.
try {
  const config = loadWindowScript(join(root, 'assets/site-config.js')).VAJRA_SITE_CONFIG || {};
  const configKeys = new Set(Object.keys(config));
  if (!configKeys.has('siteBasePath')) fail('assets/site-config.js: missing siteBasePath (used by 404.html)');
  const pillRe = /<span class="pill"([^>]*)>/g;
  for (const p of pages) {
    const html = pageText.get(p);
    let m;
    while ((m = pillRe.exec(html)) !== null) {
      const dm = m[1].match(/data-placeholder="([^"]*)"/);
      if (!dm || !dm[1].trim()) { fail(rel(p) + ': pill without a data-placeholder marker'); continue; }
      for (const key of dm[1].split(',').map((s) => s.trim()).filter(Boolean)) {
        if (!configKeys.has(key)) fail(rel(p) + ': pill data-placeholder names unknown config key "' + key + '"');
      }
    }
  }
  const notFound = pageText.get(join(root, '404.html')) || '';
  if (!notFound.includes('siteBasePath') || !notFound.includes('assets/site-config.js')) {
    fail('404.html: inline script must resolve <base> from siteBasePath in assets/site-config.js');
  }
} catch (e) {
  fail('placeholder pill check failed (' + e.message + ')');
}

// 5. No page may mention unsupported platforms/agents. Patterns are assembled
//    from fragments so this checker does not itself contain them literally.
const banned = [
  new RegExp('\\bmac' + 'os\\b', 'i'),
  new RegExp('anti' + 'gravity', 'i'),
  new RegExp('\\b' + 'agy' + '\\b', 'i'),
  new RegExp('\\bT3\\s+' + 'Code\\b', 'i'),
];
for (const p of pages) {
  const text = pageText.get(p);
  for (const re of banned) if (re.test(text)) fail(rel(p) + ': mentions an unsupported platform/agent (' + re.source + ')');
}
for (const relPath of ['assets/style.css', 'assets/site.js', 'assets/site-config.js', 'assets/search-index.js']) {
  const text = readFileSync(join(root, relPath), 'utf8');
  for (const re of banned) if (re.test(text)) fail(relPath + ': mentions an unsupported platform/agent (' + re.source + ')');
}

// 6. README must mention every file in the site.
{
  const readmePath = join(root, 'README.md');
  const readme = existsSync(readmePath) ? readFileSync(readmePath, 'utf8') : '';
  const allFiles = [];
  (function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else allFiles.push(relative(root, p));
    }
  })(root);
  for (const f of allFiles) {
    if (!readme.includes(f)) fail('README.md: does not mention file ' + f);
  }
}

// 7. Headings of the form "vajra <command>" must match the CLI help (when the built CLI exists).
const cliPath = resolve(root, '..', 'packages', 'vajra', 'dist', 'cli', 'index.js');
if (!existsSync(cliPath)) {
  console.log('check: built CLI not found at ../packages/vajra/dist/cli/index.js — skipping CLI command-heading check (docs/cli.md remains the fallback source).');
} else {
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
  const headingRe = /<h[23][^>]*>([\s\S]*?)<\/h[23]>/gi;
  for (const name of docPages) {
    const html = pageText.get(join(docsDir, name)) || '';
    let m;
    while ((m = headingRe.exec(html)) !== null) {
      const text = m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const hm = text.match(/^vajra\s+([a-z][a-z0-9-]*)\b/);
      if (hm && !listed.has(hm[1])) {
        fail('docs/' + name + ': heading "' + text + '" names command "' + hm[1] + '" which is not in CLI --help');
      }
    }
  }
  console.log('check: CLI commands verified against --help (' + [...listed].sort().join(', ') + ')');
}

if (problems.length) {
  console.error('check: FAILED with ' + problems.length + ' problem(s):');
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log('check: OK — ' + pages.length + ' pages, ' + docPages.length + ' docs pages; all internal links/assets resolve, search index in sync with the HTML, sidebars mark the current page, prev/next covers every docs page once, placeholder pills are wired to site-config.js, no unsupported-platform mentions, README mentions every file, no external resource references, every page has title/description/lang/main/one h1.');
