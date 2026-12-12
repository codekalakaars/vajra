import type { ProjectPolicy } from '../guard/project-policy.js'
import type { SnapshotScope } from './changes.js'

// Roots come from the policy as written, not the kernel grant: the kernel adds write/delete under create folders, where the view still pins existing names read-only.
// A scoped snapshot is never diffed against a whole-tree one, which would report every unscanned file as created.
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
  return {
    roots: [...roots],
    createFolders: [...policy.create],
  }
}
