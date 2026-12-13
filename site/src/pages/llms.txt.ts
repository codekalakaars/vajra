import type { APIRoute } from 'astro'
import { buildMarkdownFiles } from '../lib/markdown.mjs'
import { DOCS_CONTENT } from '../lib/docs-content.mjs'

// Agent-readable index of the Markdown documentation, generated at build
// time (and in dev) from the article fragments and the page list.
export const GET: APIRoute = () => {
  const file = buildMarkdownFiles(DOCS_CONTENT).find((f) => f.file === 'llms.txt')
  return new Response(file?.text ?? '', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}
