import { dirname } from 'node:path'
import type { FileOp } from './events.js'

// This is a policy evaluation, never an observed kernel verdict: the tracer answers CONTINUE at syscall entry, so nobody learns whether Landlock then refused the call.
// Conservative by design: deny only where the launch inputs decide, null (no claim) everywhere else; symlinks are judged by spelling, not target.

export type DenialKind = 'hidden' | 'refused'

export interface FileDenial {
  kind: DenialKind
  rule: string
  fix: string
}

export interface PolicyRights {
  read?: boolean
  write?: boolean
  edit?: boolean
  delete?: boolean
}

export interface DenialSnapshot {
  project: string
  hidden: readonly string[]
  protectedPaths: readonly string[]
  creatable: readonly string[]
  files: Readonly<Record<string, PolicyRights>>
  defaultRights: PolicyRights
  fromFile: boolean
  preset: string
  sessionPolicyLabel?: string
  git: 'read-only' | 'commit'
  policyFile: string
  readOnlyGrants: readonly string[]
  readWriteGrants: readonly string[]
  agentState: readonly string[]
  toolCache: readonly string[]
  grantedRead: readonly string[]
  grantedWrite: readonly string[]
}

export const MAX_DISTINCT_DENIED = 1000

const MAX_TEXT = 400

function covers(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`)
}

function projectRelative(project: string, path: string): string | null {
  if (path === project) return ''
  const prefix = `${project}/`
  return path.startsWith(prefix) ? path.slice(prefix.length) : null
}

function ancestorsOf(rel: string): string[] {
  const parts = rel.split('/')
  const found: string[] = []
  for (let index = 1; index < parts.length; index++) found.push(parts.slice(0, index).join('/'))
  return found
}

interface EffectiveRights {
  read: boolean
  write: boolean
  delete: boolean
  ruleKey: string | null
}

function effectiveRights(snapshot: DenialSnapshot, rel: string): EffectiveRights {
  const files = snapshot.files
  const candidates: string[] = []
  if (Object.hasOwn(files, rel)) candidates.push(rel)
  if (Object.hasOwn(files, `${rel}/`)) candidates.push(`${rel}/`)
  for (const above of ancestorsOf(rel)) {
    if (Object.hasOwn(files, `${above}/`)) candidates.push(`${above}/`)
  }
  let best: string | null = null
  for (const key of candidates) {
    if (best === null || key.length > best.length) best = key
  }
  const perms = best === null ? snapshot.defaultRights : files[best]!
  return {
    read: perms.read === true,
    write: perms.write === true || perms.edit === true,
    delete: perms.delete === true,
    ruleKey: best,
  }
}

function rightWords(rights: EffectiveRights): string {
  const words: string[] = []
  if (rights.read) words.push('readable')
  if (rights.write) words.push('writable')
  if (rights.delete) words.push('deletable')
  return words.length === 0 ? 'no access' : words.join(', ')
}

function sourceOf(snapshot: DenialSnapshot): string {
  return snapshot.sessionPolicyLabel ?? (snapshot.fromFile ? '.vajra.json' : `the ${snapshot.preset} default`)
}

function entryWhere(snapshot: DenialSnapshot, entry: string): string {
  if (snapshot.sessionPolicyLabel !== undefined) return `entry "${entry}" in ${snapshot.sessionPolicyLabel}`
  return snapshot.fromFile
    ? `.vajra.json entry "${entry}"`
    : `the ${snapshot.preset} default's entry "${entry}" (no .vajra.json here; in memory, nothing written)`
}

const secretLike = (rel: string): boolean =>
  rel.split('/').some(part =>
    /^\.env($|\.)/.test(part)
    || /\.(pem|key)$/i.test(part)
    || /secret|credential|id_rsa|\.ssh/i.test(part))

function hiddenDenial(snapshot: DenialSnapshot, rel: string, entry: string, path: string): FileDenial {
  const secret = secretLike(entry) || secretLike(rel)
  const source = sourceOf(snapshot)
  const entryName = entry.endsWith('/') ? entry.slice(0, -1) : entry
  const entryClause = rel === entryName ? '' : ` for "${entry}"`
  const rule = secret
    ? `"${rel}" looks like a secret, so ${source} hides it with read: false${entryClause} (a secret mask). The shell cannot see it at all — the attempt fails with ENOENT, not a permission error.`
    : `"${rel}" is hidden because ${source} sets read: false${entryClause}. The shell cannot see it at all (ENOENT).`
  return {
    kind: 'hidden',
    rule,
    fix: secret
      ? `leave it hidden unless the agent really needs it; check: vajra why ${path}`
      : `show it only if the agent really needs it (review read access in the dashboard or in the explicit session policy); check: vajra why ${path}`,
  }
}

// The pieces commit mode pins read-only even when it is on (view/plan.ts lists the same names): those stay an outside-the-shell job in both modes.
const PROTECTED_GIT_PIECES = ['config', 'config.worktree', 'hooks', 'info/attributes', 'objects/info/alternates', 'objects/info/http-alternates', 'worktrees', 'commondir']

const isProtectedGitPiece = (underGit: string): boolean =>
  PROTECTED_GIT_PIECES.some(piece => underGit === piece || underGit.startsWith(`${piece}/`))

const READ_ONLY_SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/etc']
const DEV_WRITABLE = new Set(['/dev/null', '/dev/zero', '/dev/urandom', '/dev/random', '/dev/full', '/dev/tty', '/dev/ptmx'])

const WRITE_OPS: ReadonlySet<FileOp> = new Set(['write', 'create', 'delete', 'rename', 'mkdir', 'rmdir', 'symlink', 'truncate'])

function truncateText(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text
}

function finish(denial: FileDenial): FileDenial {
  return { kind: denial.kind, rule: truncateText(denial.rule), fix: truncateText(denial.fix) }
}

export type DenialEvaluator = (path: string, op: FileOp, path2?: string, inView?: boolean) => FileDenial | null

export function createFileDenialEvaluator(snapshot: DenialSnapshot): DenialEvaluator {
  const hiddenSorted = [...snapshot.hidden].sort((a, b) => b.length - a.length)
  const creatableFolders = snapshot.creatable.map(key => (key === '' ? '.' : key.replace(/\/$/, '')))
  const protectedSorted = [...snapshot.protectedPaths]

  const inCreatableFolder = (rel: string): boolean => {
    const parent = rel === '' ? '.' : dirname(rel)
    return creatableFolders.includes(parent)
  }

  const entryFix = (rel: string, needed: 'read' | 'write' | 'delete', ruleKey: string | null, op: FileOp): string => {
    const gitIndex = rel.split('/').indexOf('.git')
    if (snapshot.sessionPolicyLabel !== undefined) {
      const target = gitIndex > 0 ? rel.split('/').slice(0, gitIndex).join('/') : needed === 'delete' || op === 'create' || op === 'mkdir' ? dirname(rel) : rel
      const right = op === 'create' || op === 'mkdir' ? 'creation' : needed
      return `review ${right} access for "${target}" in the dashboard (vajra ui)`
    }
    if (gitIndex > 0) {
      const repoFolder = rel.split('/').slice(0, gitIndex).join('/')
      return `add a "${repoFolder}/": { "${needed}": true } entry to .vajra.json (path rules cannot name anything under a .git folder; protected git pieces stay read-only)`
    }
    if (ruleKey !== null) return `add "${needed}": true to "${ruleKey}" in .vajra.json`
    const folder = dirname(rel)
    if (op === 'create' && folder === '.') return `allow new names at the project root with "create": true in the .vajra.json default`
    if (folder !== '.') return `add a "${folder}/": { "${needed}": true } entry to .vajra.json`
    return `add a "${rel}": { "${needed}": true } entry to .vajra.json`
  }

  // The project's own .git is decided by the git setting in both modes: rules naming it are refused by the loader, so the fix names commit mode (and its consent step), never a path entry. Protected pieces stay read-only even then.
  const gitDenial = (path: string, rel: string): FileDenial => {
    const segments = rel.split('/')
    const underGit = segments.slice(segments.indexOf('.git') + 1).join('/')
    if (isProtectedGitPiece(underGit)) {
      return finish({
        kind: 'refused',
        rule: `protected git metadata at "${rel}" is pinned read-only in the view, whatever the folder rights say`,
        fix: `run git commands that change it from outside the shell; git commit mode keeps protected pieces such as config and hooks read-only; check: vajra why ${path}`,
      })
    }
    return finish({
      kind: 'refused',
      rule: `git is read-only in this project, so "${rel}" cannot be written; path rules cannot name anything under .git`,
      fix: snapshot.sessionPolicyLabel !== undefined
        ? `enable git commit mode in the dashboard or with --git commit for this run; check: vajra why ${path}`
        : `enable git commit mode for this project: the top-level "git": "commit" in .vajra.json (trusted with vajra trust), the dashboard's Git mode, or --git commit for this run; check: vajra why ${path}`,
    })
  }

  const projectDenial = (path: string, rel: string, op: FileOp): FileDenial | null => {
    if (rel !== '') {
      const hiddenEntry = hiddenSorted.find(entry => rel === entry || rel.startsWith(`${entry}/`))
      if (hiddenEntry !== undefined) return finish(hiddenDenial(snapshot, rel, hiddenEntry, path))
    }
    if (op === 'read') {
      const rights = effectiveRights(snapshot, rel)
      if (rights.read) return null
      if (snapshot.git !== 'commit' && rel.split('/').includes('.git')) return gitDenial(path, rel)
      const rule = rights.ruleKey !== null
        ? `${entryWhere(snapshot, rights.ruleKey)} gives ${rightWords(rights)}`
        : snapshot.sessionPolicyLabel !== undefined ? `${snapshot.sessionPolicyLabel}'s default gives ${rightWords(rights)}` : snapshot.fromFile
          ? `no entry in .vajra.json names "${rel}", so the file's default gives ${rightWords(rights)}`
          : `no .vajra.json here, so the ${snapshot.preset} default policy (in memory, nothing written) gives ${rightWords(rights)}`
      return finish({ kind: 'refused', rule, fix: `${entryFix(rel, 'read', rights.ruleKey, op)}; check: vajra why ${path}` })
    }

    if (path === snapshot.policyFile) {
      return finish({
        kind: 'refused',
        rule: `.vajra.json itself stays read-only and undeletable under the policy default`,
        fix: `edit the legacy file from outside the shell; choose session rights in the dashboard (vajra ui); check: vajra why ${path}`,
      })
    }
    const protectedHit = protectedSorted.find(root => covers(root, path))
    if (protectedHit !== undefined) {
      return finish({
        kind: 'refused',
        rule: `protected git metadata at "${path.slice(snapshot.project.length + 1) || path}" is pinned read-only in the view, whatever the folder rights say`,
        fix: `run git commands that change it from outside the shell; check: vajra why ${path}`,
      })
    }
    if (snapshot.git === 'commit' && (rel === '.git' || rel.startsWith('.git/'))) return null
    if (rel === '.git' || rel.startsWith('.git/')) return gitDenial(path, rel)
    if (inCreatableFolder(rel)) return null

    const rights = effectiveRights(snapshot, rel)
    const parentRights = rel.includes('/') ? effectiveRights(snapshot, dirname(rel)) : rights
    let granted: boolean
    let needed: 'write' | 'delete'
    switch (op) {
      case 'delete':
      case 'rmdir':
        granted = rights.delete || parentRights.delete
        needed = 'delete'
        break
      case 'rename':
        granted = rights.write
        needed = 'write'
        break
      default:
        granted = rights.write
        needed = 'write'
        break
    }
    if (granted) return null
    const rule = rights.ruleKey !== null
      ? `${entryWhere(snapshot, rights.ruleKey)} gives ${rightWords(rights)}`
      : snapshot.sessionPolicyLabel !== undefined ? `${snapshot.sessionPolicyLabel}'s default gives ${rightWords(rights)}` : snapshot.fromFile
        ? `no entry in .vajra.json names "${rel}", so the file's default gives ${rightWords(rights)}`
        : `no .vajra.json here, so the ${snapshot.preset} default policy (in memory, nothing written) gives ${rightWords(rights)}`
    return finish({ kind: 'refused', rule, fix: `${entryFix(rel, needed, rights.ruleKey, op)}; check: vajra why ${path}` })
  }

  const outsideDenial = (path: string, op: FileOp, inView: boolean | undefined): FileDenial | null => {
    const writableHit = [...snapshot.readWriteGrants, ...snapshot.toolCache, ...snapshot.agentState, ...snapshot.grantedWrite]
      .find(root => covers(root, path))
    if (writableHit !== undefined) return null
    if (covers('/dev', path) && DEV_WRITABLE.has(path)) return null

    const readOnlyHit = [...snapshot.readOnlyGrants, ...snapshot.grantedRead].find(root => covers(root, path))
    if (readOnlyHit !== undefined) {
      if (op === 'read') return null
      return finish({
        kind: 'refused',
        rule: `"${readOnlyHit}" is granted read-only in this session, so a ${op} there is refused by the policy`,
        fix: `grant it writable in your configuration or in the dashboard (vajra ui) only if the agent really needs it; check: vajra why ${path}`,
      })
    }
    const systemRoot = READ_ONLY_SYSTEM.find(root => covers(root, path))
      ?? (/^\/lib[^/]*(\/|$)/.test(path) ? `/${path.split('/')[1]}` : null)
    if (systemRoot !== null) {
      if (op === 'read') return null
      return finish({
        kind: 'refused',
        rule: `system default: ${systemRoot} is read-only in the shell, so a ${op} there is refused by the policy`,
        fix: `the agent cannot write system paths; if it needs the file, work on a copy in the project; check: vajra why ${path}`,
      })
    }
    if (covers('/proc', path) || covers('/sys', path) || covers('/dev', path)) {
      if (op === 'read') return null
      return finish({
        kind: 'refused',
        rule: `${path.split('/')[1]} is read-only in the shell, so a ${op} there is refused by the policy`,
        fix: `work in the project or the session's tmp directory instead; check: vajra why ${path}`,
      })
    }
    return finish({
      kind: inView === false ? 'hidden' : 'refused',
      rule: `not granted (deny by default): no session rule, user configuration or agent profile grants "${path}"`,
      fix: `grant it in your configuration or in the dashboard (vajra ui) only if the agent really needs it; check: vajra why ${path}`,
    })
  }

  return (path: string, op: FileOp, path2?: string, inView?: boolean): FileDenial | null => {
    const rel = projectRelative(snapshot.project, path)
    if (rel !== null) {
      if (op === 'rename') {
        const source = projectDenial(path, rel, 'delete')
        if (source !== null && source.kind === 'hidden') return source
        if (path2 !== undefined) {
          const destRel = projectRelative(snapshot.project, path2)
          const dest = destRel !== null
            ? projectDenial(path2, destRel, 'create')
            : outsideDenial(path2, 'create', inView)
          return dest ?? source
        }
        return source
      }
      return projectDenial(path, rel, op)
    }
    if (op === 'rename' && path2 !== undefined) {
      const destRel = projectRelative(snapshot.project, path2)
      if (destRel !== null) {
        const dest = projectDenial(path2, destRel, 'create')
        if (dest !== null) return dest
      }
      return outsideDenial(path, 'delete', inView)
    }
    return outsideDenial(path, op, inView)
  }
}

export class DeniedTracker {
  private readonly seen = new Set<string>()
  private cappedFlag = false

  constructor(
    private readonly evaluator: DenialEvaluator,
    private readonly cap: number = MAX_DISTINCT_DENIED,
  ) {}

  get capped(): boolean {
    return this.cappedFlag
  }

  get distinct(): number {
    return this.seen.size
  }

  verdict(path: string, op: FileOp, path2?: string, inView?: boolean): FileDenial | null {
    const denial = this.evaluator(path, op, path2, inView)
    if (denial === null) return null
    const key = `${op}\n${path}\n${path2 ?? ''}\n${denial.kind}`
    if (this.seen.has(key)) return denial
    if (this.seen.size >= this.cap) {
      this.cappedFlag = true
      return null
    }
    this.seen.add(key)
    return denial
  }
}

export function isWriteOp(op: FileOp): boolean {
  return WRITE_OPS.has(op)
}
