#!/usr/bin/env node
// Check that the docs do not claim things the tree cannot back up. Run from packages/vajra: node scripts/check-docs.mjs
// Exits 1 with file:line findings on stdout; threat-model rows allowed untested are notes on stderr.
// Plain Node, no dependencies: it runs in the test suite.

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const packageDir = resolve(scriptDir, '..')
const defaultRoot = resolve(packageDir, '..', '..')
const defaultCli = join(packageDir, 'dist', 'cli', 'index.js')

export const OTHER_PROGRAM_FLAGS = new Set([
  '--add-dir', '--append-system-prompt', '--ask-for-approval', '--auto', '--cd',
  '--config', '--continue', '--dangerously-skip-permissions',
  '--hostname', '--last', '--log-level', '--model', '--permission-mode',
  '--profile', '--prompt', '--resume', '--sandbox', '--session', '--session-id',
  '--server', '--setting-sources', '--settings', '--standalone',
  '--die-with-parent', '--prefix', '--runs', '--timing',
  '--bogus', '--bogus-flag',
])

export const KNOWN_COMMANDS = new Set([
  'doctor', 'why', 'init', 'config', 'settings', 'activity', 'bugreport', 'status', 'stop',
  'restart', 'undo', 'trust', 'ui', 'helper-login', 'completion', 'manpage', 'run',
  'help', 'claude', 'opencode', 'codex',
])

const VALUE_FLAGS = new Set([
  '--agent', '--project', '--name', '--preset', '--network', '--allow-loopback',
  '--publish', '--max-processes', '--max-disk', '--max-memory', '--max-cpu',
  '--overload-grace', '--cgroup-dir', '--port',
  '--format', '--output', '--keep', '--max-size',
  '--older-than', '--steps', '--git', '--session',
  '--policy', '--allow-edit', '--allow-write', '--allow-delete', '--deny-read', '--permissions-from',
])

const utf8 = 'utf-8'

function readLines(path) {
  return readFileSync(path, utf8).split('\n')
}

export function slugifyHeading(text) {
  const plain = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, '')
    .replace(/`/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
  return plain.replace(/ /g, '-')
}

function headingSlugs(lines) {
  const counts = new Map()
  const slugs = new Set()
  let fence = null
  let previous = ''
  lines.forEach((line, index) => {
    const tick = fenceMarker(line)
    if (tick) {
      fence = fence ? null : tick
      previous = ''
      return
    }
    if (fence) return
    let heading = null
    const atx = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line)
    if (atx) heading = atx[1]
    else if (/^=+\s*$/.test(line) && previous.trim() && !previous.startsWith('|')) heading = previous
    else if (/^-+\s*$/.test(line) && previous.trim() && !previous.startsWith('|') && index > 0 && !/^\s*$/.test(lines[index - 2] ?? '')) heading = previous
    if (heading !== null) {
      const base = slugifyHeading(heading)
      const seen = counts.get(base) ?? 0
      counts.set(base, seen + 1)
      slugs.add(seen === 0 ? base : `${base}-${seen}`)
    }
    previous = line
  })
  return slugs
}

function fenceMarker(line) {
  const m = /^\s*(```+|~~~+)/.exec(line)
  return m ? { char: m[1][0], length: m[1].length, lang: m[1].length >= 3 ? line.trim().slice(m[1].length).trim().split(/\s+/)[0] ?? '' : '' } : null
}

function* outsideFence(lines) {
  let fence = null
  for (let i = 0; i < lines.length; i++) {
    const tick = fenceMarker(lines[i])
    if (tick && (!fence || (tick.char === fence.char && tick.length >= fence.length))) {
      fence = fence ? null : tick
      continue
    }
    if (!fence) yield { line: lines[i], number: i + 1 }
  }
}

function inlineCode(line) {
  return [...line.matchAll(/`([^`\n]+)`/g)].map(m => m[1])
}

function decode(text) {
  try { return decodeURIComponent(text) } catch { return text }
}

function expandBraces(path) {
  const m = /\{([^}]*)\}/.exec(path)
  if (!m) return [path]
  const out = []
  for (const alt of m[1].split(',')) out.push(...expandBraces(path.slice(0, m.index) + alt + path.slice(m.index + m[0].length)))
  return out
}

function helpFlags(text) {
  const flags = new Set()
  let inOptions = false
  for (const line of text.split('\n')) {
    if (/^Options:\s*$/.test(line)) { inOptions = true; continue }
    if (inOptions) {
      if (line && !/^\s/.test(line)) { inOptions = false; continue }
      const m = /^\s+(?:-\w,\s+)?(--[a-z][a-z0-9-]*)/.exec(line)
      if (m) flags.add(m[1])
    }
  }
  return flags
}

function helpCommands(text) {
  const commands = []
  let inCommands = false
  for (const line of text.split('\n')) {
    if (/^Commands:\s*$/.test(line)) { inCommands = true; continue }
    if (inCommands) {
      if (!line.trim()) break
      const m = /^\s{2}([a-z][a-z0-9-]*)\b/.exec(line)
      if (m && m[1] !== 'help') commands.push(m[1])
    }
  }
  return commands
}

export function collectCliHelp(cliPath = defaultCli) {
  const env = { ...process.env }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  const out = []
  const queue = [[]]
  const seen = new Set([''])
  while (queue.length) {
    const args = queue.shift()
    const run = spawnSync(process.execPath, [cliPath, ...args, '--help'], { encoding: utf8, env, timeout: 30000 })
    const text = `${run.stdout ?? ''}${run.stderr ?? ''}`
    if (run.status !== 0 && !text.includes('Usage:')) continue
    const subs = helpCommands(text)
    out.push({ args, flags: helpFlags(text), subs })
    for (const sub of subs) {
      const next = [...args, sub]
      const key = next.join(' ')
      if (!seen.has(key)) { seen.add(key); queue.push(next) }
    }
  }
  return out
}

export function collectCliFlags(cliPath = defaultCli) {
  const flags = new Set()
  const commands = new Set(KNOWN_COMMANDS)
  for (const entry of collectCliHelp(cliPath)) {
    for (const flag of entry.flags) flags.add(flag)
    for (const sub of entry.subs) commands.add(sub)
  }
  return { flags, commands }
}

function shellWords(line) {
  const words = []
  let word = ''
  let quote = null
  let started = false
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null
      else word += ch
    } else if (ch === "'" || ch === '"') { quote = ch; started = true }
    else if (/\s/.test(ch)) { if (started || word) { words.push(word); word = ''; started = false } }
    else { word += ch; started = true }
  }
  if (word || started) words.push(word)
  return words
}

function stripComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) { if (ch === quote) quote = null }
    else if (ch === "'" || ch === '"') quote = ch
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
  }
  return line
}

function splitSegments(line) {
  const segments = []
  let quote = null
  let start = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) { if (ch === quote) quote = null; continue }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === ';') { segments.push(line.slice(start, i)); start = i + 1 }
    else if (ch === '&' && line[i + 1] === '&') { segments.push(line.slice(start, i)); start = i + 2; i++ }
    else if (ch === '|' && line[i + 1] === '|') { segments.push(line.slice(start, i)); start = i + 2; i++ }
    else if (ch === '|') { segments.push(line.slice(start, i)); start = i + 1 }
  }
  segments.push(line.slice(start))
  return segments
}

export function checkDocs(root, options = {}) {
  const findings = []
  const untestedAllowed = []
  const at = (file, line, message) => findings.push(`${file}:${line}: ${message}`)

  const scope = []
  for (const name of ['README.md', 'CHANGELOG.md']) {
    const path = join(root, name)
    if (existsSync(path)) scope.push({ name, path, lines: readLines(path) })
  }
  const docsDir = join(root, 'docs')
  if (existsSync(docsDir)) {
    for (const name of readdirSync(docsDir).filter(n => n.endsWith('.md')).sort()) {
      const path = join(docsDir, name)
      scope.push({ name: `docs/${name}`, path, lines: readLines(path) })
    }
  }
  const byPath = new Map(scope.map(f => [resolve(f.path), f]))
  const slugsCache = new Map()
  const slugsFor = (path) => {
    const key = resolve(path)
    if (!slugsCache.has(key)) {
      const known = byPath.get(key)
      slugsCache.set(key, headingSlugs(known ? known.lines : readLines(key)))
    }
    return slugsCache.get(key)
  }

  const linkRe = /!?\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\s*\)/g
  for (const file of scope) {
    for (const { line, number } of outsideFence(file.lines)) {
      for (const m of line.matchAll(linkRe)) {
        const target = m[1].startsWith('<') ? m[1].slice(1, -1) : m[1]
        if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) continue
        const hash = target.indexOf('#')
        const pathPart = decode(hash === -1 ? target : target.slice(0, hash))
        const anchor = hash === -1 ? '' : decode(target.slice(hash + 1))
        const dest = pathPart ? resolve(dirname(file.path), pathPart) : file.path
        if (pathPart && !existsSync(dest)) {
          at(file.name, number, `broken link '${target}'`)
          continue
        }
        if (anchor && /\.md$/i.test(dest) && existsSync(dest) && !slugsFor(dest).has(anchor)) {
          at(file.name, number, `broken anchor '${anchor}' in link '${target}'`)
        }
      }
    }
  }

  // A `packages/<name>/` path is checked only when <name> is a package in this repo: another project's docs may name a `packages/provider-…` tree that is not here to check against.
  const packagesHere = new Set()
  const packagesDir = join(root, 'packages')
  if (existsSync(packagesDir)) {
    for (const name of readdirSync(packagesDir)) {
      try { if (existsSync(join(packagesDir, name))) packagesHere.add(name) } catch {}
    }
  }
  for (const file of scope) {
    for (const { line, number } of outsideFence(file.lines)) {
      for (const code of inlineCode(line)) {
        const first = code.trim().split(/\s+/)[0]
        if (!/^(packages|scripts|docs)\//.test(first)) continue
        if (first.includes('<') || first.includes('*')) continue
        const pathOnly = first.replace(/:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/, '').replace(/[:.,;]+$/, '')
        if (!/^(packages|scripts|docs)(\/|$)/.test(pathOnly)) continue
        for (const candidate of expandBraces(pathOnly)) {
          let ok
          if (candidate.startsWith('packages/')) {
            const name = candidate.split('/')[1]
            if (name && !packagesHere.has(name)) continue
            ok = existsSync(join(root, candidate))
          } else if (candidate.startsWith('scripts/')) {
            ok = existsSync(join(root, candidate)) || existsSync(join(root, 'packages', 'vajra', candidate))
          } else {
            ok = existsSync(join(root, candidate))
          }
          if (!ok) at(file.name, number, `backticked path '${candidate}' does not exist`)
        }
      }
    }
  }

  const threat = scope.find(f => f.name === 'docs/threat-model.md')
  if (threat) {
    for (const { line, number } of outsideFence(threat.lines)) {
      if (!line.trimStart().startsWith('|')) continue
      const cells = line.trim().replace(/\|$/, '').split(/(?<!\\)\|/).slice(1).map(c => c.trim())
      if (!cells.length || cells.every(c => /^:?-{2,}:?$/.test(c))) continue
      if (cells[0] === 'Attack') continue
      const last = cells[cells.length - 1] ?? ''
      const named = [...last.matchAll(/[^\s`]*test\/[^\s`]*\.test\.mjs/g)]
        .map(m => m[0].replace(/^[`(\[]+/, '').replace(/[`),\]]+$/, ''))
      if (named.length) {
        for (const name of named) {
          const asRoot = name.startsWith('test/') ? `packages/vajra/${name}` : name
          if (!existsSync(join(root, asRoot))) at(threat.name, number, `test file '${name}' named in this row does not exist`)
        }
      } else if (/not stopped/i.test(line) || /not covered yet/i.test(last)) {
        untestedAllowed.push({ file: threat.name, line: number, attack: cells[0] })
      } else {
        at(threat.name, number, `threat-model row '${cells[0]}' names no test file`)
      }
    }
  }

  const flagFiles = scope.filter(f => f.name === 'README.md' || f.name === 'docs/cli.md')
  let knownFlags = options.knownFlags
  let helpByCommand = options.helpByCommand
  const knownCommands = options.knownCommands ?? KNOWN_COMMANDS
  if (!knownFlags && !helpByCommand) {
    if (!existsSync(options.cliPath ?? defaultCli)) {
      at('docs/cli.md', 1, `cannot read CLI help: ${(options.cliPath ?? defaultCli)} does not exist (build the vajra package first)`)
    } else {
      helpByCommand = collectCliHelp(options.cliPath ?? defaultCli)
    }
  }
  if (!knownFlags && helpByCommand) {
    knownFlags = new Set(helpByCommand.flatMap(e => [...e.flags]))
  }
  if (knownFlags) {
    for (const file of flagFiles) {
      for (const { line, number } of outsideFence(file.lines)) {
        const onLine = new Set()
        for (const code of inlineCode(line)) {
          for (const m of code.matchAll(/--([a-z][a-z0-9-]*)/g)) {
            const flag = `--${m[1]}`
            if (knownFlags.has(flag) || OTHER_PROGRAM_FLAGS.has(flag) || onLine.has(flag)) continue
            onLine.add(flag)
            at(file.name, number, `unknown flag '${flag}' (not in any vajra --help output, not another program's allow-listed flag)`)
          }
        }
      }
    }
  }

  for (const name of ['README.md', 'docs/quickstart.md']) {
    const file = scope.find(f => f.name === name)
    if (!file) continue
    let fence = null
    file.lines.forEach((raw, index) => {
      const tick = fenceMarker(raw)
      if (tick && (!fence || (tick.char === fence.char && tick.length >= fence.length))) {
        fence = fence ? null : tick
        return
      }
      if (!fence || fence.lang !== 'bash') return
      for (const segment of splitSegments(stripComment(raw))) {
        const words = shellWords(segment)
        let i = 0
        while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++
        if (words[i] !== 'vajra' && !/(^|\/)vajra$/.test(words[i] ?? '')) continue
        i++
        let command = null
        while (i < words.length) {
          const word = words[i]
          if (word === '--') break
          if (word.startsWith('-')) {
            const flag = word.split('=')[0]
            if (!word.includes('=') && VALUE_FLAGS.has(flag)) i++
            i++
            continue
          }
          command = word
          break
        }
        if (command !== null && !knownCommands.has(command)) {
          at(file.name, index + 1, `unknown vajra command '${command}' in bash example`)
        }
      }
    })
  }

  const cliFile = scope.find(f => f.name === 'docs/cli.md')
  if (helpByCommand && cliFile) {
    const sections = []
    let current = null
    cliFile.lines.forEach((line, index) => {
      const heading = /^#{1,6}\s+(.*)$/.exec(line)
      if (heading) {
        const keys = new Set()
        const named = [...heading[1].matchAll(/`vajra(?:\s+([a-z][a-z0-9-]*))?`/g)].map(m => m[1] ?? '')
        if (/running under another program/i.test(heading[1])) {
          for (const k of ['', 'run', 'claude', 'opencode', 'codex']) keys.add(k)
        } else if (named.length) {
          for (const k of named) {
            keys.add(k)
            if (k === '') for (const a of ['claude', 'opencode', 'codex']) keys.add(a)
          }
        }
        current = { keys, line: index + 1, text: '' }
        sections.push(current)
      }
      if (current) current.text += `${line}\n`
    })
    const wholeCli = cliFile.lines.join('\n')
    const sectionFor = (key) => {
      const own = sections.filter(s => s.keys.has(key))
      if (key === 'run') return [...sections.filter(s => s.keys.has('')), ...own]
      return own
    }
    for (const entry of helpByCommand) {
      const args = entry.args ?? []
      const label = args.length ? `vajra ${args.join(' ')}` : 'vajra'
      const key = args[0] ?? ''
      const applicable = sectionFor(key)
      const text = applicable.length ? applicable.map(s => s.text).join('\n') : wholeCli
      const atLine = applicable.length ? Math.min(...applicable.map(s => s.line)) : 1
      for (const flag of entry.flags ?? []) {
        if (flag === '--help' || flag === '--version') continue
        if (!text.includes(flag)) {
          at('docs/cli.md', atLine, `flag '${flag}' from '${label} --help' is not documented in the cli.md section for ${label}`)
        }
      }
      for (const sub of entry.subs ?? []) {
        if (!new RegExp(`\\b${sub}\\b`).test(wholeCli)) {
          at('docs/cli.md', atLine, `subcommand '${sub}' from '${label} --help' is not named in docs/cli.md`)
        }
      }
    }
  }

  const indexFile = scope.find(f => f.name === 'docs/README.md')
  if (indexFile) {
    const indexText = indexFile.lines.join('\n')
    for (const file of scope) {
      if (!file.name.startsWith('docs/') || file.name === 'docs/README.md') continue
      const base = file.name.slice('docs/'.length)
      if (!indexText.includes(`(${base}`) && !indexText.includes(`(${base}#`)) {
        at('docs/README.md', 1, `documentation index does not list docs/${base}`)
      }
    }
  }

  return { findings, untestedAllowed }
}

function main() {
  const argv = process.argv.slice(2)
  let root = defaultRoot
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) root = resolve(argv[++i])
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('usage: node scripts/check-docs.mjs [--root <repo root>]')
      return
    }
  }
  const { findings, untestedAllowed } = checkDocs(resolve(root))
  for (const note of untestedAllowed) {
    console.error(`${note.file}:${note.line}: note: threat-model row '${note.attack}' has no test and says it is not stopped / not covered yet, so it is allowed`)
  }
  for (const finding of findings) console.log(finding)
  if (findings.length) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
