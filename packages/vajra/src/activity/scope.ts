import type { ProjectPolicy } from '../guard/project-policy.js'
import type { SnapshotScope } from './changes.js'

/**
 * The part of the project a session's activity comparison covers: the paths
 * its policy lets it change. A confined session cannot modify, delete or
 * create anything outside them — the view mounts the rest read-only and
 * Landlock denies the rest — so a before/after walk over the whole tree
 * would mostly re-stamp files the session provably never touched, which on
 * a 150,000-file project is seconds of every start and every end. Scoping
 * the walk to what the session could change keeps the record about the
 * session; the record says the comparison is scoped, and a snapshot taken
 * this way is never diffed against a whole-tree one (see
 * `snapshotForBaseline`).
 *
 * The roots come from the policy as written (`config`), not from the kernel
 * grant (`kernel`): the kernel adds write and delete under create folders,
 * where the view still pins every existing name read-only, so an existing
 * file there cannot be changed by the session either — only names it makes
 * can, and those are covered by the create-folder rule in the walk. The
 * create folders themselves are listed shallowly.
 *
 * Returns `undefined` — a whole-tree walk, exactly as before — where the
 * policy could grant changes the roots above would not name: commit mode
 * (its `.git` grant is the kernel's alone, and stamps inside it are the
 * point of the markers), a default that writes or deletes (refused by the
 * policy loader today, but a whole-tree walk is the safe answer if that
 * ever changes), or no policy at all at the call site.
 */
export function changeScopeForPolicy(policy: ProjectPolicy, extraWritableRoots: readonly string[] = []): SnapshotScope | undefined {
  if (policy.git === 'commit') return undefined
  if (policy.config.default.write || policy.config.default.delete) return undefined
  const roots = new Set<string>()
  for (const [key, perms] of Object.entries(policy.config.files)) {
    if (perms.write || perms.delete || perms.edit) roots.add(key)
  }
  for (const root of extraWritableRoots) {
    if (root !== '') roots.add(root)
  }
  // A root naming the project itself is a whole-tree walk in disguise; the
  // walk handles it, but keep the stored scope honest about it either way.
  return {
    roots: [...roots],
    createFolders: [...policy.create],
  }
}
