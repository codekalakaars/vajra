import type { APIRoute } from 'astro'
import { buildMarkdownFiles } from '../../lib/markdown.mjs'
import { DOCS_CONTENT } from '../../lib/docs-content.mjs'
import { DOCS_PAGES } from '../../data/pages.mjs'

// The Markdown version of one docs page, generated at build time (and in dev)
// from its article fragment in src/content/docs/. Served beside the HTML at
// /docs/<slug>.md, matching the Content-Type block in public/_headers.
export function getStaticPaths() {
  return DOCS_PAGES.map((page) => ({ params: { slug: page.slug } }))
}

export const GET: APIRoute = ({ params }) => {
  const file = buildMarkdownFiles(DOCS_CONTENT).find((f) => f.file === 'docs/' + params.slug + '.md')
  if (!file) return new Response('Not found', { status: 404 })
  return new Response(file.text, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
}
