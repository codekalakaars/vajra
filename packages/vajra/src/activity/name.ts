import { basename } from 'node:path'

export const SESSION_NAME_MAX = 40

function forbidden(code: number): boolean {
  return (code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)
    || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e)
    || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff
}

export function parseSessionName(value: string): string {
  const name = typeof value === 'string' ? value.trim() : ''
  const valid = [...name].length >= 1 && [...name].length <= SESSION_NAME_MAX
    && [...name].every(ch => !forbidden(ch.codePointAt(0) as number))
  if (!valid) {
    throw new Error('a session name (--name) must be 1 to 40 printable characters, with no control characters or newlines')
  }
  return name
}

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

export function defaultSessionName(agent: string | null | undefined, project: string): string {
  const who = cleanPart(typeof agent === 'string' && agent.trim() !== '' && agent !== 'none' && agent !== 'all' ? agent : 'shell')
  let folder = typeof project === 'string' ? basename(project) : ''
  if (folder === '' || folder === '/' || folder === '.') folder = project === '/' ? 'root' : 'project'
  folder = cleanPart(folder)
  const whoChars = [...who].slice(0, SESSION_NAME_MAX - 2).join('')
  const room = Math.max(1, SESSION_NAME_MAX - [...whoChars].length - 1)
  const folderChars = [...folder].slice(0, room).join('')
  return `${whoChars}@${folderChars}`
}

export function sessionDisplayName(meta: { name?: unknown; agent?: unknown; project?: unknown }): string | null {
  if (typeof meta.name === 'string' && meta.name !== '') return meta.name
  if (typeof meta.project === 'string' && meta.project !== '') {
    return defaultSessionName(typeof meta.agent === 'string' && meta.agent !== '' ? meta.agent : null, meta.project)
  }
  return null
}

// Escape backslash, $ and backtick in the name: bash expands PS1, so an unescaped one could become a prompt escape or a command substitution.
export function sessionPrompt(name: string): string {
  const escaped = name.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/`/g, '\\`')
  return `vajra(${escaped}):\\w\\$ `
}

// Re-assert PS1 via PROMPT_COMMAND, which every nested bash imports and expands before each prompt; the name enters only as single-quoted data.
export function sessionBashPromptCommand(name: string): string {
  const prompt = sessionPrompt(name)
  const escaped = name.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/`/g, '\\`')
  const prefix = `vajra(${escaped}):`
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`
  return `case "$PS1" in ${quote(prefix)}*) ;; *) PS1=${quote(prompt)} ;; esac`
}
