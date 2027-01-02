// Where Codex sends the person to sign in. Codex runs in a session that reaches no desktop, so Vajra opens the page for it, and only this one: what a program in a session prints is otherwise never opened.
const PRINTED = /https:\/\/auth\.openai\.com\/oauth\/authorize\?[!-~]{1,4000}(?=[\s\x1b])/
const BACK = 'http://localhost:1455/auth/callback'

/** The address of OpenAI's sign-in page in what Codex printed, once it is there whole. */
export function signInPage(printed: string): string | null {
  const found = PRINTED.exec(printed)?.[0]
  if (found === undefined || !URL.canParse(found)) return null
  const url = new URL(found)
  const asked = url.searchParams.getAll('redirect_uri')
  return url.origin === 'https://auth.openai.com' && url.pathname === '/oauth/authorize' && asked.length === 1 && asked[0] === BACK ? url.href : null
}
