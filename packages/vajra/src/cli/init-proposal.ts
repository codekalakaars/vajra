import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ECOSYSTEMS } from '../ecosystems/index.js'
import { AGENTS } from '../guard/agents.js'
import { defaultNetwork, type DefaultNetwork } from '../guard/default-network.js'
import { findExecutable } from '../guard/launch.js'
import { NETWORK_PRESETS } from '../guard/network-policy.js'

export interface InitProposal {
  policy: { version: 1; default: { create?: true }; env: { mode: 'filtered' }; network: DefaultNetwork; paths: Record<string, Record<string, boolean>>; git?: 'commit' }
  ecosystems: string[]
  detectedEcosystems: { id: string; label: string; outputs: string[]; preset?: string }[]
  rows: { path: string; rights: string; why: string }[]
  risks: string[]
  created: string[]
  wouldCreate?: string[]
}

const sourceDirs = ['src', 'lib', 'app', 'apps', 'packages', 'crates', 'cmd', 'internal', 'pkg', 'tests', 'test', 'spec', 'e2e', 'docs', 'scripts']
const manifests = /^(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|requirements.*\.txt|setup\.py|tsconfig.*\.json|README\.md)$/

// The ecosystem table uses simple `*` globs over root entry names only, so a
// `*` here never crosses a path separator.
function globMatches(pattern: string, name: string): boolean {
  const source = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')
  return new RegExp(`^${source}$`).test(name)
}

function outputName(output: string): string {
  return output.endsWith('/') ? output.slice(0, -1) : output
}

/** The network presets of the agents installed on this machine (found on PATH): what `vajra init` allows by default. */
function installedAgentPresets(): string[] {
  const pathValue = process.env.PATH ?? ''
  return AGENTS.filter(agent => agent.commands.some(command => findExecutable(command, pathValue) !== null)).flatMap(agent => [...agent.networkPresets])
}

/**
 * `agentPresets` names the agents the network should serve: a launch passes the one it is starting, and
 * `vajra init`, which writes a file for any agent, leaves it out so every installed agent is covered.
 */
export function detectProject(root: string, options: { agentPresets?: readonly string[] } = {}): InitProposal {
  const info = (path: string) => {
    try { return lstatSync(join(root, path)) } catch { return null }
  }
  // Detection follows the ecosystem table, at the project root only. A detect
  // name counts only when it is a real file: lstat (not stat) means a symbolic
  // link to a file elsewhere in the project or outside it is never followed.
  const rootNames = readdirSync(root)
  const detectedEcosystems = ECOSYSTEMS.filter(ecosystem =>
    ecosystem.detect.some(pattern => rootNames.some(name => globMatches(pattern, name) && (info(name)?.isFile() ?? false))))
  const ecosystems = detectedEcosystems.map(ecosystem => ecosystem.label)

  const paths: Record<string, Record<string, boolean>> = {}
  const reasons = new Map<string, string>()
  const risks: string[] = ['The project root can create new names; existing root files remain read-only unless listed.', 'The environment is filtered (env.mode "filtered"): secret-looking host variables do not reach the confined shell, while the chosen agent keeps its own variables.']
  // Restricted networking is the default: the agent's own model API and the registries of what was found
  // here, exact hosts only. The control page and `vajra config` add more; nothing else gets through.
  const network = defaultNetwork(options.agentPresets ?? installedAgentPresets(), detectedEcosystems.map(ecosystem => ecosystem.preset))
  const hosts = [...new Set(network.presets.flatMap(name => NETWORK_PRESETS[name] ?? []))].sort()
  risks.push(`The network is restricted (network.mode "restricted"): ${hosts.length > 0 ? `only ${hosts.join(', ')} can be reached` : 'no host can be reached'}. A host the agent needs and is denied is named when it is refused; add it with: vajra config set <agent> network.allow <host>:443`)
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
  const dirs = new Set(readdirSync(root).filter(name => {
    try { return lstatSync(join(root, name)).isDirectory() } catch { return false }
  }))
  for (const name of sourceDirs) if (dirs.has(name)) add(name, true, 'Source, test, documentation or project scripts need editing.')
  // Output folders come from the ecosystem table, with the same write+delete
  // rights the proposal has always given output folders. A glob entry (such
  // as C/C++ "cmake-build-*/") expands only against real folders already at
  // the root; with no match it gets no rule, and init never creates from a
  // pattern, so no policy path ever contains a glob.
  for (const ecosystem of detectedEcosystems) {
    for (const output of ecosystem.outputs) {
      const name = outputName(output)
      if (name.includes('*')) {
        const matches = [...dirs].filter(dir => globMatches(name, dir)).sort()
        if (matches.length) {
          for (const match of matches) add(match, true, 'Existing generated output can be replaced by builds.')
        } else {
          risks.push(`${output} is a glob pattern in the ${ecosystem.label} outputs; no existing matching folder was proposed, and init will not create one from a pattern. Name a real folder in the control page if you use it.`)
        }
        continue
      }
      if (dirs.has(name)) add(name, true, ['node_modules', 'target'].includes(name) ? 'Build or dependency output; this folder is not shown in git diff.' : 'Existing generated output can be replaced by builds.')
    }
  }
  for (const name of readdirSync(root)) if (manifests.test(name) && (info(name)?.isFile() ?? false)) add(name, false, 'Project manifest or lockfile may need updating.')

  // One workspace level is enough to cover common package managers without guessing deeper paths.
  for (const parent of ['packages', 'apps']) if (dirs.has(parent)) {
    risks.push(`${parent}/ workspace detection checks one folder level only; deeper output folders were not scanned.`)
    for (const child of readdirSync(join(root, parent))) {
      const base = `${parent}/${child}`
      let isDir = false
      try { isDir = lstatSync(join(root, base)).isDirectory() } catch { /* disappearing entry */ }
      if (!isDir) continue
      for (const leaf of ['node_modules', 'dist']) {
        const candidate = `${base}/${leaf}`
        try {
          if (lstatSync(join(root, candidate)).isDirectory()) add(candidate, true, leaf === 'node_modules' ? 'Workspace dependencies; changes are not shown in git diff.' : 'Existing workspace build output can be replaced by builds.')
        } catch { /* output is absent */ }
      }
    }
  }

  const secrets: string[] = []
  const findSecrets = (folder: string, rel: string): void => {
    for (const name of readdirSync(folder)) {
      const path = rel ? `${rel}/${name}` : name
      if (name === '.git' || name === 'node_modules' || name === 'target') continue
      try { if (lstatSync(join(folder, name)).isSymbolicLink()) continue } catch { continue }
      let isDir = false
      try { isDir = lstatSync(join(folder, name)).isDirectory() } catch { continue }
      if (isDir && ['secrets', '.secrets'].includes(name)) { secrets.push(`${path}/`); continue }
      if (isDir) findSecrets(join(folder, name), path)
      else if (/^\.env(?:\..+)?$/.test(name) && !/^\.env\.(?:example|sample|template)$/.test(name)) secrets.push(path)
      else if (!rel && /\.(?:pem|key)$/i.test(name)) secrets.push(path)
    }
  }
  findSecrets(root, '')
  for (const secret of [...new Set(secrets)]) {
    const key = secret.endsWith('/') ? secret : secret
    const parent = key.includes('/') ? `${key.slice(0, key.lastIndexOf('/') + 1)}` : ''
    const writableParent = Object.keys(paths).find(path => path.endsWith('/') && parent.startsWith(path))
    if (writableParent) {
      delete paths[writableParent]
      reasons.delete(writableParent)
      risks.push(`${writableParent} stays read-only because it contains hidden ${secret}; a hidden name cannot be inside a writable folder.`)
    }
    paths[secret] = { read: false }
    reasons.set(secret, 'Possible secret; hidden from the confined shell.')
  }
  const rootSecret = [...new Set(secrets)].some(secret => !secret.replace(/\/$/, '').includes('/'))
  if (rootSecret) {
    risks.push('Root create is disabled because a hidden secret is at the project root; create files in a writable project folder instead.')
  }
  for (const path of Object.keys(paths)) if (/(?:^|\/)(?:node_modules|target|\.venv|venv)\/$/.test(path)) risks.push(`${path} is writable. Changes are not in git diff${/(?:node_modules|target)\/$/.test(path) ? ' and can run when you build or test' : ''}.`)
  try { if (lstatSync(join(root, '.git')).isDirectory()) risks.push('Git commits are not enabled. Use --git commit only if you accept the Git risks described in docs/git-access.md.') } catch { /* no repository directory */ }
  const expectedOutputs = new Set<string>()
  for (const ecosystem of detectedEcosystems) {
    for (const output of ecosystem.outputs) {
      // Glob outputs are handled above; a missing glob is not a missing folder.
      if (!output.includes('*') && !isOptionalOutput(outputName(output))) expectedOutputs.add(outputName(output))
    }
  }
  for (const name of expectedOutputs) {
    if (dirs.has(name)) continue
    const present = info(name)
    if (present?.isSymbolicLink()) risks.push(`${name}/ was skipped because it is a symbolic link; rules must name a real path.`)
    else if (present !== null) risks.push(`${name} exists but is not a folder, so it has no rule.`)
    else risks.push(`${name}/ does not exist, so it has no rule. Create it, then add write and delete rights in the control page.`)
  }
  const rows = Object.entries(paths).map(([path, rights]) => ({ path, rights: Object.keys(rights).map(k => `${k}: ${rights[k]}`).join(', '), why: reasons.get(path) ?? '' }))
  return {
    // Filtered env is part of every proposal, so `vajra init --yes` and the in-memory balanced preset
    // (the default with no policy file) agree: exported tokens on the host do not reach the confined
    // process unless a project's own file says otherwise.
    policy: { version: 1, default: rootSecret ? {} : { create: true }, env: { mode: 'filtered' }, network, paths },
    ecosystems,
    detectedEcosystems: detectedEcosystems.map(ecosystem => ({
      id: ecosystem.id,
      label: ecosystem.label,
      outputs: [...ecosystem.outputs],
      ...(ecosystem.preset === undefined ? {} : { preset: ecosystem.preset }),
    })),
    rows, risks, created: [],
  }
}

/**
 * Folders that get a rule when they already exist but are neither warned about nor created when missing:
 * dependency folders and framework caches (`node_modules`, `.next`, `.venv`, `vendor`, ...). A project
 * that has never built or installed has none of them, and asking the developer to create an empty one
 * would be noise; the build or install makes it, and the next `vajra init` or the control page names it.
 */
const OPTIONAL_OUTPUTS = new Set(['node_modules', 'out', 'venv', 'vendor'])
export function isOptionalOutput(name: string): boolean {
  return name.startsWith('.') || OPTIONAL_OUTPUTS.has(name)
}
