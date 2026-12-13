import type { APIRoute } from 'astro'
import { buildIndex, renderIndex } from '../../lib/search-index.mjs'
import { DOCS_CONTENT } from '../../lib/docs-content.mjs'

// Serves the docs search index (window.VAJRA_SEARCH_INDEX) generated at build
// time (and in dev) from the article fragments in src/content/docs/ through
// the page list in src/data/pages.mjs. Never a hand-kept copy.
export const GET: APIRoute = () => {
  const text = renderIndex(buildIndex(DOCS_CONTENT))
  return new Response(text, { headers: { 'Content-Type': 'application/javascript; charset=utf-8' } })
}
