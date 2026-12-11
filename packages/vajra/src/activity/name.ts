import { basename } from 'node:path'

/**
 * A session's name: the short label that tells one running session from
 * another in `vajra status`, the activity record and the shell prompt.
 *
 * A name is text only. It is validated here (1 to 40 printable characters, no
 * controls) before it can be stored, and every place that prints one still
 * runs it through the terminal sanitizer, because a record can also be
 * hand-edited or written by an older build. The default for a session started
 * without `--name` is derived from what the session is (`claude@api-server`,
 * `shell@api-server`), so the dashboard and `vajra status` are readable with
 * no tweaking.
 */

export const SESSION_NAME_MAX = 40

/** Characters that may not appear in a name: C0/C1 controls (newlines among them) and the invisible bidi/zero-width ranges displaySafe() escapes. */
function forbidden(code: number): boolean {
  return (code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)
    || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e)
    || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff
}

/**
 * Validate a `--name` value: trim it, then require 1 to 40 printable
 * characters with no control characters. Throws with the reason named, so the
 * caller can turn it into a usage error (125) before anything starts.
 */
export function parseSessionName(value: string): string {
  const name = typeof value === 'string' ? value.trim() : ''
  const valid = [...name].length >= 1 && [...name].length <= SESSION_NAME_MAX
    && [...name].every(ch => !forbidden(ch.codePointAt(0) as number))
  if (!valid) {
    throw new Error('a session name (--name) must be 1 to 40 printable characters, with no control characters or newlines')
  }
  return name
}

/**
 * The storable form of a name that arrived by a path other than `--name`:
 * forbidden characters become `-`, the result is trimmed and bounded. Returns
 * undefined when nothing usable remains, so the record simply has no name
 * (recording must never stop a session over its label).
 */
export function cleanSessionName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = [...value].map(ch => (forbidden(ch.codePointAt(0) as number) ? '-' : ch)).join('').trim()
  const bounded = [...cleaned].slice(0, SESSION_NAME_MAX).join('')
  return bounded === '' ? undefined : bounded
}

function cleanPart(value: string): string {
  const cleaned = [...value].map(ch => (forbidden(ch.codePointAt(0) as number) ? '-' : ch)).join('').trim()
  return cleaned === '' ? 'project' : cleaned
}

/**
 * The name a session gets when none is given: `<agent-or-shell>@<project
 * folder>`, bounded to the same 40 characters a typed name may have, with the
 * folder truncated first so the agent part stays readable.
 */
export function defaultSessionName(agent: string | null | undefined, project: string): string {
  // `none` and `all` are `--agent` choices, not an agent: a session with no
  // single agent is the shell for naming purposes.
  const who = cleanPart(typeof agent === 'string' && agent.trim() !== '' && agent !== 'none' && agent !== 'all' ? agent : 'shell')
  let folder = typeof project === 'string' ? basename(project) : ''
  if (folder === '' || folder === '/' || folder === '.') folder = project === '/' ? 'root' : 'project'
  folder = cleanPart(folder)
  const whoChars = [...who].slice(0, SESSION_NAME_MAX - 2).join('')
  const room = Math.max(1, SESSION_NAME_MAX - [...whoChars].length - 1)
  const folderChars = [...folder].slice(0, room).join('')
  return `${whoChars}@${folderChars}`
}

/**
 * The name to show for a record: the stored one when there is one, else the
 * derived default for an older record, else null (shown as `-`). The stored
 * value is returned as recorded; callers print it through the sanitizer.
 */
export function sessionDisplayName(meta: { name?: unknown; agent?: unknown; project?: unknown }): string | null {
  if (typeof meta.name === 'string' && meta.name !== '') return meta.name
  if (typeof meta.project === 'string' && meta.project !== '') {
    return defaultSessionName(typeof meta.agent === 'string' && meta.agent !== '' ? meta.agent : null, meta.project)
  }
  return null
}

/**
 * The plain shell's PS1 for a named session: `vajra(<name>):\w\$ `.
 *
 * The name reaches the inner guard as data (an argv word, then an environment
 * value), never as shell code. Inside the prompt string, `\`, `$` and backtick
 * are escaped so a name containing them is shown literally instead of becoming
 * a prompt escape or a command substitution when bash expands the prompt.
 */
export function sessionPrompt(name: string): string {
  const escaped = name.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/`/g, '\\`')
  return `vajra(${escaped}):\\w\\$ `
}

/**
 * The `PROMPT_COMMAND` snippet that keeps a bash prompt naming its session.
 *
 * A plain `PS1` in the environment is enough for the shell Vajra starts
 * itself (it runs with `--norc`), but a nested `bash`, or an `exec bash`
 * that replaces the shell, reads the system startup files, which set their
 * own prompt and would leave a still-confined shell looking unconfined.
 * Bash expands `PROMPT_COMMAND` immediately before drawing each prompt, and
 * imports it from the environment into every nested bash, so re-asserting
 * `PS1` there keeps the session's name in front of the person. A prompt the
 * person set themselves to start with this session's prefix is left alone.
 * The name reaches the snippet only as single-quoted data.
 */
export function sessionBashPromptCommand(name: string): string {
  const prompt = sessionPrompt(name)
  const escaped = name.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/`/g, '\\`')
  const prefix = `vajra(${escaped}):`
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`
  return `case "$PS1" in ${quote(prefix)}*) ;; *) PS1=${quote(prompt)} ;; esac`
}
