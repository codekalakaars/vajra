import { MAX_PROTECTED_NAMES } from '../view/plan.js'
import { accessSync, constants, lstatSync, readFileSync, readdirSync, type Dirent } from 'node:fs'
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
  // The project root ('') loses its create right when a hidden secret sits directly in it.
  // Or because it holds more names than can be protected one by one, with how many.
  blockedFolders: { folder: string; secrets: string[]; names?: number }[]
  // Top-level folders (the default leaves all read-only) that `vajra init` may offer to make writable.
  readOnlyTopLevel: string[]
}

function globMatches(pattern: string, name: string): boolean {
  const source = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')
  return new RegExp(`^${source}$`).test(name)
}

function outputName(output: string): string {
  return output.endsWith('/') ? output.slice(0, -1) : output
}

function isRealFile(absPath: string): boolean {
  try { return lstatSync(absPath).isFile() } catch { return false }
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

function couldOpen(folder: string): boolean {
  try { if (lstatSync(folder).uid === process.getuid?.()) return true } catch { return false }
  try { accessSync(folder, constants.X_OK); return true } catch { return false }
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
  const blockedFolders: InitProposal['blockedFolders'] = []
  const risks: string[] = ['Every existing file and folder is read-only; only the project root can create new names. Make folders writable in the dashboard (vajra ui) or at vajra init.', 'The environment is filtered (env.mode "filtered"): secret-looking host variables do not reach the confined shell, while the chosen agent keeps its own variables.']
  const network = defaultNetwork(options.agentPresets ?? installedAgentPresets(), detectedEcosystems.map(ecosystem => ecosystem.preset))
  const hosts = [...new Set(network.presets.flatMap(name => NETWORK_PRESETS[name] ?? []))].sort()
  risks.push(`The network is restricted (network.mode "restricted"): ${hosts.length > 0 ? `only ${hosts.join(', ')} can be reached` : 'no host can be reached'}. A host the agent needs and is denied is named when it is refused; add it with: ${networkAllowCommand('<agent>', '<host>:443')} (replace <agent> with the agent you use, such as claude; the command adds the host to that agent's restricted default)`)
  // The default grants no write or delete anywhere: every existing file is read-only, only the root can
  // gain new names, and the developer makes a folder writable in the dashboard or at vajra init.
  const rootEntries: Dirent[] = readdirSync(root, { withFileTypes: true })
  const dirs = new Set(rootEntries.filter(entry => entryIsDirectory(entry, join(root, entry.name))).map(entry => entry.name))

  const secrets: string[] = []
  const closed = new Set<string>()
  const findSecrets = (folder: string, rel: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(folder, { withFileTypes: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // Gone since its parent was listed.
      if (rel !== '' && code === 'ENOENT') return
      if (rel === '' || (code !== 'EACCES' && code !== 'EPERM')) throw error
      // What is in it is unknown, so it is hidden like a secret where the agent could still get in: by opening it up as its owner, or by a name it knows. An agent can make such a folder itself, and the scan ending there would show every secret of the next session.
      if (couldOpen(folder)) { closed.add(`${rel}/`); secrets.push(`${rel}/`) }
      return
    }
    for (const entry of entries) {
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
    reasons.set(secret, closed.has(secret) ? 'Cannot be looked into for secrets; hidden from the confined shell.' : 'Possible secret; hidden from the confined shell.')
  }
  const withoutSlash = (secret: string): string => secret.replace(/\/$/, '')
  const rootSecretList = uniqueSecrets.filter(secret => !withoutSlash(secret).includes('/')).sort()
  const rootSecret = rootSecretList.length > 0
  if (rootSecret) {
    blockedFolders.push({ folder: '', secrets: rootSecretList })
    const shown = rootSecretList.length <= 5 ? rootSecretList.join(', ') : `${rootSecretList.slice(0, 5).join(', ')} and ${rootSecretList.length - 5} more`
    risks[0] = `Every existing file and folder is read-only, and root create is disabled because a hidden secret is at the project root (${shown}). Make a folder writable in the dashboard (vajra ui) or at vajra init.`
  }
  // Where new names can be made, each one already there is protected by a mount of its own.
  const crowded = !rootSecret && rootEntries.length > MAX_PROTECTED_NAMES
  if (crowded) {
    blockedFolders.push({ folder: '', secrets: [], names: rootEntries.length })
    risks[0] = `Every existing file and folder is read-only, and root create is disabled because the project root holds ${rootEntries.length} names, more than the ${MAX_PROTECTED_NAMES} that can be protected one by one. Make a folder writable in the dashboard (vajra ui) or at vajra init.`
  }
  // Top-level folders `vajra init` may offer to make writable: not .git, and not hidden or holding a
  // hidden name, which a writable folder cannot do.
  const secretTopNames = new Set(uniqueSecrets.map(secret => withoutSlash(secret).split('/')[0]))
  const readOnlyTopLevel = [...dirs].sort().filter(name => name !== '.git' && !secretTopNames.has(name))
  // Said, or the folder is missing from the choices with no reason given.
  for (const name of [...dirs].sort()) {
    const inside = uniqueSecrets.filter(secret => secret.startsWith(`${name}/`) && secret !== `${name}/`)
    if (inside.length > 0) risks.push(`${name}/ cannot be made writable as a whole while it holds hidden ${inside.slice(0, 5).join(', ')}: a shared writable folder cannot hide one name. Move ${inside.length > 1 ? 'them' : 'it'} into a folder hidden as a whole (such as secrets/) to allow it.`)
  }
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
    policy: { version: 1, default: rootSecret || crowded ? {} : { create: true }, env: { mode: 'filtered' }, network, paths },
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
