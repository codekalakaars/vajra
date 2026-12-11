import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The developer's consent to a project's `.vajra.json`, recorded the way `vajra trust --yes` records it, for a test that
 * needs a permissive file to apply (an open network, passthrough environment, commit mode, a raised limit). Without it
 * such a file's looser keys are dropped, which is the product's behaviour (guard/project-trust.ts). `env` must be the
 * environment the launch under test uses: the record lives in its state directory (XDG_STATE_HOME, else HOME).
 */
const dist = join(import.meta.dirname, '..', '..', 'dist', 'guard')
const trust = await import(pathToFileURL(join(dist, 'project-trust.js')).href)

export function trustPolicyFile(project, env) {
  const real = trust.canonicalProject(project)
  const hash = trust.hashPolicyFile(real)
  if (hash === null) throw new Error(`${project} has no usable .vajra.json to trust`)
  trust.recordProjectTrust(real, hash, env)
  return hash
}

export { trust }
