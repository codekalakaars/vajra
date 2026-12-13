import type { APIRoute } from 'astro'

// Crawling is allowed: the Markdown documentation is linked from llms.txt.
// There is deliberately no Sitemap line: the site has no known absolute URL
// yet (the generated /assets/site-config.js holds only placeholders for
// release addresses), and one must not be invented here.
const ROBOTS = `# Crawling is allowed: the Markdown documentation is linked from llms.txt.
# There is deliberately no Sitemap line: the site has no known absolute URL
# yet (assets/site-config.js holds only placeholders), and one must not be
# invented here.
User-agent: *
Allow: /
`

export const GET: APIRoute = () => new Response(ROBOTS, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
