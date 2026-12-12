// Scrub credentials (URL userinfo, Authorization headers, secret-named keys) from git config text in the outer process; the real file is never modified, a scrubbed copy is bound read-only.
// Anything unparseable is a refusal, never a guess: keeping a line the parser did not understand could keep the secret on that line.

export class GitConfigScrubError extends Error {}

export interface ScrubCounts {
  urls: number
  headers: number
  keys: number
  credentialHelpers: number
  cookieFiles: number
}

export interface ScrubResult {
  text: string
  removed: string[]
  counts: ScrubCounts
}

export const GIT_CONFIG_SCRUB_LIMIT_BYTES = 1024 * 1024

const SECRET_KEY = /(token|password|passwd|secret|api[-_]?key|apikey|authorization|bearer)/i
const URL_KEYS = new Set(['url', 'pushurl', 'insteadof', 'pushinsteadof'])
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', b: '\b', '"': '"', '\\': '\\' }

function emptyCounts(): ScrubCounts {
  return { urls: 0, headers: 0, keys: 0, credentialHelpers: 0, cookieFiles: 0 }
}

function fail(line: number, why: string): never {
  throw new GitConfigScrubError(`line ${line}: ${why}`)
}

// Only the authority is examined, and the last @ separates userinfo from host, keeping ports and IPv6 literals intact (scp-style git@host: carries no password).
export function scrubUrlUserinfo(value: string): string {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#\s]*)([\s\S]*)$/.exec(value)
  if (!match) return value
  const authority = match[2] as string
  const at = authority.lastIndexOf('@')
  if (at < 0) return value
  return `${match[1]}${authority.slice(at + 1)}${match[3]}`
}

function isUrlAtStart(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value) && !/\s/.test(value)
}

function quoteValue(value: string): string {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t')
    .replaceAll('\b', '\\b')
  return `"${escaped}"`
}

interface PhysicalLine {
  content: string
  eol: string
}

function splitPhysicalLines(text: string): PhysicalLine[] {
  const lines: PhysicalLine[] = []
  let start = 0
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== '\n') continue
    let contentEnd = index
    let eol = '\n'
    if (contentEnd > start && text[contentEnd - 1] === '\r') {
      contentEnd--
      eol = '\r\n'
    }
    lines.push({ content: text.slice(start, contentEnd), eol })
    start = index + 1
  }
  if (start < text.length) lines.push({ content: text.slice(start), eol: '' })
  else if (text.length === 0) lines.push({ content: '', eol: '' })
  return lines
}

function endsWithContinuation(content: string): boolean {
  let backslashes = 0
  for (let index = content.length - 1; index >= 0 && content[index] === '\\'; index--) backslashes++
  return backslashes % 2 === 1
}

interface LogicalLine {
  content: string
  raw: string
  eol: string
  number: number
  continued: boolean
}

function logicalLines(text: string): LogicalLine[] {
  const physical = splitPhysicalLines(text)
  const lines: LogicalLine[] = []
  for (let index = 0; index < physical.length; index++) {
    const first = physical[index] as PhysicalLine
    const trimmed = first.content.trimStart()
    // Comments, blank lines and section headers do not continue onto the next line in git; a trailing backslash there is literal, and joining would swallow the next line's meaning.
    const joinable = trimmed !== '' && !trimmed.startsWith('#') && !trimmed.startsWith(';') && !trimmed.startsWith('[')
    let content = first.content
    let raw = first.content + first.eol
    let eol = first.eol
    let continued = false
    while (joinable && endsWithContinuation(content)) {
      const next = physical[index + 1]
      if (!next) fail(index + 1, 'a value continues past the end of the file')
      content = content.slice(0, -1) + next.content
      raw += next.content + next.eol
      eol = next.eol
      continued = true
      index++
    }
    lines.push({ content, raw, eol, number: 0, continued })
  }
  let number = 1
  for (const line of lines) {
    line.number = number
    number += line.raw.split('\n').length - (line.raw.endsWith('\n') ? 1 : 0)
  }
  return lines
}

interface ParsedValue {
  decoded: string
  start: number
  end: number
}

function parseValue(content: string, from: number, lineNumber: number): ParsedValue {
  let index = from
  while (index < content.length && (content[index] === ' ' || content[index] === '\t')) index++
  const start = index
  const out: string[] = []
  const outSignificant: boolean[] = []
  let inQuote = false
  let end = start
  const append = (char: string, significant: boolean): void => {
    out.push(char)
    outSignificant.push(significant)
    end = index + (significant ? 1 : 0)
  }
  while (index < content.length) {
    const char = content[index] as string
    if (char === '\\') {
      const next = content[index + 1]
      if (next === undefined || !(next in ESCAPES)) fail(lineNumber, `bad escape "\\${next ?? ''}" in a value`)
      out.push(ESCAPES[next] as string)
      outSignificant.push(inQuote || (ESCAPES[next] as string).trim() !== '' || true)
      index += 2
      end = index
      continue
    }
    if (char === '"') {
      inQuote = !inQuote
      index++
      end = index
      continue
    }
    if (!inQuote && (char === '#' || char === ';')) break
    const whitespace = char === ' ' || char === '\t'
    append(char, inQuote || !whitespace)
    index++
  }
  if (inQuote) fail(lineNumber, 'an unterminated quoted value')
  let cut = out.length
  while (cut > 0 && !outSignificant[cut - 1]) cut--
  return { decoded: out.slice(0, cut).join(''), start, end }
}

function decodeSubsection(raw: string, lineNumber: number): string {
  let decoded = ''
  for (let index = 0; index < raw.length; index++) {
    if (raw[index] !== '\\') {
      decoded += raw[index]
      continue
    }
    const next = raw[index + 1]
    if (next !== '"' && next !== '\\') fail(lineNumber, 'a bad escape in a section name')
    decoded += next
    index++
  }
  return decoded
}

function escapeSubsection(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

const SECTION = /^(\s*)\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:\\[\\"]|[^"\\])*)")?\s*\](\s*(?:[#;].*)?)$/
const VARIABLE = /^(\s*)([A-Za-z][A-Za-z0-9-]*)(.*)$/

export function scrubGitConfig(text: string): ScrubResult {
  if (Buffer.byteLength(text, 'utf8') > GIT_CONFIG_SCRUB_LIMIT_BYTES) {
    throw new GitConfigScrubError(`the file is larger than ${GIT_CONFIG_SCRUB_LIMIT_BYTES} bytes`)
  }
  if (text.includes('\0')) throw new GitConfigScrubError('the file contains binary content')
  for (const char of text) {
    const code = char.codePointAt(0) as number
    if (code < 0x20 && char !== '\t' && char !== '\n' && char !== '\r') {
      throw new GitConfigScrubError('the file contains binary content')
    }
    if (code === 0x7f) throw new GitConfigScrubError('the file contains binary content')
  }

  const counts = emptyCounts()
  const removed: string[] = []
  const output: string[] = []
  let section = ''
  let subsection: string | null = null

  for (const line of logicalLines(text)) {
    const trimmed = line.content.trim()
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      output.push(line.raw)
      continue
    }

    if (trimmed.startsWith('[')) {
      const match = SECTION.exec(line.content)
      if (!match) fail(line.number, 'a section header git would not parse')
      const token = match[2] as string
      const rawSubsection = match[3]
      const dot = rawSubsection === undefined ? token.indexOf('.') : -1
      section = (dot >= 0 ? token.slice(0, dot) : token).toLowerCase()
      subsection = rawSubsection !== undefined ? decodeSubsection(rawSubsection, line.number) : dot >= 0 ? token.slice(dot + 1) : null
      if (rawSubsection !== undefined && subsection !== null) {
        const scrubbed = scrubUrlUserinfo(subsection)
        if (scrubbed !== subsection) {
          counts.urls++
          removed.push('url userinfo')
          output.push(`${match[1]}[${token} "${escapeSubsection(scrubbed)}"]${match[4]}${line.eol}`)
          continue
        }
      }
      output.push(line.raw)
      continue
    }

    const variable = VARIABLE.exec(line.content)
    if (!variable) fail(line.number, 'a line git would not parse')
    const key = (variable[2] as string).toLowerCase()
    const rest = variable[3] as string
    const restStart = line.content.length - rest.length

    if (rest.trim() === '') {
      if (SECRET_KEY.test(key)) {
        counts.keys++
        removed.push('secret key')
        continue
      }
      output.push(line.raw)
      continue
    }
    const afterName = restStart + (rest.length - rest.trimStart().length)
    if (line.content[afterName] !== '=') fail(line.number, 'a line git would not parse')
    const value = parseValue(line.content, afterName + 1, line.number)
    const decoded = value.decoded

    const drop = (bucket: keyof ScrubCounts, name: string): boolean => {
      counts[bucket]++
      removed.push(name)
      return true
    }
    let deleted = false
    if (SECRET_KEY.test(key)) deleted = drop('keys', 'secret key')
    else if (section === 'http' && key === 'extraheader') deleted = drop('headers', 'http.extraheader')
    else if (section === 'http' && key === 'cookiefile') deleted = drop('cookieFiles', 'http.cookiefile')
    else if (section === 'credential' && key === 'helper' && /(?:password|token)\s*=/i.test(decoded)) deleted = drop('credentialHelpers', 'credential.helper')
    if (deleted) continue

    const scrubbed = scrubUrlUserinfo(decoded)
    const urlValued = URL_KEYS.has(key) || section === 'url' || isUrlAtStart(decoded)
    if (scrubbed !== decoded && urlValued) {
      counts.urls++
      removed.push('url userinfo')
      const original = line.content.slice(value.start, value.end)
      const replacement = /^[^\s"#;\\]+$/.test(original) ? scrubbed : quoteValue(scrubbed)
      output.push(`${line.content.slice(0, value.start)}${replacement}${line.content.slice(value.end)}${line.eol}`)
      continue
    }
    void subsection
    output.push(line.raw)
  }

  return { text: output.join(''), removed, counts }
}

export function scrubGitIgnore(text: string): ScrubResult {
  if (Buffer.byteLength(text, 'utf8') > GIT_CONFIG_SCRUB_LIMIT_BYTES) {
    throw new GitConfigScrubError(`the file is larger than ${GIT_CONFIG_SCRUB_LIMIT_BYTES} bytes`)
  }
  if (text.includes('\0')) throw new GitConfigScrubError('the file contains binary content')
  const counts = emptyCounts()
  const removed: string[] = []
  const output = splitPhysicalLines(text).map(line => {
    if (line.content.trimStart().startsWith('#')) return line.content + line.eol
    let rewritten = line.content
    rewritten = rewritten.replace(/(^|\s)([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s@#]+@/g, (_found, before: string, scheme: string) => {
      counts.urls++
      removed.push('url userinfo')
      return `${before}${scheme}`
    })
    return rewritten + line.eol
  })
  return { text: text.length === 0 ? '' : output.join(''), removed, counts }
}

export function formatScrubCounts(counts: ScrubCounts): string | null {
  const parts: string[] = []
  const add = (count: number, singular: string, plural: string): void => {
    if (count > 0) parts.push(`${count} ${count === 1 ? singular : plural}`)
  }
  add(counts.urls, 'URL', 'URLs')
  add(counts.headers, 'header', 'headers')
  add(counts.keys, 'secret-named key', 'secret-named keys')
  add(counts.credentialHelpers, 'credential helper', 'credential helpers')
  add(counts.cookieFiles, 'cookie file', 'cookie files')
  if (parts.length === 0) return null
  const joined = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
  return `vajra: git config: removed credentials from ${joined} (values not shown)\n`
}
