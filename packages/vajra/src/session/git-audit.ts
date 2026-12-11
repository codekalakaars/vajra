import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface GitAuditSnapshot {
  version: 3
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

/** The common directory an admin directory's `commondir` file names, or null. */
function commonDirOf(gitDir: string): string | null {
  try { return resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf-8').trim()) } catch { return null }
}

/**
 * The linked-worktree pairs among `gitDirs`: an admin directory is a direct child of
 * `<common>/worktrees/` whose `commondir` names a common directory also in the list. Only the
 * root worktree's pair is expected in practice, but the rule is the same for any admin found.
 */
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
  // Linked worktrees: the admin directory's pointer files and the common directory's read-only
  // pieces are watched (not merely observed), so rewriting `commondir`/`gitdir` to redirect git
  // at attacker config and hooks, or changing `packed-refs`, `shallow`, `HEAD`, `info/` or the
  // main worktree's `logs/HEAD`, is a security failure after the shell — the same class the
  // read-only pins enforce in the view. The writable pieces (admin index/HEAD/logs, common
  // objects/refs/logs/refs) are deliberately not watched: a commit changes them by design.
  const { admins, commons } = linkedPairs(gitDirs)
  for (const admin of admins) {
    for (const name of ['commondir', 'gitdir']) hashPath(join(admin, name), watched)
  }
  for (const common of commons) {
    for (const name of ['HEAD', 'packed-refs', 'shallow', 'info', 'logs/HEAD']) hashPath(join(common, name), watched)
  }
  for (const path of extraPaths) hashPath(path, watched)
  return { version: 3, gitDirs, modules, commondirs, watched, observed, extraPaths: [...extraPaths] }
}

/** Compare a shell's final git metadata with its startup state and identify executable todo commands. */
export function auditGitState(project: string, before: GitAuditSnapshot): GitAuditFinding[] {
  const now = snapshotGitState(project, before.extraPaths)
  return compareGitState(project, before, now, false)
}

/** Compare current state with a snapshot from the last Vajra shell, when one exists. */
export function auditGitStateAgainstPrevious(project: string, previous: GitAuditSnapshot | null): GitAuditFinding[] {
  if (!previous) return inspectCurrentGitState(project, new Set())
  return compareGitState(project, previous, snapshotGitState(project, previous.extraPaths), true)
}

export function inspectCurrentGitState(project: string, knownModules: ReadonlySet<string>, knownCommondirs: ReadonlySet<string> = new Set()): GitAuditFinding[] {
  const findings: GitAuditFinding[] = []
  const gitDirs = findGitDirs(project)
  const modules = findModuleDirs(gitDirs)
  // The root linked worktree's own admin directory: its `gitdir` back-pointer must name this
  // project's `.git`, and its `commondir` must name a real common directory. A rewrite of
  // either file is how a writable admin directory would redirect the developer's later git at
  // planted config and hooks; the snapshot comparison reports it as a security failure, and
  // this standalone check reports it when there is no snapshot to compare against.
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
  } catch { /* not a linked worktree root */ }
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
    if (!knownModules.has(module) && !declaredModulePath(project, module)) findings.push({ kind: 'warning', path: module, detail: `new undeclared Git module directory\n${describeContents(join(module, 'config'))}\n${describeContents(join(module, 'hooks'))}`, remedy: `rm -rf -- ${quote(module)}` })
  }
  return findings
}

export function compareGitState(project: string, before: GitAuditSnapshot, after: GitAuditSnapshot, reportPersisted = false): GitAuditFinding[] {
  const findings = inspectCurrentGitState(project, new Set(before.modules), reportPersisted ? new Set() : new Set(before.commondirs))
  for (const [path, hash] of Object.entries(before.watched)) {
    if (after.watched[path] !== hash) {
      const change = reportPersisted
        ? 'protected Git metadata differs from the previous snapshot; the audit cannot tell whether it changed during the prior shell or afterward on the host'
        : 'protected Git metadata changed during this shell; the read-only view did not hold'
      findings.push({ kind: 'security-failure', path, detail: `${change} (saved sha256 ${hash}, current sha256 ${after.watched[path] ?? 'missing'})\n${describeContents(path)}`, remedy: 'inspect this Git metadata before running Git commands' })
    }
  }
  return findings
}

export function formatGitAudit(findings: readonly GitAuditFinding[]): string[] {
  return findings.map(finding => `vajra: GIT ${finding.kind === 'security-failure' ? 'SECURITY FAILURE' : 'AUDIT FINDING'}: ${finding.path}\n  ${finding.detail}\n  Make safe: ${finding.remedy}\n`)
}

export function writeGitAuditSnapshot(path: string, snapshot: GitAuditSnapshot): void {
  writeFileSync(path, JSON.stringify(snapshot), { mode: 0o600 })
}

export function readGitAuditSnapshot(path: string): GitAuditSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || (parsed as GitAuditSnapshot).version !== 3) return null
    return parsed as GitAuditSnapshot
  } catch { return null }
}

function findGitDirs(project: string): string[] {
  const found = new Set<string>()
  const inspect = (path: string): void => {
    try {
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) return
      // A linked worktree's admin directory has HEAD and a commondir file but no objects of its
      // own: the common directory holds those. Both are git directories worth watching.
      if (stat.isDirectory() && existsSync(join(path, 'HEAD')) && (existsSync(join(path, 'objects')) || existsSync(join(path, 'commondir')))) found.add(resolve(path))
    } catch { /* absent */ }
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
        // The common directory is where a linked worktree's config and hooks live.
        try {
          const common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim())
          inspect(common)
        } catch { /* not a linked worktree admin directory */ }
      }
    } catch { /* ordinary repositories are directories */ }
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
    } catch { /* absent or unreadable */ }
  }
  for (const dir of [...found]) walkModules(join(dir, 'modules'))
  // Nested worktree .git pointers are discovered without following symbolic links.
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
          } catch { /* malformed pointer */ }
        } else if (name !== 'node_modules' && name !== 'target') {
          const path = join(dir, name)
          try { if (lstatSync(path).isDirectory()) scanWorktree(path, depth + 1) } catch { /* raced */ }
        }
      }
    } catch { /* unreadable */ }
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
        found.add(resolve(path))
        if (existsSync(join(path, 'HEAD')) && existsSync(join(path, 'objects'))) roots.add(join(path, 'modules'))
      }
    } catch { /* absent */ }
  }
  return [...found].sort()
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
          else entries.push(`${child}\0${info.isSymbolicLink() ? `link:${readlinkSync(child)}` : digest(readFileSync(child))}`)
        }
      }
      walk(path)
      output[path] = digest(entries.join('\n'))
    } else output[path] = digest(readFileSync(path))
  } catch { output[path] = 'missing' }
}

function declaredModulePath(project: string, module: string): boolean {
  // Existing module names are trusted only when a matching submodule is declared in .gitmodules.
  // A linked worktree's modules live under its common dir, wherever that is, not under
  // `<project>/.git/modules`, so the name after the `modules/` segment is what matters.
  const modulesRoot = join(project, '.git', 'modules')
  const underProject = module.startsWith(`${modulesRoot}/`) ? module.slice(modulesRoot.length + 1) : ''
  const rel = underProject || module.split('/modules/').at(-1)?.split('/').at(0) || ''
  if (!rel || rel.includes('/')) return false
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
