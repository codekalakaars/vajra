import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// `env` must be the environment the launch under test uses: the consent record lives in its state directory (XDG_STATE_HOME, else HOME).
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
