import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { displayContentLine, displaySafe, labelledLines, wrapText } from '../cli/display.js'

export interface GitAuditSnapshot {
  version: 4
  gitDirs: string[]
  modules: string[]
  commondirs: string[]
  watched: Record<string, string>
  observed: Record<string, string>
  extraPaths: string[]
}

export interface GitAuditFinding {
  kind: 'warning' | 'security-failure'
  path: string
  detail: string
  remedy: string
}

const protectedNames = ['config', 'config.worktree', 'hooks', 'info/attributes', 'objects/info/alternates', 'objects/info/http-alternates']

// What commit mode leaves empty where it was missing, so there is something to mount over (view/plan.ts). The dashboard and `vajra why` make them too, with no session to record it.
const placeholderNames = ['config', 'config.worktree', 'hooks', 'info', 'info/attributes', 'objects/info/alternates', 'objects/info/http-alternates']
const EMPTY = digest('')

function commonDirOf(gitDir: string): string | null {
  try { return resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf-8').trim()) } catch { return null }
}

function linkedPairs(gitDirs: readonly string[]): { admins: string[]; commons: string[] } {
  const known = new Set(gitDirs)
  const admins: string[] = []
  const commons = new Set<string>()
  for (const gitDir of gitDirs) {
    const common = commonDirOf(gitDir)
    if (common !== null && known.has(common) && gitDir.startsWith(`${join(common, 'worktrees')}/`) && !gitDir.slice(join(common, 'worktrees').length + 1).includes('/')) {
      admins.push(gitDir)
      commons.add(common)
    }
  }
  return { admins, commons: [...commons] }
}

/** Record Git execution controls before the shell can change writable metadata. */
export function snapshotGitState(project: string, extraPaths: readonly string[] = []): GitAuditSnapshot {
  const gitDirs = findGitDirs(project)
  const modules = findModuleDirs(gitDirs)
  const commondirs = gitDirs.filter(gitDir => isMainGitDir(project, gitDir) && existsSync(join(gitDir, 'commondir'))).map(gitDir => join(gitDir, 'commondir'))
  const watched: Record<string, string> = {}
  const observed: Record<string, string> = {}
  for (const gitDir of gitDirs) {
    for (const name of protectedNames) hashPath(join(gitDir, name), watched)
    for (const name of ['commondir', 'gitdir', 'rebase-merge/git-rebase-todo', 'rebase-apply', 'sequencer/todo']) {
      const path = join(gitDir, name)
      if (existsSync(path)) hashPath(path, observed)
    }
  }
  // Linked-worktree pointer files and the common directory's read-only pieces are watched, not merely observed: rewriting commondir/gitdir to redirect git at planted config and hooks is a security failure after the shell.
  const { admins, commons } = linkedPairs(gitDirs)
  for (const admin of admins) {
    for (const name of ['commondir', 'gitdir']) hashPath(join(admin, name), watched)
  }
  for (const common of commons) {
    for (const name of ['HEAD', 'packed-refs', 'shallow', 'info', 'logs/HEAD']) hashPath(join(common, name), watched)
  }
  for (const path of extraPaths) hashPath(path, watched)
  return { version: 4, gitDirs, modules, commondirs, watched, observed, extraPaths: [...extraPaths] }
}

export function auditGitState(project: string, before: GitAuditSnapshot): GitAuditFinding[] {
  const now = snapshotGitState(project, before.extraPaths)
  return compareGitState(project, before, now, false)
}

export function auditGitStateAgainstPrevious(project: string, previous: GitAuditSnapshot | null): GitAuditFinding[] {
  if (!previous) return inspectCurrentGitState(project, new Set())
  return compareGitState(project, previous, snapshotGitState(project, previous.extraPaths), true)
}

export function inspectCurrentGitState(project: string, knownModules: ReadonlySet<string>, knownCommondirs: ReadonlySet<string> = new Set()): GitAuditFinding[] {
  const findings: GitAuditFinding[] = []
  const gitDirs = findGitDirs(project)
  const modules = findModuleDirs(gitDirs)
  // A rewrite of gitdir/commondir is how a writable admin directory would redirect the developer's later git at planted config and hooks.
  try {
    const pointer = join(project, '.git')
    if (lstatSync(pointer).isFile()) {
      const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(pointer, 'utf-8'))
      if (match) {
        const admin = resolve(project, match[1] as string)
        if (gitDirs.includes(admin)) {
          const back = join(admin, 'gitdir')
          if (existsSync(back) && resolve(admin, content(back)) !== resolve(pointer)) {
            findings.push({ kind: 'warning', path: back, detail: content(back), remedy: `inspect this linked worktree before running Git commands; its gitdir file must point at ${quote(pointer)}` })
          }
          const common = commonDirOf(admin)
          if (common !== null && !(existsSync(join(common, 'HEAD')) && existsSync(join(common, 'config')) && existsSync(join(common, 'objects')) && existsSync(join(common, 'refs')))) {
            findings.push({ kind: 'warning', path: join(admin, 'commondir'), detail: content(join(admin, 'commondir')), remedy: `inspect this linked worktree before running Git commands; its commondir must name the main repository's git directory` })
          }
        }
      }
    }
  } catch {}
  for (const gitDir of gitDirs) {
    const commondir = join(gitDir, 'commondir')
    if (isMainGitDir(project, gitDir) && existsSync(commondir) && !knownCommondirs.has(commondir)) {
      findings.push({ kind: 'warning', path: commondir, detail: content(commondir), remedy: `rm -- ${quote(commondir)}` })
    }
    const pointer = join(gitDir, 'gitdir')
    if (isMainGitDir(project, gitDir) && existsSync(pointer)) findings.push({ kind: 'warning', path: pointer, detail: content(pointer), remedy: `rm -- ${quote(pointer)}` })
    for (const todo of [join(gitDir, 'rebase-merge/git-rebase-todo'), join(gitDir, 'sequencer/todo')]) {
      if (!existsSync(todo)) continue
      for (const line of readFileSync(todo, 'utf8').split(/\r?\n/)) {
        if (/^\s*(?:exec|x)\s+/.test(line)) findings.push({ kind: 'warning', path: todo, detail: line, remedy: `git -C ${quote(project)} rebase --abort` })
      }
    }
    const apply = join(gitDir, 'rebase-apply')
    if (existsSync(apply)) findings.push({ kind: 'warning', path: apply, detail: 'rebase-apply state exists', remedy: `git -C ${quote(project)} rebase --abort` })
  }
  for (const module of modules) {
    if (!knownModules.has(module) && !declaredModulePath(project, module)) findings.push({ kind: 'warning', path: module, detail: `new undeclared Git module directory\n${describeContents(join(module, 'config'))}\n${describeContents(join(module, 'hooks'))}`, remedy: holdsRepository(module) ? 'inspect this Git metadata before running Git commands; delete it only if no submodule of yours is in it' : `rm -rf -- ${quote(module)}` })
  }
  return findings
}

export function compareGitState(project: string, before: GitAuditSnapshot, after: GitAuditSnapshot, reportPersisted = false): GitAuditFinding[] {
  const findings = inspectCurrentGitState(project, new Set(before.modules), reportPersisted ? new Set() : new Set(before.commondirs))
  const placeholders = new Set(after.gitDirs.flatMap(gitDir => placeholderNames.map(name => join(gitDir, name))))
  for (const [path, hash] of Object.entries(before.watched)) {
    // Empty ones have no effect on Git, so between sessions their arrival is not a finding. During a session it is: the shell had no way to make one.
    if (reportPersisted && hash === 'missing' && after.watched[path] === EMPTY && placeholders.has(path)) continue
    if (after.watched[path] !== hash) {
      const change = reportPersisted
        ? 'protected Git metadata differs from the previous snapshot; the audit cannot tell whether it changed during the prior shell or afterward on the host'
        : 'protected Git metadata changed during this shell; the read-only view did not hold'
      findings.push({ kind: 'security-failure', path, detail: `${change} (saved sha256 ${hash}, current sha256 ${after.watched[path] ?? 'missing'})\n${describeContents(path)}`, remedy: 'inspect this Git metadata before running Git commands' })
    }
  }
  return findings
}

// Everything a finding quotes carries this mark. Vajra's own lines (the headline and `Make safe:`) never do, so recorded file content cannot imitate the advice that follows it.
const QUOTE = '  | '

// Cut into pieces that fit the terminal, so the terminal itself never wraps recorded text back to the left edge, where it would look like a line of Vajra's own. Anything outside ASCII counts as two columns: overestimating only cuts early.
function quotedLines(text: string, width: number | null): string[] {
  if (width === null) return [`${QUOTE}${text}`.trimEnd()]
  const room = Math.max(2, width - QUOTE.length)
  const lines: string[] = []
  let piece = ''
  let used = 0
  for (const ch of text) {
    const cells = (ch.codePointAt(0) as number) < 128 ? 1 : 2
    if (used + cells > room) {
      lines.push(`${QUOTE}${piece}`)
      piece = ''
      used = 0
    }
    piece += ch
    used += cells
  }
  lines.push(`${QUOTE}${piece}`.trimEnd())
  return lines
}

// One finding as physical lines, each ending in `\n`, so the printer's per-line escaping keeps the line breaks Vajra itself put there instead of collapsing the whole report into one line of `\x0a` markers. The path and the remedy are made terminal-safe; every line of the detail is made safe and quoted. The first detail line (what changed, in most findings) wraps between words; file lines keep their spacing.
export function formatGitAudit(findings: readonly GitAuditFinding[], width: number | null = null): string[] {
  const lines: string[] = []
  for (const finding of findings) {
    lines.push(`vajra: GIT ${finding.kind === 'security-failure' ? 'SECURITY FAILURE' : 'AUDIT FINDING'}: ${displaySafe(finding.path)}\n`)
    const detail = finding.detail.split(/\r\n|\r|\n/)
    while (detail.length > 0 && detail.at(-1) === '') detail.pop()
    detail.forEach((raw, index) => {
      const safeLines = index === 0 && width !== null
        ? wrapText(displayContentLine(raw), '', '', width - QUOTE.length)
        : [displayContentLine(raw).trimEnd()]
      for (const safe of safeLines) for (const line of quotedLines(safe, width)) lines.push(`${line}\n`)
    })
    for (const line of labelledLines('  Make safe:', finding.remedy, width)) lines.push(`${line}\n`)
  }
  return lines
}

export function writeGitAuditSnapshot(path: string, snapshot: GitAuditSnapshot): void {
  writeFileSync(path, JSON.stringify(snapshot), { mode: 0o600 })
}

export function readGitAuditSnapshot(path: string): GitAuditSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || (parsed as GitAuditSnapshot).version !== 4) return null
    return parsed as GitAuditSnapshot
  } catch { return null }
}

function findGitDirs(project: string): string[] {
  const found = new Set<string>()
  const inspect = (path: string): void => {
    try {
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) return
      if (stat.isDirectory() && existsSync(join(path, 'HEAD')) && (existsSync(join(path, 'objects')) || existsSync(join(path, 'commondir')))) found.add(resolve(path))
    } catch {}
  }
  const root = join(project, '.git')
  inspect(root)
  if (!found.has(resolve(root))) {
    try {
      const data = readFileSync(root, 'utf8')
      const match = /^gitdir:\s*(.+)\s*$/m.exec(data)
      if (match) {
        const gitdir = resolve(project, match[1] as string)
        inspect(gitdir)
        try {
          const common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim())
          inspect(common)
        } catch {}
      }
    } catch {}
  }
  const walkedModules = new Set<string>()
  const walkModules = (dir: string, depth = 0): void => {
    if (depth > 64 || walkedModules.has(dir)) return
    walkedModules.add(dir)
    try {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        const stat = lstatSync(path)
        if (stat.isSymbolicLink()) continue
        if (stat.isDirectory()) {
          inspect(path)
          if (found.has(resolve(path))) walkModules(join(path, 'modules'), depth + 1)
          else walkModules(path, depth + 1)
        }
      }
    } catch {}
  }
  for (const dir of [...found]) walkModules(join(dir, 'modules'))
  const scanWorktree = (dir: string, depth = 0): void => {
    if (depth > 16) return
    try {
      for (const name of readdirSync(dir)) {
        if (name === '.git') {
          const path = join(dir, name)
          try {
            const info = lstatSync(path)
            if (info.isDirectory() && !info.isSymbolicLink()) inspect(path)
            else if (info.isFile()) {
              const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(path, 'utf8'))
              if (match) inspect(resolve(dir, match[1] as string))
            }
          } catch {}
        } else if (name !== 'node_modules' && name !== 'target') {
          const path = join(dir, name)
          try { if (lstatSync(path).isDirectory()) scanWorktree(path, depth + 1) } catch {}
        }
      }
    } catch {}
  }
  scanWorktree(project)
  for (const dir of [...found]) walkModules(join(dir, 'modules'))
  return [...found].sort()
}

function findModuleDirs(gitDirs: readonly string[]): string[] {
  const found = new Set<string>()
  const roots = new Set(gitDirs.map(dir => join(dir, 'modules')))
  const visited = new Set<string>()
  while (roots.size > 0) {
    const dir = roots.values().next().value as string
    roots.delete(dir)
    if (visited.has(dir)) continue
    visited.add(dir)
    try {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        const stat = lstatSync(path)
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue
        // A submodule at src/lib is kept in modules/src/lib: "src" is only on the way to it, and deleting it would delete the submodule. With anything of a repository in it, it is judged itself.
        if (isOnTheWay(path)) { roots.add(path); continue }
        found.add(resolve(path))
        if (existsSync(join(path, 'HEAD')) && existsSync(join(path, 'objects'))) roots.add(join(path, 'modules'))
      }
    } catch {}
  }
  return [...found].sort()
}

const isRepository = (dir: string): boolean => existsSync(join(dir, 'HEAD')) && existsSync(join(dir, 'objects'))

// Whether a repository is in this folder, or is it. Deleting one can lose commits that are nowhere else, so that is never advised, also where the folder itself looks planted.
function holdsRepository(dir: string): boolean {
  const open = [dir]
  for (let looked = 0; open.length > 0; looked++) {
    const next = open.pop() as string
    // Too much to look through, or something that cannot be looked into: then nobody can say that it holds none.
    if (looked > 20_000 || isRepository(next)) return true
    try { for (const entry of readdirSync(next, { withFileTypes: true })) if (entry.isDirectory()) open.push(join(next, entry.name)) } catch { return true }
  }
  return false
}

function isOnTheWay(dir: string, depth = 0): boolean {
  // One that cannot be read is judged itself: it must not end the search for the others.
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return false }
  // A name Git uses inside a repository can be a folder of the developer's as well: then it leads to a submodule itself, and is judged when its turn comes.
  return entries.length > 0 && entries.every(entry => entry.isDirectory() && (!['objects', 'refs', 'hooks', 'info', 'modules', 'worktrees'].includes(entry.name)
    || isRepository(join(dir, entry.name)) || (depth < 64 && isOnTheWay(join(dir, entry.name), depth + 1))))
}

function hashPath(path: string, output: Record<string, string>): void {
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) { output[path] = `symlink:${readlinkSync(path)}`; return }
    if (stat.isDirectory()) {
      const entries: string[] = []
      const walk = (dir: string): void => {
        for (const name of readdirSync(dir).sort()) {
          const child = join(dir, name)
          const info = lstatSync(child)
          if (info.isDirectory() && !info.isSymbolicLink()) walk(child)
          else if (info.isSymbolicLink()) entries.push(`${child}\0link:${readlinkSync(child)}`)
          // An empty placeholder made for commit mode in another worktree of the same repository.
          else if (info.isFile() && info.size === 0 && (name === 'config.worktree' || (name === 'attributes' && basename(dir) === 'info'))) continue
          // Git runs a hook only when it is executable by the user running Git, so each execute bit is recorded: turning one on is a change as much as new content is.
          else entries.push(`${child}\0${(info.mode & 0o111).toString(8)}:${digest(readFileSync(child))}`)
        }
      }
      walk(path)
      output[path] = digest(entries.join('\n'))
    } else output[path] = digest(readFileSync(path))
  } catch { output[path] = 'missing' }
}

function declaredModulePath(project: string, module: string): boolean {
  const modulesRoot = join(project, '.git', 'modules')
  const underProject = module.startsWith(`${modulesRoot}/`) ? module.slice(modulesRoot.length + 1) : ''
  const rel = underProject || module.split('/modules/').at(-1)?.split('/').at(0) || ''
  if (!rel) return false
  try { return readFileSync(join(project, '.gitmodules'), 'utf8').includes(`"${rel}"`) } catch { return false }
}

function isMainGitDir(project: string, gitDir: string): boolean {
  return gitDir === resolve(join(project, '.git')) || (!/(^|\/)modules\//.test(gitDir) && !/(^|\/)worktrees\//.test(gitDir))
}
function content(path: string): string { try { return readFileSync(path, 'utf8').trim() } catch { return '(unreadable)' } }
function describeContents(path: string): string {
  try {
    const stat = lstatSync(path)
    if (!stat.isDirectory()) return `${path}:\n${content(path)}`
    const descriptions: string[] = []
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name)
      try {
        const info = lstatSync(child)
        if (info.isSymbolicLink()) descriptions.push(`${child}: symlink ${readlinkSync(child)}`)
        else if (info.isFile()) descriptions.push(`${child}:\n${content(child)}`)
      } catch { descriptions.push(`${child}: (unreadable)`) }
    }
    return descriptions.length ? descriptions.join('\n') : `${path}: (empty)`
  } catch { return `${path}: (missing or unreadable)` }
}
function digest(data: string | Buffer): string { return createHash('sha256').update(data).digest('hex') }
function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'` }
