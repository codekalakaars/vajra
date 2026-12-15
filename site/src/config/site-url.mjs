// The site's public origin, used for the canonical link and the absolute
// Open Graph / Twitter image URLs that social crawlers require. SITE_URL pins
// it (set this in Cloudflare Pages for a custom domain); on Cloudflare Pages
// builds CF_PAGES_URL supplies the deployment URL automatically. A local build
// with neither set falls back to root-relative URLs.
export function siteOrigin(env = process.env) {
  for (const name of ['SITE_URL', 'CF_PAGES_URL']) {
    const raw = env[name]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    let url
    try {
      url = new URL(raw.trim())
    } catch {
      throw new Error(`${name} must be an absolute http(s) URL, got ${JSON.stringify(raw)}`)
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`${name} must be an absolute http(s) URL, got ${JSON.stringify(raw)}`)
    }
    return url.origin
  }
  return ''
}
