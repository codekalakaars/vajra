// Where Codex sends the person to sign in. Codex runs in a session that reaches no desktop, so Vajra opens the page for it, and only this one: what a program in a session prints is otherwise never opened.
const PRINTED = /https:\/\/auth\.openai\.com\/oauth\/authorize\?[!-~]{1,4000}(?=[\s\x1b])/g
const BACK = 'http://localhost:1455/auth/callback'

/** The address of OpenAI's sign-in page in what Codex printed, once it is there whole. */
export function signInPage(printed: string): string | null {
  for (const [found] of printed.matchAll(PRINTED)) {
    if (!URL.canParse(found)) continue
    const url = new URL(found)
    const asked = url.searchParams.getAll('redirect_uri')
    if (url.origin === 'https://auth.openai.com' && url.pathname === '/oauth/authorize' && asked.length === 1 && asked[0] === BACK) return url.href
  }
  return null
}
