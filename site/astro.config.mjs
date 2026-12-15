import { defineConfig } from 'astro/config'
import { siteOrigin } from './src/config/site-url.mjs'

const site = siteOrigin()

// The site is served under a strict Content-Security-Policy (style-src and
// script-src 'self'), so nothing may be inlined into the HTML. Every page is
// an Astro route (src/pages/), so extensionless URLs (/download,
// /docs/overview) work in `astro dev` and `astro preview` natively — no
// middleware rewrites them to .html files. format: 'file' keeps the built
// pages at download.html, docs/overview.html, ... in dist/, which Cloudflare
// Pages serves at the extensionless addresses too.
export default defineConfig({
  // A configured origin makes canonical and social-preview URLs absolute;
  // without one (local build, plain CI) Layout emits root-relative URLs.
  ...(site ? { site } : {}),
  // Compressing strips the space between prose and an inline element on the next line.
  compressHTML: false,
  build: { inlineStylesheets: 'never', format: 'file' },
  vite: { build: { assetsInlineLimit: 0 } },
})
