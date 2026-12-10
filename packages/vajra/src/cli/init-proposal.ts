import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export interface InitProposal {
  policy: { version: 1; default: { create?: true }; env: { mode: 'filtered' }; paths: Record<string, Record<string, boolean>>; git?: 'commit' }
  ecosystems: string[]
  rows: { path: string; rights: string; why: string }[]
  risks: string[]
  created: string[]
  wouldCreate?: string[]
}

const sourceDirs = ['src', 'lib', 'app', 'apps', 'packages', 'crates', 'cmd', 'internal', 'pkg', 'tests', 'test', 'spec', 'e2e', 'docs', 'scripts']
const outputDirs = ['dist', 'build', 'out', '.next', '.nuxt', '.turbo', '.cache', 'coverage', 'target', 'node_modules', '__pycache__', '.venv', 'venv']
const manifests = /^(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|requirements.*\.txt|setup\.py|tsconfig.*\.json|README\.md)$/

export function detectProject(root: string): InitProposal {
  const info = (path: string) => {
    try { return lstatSync(join(root, path)) } catch { return null }
  }
  const hasFile = (name: string) => info(name)?.isFile() ?? false
  const ecosystems: string[] = []
  if (hasFile('package.json')) ecosystems.push('Node.js')
  if (hasFile('Cargo.toml')) ecosystems.push('Rust')
  if (hasFile('go.mod')) ecosystems.push('Go')
  if (['pyproject.toml', 'requirements.txt', 'setup.py'].some(hasFile)) ecosystems.push('Python')
  if (hasFile('Makefile')) ecosystems.push('Makefile (informational)')

  const paths: Record<string, Record<string, boolean>> = {}
  const reasons = new Map<string, string>()
  const risks: string[] = ['The project root can create new names; existing root files remain read-only unless listed.', 'The environment is filtered (env.mode "filtered"): secret-looking host variables do not reach the confined shell, while the chosen agent keeps its own variables.']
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
  for (const name of outputDirs) if (dirs.has(name)) add(name, true, ['node_modules', 'target'].includes(name) ? 'Build or dependency output; this folder is not shown in git diff.' : 'Existing generated output can be replaced by builds.')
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
  if (ecosystems.includes('Node.js')) for (const name of ['dist', 'build', 'coverage']) expectedOutputs.add(name)
  if (ecosystems.includes('Rust')) expectedOutputs.add('target')
  if (ecosystems.includes('Python')) for (const name of ['build', '__pycache__']) expectedOutputs.add(name)
  if (ecosystems.includes('Go')) expectedOutputs.add('build')
  for (const name of expectedOutputs) if (!dirs.has(name)) risks.push(`${name}/ does not exist, so it has no rule. Create it, then add write and delete rights in the control page.`)
  const rows = Object.entries(paths).map(([path, rights]) => ({ path, rights: Object.keys(rights).map(k => `${k}: ${rights[k]}`).join(', '), why: reasons.get(path) ?? '' }))
  // Filtered env is part of every proposal, so `vajra init --yes` and the in-memory balanced
  // preset (the default with no policy file) agree: exported tokens on the host do not reach
  // the confined process unless a project's own file says otherwise.
  return { policy: { version: 1, default: rootSecret ? {} : { create: true }, env: { mode: 'filtered' }, paths }, ecosystems, rows, risks, created: [] }
}
