#!/usr/bin/env node
/* Build the agent-readable Markdown files from the docs HTML. No dependencies.
   Run by `node build.mjs` as its last step (also runnable alone:
   node build-markdown.mjs). The HTML stays the single source of truth: for
   every page in pages.json this writes docs/<page>.md, plus llms.txt (the
   index of those pages) and llms-full.txt (every page in one file at the
   site root). check.mjs re-derives the same files and fails when the
   committed copies are stale, so they cannot drift from the HTML.

   There is no known absolute site URL (assets/site-config.js holds only
   placeholders), so every link here is relative and there is deliberately
   no sitemap.xml, which would need absolute URLs.

   Placeholder pills are site chrome, not page text, so they are left out —
   the same rule build-search-index.mjs applies to headings. A link whose
   href is filled in by assets/site-config.js at view time (still the "#"
   placeholder today) stays "#" in the Markdown, as it does in the static
   HTML. */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeEntities, docsOrder, parsePage } from './build-search-index.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const INLINE_TAGS = new Set(['a', 'abbr', 'b', 'code', 'em', 'i', 'img', 's', 'small', 'span', 'strong', 'sub', 'sup', 'u', 'br', 'wbr']);
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'header', 'footer', 'aside', 'form', 'button', 'svg', 'input', 'select', 'textarea']);

// --- A small tolerant HTML parser -----------------------------------------
// The docs HTML is hand-written and not perfectly nested (one list item
// closes a <strong> around an unclosed <code>), so a closing tag pops the
// stack up to its matching open tag and a stray closing tag is ignored,
// which is how a browser reads the same markup.

function parseAttrs(s) {
  const attrs = {};
  const re = /([^\s=\/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
    attrs[m[1].toLowerCase()] = decodeEntities(value);
  }
  return attrs;
}

export function parseHtml(html) {
  const tree = { tag: '#root', attrs: {}, children: [] };
  const stack = [tree];
  const pushText = (t) => { if (t) stack[stack.length - 1].children.push({ tag: '#text', text: t }); };
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) { pushText(html.slice(i)); break; }
    if (lt > i) pushText(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    let j = lt + 1;
    let quote = null;
    while (j < html.length) {
      const c = html[j];
      if (quote) { if (c === quote) quote = null; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      j += 1;
    }
    const raw = html.slice(lt + 1, j);
    i = j + 1;
    if (raw.startsWith('!') || raw.startsWith('?')) continue;
    const closing = raw.startsWith('/');
    const body = closing ? raw.slice(1) : raw;
    const nameMatch = body.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
    if (!nameMatch) { pushText('<' + raw + '>'); continue; }
    const tag = nameMatch[1].toLowerCase();
    if (closing) {
      for (let k = stack.length - 1; k > 0; k -= 1) {
        if (stack[k].tag === tag) { stack.length = k; break; }
      }
      continue;
    }
    const node = { tag, attrs: parseAttrs(body.slice(nameMatch[0].length)), children: [] };
    stack[stack.length - 1].children.push(node);
    if (!/\/\s*$/.test(body) && !VOID.has(tag)) stack.push(node);
  }
  return tree;
}

function classList(node) {
  return (node.attrs.class || '').split(/\s+/).filter(Boolean);
}

function isPill(node) {
  return node.tag === 'span' && classList(node).includes('pill');
}

function isSkipped(node) {
  if (SKIP_TAGS.has(node.tag)) return true;
  const classes = classList(node);
  // Generated site navigation (the previous/next chain, the sidebar list):
  // the extraction below already cuts the previous/next nav out, and this
  // keeps any other such chrome out of the Markdown as well.
  return classes.includes('prev-next') || classes.includes('docs-nav');
}

// The authored content of a docs page: inside <div class="docs-content">,
// up to the generated previous/next links (the same boundary README.md
// describes for hand edits).
export function extractDocsContent(html) {
  const startTag = '<div class="docs-content">';
  const start = html.indexOf(startTag);
  if (start === -1) throw new Error('docs page: <div class="docs-content"> not found');
  const contentStart = start + startTag.length;
  const end = html.indexOf('<nav class="prev-next"', contentStart);
  if (end === -1) throw new Error('docs page: previous/next nav not found after the content');
  return html.slice(contentStart, end);
}

// The "← Back to Vajra home" line is the same generated page template as
// the header, sidebar and previous/next links, so it is left out too; the
// page title that follows it is the first line of the Markdown.
function removeBackToHome(children) {
  for (let i = 0; i < children.length; i += 1) {
    const node = children[i];
    if (node.tag === '#text') continue;
    if (node.tag === 'p') {
      const anchors = [];
      (function collect(n) {
        if (n.tag === 'a') anchors.push(n);
        for (const c of n.children || []) collect(c);
      })(node);
      if (anchors.length === 1 && /(^|\/)index\.html$/.test(anchors[0].attrs.href || '')) {
        children.splice(i, 1);
      }
    }
    return; // only the first element is the template paragraph
  }
}

function contentChildren(html) {
  const tree = parseHtml(extractDocsContent(html));
  const wrapper = tree.children.find((n) => n.tag === 'div' && classList(n).includes('docs-content'));
  const children = wrapper ? wrapper.children : tree.children;
  removeBackToHome(children);
  return children;
}

// --- Link rewriting ---------------------------------------------------------
// mode 'docs': the Markdown sits beside its HTML in docs/, so a link to a
// sibling docs page becomes that page's .md file and other relative links
// (home, download) keep their HTML target, which has no Markdown version.
// mode 'root': llms-full.txt sits at the site root, so paths are resolved
// from docs/ first. Fragments are HTML heading ids and are kept unchanged
// in both modes, so a fragment names the same anchor it names in the HTML.
// External, mailto: and placeholder ("#") links are left exactly as written.

function splitHref(href) {
  const at = href.indexOf('#');
  return at === -1
    ? { path: href, fragment: '' }
    : { path: href.slice(0, at), fragment: href.slice(at) };
}

function resolveFromDocs(path) {
  const parts = ['docs'];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

export function rewriteHref(href, docsSet, mode) {
  if (!href || href.startsWith('#') || /^(https?:)?\/\//i.test(href) || /^[a-z][a-z0-9+.-]*:/i.test(href)) return href;
  const { path, fragment } = splitHref(href);
  if (path === '') return href;
  const clean = path.split('?')[0];
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  const isDocsPage = docsSet.has(base) && base.endsWith('.html');
  if (mode === 'root') {
    let resolved = resolveFromDocs(clean);
    if (isDocsPage) resolved = resolved.slice(0, -'.html'.length) + '.md';
    return resolved + fragment;
  }
  if (isDocsPage) return clean.slice(0, -'.html'.length) + '.md' + fragment;
  return href;
}

// --- Inline rendering -------------------------------------------------------

function escapeText(s, ctx) {
  let out = s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\*/g, '\\*');
  // An underscore between two word characters cannot start emphasis, so
  // names like VAJRA_HEADLESS stay readable; one at a word edge can, so it
  // is escaped.
  out = out.replace(/_/g, (m, offset, str) => {
    const prev = str[offset - 1] || '';
    const next = str[offset + 1] || '';
    return /\w/.test(prev) && /\w/.test(next) ? '_' : '\\_';
  });
  out = out.replace(/\[/g, '\\[');
  out = out.replace(/</g, (m, offset, str) => (/[a-zA-Z/!]/.test(str[offset + 1] || '') ? '\\<' : '<'));
  if (ctx.inTable) out = out.replace(/\|/g, '\\|');
  out = out.replace(/~~/g, '\\~\\~');
  return out;
}

function rawText(node) {
  if (node.tag === '#text') return node.text;
  return (node.children || []).map(rawText).join('');
}

function codeSpan(node, ctx) {
  let content = decodeEntities(rawText(node)).replace(/\s+/g, ' ');
  if (content === '') return '';
  // A pipe inside a code span still splits a Markdown table cell, so it is
  // escaped there; elsewhere the code span protects it.
  if (ctx.inTable) content = content.replace(/\|/g, '\\|');
  let longest = 0;
  for (const run of content.match(/`+/g) || []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(longest + 1);
  const pad = content.startsWith('`') || content.endsWith('`')
    || (/\s/.test(content[0]) && /\s/.test(content[content.length - 1]) && content.trim() !== '');
  return fence + (pad ? ' ' : '') + content + (pad ? ' ' : '') + fence;
}

function renderInlineChildren(node, ctx) {
  return node.children.map((c) => renderInline(c, ctx)).join('');
}

function wrappedInline(node, ctx, wrap) {
  const inner = renderInlineChildren(node, ctx);
  const core = inner.trim().replace(/\s*\n\s*/g, ' ');
  if (!core) return inner;
  return (/^\s/.test(inner) ? ' ' : '') + wrap(core) + (/\s$/.test(inner) ? ' ' : '');
}

function renderInline(node, ctx) {
  if (node.tag === '#text') {
    return escapeText(decodeEntities(node.text).replace(/\s+/g, ' '), ctx);
  }
  if (isPill(node) || isSkipped(node)) return '';
  switch (node.tag) {
    case 'br':
      return ctx.inTable ? ' ' : '\n';
    case 'code':
      return codeSpan(node, ctx);
    case 'strong':
    case 'b':
      return wrappedInline(node, ctx, (t) => '**' + t + '**');
    case 'em':
    case 'i':
      return wrappedInline(node, ctx, (t) => '*' + t + '*');
    case 's':
    case 'del':
      return wrappedInline(node, ctx, (t) => '~~' + t + '~~');
    case 'a': {
      const text = renderInlineChildren(node, ctx).trim().replace(/\s*\n\s*/g, ' ');
      const href = node.attrs.href;
      if (href === undefined) return text;
      const target = rewriteHref(href, ctx.docsSet, ctx.mode);
      const shown = text === '' ? escapeText(target, ctx) : text;
      const destination = /[\s()]/.test(target) ? '<' + target + '>' : target;
      return '[' + shown + '](' + destination + ')';
    }
    case 'img': {
      const alt = decodeEntities(node.attrs.alt || '').replace(/\s+/g, ' ').trim().replace(/[\[\]]/g, '');
      const src = rewriteHref(node.attrs.src || '', ctx.docsSet, ctx.mode);
      return '![' + alt + '](' + src + ')';
    }
    default:
      // Every other inline element (span, small, and any block element that
      // reaches inline context) keeps its text and drops its tag.
      return renderInlineChildren(node, ctx);
  }
}

// A paragraph (or a list item's first line) must not start a new Markdown
// block by accident, so a leading block marker is escaped.
function escapeLineStarts(text) {
  return text.split('\n').map((line) => line
    .replace(/^(\s*)#(?=\s|$)/, '$1\\#')
    .replace(/^(\s*)>(?=\s|$)/, '$1\\>')
    .replace(/^(\s*)([-+])(?=\s)/, '$1\\$2')
    .replace(/^(\s*)(\d+)([.)])(?=\s)/, '$1$2\\$3')).join('\n');
}

function trimmedLines(text) {
  return text.split('\n').map((l) => l.trim()).join('\n').trim();
}

// --- Block rendering --------------------------------------------------------

function renderPre(node) {
  let content = decodeEntities(rawText(node)).replace(/\r\n/g, '\n').replace(/^\n/, '').replace(/\n+$/, '');
  const codeChild = node.children.find((c) => c.tag === 'code');
  const langMatch = ((node.attrs.class || '') + ' ' + (codeChild ? codeChild.attrs.class || '' : '')).match(/language-([a-z0-9+-]+)/i);
  let longest = 0;
  for (const run of content.match(/`+/g) || []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return fence + (langMatch ? langMatch[1] : '') + '\n' + content + (content === '' ? '' : '\n') + fence;
}

function renderList(node, ctx) {
  const ordered = node.tag === 'ol';
  const start = ordered ? (parseInt(node.attrs.start || '1', 10) || 1) : 1;
  const lines = [];
  let index = 0;
  for (const item of node.children) {
    if (item.tag !== 'li') continue;
    const marker = ordered ? String(start + index) + '.' : '-';
    index += 1;
    const blocks = renderBlocks(item.children, ctx);
    if (blocks.length === 0) { lines.push(marker); continue; }
    const itemLines = blocks.join('\n\n').split('\n');
    lines.push(marker + ' ' + itemLines[0]);
    for (const rest of itemLines.slice(1)) lines.push(rest === '' ? '' : '  ' + rest);
  }
  return lines.join('\n');
}

function cellText(cell, ctx) {
  const blocks = renderBlocks(cell.children, { ...ctx, inTable: true });
  const parts = blocks.map((block) => {
    const blockLines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const isList = blockLines.length > 0 && /^(?:[-*+]|\d+[.)])\s/.test(blockLines[0]);
    const stripped = blockLines.map((l) => l.replace(/^(?:[-*+]|\d+[.)])\s+/, ''));
    return stripped.join(isList ? '; ' : ' ');
  }).filter(Boolean);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function renderTable(node, ctx) {
  const rows = [];
  (function collect(n) {
    for (const c of n.children || []) {
      if (c.tag === 'tr') rows.push(c);
      else if (c.tag === 'thead' || c.tag === 'tbody' || c.tag === 'tfoot') collect(c);
    }
  })(node);
  if (rows.length === 0) return [];
  const rowCells = (tr) => tr.children.filter((c) => c.tag === 'td' || c.tag === 'th').map((c) => cellText(c, ctx));
  let header = rowCells(rows[0]);
  let bodyRows = rows.slice(1);
  if (rows[0].children.some((c) => c.tag === 'td') && !rows[0].children.some((c) => c.tag === 'th')) {
    header = rows[0].children.filter((c) => c.tag === 'td' || c.tag === 'th').map(() => '');
    bodyRows = rows;
  }
  const width = header.length;
  if (width === 0) return [];
  const format = (cells) => '| ' + cells.join(' | ') + ' |';
  const lines = [format(header), format(Array.from({ length: width }, () => '---'))];
  for (const tr of bodyRows) {
    const cells = rowCells(tr);
    while (cells.length < width) cells.push('');
    lines.push(format(cells.slice(0, width)));
  }
  return [lines.join('\n')];
}

function quoteBlocks(blocks) {
  const inner = blocks.join('\n\n');
  if (!inner.trim()) return [];
  return [inner.split('\n').map((l) => (l ? '> ' + l : '>')).join('\n')];
}

function renderBlock(node, ctx) {
  const classes = classList(node);
  if (node.tag === 'div' && classes.includes('callout')) {
    return quoteBlocks(renderBlocks(node.children, ctx));
  }
  if (/^h[1-6]$/.test(node.tag)) {
    const text = renderInlineChildren(node, ctx).replace(/\s+/g, ' ').trim();
    return text ? ['#'.repeat(Number(node.tag[1])) + ' ' + text] : [];
  }
  switch (node.tag) {
    case 'p': {
      const text = escapeLineStarts(trimmedLines(renderInlineChildren(node, ctx)));
      return text ? [text] : [];
    }
    case 'pre':
      return [renderPre(node)];
    case 'ul':
    case 'ol': {
      const list = renderList(node, ctx);
      return list ? [list] : [];
    }
    case 'table':
      return renderTable(node, ctx);
    case 'hr':
      return ['---'];
    case 'blockquote':
      return quoteBlocks(renderBlocks(node.children, ctx));
    case 'dl': {
      const blocks = [];
      for (const child of node.children) {
        if (child.tag === 'dt') {
          const text = renderInlineChildren(child, ctx).replace(/\s+/g, ' ').trim();
          if (text) blocks.push('**' + text + '**');
        } else if (child.tag === 'dd') {
          blocks.push(...renderBlocks(child.children, ctx));
        }
      }
      return blocks;
    }
    case 'dt': {
      const text = renderInlineChildren(node, ctx).replace(/\s+/g, ' ').trim();
      return text ? ['**' + text + '**'] : [];
    }
    case 'dd':
      return renderBlocks(node.children, ctx);
    default:
      // Wrappers with no Markdown of their own — <div class="table-wrap">,
      // codeblock and card divs, sections, the "On this page" nav — keep
      // their children and drop the tag.
      return renderBlocks(node.children, ctx);
  }
}

function renderBlocks(children, ctx) {
  const blocks = [];
  let inlineBuffer = [];
  const flush = () => {
    if (inlineBuffer.length === 0) return;
    const text = escapeLineStarts(trimmedLines(inlineBuffer.map((n) => renderInline(n, ctx)).join('')));
    inlineBuffer = [];
    if (text) blocks.push(text);
  };
  for (const node of children) {
    // A whitespace-only text node still matters between two inline elements
    // (the space after a </strong> before a <code>), so it is buffered like
    // any other inline node; flush() trims it away at block edges.
    if (node.tag !== '#text' && isSkipped(node)) continue;
    if (node.tag !== '#text' && isPill(node)) continue;
    if (node.tag === '#text' || INLINE_TAGS.has(node.tag)) {
      inlineBuffer.push(node);
    } else {
      flush();
      blocks.push(...renderBlock(node, ctx));
    }
  }
  flush();
  return blocks;
}

export function fragmentToMarkdown(children, docsSet, mode) {
  return renderBlocks(children, { inTable: false, docsSet, mode }).join('\n\n');
}

// --- llms.txt and llms-full.txt ----------------------------------------------

function metaDescription(html) {
  const m = html.match(/<meta[^>]*name="description"[^>]*content="([^"]*)"/i);
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : '';
}

function leadParagraph(html) {
  const m = html.match(/<p class="lead">([\s\S]*?)<\/p>/i);
  if (!m) return '';
  const text = decodeEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  return text;
}

function linkTextOf(title) {
  return title.replace(/[\[\]]/g, '').trim();
}

function docsListLines(entries) {
  return entries.map((e) => '- [' + linkTextOf(e.title) + '](' + e.mdFile + '): ' + e.description);
}

function renderLlmsTxt(entries, lead, sitePages) {
  const lines = [
    '# Vajra',
    '',
    '> ' + lead,
    '',
    'Plain Markdown versions of the HTML documentation, generated from the HTML by `website/build.mjs`; the HTML pages remain the source text. The complete documentation in one file is [llms-full.txt](llms-full.txt).',
    '',
    '## Documentation',
    '',
    ...docsListLines(entries),
  ];
  if (sitePages.length > 0) {
    lines.push('', '## Site pages', '');
    for (const p of sitePages) lines.push('- [' + linkTextOf(p.label) + '](' + p.file + '): ' + p.description);
  }
  return lines.join('\n') + '\n';
}

function renderLlmsFull(entries, lead) {
  const header = [
    '# Vajra documentation',
    '',
    '> ' + lead,
    '',
    'The complete Markdown text of every documentation page, in sidebar order, generated from the HTML by `website/build.mjs`; the HTML pages remain the source text. Each page below is also served on its own:',
    '',
    ...docsListLines(entries),
  ].join('\n');
  const sections = entries.map((e) => '<!-- Source: docs/' + e.name + '; Markdown: ' + e.mdFile + ' -->\n\n' + e.bodyRoot);
  return header + '\n\n---\n\n' + sections.join('\n\n---\n\n') + '\n';
}

/** Every generated agent-readable file, as { file, text } with site-relative paths. */
export function buildMarkdownFiles() {
  const names = docsOrder();
  const docsSet = new Set(names);
  const files = [];
  const entries = [];
  const htmlByName = new Map();
  for (const name of names) {
    const html = readFileSync(join(root, 'docs', name), 'utf8');
    htmlByName.set(name, html);
    const base = name.slice(0, -'.html'.length);
    const mdFile = 'docs/' + base + '.md';
    const children = contentChildren(html);
    const entry = {
      name,
      mdFile,
      title: parsePage(html).title,
      description: metaDescription(html),
      bodyDocs: fragmentToMarkdown(children, docsSet, 'docs'),
      bodyRoot: fragmentToMarkdown(children, docsSet, 'root'),
    };
    entries.push(entry);
    files.push({
      file: mdFile,
      text: '<!-- Generated from docs/' + name + ' by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->\n\n' + entry.bodyDocs + '\n',
    });
  }
  const leadSource = htmlByName.get('overview.html') || htmlByName.get(names[0]) || '';
  const lead = leadParagraph(leadSource);
  const sitePages = [
    { label: 'Home', file: 'index.html' },
    { label: 'Download', file: 'download.html' },
  ].map((p) => ({ ...p, description: metaDescription(readFileSync(join(root, p.file), 'utf8')) }))
    .filter((p) => p.description);
  files.push({ file: 'llms.txt', text: renderLlmsTxt(entries, lead, sitePages) });
  files.push({ file: 'llms-full.txt', text: renderLlmsFull(entries, lead) });
  return files;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const files = buildMarkdownFiles();
  for (const f of files) writeFileSync(join(root, f.file), f.text);
  console.log('build-markdown: wrote ' + files.length + ' file(s) (' + files.filter((f) => f.file.endsWith('.md')).length + ' Markdown pages, llms.txt, llms-full.txt)');
}
