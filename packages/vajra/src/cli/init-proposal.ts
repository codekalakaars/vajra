import { lstatSync, readFileSync, readdirSync, type Dirent } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ECOSYSTEMS } from '../ecosystems/index.js'
import { AGENTS } from '../guard/agents.js'
import { defaultNetwork, type DefaultNetwork } from '../guard/default-network.js'
import { findExecutable } from '../guard/launch.js'
import { NETWORK_PRESETS, networkAllowCommand } from '../guard/network-policy.js'

export interface InitProposal {
  policy: { version: 1; default: { create?: true }; env: { mode: 'filtered' }; network: DefaultNetwork; paths: Record<string, Record<string, boolean>>; git?: 'commit' }
  ecosystems: string[]
  detectedEcosystems: { id: string; label: string; outputs: string[]; preset?: string }[]
  rows: { path: string; rights: string; why: string }[]
  risks: string[]
  created: string[]
  wouldCreate?: string[]
  // Folders that lost a whole-folder (or, for '', root-create) right because a hidden secret sits in them.
  // `expanded` counts the existing paths inside the folder that were listed individually instead.
  blockedFolders: { folder: string; secrets: string[]; expanded: number; capped: boolean }[]
  // Top-level folders the default leaves read-only as a whole and that `vajra init` may offer to allow.
  readOnlyTopLevel: string[]
}

// Ordinary authored-source roots, by the name's ordinary meaning: general code (src, lib, app, internal, pkg,
// cmd, crates), tests and docs, framework UI roots (components, pages, routes, views), shared code (hooks,
// utils, util, types), authored markup/style and static files served as-is (styles, templates, public, static,
// assets), and test/story support (stories, fixtures, mocks). Deliberately absent: CI, container and build
// configuration names (.github, config, infra, deploy and the like) and output or dependency folders, which
// only the ecosystem table grants; an ordinary folder of any other name stays read-only until allowed.
const sourceDirs = ['src', 'lib', 'app', 'apps', 'packages', 'crates', 'cmd', 'internal', 'pkg', 'tests', 'test', 'spec', 'e2e', 'docs', 'scripts', 'components', 'pages', 'routes', 'views', 'hooks', 'utils', 'util', 'types', 'styles', 'templates', 'public', 'static', 'assets', 'stories', 'fixtures', 'mocks']

// Listing a very large folder path by path would make an unbounded policy and view command line, so a folder
// with more direct names than this (or a proposal whose secret listings total more than the second cap) keeps
// the read-only whole and says so, rather than listing a prefix of it.
export const MAX_SECRET_LISTED_PER_FOLDER = 200
export const MAX_SECRET_LISTED_TOTAL = 500
const manifests = /^(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|requirements.*\.txt|setup\.py|tsconfig.*\.json|README\.md)$/

function globMatches(pattern: string, name: string): boolean {
  const source = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')
  return new RegExp(`^${source}$`).test(name)
}

function outputName(output: string): string {
  return output.endsWith('/') ? output.slice(0, -1) : output
}

export const MAX_WORKSPACE_MEMBERS = 200

interface WorkspaceSource {
  kind: string
  patterns: string[]
  excludes: string[]
}

function isRealFile(absPath: string): boolean {
  try { return lstatSync(absPath).isFile() } catch { return false }
}

function realDirNames(absDir: string): Set<string> {
  const names = new Set<string>()
  let entries: string[]
  try { entries = readdirSync(absDir) } catch { return names }
  for (const name of entries) {
    try { if (lstatSync(join(absDir, name)).isDirectory()) names.add(name) } catch {}
  }
  return names
}

function entryIsDirectory(entry: Dirent, absPath: string): boolean {
  if (entry.isDirectory()) return true
  if (entry.isSymbolicLink() || entry.isFile()) return false
  try { return lstatSync(absPath).isDirectory() } catch { return false }
}

function entryIsRealFile(entry: Dirent, absPath: string): boolean {
  if (entry.isFile()) return true
  if (entry.isSymbolicLink() || entry.isDirectory()) return false
  return isRealFile(absPath)
}

function ecosystemsDetectedAt(absDir: string) {
  let entries: Dirent[]
  try { entries = readdirSync(absDir, { withFileTypes: true }) } catch { return [] }
  return ECOSYSTEMS.filter(ecosystem =>
    ecosystem.detect.some(pattern => entries.some(entry => globMatches(pattern, entry.name) && entryIsRealFile(entry, join(absDir, entry.name)))))
}

export function detectEcosystemPresets(root: string): (string | undefined)[] {
  return ecosystemsDetectedAt(root).map(ecosystem => ecosystem.preset)
}

function decodeEscapes(inner: string): string {
  let out = ''
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch !== '\\') { out += ch; continue }
    const esc = inner[++i]
    if (esc === undefined) throw new Error('trailing escape')
    if (esc === 'n') out += '\n'
    else if (esc === 't') out += '\t'
    else if (esc === 'r') out += '\r'
    else if (esc === 'b') out += '\b'
    else if (esc === 'f') out += '\f'
    else if (esc === 'u') {
      const hex = inner.slice(i + 1, i + 5)
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('bad \\u escape')
      out += String.fromCharCode(parseInt(hex, 16))
      i += 4
    } else out += esc
  }
  return out
}

function parseYamlScalar(raw: string): string {
  const value = raw.trim()
  if (value.startsWith("'")) {
    const match = value.match(/^'((?:[^']|'')*)'\s*(?:#.*)?$/)
    if (!match) throw new Error(`bad quoted value: ${value}`)
    return match[1].replace(/''/g, "'")
  }
  if (value.startsWith('"')) {
    const match = value.match(/^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/)
    if (!match) throw new Error(`bad quoted value: ${value}`)
    return decodeEscapes(match[1])
  }
  const comment = value.search(/\s+#/)
  return (comment >= 0 ? value.slice(0, comment) : value).trim()
}

function parsePnpmWorkspace(text: string): string[] {
  const entries: string[] = []
  let inPackages = false
  for (const line of text.split(/\r?\n/)) {
    if (!inPackages) {
      const top = line.match(/^packages\s*:\s*(.*)$/)
      if (!top) continue
      const rest = top[1].trim()
      if (rest === '' || rest.startsWith('#')) { inPackages = true; continue }
      if (!rest.startsWith('[')) throw new Error('packages is not a list')
      const close = rest.indexOf(']')
      if (close < 0) throw new Error('packages list is not closed')
      const after = rest.slice(close + 1).trim()
      if (after !== '' && !after.startsWith('#')) throw new Error('unexpected text after packages list')
      const inside = rest.slice(1, close).trim()
      if (inside !== '') {
        for (const token of inside.split(',')) {
          const value = parseYamlScalar(token)
          if (value === '') throw new Error('empty entry in packages list')
          entries.push(value)
        }
      }
      return entries
    }
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (!/^\s/.test(line) && !trimmed.startsWith('-')) break
    const item = line.match(/^\s*-\s+(.*)$/)
    if (!item) throw new Error(`unexpected line in packages list: ${trimmed}`)
    const value = parseYamlScalar(item[1])
    if (value === '') throw new Error('empty entry in packages list')
    entries.push(value)
  }
  return entries
}

function packageJsonWorkspaces(text: string): string[] {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch (err) { throw new Error(err instanceof Error ? err.message : String(err)) }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('package.json is not an object')
  const workspaces = (parsed as Record<string, unknown>).workspaces
  if (workspaces === undefined) return []
  const list = Array.isArray(workspaces)
    ? workspaces
    : (typeof workspaces === 'object' && workspaces !== null ? (workspaces as Record<string, unknown>).packages : undefined)
  if (!Array.isArray(list) || list.some(entry => typeof entry !== 'string')) {
    throw new Error('workspaces must be an array of strings or an object with a packages array of strings')
  }
  return list as string[]
}

function parseTomlStringArray(text: string): string[] {
  const out: string[] = []
  let i = 1
  const skip = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i += 1
      if (text[i] !== '#') return
      while (i < text.length && text[i] !== '\n') i += 1
    }
  }
  skip()
  if (text[i] === ']') return out
  for (;;) {
    skip()
    const ch = text[i]
    let value: string
    if (ch === '"') {
      i += 1
      const start = i
      while (i < text.length && text[i] !== '"' && text[i] !== '\n') { if (text[i] === '\\') i += 1; i += 1 }
      if (text[i] !== '"') throw new Error('unterminated string in array')
      value = decodeEscapes(text.slice(start, i))
      i += 1
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1)
      if (end < 0 || text.slice(i + 1, end).includes('\n')) throw new Error('unterminated string in array')
      value = text.slice(i + 1, end)
      i = end + 1
    } else {
      throw new Error('expected a string in array')
    }
    out.push(value)
    skip()
    if (text[i] === ',') {
      i += 1
      skip()
      if (text[i] === ']') return out
      continue
    }
    if (text[i] === ']') return out
    throw new Error('expected "," or "]" in array')
  }
}

function tomlSectionArrays(text: string, header: RegExp): { members: string[]; excludes: string[] } | null {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex(line => header.test(line.trim()))
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i])) { end = i; break }
  }
  const section = lines.slice(start + 1, end)
  const readArray = (key: string): string[] | null => {
    for (let idx = 0; idx < section.length; idx += 1) {
      const match = section[idx].match(new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`))
      if (!match) continue
      const bracket = match[1].indexOf('[')
      if (bracket < 0 || match[1].slice(0, bracket).trim() !== '') throw new Error(`${key} is not an array`)
      const joined = [match[1].slice(bracket), ...section.slice(idx + 1)].join('\n')
      return parseTomlStringArray(joined)
    }
    return null
  }
  return { members: readArray('members') ?? [], excludes: readArray('exclude') ?? [] }
}

function stripGoComment(line: string): string {
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"' && line[i - 1] !== '\\') quoted = !quoted
    if (!quoted && ch === '/' && line[i + 1] === '/') return line.slice(0, i)
  }
  return line
}

function parseGoPathToken(token: string): string {
  const value = token.trim()
  if (value.startsWith('"')) {
    const match = value.match(/^"((?:[^"\\]|\\.)*)"$/)
    if (!match) throw new Error(`bad quoted path: ${value}`)
    return decodeEscapes(match[1])
  }
  if (value === '' || /[\s()]/.test(value)) throw new Error(`bad path: ${value}`)
  return value
}

function parseGoWork(text: string): string[] {
  const out: string[] = []
  let inBlock = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripGoComment(rawLine).trim()
    if (line === '') continue
    if (inBlock) {
      if (line === ')') { inBlock = false; continue }
      out.push(parseGoPathToken(line))
      continue
    }
    if (/^use\s*\(\s*$/.test(line) || /^use\(\s*$/.test(line)) { inBlock = true; continue }
    const single = line.match(/^use\s+(.+)$/) ?? line.match(/^use\((.+)\)$/)
    if (line === 'use') throw new Error('use directive has no path')
    if (single) out.push(parseGoPathToken(single[1]))
  }
  if (inBlock) throw new Error('use block is not closed')
  return out
}

// A symbolic link at any step is never followed, and a pattern resolving outside the project is ignored; both are said in `risks`, because the developer asked for a folder that will not be granted.
function expandWorkspacePattern(root: string, patternRaw: string, kind: string, risks: string[]): string[] {
  const rootAbs = resolve(root)
  if (isAbsolute(patternRaw.trim())) {
    risks.push(`Workspace member pattern "${patternRaw}" (${kind}) is absolute and was ignored; members must be inside the project.`)
    return []
  }
  let pattern = patternRaw.trim()
  while (pattern.startsWith('./')) pattern = pattern.slice(2)
  pattern = pattern.replace(/\/+$/, '')
  if (pattern === '' || pattern === '.') return []
  let current = ['']
  for (const segment of pattern.split('/')) {
    if (segment === '') continue
    const next: string[] = []
    for (const baseRel of current) {
      const baseAbs = baseRel === '' ? rootAbs : join(rootAbs, baseRel)
      if (segment.includes('*')) {
        let names: string[]
        try { names = readdirSync(baseAbs).sort() } catch { continue }
        for (const name of names) {
          if (!globMatches(segment, name)) continue
          const candRel = baseRel === '' ? name : `${baseRel}/${name}`
          let stat
          try { stat = lstatSync(join(rootAbs, candRel)) } catch { continue }
          if (stat.isSymbolicLink()) {
            risks.push(`Workspace member "${candRel}" (${kind}) was skipped because it is a symbolic link; rules must name a real path.`)
            continue
          }
          if (stat.isDirectory()) next.push(candRel)
        }
        continue
      }
      const candAbs = resolve(baseAbs, segment)
      const candRelRaw = relative(rootAbs, candAbs)
      if (candRelRaw === '..' || candRelRaw.startsWith(`..${sep}`) || isAbsolute(candRelRaw)) {
        risks.push(`Workspace member pattern "${patternRaw}" (${kind}) resolves outside the project and was ignored.`)
        return []
      }
      const candRel = candRelRaw.split(sep).join('/')
      let stat
      try { stat = lstatSync(candAbs) } catch { continue }
      if (stat.isSymbolicLink()) {
        risks.push(`Workspace member "${candRel === '' ? patternRaw : candRel}" (${kind}) was skipped because it is a symbolic link; rules must name a real path.`)
        continue
      }
      if (stat.isDirectory()) next.push(candRel)
    }
    current = [...new Set(next)]
    if (current.length === 0) return []
  }
  return current.filter(rel => rel !== '')
}

function installedAgentPresets(): string[] {
  const pathValue = process.env.PATH ?? ''
  return AGENTS.filter(agent => agent.commands.some(command => findExecutable(command, pathValue) !== null)).flatMap(agent => [...agent.networkPresets])
}

export function detectProject(root: string, options: { agentPresets?: readonly string[] } = {}): InitProposal {
  const info = (path: string) => {
    try { return lstatSync(join(root, path)) } catch { return null }
  }
  // Detection follows the ecosystem table at the project root only, and a detect name counts only as a real file: lstat means a symbolic link to a file in or outside the project is never followed.
  const detectedEcosystems = ecosystemsDetectedAt(root)
  const ecosystems = detectedEcosystems.map(ecosystem => ecosystem.label)

  const paths: Record<string, Record<string, boolean>> = {}
  const reasons = new Map<string, string>()
  const risks: string[] = ['The project root can create new names; existing root files remain read-only unless listed.', 'The environment is filtered (env.mode "filtered"): secret-looking host variables do not reach the confined shell, while the chosen agent keeps its own variables.']
  const network = defaultNetwork(options.agentPresets ?? installedAgentPresets(), detectedEcosystems.map(ecosystem => ecosystem.preset))
  const hosts = [...new Set(network.presets.flatMap(name => NETWORK_PRESETS[name] ?? []))].sort()
  risks.push(`The network is restricted (network.mode "restricted"): ${hosts.length > 0 ? `only ${hosts.join(', ')} can be reached` : 'no host can be reached'}. A host the agent needs and is denied is named when it is refused; add it with: ${networkAllowCommand('<agent>', '<host>:443')} (replace <agent> with the agent you use, such as claude; the command adds the host to that agent's restricted default)`)
  const add = (path: string, isDir: boolean, why: string) => {
    if (path === '.vajra.json') return
    try {
      if (lstatSync(join(root, path)).isSymbolicLink()) {
        risks.push(`${path} was skipped because it is a symbolic link; rules must name a real path.`)
        return
      }
    } catch { return }
    paths[isDir ? `${path}/` : path] = isDir ? { write: true, delete: true } : { write: true }
    reasons.set(isDir ? `${path}/` : path, why)
  }
  const rootEntries: Dirent[] = readdirSync(root, { withFileTypes: true })
  const dirs = new Set(rootEntries.filter(entry => entryIsDirectory(entry, join(root, entry.name))).map(entry => entry.name))

  const readManifest = (rel: string): string | null => {
    const stat = info(rel)
    if (stat === null) return null
    if (stat.isSymbolicLink()) {
      risks.push(`${rel} was skipped because it is a symbolic link; workspace members were not read from it.`)
      return null
    }
    if (!stat.isFile()) return null
    try { return readFileSync(join(root, rel), 'utf-8') } catch { return null }
  }
  const workspaceSources: WorkspaceSource[] = []
  const addSource = (kind: string, patterns: string[], excludes: string[] = []) => {
    if (patterns.length > 0 || excludes.length > 0) workspaceSources.push({ kind, patterns, excludes })
  }
  const pnpmText = readManifest('pnpm-workspace.yaml')
  if (pnpmText !== null) {
    try {
      const entries = parsePnpmWorkspace(pnpmText)
      addSource('pnpm', entries.filter(entry => !entry.startsWith('!')), entries.filter(entry => entry.startsWith('!')).map(entry => entry.slice(1)))
    } catch (err) {
      risks.push(`pnpm-workspace.yaml could not be read as a simple packages list (${err instanceof Error ? err.message : String(err)}); its workspace members were ignored.`)
    }
  }
  const packageText = readManifest('package.json')
  if (packageText !== null) {
    try {
      const patterns = packageJsonWorkspaces(packageText)
      if (patterns.length > 0) addSource((info('yarn.lock')?.isFile() ?? false) ? 'yarn' : 'npm', patterns)
    } catch (err) {
      risks.push(`package.json workspaces could not be read (${err instanceof Error ? err.message : String(err)}); its workspace members were ignored.`)
    }
  }
  const cargoText = readManifest('Cargo.toml')
  if (cargoText !== null) {
    try {
      const parsed = tomlSectionArrays(cargoText, /^\[\s*workspace\s*\](?:\s*#.*)?$/)
      if (parsed !== null) addSource('cargo', parsed.members, parsed.excludes)
    } catch (err) {
      risks.push(`Cargo.toml [workspace] members could not be read (${err instanceof Error ? err.message : String(err)}); its workspace members were ignored.`)
    }
  }
  const goText = readManifest('go.work')
  if (goText !== null) {
    try {
      addSource('go', parseGoWork(goText))
    } catch (err) {
      risks.push(`go.work use directives could not be read (${err instanceof Error ? err.message : String(err)}); its workspace members were ignored.`)
    }
  }
  const pyprojectText = readManifest('pyproject.toml')
  if (pyprojectText !== null) {
    try {
      const parsed = tomlSectionArrays(pyprojectText, /^\[\s*tool\.uv\.workspace\s*\](?:\s*#.*)?$/)
      if (parsed !== null) addSource('uv', parsed.members, parsed.excludes)
    } catch (err) {
      risks.push(`pyproject.toml [tool.uv.workspace] members could not be read (${err instanceof Error ? err.message : String(err)}); its workspace members were ignored.`)
    }
  }

  const memberKinds = new Map<string, string>()
  // A workspace glob is never granted as a whole, even when every member would qualify: rules are per member, so the parent stays read-only and each member is named.
  const suppressedParents = new Set<string>()
  const noteSuppressed = (segments: string[]) => {
    for (let i = 1; i <= segments.length; i += 1) suppressedParents.add(segments.slice(0, i).join('/'))
  }
  for (const source of workspaceSources) {
    const excluded = new Set(source.excludes.flatMap(pattern => expandWorkspacePattern(root, pattern, source.kind, risks)))
    for (const pattern of source.patterns) {
      const clean = pattern.trim().replace(/^\.\//, '').replace(/\/+$/, '')
      const segments = clean.split('/').filter(segment => segment !== '' && segment !== '.')
      const globAt = segments.findIndex(segment => segment.includes('*'))
      const prefix = globAt >= 0 ? segments.slice(0, globAt) : segments.slice(0, -1)
      if (!prefix.includes('..')) noteSuppressed(prefix)
      for (const rel of expandWorkspacePattern(root, pattern, source.kind, risks)) {
        if (excluded.has(rel)) continue
        const skipped = rel.split('/').find(segment => ['node_modules', 'target', '.git'].includes(segment))
        if (skipped !== undefined) {
          risks.push(`Workspace member "${rel}" (${source.kind}) is inside ${skipped}/ and was ignored; rules cannot name paths inside it.`)
          continue
        }
        if (!memberKinds.has(rel)) memberKinds.set(rel, source.kind)
      }
    }
  }
  let workspaceMembers = [...memberKinds.entries()].map(([rel, kind]) => ({ rel, kind }))
  if (workspaceMembers.length > MAX_WORKSPACE_MEMBERS) {
    risks.push(`Workspace member limit reached: ${workspaceMembers.length} workspace members were found, but only the first ${MAX_WORKSPACE_MEMBERS} are proposed (the ${MAX_WORKSPACE_MEMBERS}-member cap); the rest were ignored. Name any others in .vajra.json or in the dashboard (vajra ui).`)
    workspaceMembers = workspaceMembers.slice(0, MAX_WORKSPACE_MEMBERS)
  }
  for (const member of workspaceMembers) noteSuppressed(member.rel.split('/').slice(0, -1))

  for (const name of sourceDirs) {
    if (!dirs.has(name)) continue
    if (suppressedParents.has(name) || memberKinds.has(name)) {
      risks.push(`${name}/ stays read-only as a whole because workspace members under it are proposed individually; no write rule is given to the parent folder.`)
      continue
    }
    add(name, true, 'Source, test, documentation or project scripts need editing.')
  }
  for (const ecosystem of detectedEcosystems) {
    for (const output of ecosystem.outputs) {
      const name = outputName(output)
      if (name.includes('*')) {
        const matches = [...dirs].filter(dir => globMatches(name, dir)).sort()
        if (matches.length) {
          for (const match of matches) add(match, true, 'Existing generated output can be replaced by builds.')
        } else {
          risks.push(`${output} is a glob pattern in the ${ecosystem.label} outputs; no existing matching folder was proposed, and init will not create one from a pattern. Name a real folder in the dashboard (vajra ui) if you use it.`)
        }
        continue
      }
      if (dirs.has(name)) add(name, true, ['node_modules', 'target'].includes(name) ? 'Build or dependency output; this folder is not shown in git diff.' : 'Existing generated output can be replaced by builds.')
    }
  }
  for (const entry of rootEntries) if (manifests.test(entry.name) && (info(entry.name)?.isFile() ?? false)) add(entry.name, false, 'Project manifest or lockfile may need updating.')

  for (const member of workspaceMembers) {
    const suffix = `(workspace member "${member.rel}", ${member.kind})`
    const memberAbs = join(root, member.rel)
    const memberDirs = realDirNames(memberAbs)
    const reachable = (leaf: string): boolean => {
      const depth = member.rel.split('/').length + 1
      return depth <= 8 || leaf === 'node_modules' || leaf === 'target'
    }
    for (const name of sourceDirs) {
      if (!memberDirs.has(name) || !reachable(name)) continue
      add(`${member.rel}/${name}`, true, `Source, test, documentation or project scripts need editing. ${suffix}`)
    }
    for (const ecosystem of ecosystemsDetectedAt(memberAbs)) {
      for (const output of ecosystem.outputs) {
        const name = outputName(output)
        if (name.includes('*')) {
          const matches = [...memberDirs].filter(dir => globMatches(name, dir)).sort()
          for (const match of matches) {
            if (reachable(match)) add(`${member.rel}/${match}`, true, `Existing generated output can be replaced by builds. ${suffix}`)
          }
          continue
        }
        if (!memberDirs.has(name) || !reachable(name)) continue
        add(`${member.rel}/${name}`, true, `${['node_modules', 'target'].includes(name) ? 'Build or dependency output; this folder is not shown in git diff.' : 'Existing generated output can be replaced by builds.'} ${suffix}`)
      }
    }
  }

  const secrets: string[] = []
  const findSecrets = (folder: string, rel: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const name = entry.name
      const path = rel ? `${rel}/${name}` : name
      if (name === '.git' || name === 'node_modules' || name === 'target') continue
      let isDir: boolean
      if (entry.isSymbolicLink()) continue
      else if (entry.isDirectory()) isDir = true
      else if (entry.isFile()) isDir = false
      else {
        let info
        try { info = lstatSync(join(folder, name)) } catch { continue }
        if (info.isSymbolicLink()) continue
        isDir = info.isDirectory()
      }
      if (isDir && ['secrets', '.secrets'].includes(name)) { secrets.push(`${path}/`); continue }
      if (isDir) findSecrets(join(folder, name), path)
      else if (/^\.env(?:\..+)?$/.test(name) && !/^\.env\.(?:example|sample|template)$/.test(name)) secrets.push(path)
      else if (!rel && /\.(?:pem|key)$/i.test(name)) secrets.push(path)
    }
  }
  findSecrets(root, '')
  const uniqueSecrets = [...new Set(secrets)]
  for (const secret of uniqueSecrets) {
    paths[secret] = { read: false }
    reasons.set(secret, 'Possible secret; hidden from the confined shell.')
  }
  // A hidden name cannot sit inside a writable folder (the view rebuilds that folder without it, and a
  // writable bind would put the real folder back), so every writable folder above a secret loses its rule.
  // The other existing names in such a folder are then listed one by one instead: the folder itself stays
  // read-only, so no new name can be created directly in it and the secret cannot be renamed, linked or
  // reached by moving the folder, while the files and subfolders beside it keep the editing they would
  // have had. A subfolder that itself holds a secret is opened the same way, never granted as a whole.
  const withoutSlash = (secret: string): string => secret.replace(/\/$/, '')
  const secretAbove = (folderKey: string): boolean => uniqueSecrets.some(secret => withoutSlash(secret).startsWith(folderKey))
  const removedFolders = new Map<string, { write: boolean; delete: boolean }>()
  for (const secret of uniqueSecrets) {
    const parts = withoutSlash(secret).split('/')
    for (let length = 1; length < parts.length; length += 1) {
      const folderKey = `${parts.slice(0, length).join('/')}/`
      const rights = paths[folderKey]
      if (rights !== undefined && (rights.write === true || rights.delete === true)) removedFolders.set(folderKey, { write: rights.write === true, delete: rights.delete === true })
    }
  }
  for (const folderKey of removedFolders.keys()) {
    delete paths[folderKey]
    reasons.delete(folderKey)
  }
  const listedCounts = new Map<string, number>()
  const cappedFolders = new Set<string>()
  const handledFolders = new Set<string>()
  let listedTotal = 0
  const listFolderNamed = (folderRel: string, rights: { write: boolean; delete: boolean }): number => {
    handledFolders.add(folderRel === '' ? '' : `${folderRel}/`)
    let listedHere = 0
    let entries: Dirent[]
    try { entries = readdirSync(join(root, folderRel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { listedCounts.set(folderRel, 0); return 0 }
    const cappedHere = entries.length > MAX_SECRET_LISTED_PER_FOLDER
    if (cappedHere) cappedFolders.add(folderRel)
    for (const entry of entries) {
      const childRel = folderRel === '' ? entry.name : `${folderRel}/${entry.name}`
      const childAbs = join(root, childRel)
      if (entryIsDirectory(entry, childAbs)) {
        const childKey = `${childRel}/`
        if (uniqueSecrets.includes(childKey)) continue
        if (entry.name === '.git') continue
        if (secretAbove(childKey)) {
          if (suppressedParents.has(childRel) || memberKinds.has(childRel)) continue
          listedHere += listFolderNamed(childRel, rights)
          continue
        }
        if (childKey in paths || suppressedParents.has(childRel) || memberKinds.has(childRel)) continue
        if (childRel.split('/').length > 8 && !['node_modules', 'target'].includes(entry.name)) continue
        if (cappedHere || listedTotal >= MAX_SECRET_LISTED_TOTAL) { cappedFolders.add(folderRel); continue }
        paths[childKey] = { write: true, ...(rights.delete ? { delete: true } : {}) }
        reasons.set(childKey, 'Existing folder kept writable on its own because its parent holds a hidden secret and stays read-only as a whole.')
        listedHere += 1
        listedTotal += 1
        continue
      }
      if (!entryIsRealFile(entry, childAbs)) continue
      if (uniqueSecrets.includes(childRel) || childRel in paths) continue
      if (childRel === '.vajra.json' || childRel.split('/').length > 8 || !rights.write) continue
      if (cappedHere || listedTotal >= MAX_SECRET_LISTED_TOTAL) { cappedFolders.add(folderRel); continue }
      paths[childRel] = { write: true }
      reasons.set(childRel, 'Existing file kept writable on its own because its parent holds a hidden secret and stays read-only as a whole.')
      listedHere += 1
      listedTotal += 1
    }
    listedCounts.set(folderRel, listedHere)
    return listedHere
  }
  const byDepth = (a: string, b: string): number => a.replace(/\/$/, '').split('/').length - b.replace(/\/$/, '').split('/').length || a.localeCompare(b)
  for (const folderKey of [...removedFolders.keys()].sort(byDepth)) {
    if (!handledFolders.has(folderKey)) listFolderNamed(folderKey.slice(0, -1), removedFolders.get(folderKey) as { write: boolean; delete: boolean })
  }
  const boundedSecrets = (list: readonly string[]): string => list.length <= 5 ? list.join(', ') : `${list.slice(0, 5).join(', ')} and ${list.length - 5} more`
  const blockedFolders: InitProposal['blockedFolders'] = []
  for (const folderKey of [...removedFolders.keys()].sort(byDepth)) {
    const folderRel = folderKey.slice(0, -1)
    const folderSecrets = uniqueSecrets.filter(secret => withoutSlash(secret).startsWith(folderKey)).sort()
    const expanded = listedCounts.get(folderRel) ?? 0
    const capped = [...cappedFolders].some(rel => rel === folderRel || rel.startsWith(folderKey))
    blockedFolders.push({ folder: folderRel, secrets: folderSecrets, expanded, capped })
    const several = folderSecrets.length > 1
    const moveHelp = `Move the hidden name${several ? 's' : ''} out of ${folderKey} into a folder hidden as a whole (such as secrets/), or remove ${several ? 'them' : 'it'}, if you want ${folderKey} writable as a whole.`
    risks.push(expanded > 0
      ? `${folderKey} stays read-only as a whole because it contains hidden ${boundedSecrets(folderSecrets)}; a hidden name cannot be inside a writable folder. ${expanded} existing path${expanded === 1 ? '' : 's'} inside it ${expanded === 1 ? 'is' : 'are'} proposed individually instead, so new names cannot be created directly in ${folderKey}. ${moveHelp}`
      : `${folderKey} stays read-only because it contains hidden ${boundedSecrets(folderSecrets)}; a hidden name cannot be inside a writable folder${capped ? ', and it has too many names to list the others individually' : ''}, so new names cannot be created directly in ${folderKey}. ${moveHelp}`)
  }
  const rootSecretList = uniqueSecrets.filter(secret => !withoutSlash(secret).includes('/')).sort()
  const rootSecret = rootSecretList.length > 0
  if (rootSecret) {
    blockedFolders.push({ folder: '', secrets: rootSecretList, expanded: 0, capped: false })
    risks[0] = `Root create is disabled because a hidden secret is at the project root (${boundedSecrets(rootSecretList)}); create files in a writable project folder instead. Existing root files and folders keep their usual rights.`
  }
  // Plain read-only top-level folders (not hidden, not secret-holding, not a workspace parent, and with no
  // writable path listed under them) are the ones startup names and `vajra init` may offer to allow whole.
  const secretTopNames = new Set(uniqueSecrets.map(secret => withoutSlash(secret).split('/')[0]))
  const blockedTopNames = new Set(blockedFolders.map(blocked => blocked.folder.split('/')[0]))
  const readOnlyTopLevel = [...dirs].sort().filter(name => {
    if (name === '.git' || secretTopNames.has(name) || blockedTopNames.has(name)) return false
    if (suppressedParents.has(name) || memberKinds.has(name)) return false
    const own = paths[`${name}/`]
    if (own !== undefined && (own.write === true || own.delete === true || own.read === false)) return false
    if (Object.keys(paths).some(key => key.startsWith(`${name}/`) && key !== `${name}/` && (paths[key].write === true || paths[key].delete === true))) return false
    return true
  })
  for (const path of Object.keys(paths)) if (/(?:^|\/)(?:node_modules|target|\.venv|venv)\/$/.test(path)) risks.push(`${path} is writable. Changes are not in git diff${/(?:node_modules|target)\/$/.test(path) ? ' and can run when you build or test' : ''}.`)
  try { if (lstatSync(join(root, '.git')).isDirectory()) risks.push('Git commits are not enabled. Use --git commit only if you accept the Git risks described in docs/git-access.md.') } catch {}
  const expectedOutputs = new Set<string>()
  for (const ecosystem of detectedEcosystems) {
    for (const output of ecosystem.outputs) {
      if (!output.includes('*') && !isOptionalOutput(outputName(output))) expectedOutputs.add(outputName(output))
    }
  }
  const missing: string[] = []
  for (const name of expectedOutputs) {
    if (dirs.has(name)) continue
    const present = info(name)
    if (present?.isSymbolicLink()) risks.push(`${name}/ was skipped because it is a symbolic link; rules must name a real path.`)
    else if (present !== null) risks.push(`${name} exists but is not a folder, so it has no rule.`)
    else missing.push(`${name}/`)
  }
  if (missing.length === 1) risks.push(`${missing[0]} does not exist, so it has no rule. Create it, then add write and delete rights in the dashboard (vajra ui).`)
  else if (missing.length > 1) risks.push(`${missing.join(', ')} do not exist, so they have no rule. Create the ones your build uses (or run vajra init --create-output-dirs), then add write and delete rights in the dashboard (vajra ui).`)
  const rows = Object.entries(paths).map(([path, rights]) => ({ path, rights: Object.keys(rights).map(k => `${k}: ${rights[k]}`).join(', '), why: reasons.get(path) ?? '' }))
  return {
    policy: { version: 1, default: rootSecret ? {} : { create: true }, env: { mode: 'filtered' }, network, paths },
    ecosystems,
    detectedEcosystems: detectedEcosystems.map(ecosystem => ({
      id: ecosystem.id,
      label: ecosystem.label,
      outputs: [...ecosystem.outputs],
      ...(ecosystem.preset === undefined ? {} : { preset: ecosystem.preset }),
    })),
    rows, risks, created: [], blockedFolders, readOnlyTopLevel,
  }
}

const OPTIONAL_OUTPUTS = new Set(['node_modules', 'out', 'venv', 'vendor'])
export function isOptionalOutput(name: string): boolean {
  return name.startsWith('.') || OPTIONAL_OUTPUTS.has(name)
}
