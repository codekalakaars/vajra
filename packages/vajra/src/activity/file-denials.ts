import { dirname } from 'node:path'
import type { FileOp } from './events.js'

/**
 * Vajra's policy evaluation of one traced file attempt: would the policy this
 * session runs deny this operation on this path, and which rule decided it?
 *
 * This is deliberately NOT an observed kernel verdict. The seccomp
 * user-notification tracer stops at syscall entry and answers CONTINUE, so
 * nobody learns whether Landlock then refused the call (see
 * docs/activity-trace.md). What can be computed — deterministically, from
 * the same launch inputs `vajra why` judges from — is whether the attempt
 * was denied by the policy itself. Every surface that shows a denial here
 * says so in those words.
 *
 * The snapshot is the launch's own data, taken once in `prepareLaunch`: the
 * view plan's hidden, creatable and protected lists, the project policy's
 * rights, and the grant roots the launch built. Evaluating one path is
 * lexical work against those small lists (the nearest folder rule above the
 * path, a prefix check per list) with no filesystem access, so a session
 * that opens a hundred thousand files pays microseconds per attempt, never
 * a view-plan walk per path.
 *
 * The evaluator is conservative: it returns a denial only where the launch
 * inputs decide the answer, and null (no claim either way) everywhere else.
 * In particular a folder the policy lets create new names allows the
 * operations that folder's bind mount allows in practice, so a file made
 * during the session and rewritten there is not misreported; the price is
 * that a denied write to a pre-existing name in such a folder is missed.
 * Symlinks are judged lexically like `resolve_lexical` in the tracer, so a
 * path reached through a link inside the project is judged by its spelling,
 * not its target.
 */

export type DenialKind = 'hidden' | 'refused'

export interface FileDenial {
  /** `hidden`: the view removes the name, so the attempt fails with ENOENT. `refused`: the name exists in the view but the policy gives no right for this operation. */
  kind: DenialKind
  /** The deciding rule, in one or two sentences. May name the attempted path; displays sanitize it like every recorded string. */
  rule: string
  /** The one-line remedy: the right to add, or the check to run. */
  fix: string
}

export interface PolicyRights {
  read?: boolean
  write?: boolean
  edit?: boolean
  delete?: boolean
}

export interface DenialSnapshot {
  /** The project root the session runs in (absolute, as the tracer spells paths). */
  project: string
  /** Project-relative paths the view removes (`read: false` rules), from the launch's view plan. */
  hidden: readonly string[]
  /** Absolute paths the view pins read-only (protected git metadata and the git configs it points at). */
  protectedPaths: readonly string[]
  /** Project-relative folders where new names can be made; `.` is the project root. */
  creatable: readonly string[]
  /** The project policy's per-path rights, as the file states them. */
  files: Readonly<Record<string, PolicyRights>>
  /** The project policy's default rights. */
  defaultRights: PolicyRights
  /** Whether a `.vajra.json` file supplied the policy (else a preset default runs in memory). */
  fromFile: boolean
  /** The preset name, for naming in-memory defaults. */
  preset: string
  /** Git metadata mode: in `commit` mode the project's own `.git` is writable except where protected. */
  git: 'read-only' | 'commit'
  /** Absolute path of the policy file itself, which always stays read-only. */
  policyFile: string
  /** Roots the launch granted read-only (absolute), including the system roots and toolchain homes. */
  readOnlyGrants: readonly string[]
  /** Roots the launch granted read-write (absolute). */
  readWriteGrants: readonly string[]
  /** The granted agents' own state directories (writable). */
  agentState: readonly string[]
  /** The per-project tool cache and the session's private tmp directory (writable). */
  toolCache: readonly string[]
  /** Extra roots the user's configuration grants read-only. */
  grantedRead: readonly string[]
  /** Extra roots the user's configuration grants read-write. */
  grantedWrite: readonly string[]
}

/** Distinct denied paths whose verdict is recorded in one session; past it the record says so once and stops marking new ones. */
export const MAX_DISTINCT_DENIED = 1000

const MAX_TEXT = 400

function covers(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`)
}

/** Project-relative form of an absolute path, or null when outside. `''` is the root itself. */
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

/**
 * The rights one project-relative path gets, the way `vajra why` computes
 * them (`cli/why.ts` projectRights): the exact entry wins, else the longest
 * folder entry above the path, else the default. `write` folds in `edit`,
 * as `why` does.
 */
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

/** Where a rule came from, in the why command's words. */
function sourceOf(snapshot: DenialSnapshot): string {
  return snapshot.fromFile ? '.vajra.json' : `the ${snapshot.preset} default`
}

function entryWhere(snapshot: DenialSnapshot, entry: string): string {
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
      : `show it only if the agent really needs it (remove read: false in .vajra.json); check: vajra why ${path}`,
  }
}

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

/**
 * Build the evaluator for one session from its launch snapshot. The
 * returned function is pure and lexical: same inputs, same verdict, no
 * filesystem access, so it is safe to call per traced event.
 */
export function createFileDenialEvaluator(snapshot: DenialSnapshot): DenialEvaluator {
  const hiddenSorted = [...snapshot.hidden].sort((a, b) => b.length - a.length)
  const creatableFolders = snapshot.creatable.map(key => (key === '' ? '.' : key.replace(/\/$/, '')))
  const protectedSorted = [...snapshot.protectedPaths]

  const inCreatableFolder = (rel: string): boolean => {
    const parent = rel === '' ? '.' : dirname(rel)
    return creatableFolders.includes(parent)
  }

  /**
   * The one-line remedy in the project: the right to add, spelled the way
   * `.vajra.json` holds it — an existing entry when one decided, a folder
   * entry for a path in a folder, the path's own entry at the root (a
   * root-level entry is never the empty key), and a `create` default when
   * the denied operation was making a new name at the root.
   */
  const entryFix = (rel: string, needed: 'read' | 'write' | 'delete', ruleKey: string | null, op: FileOp): string => {
    if (ruleKey !== null) return `add "${needed}": true to "${ruleKey}" in .vajra.json`
    const folder = dirname(rel)
    if (op === 'create' && folder === '.') return `allow new names at the project root with "create": true in the .vajra.json default`
    if (folder !== '.') return `add a "${folder}/": { "${needed}": true } entry to .vajra.json`
    return `add a "${rel}": { "${needed}": true } entry to .vajra.json`
  }

  const projectDenial = (path: string, rel: string, op: FileOp): FileDenial | null => {
    if (rel !== '') {
      const hiddenEntry = hiddenSorted.find(entry => rel === entry || rel.startsWith(`${entry}/`))
      if (hiddenEntry !== undefined) return finish(hiddenDenial(snapshot, rel, hiddenEntry, path))
    }
    if (op === 'read') {
      const rights = effectiveRights(snapshot, rel)
      if (rights.read) return null
      const rule = rights.ruleKey !== null
        ? `${entryWhere(snapshot, rights.ruleKey)} gives ${rightWords(rights)}`
        : snapshot.fromFile
          ? `no entry in .vajra.json names "${rel}", so the file's default gives ${rightWords(rights)}`
          : `no .vajra.json here, so the ${snapshot.preset} default policy (in memory, nothing written) gives ${rightWords(rights)}`
      return finish({ kind: 'refused', rule, fix: `${entryFix(rel, 'read', rights.ruleKey, op)}; check: vajra why ${path}` })
    }

    // Everything below changes the project: write-ish operations.
    if (path === snapshot.policyFile) {
      return finish({
        kind: 'refused',
        rule: `.vajra.json itself stays read-only and undeletable under the policy default`,
        fix: `edit .vajra.json from outside the shell, on the control page; check: vajra why ${path}`,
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
    // A create folder's bind mount is shared with the host: names made in the
    // session can be rewritten and removed there, so no denial is claimed.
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
        // The destination's folder decides whether the name can land there;
        // judged by the caller with the destination path.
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
      : snapshot.fromFile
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
        fix: `grant it writable in your configuration or on the control page only if the agent really needs it; check: vajra why ${path}`,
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
    // Nothing grants it: the private home staging and the rest of the
    // machine simply are not in the view. The tracer's own inView says
    // whether the name existed there; a name that did is refused by
    // Landlock rather than hidden.
    return finish({
      kind: inView === false ? 'hidden' : 'refused',
      rule: `not granted (deny by default): no rule in .vajra.json, your configuration or an agent profile grants "${path}" in this session`,
      fix: `grant it in your configuration or on the control page only if the agent really needs it; check: vajra why ${path}`,
    })
  }

  return (path: string, op: FileOp, path2?: string, inView?: boolean): FileDenial | null => {
    const rel = projectRelative(snapshot.project, path)
    if (rel !== null) {
      if (op === 'rename') {
        // A rename needs both sides: removing the source name and landing
        // the destination. The destination is judged as a create there;
        // when it is allowed, a refused source still denies the rename.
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

/**
 * The per-session cap on recorded verdicts, applied where events are
 * recorded. A build that probes ten thousand denied paths must not grow
 * the record without bound (the log's own event cap is the backstop):
 * repeats of a path already marked keep their verdict, new paths past the
 * cap get none, and `capped` tells the recorder to say so once.
 */
export class DeniedTracker {
  private readonly seen = new Set<string>()
  private cappedFlag = false

  constructor(
    private readonly evaluator: DenialEvaluator,
    private readonly cap: number = MAX_DISTINCT_DENIED,
  ) {}

  /** True once a new denied path had to go unmarked because the cap was reached. */
  get capped(): boolean {
    return this.cappedFlag
  }

  /** How many distinct denied paths have been marked so far. */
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

/** Whether this operation changes anything (used by surfaces that phrase a denial). */
export function isWriteOp(op: FileOp): boolean {
  return WRITE_OPS.has(op)
}
