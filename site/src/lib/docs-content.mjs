// Article bodies for the docs pages, loaded as raw text at build/dev time.
// Each file in src/content/docs/ is the fragment rendered inside
// <div class="docs-content"> by src/pages/docs/[slug].astro; the Markdown
// and search-index generators read the same fragments through this map, so
// the HTML, Markdown and search index can never drift apart.
const modules = import.meta.glob('../content/docs/*.html', { query: '?raw', import: 'default', eager: true });

export const DOCS_CONTENT = Object.fromEntries(
  Object.entries(modules).map(([path, text]) => [path.split('/').pop().replace(/\.html$/, ''), text]),
);

export function docsContent(slug) {
  const text = DOCS_CONTENT[slug];
  if (typeof text !== 'string') throw new Error('docs-content: no article fragment for slug "' + slug + '"');
  return text;
}
