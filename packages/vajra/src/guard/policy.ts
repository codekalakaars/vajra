import { basename, delimiter, dirname, isAbsolute, resolve } from 'node:path'
import { TOOLCHAIN_HOME_NAMES } from '../ecosystems/index.js'
import { POLICY_FILE } from './project-policy.js'

export interface PathProbe {
  real: string
  isDir: boolean
}

export interface AgentGrant {
  name: string
  read: readonly string[]
  write: readonly string[]
  note?: string
}

export interface PolicyInput {
  projectDir: string
  home: string | null
  path: string
  tmpDir: string
  commandDir?: string | null
  agentCommandDirs?: readonly string[]
  agents: readonly AgentGrant[]
  allowRead: readonly string[]
  allowWrite: readonly string[]
  probe: (path: string) => PathProbe | null
}

export interface GuardPolicy {
  readExecute: string[]
  readWrite: string[]
  summary: string[]
}

const DEVICES = ['/dev/tty', '/dev/zero', '/dev/full', '/dev/ptmx', '/dev/pts']

const SYSTEM_READ = ['/opt']

// Grant the DNS configuration files, never their directory: /run/systemd/resolve also holds systemd-resolved's world-readable varlink sockets, which are not DNS and must not appear in the shell.
function dnsReadPaths(probe: PolicyInput['probe']): string[] {
  const paths = new Set<string>()
  const resolv = probe('/etc/resolv.conf')
  if (resolv && !resolv.real.startsWith('/etc/')) paths.add(resolv.real)
  for (const name of ['resolv.conf', 'stub-resolv.conf']) {
    const found = probe(`/run/systemd/resolve/${name}`)
    if (found && !found.isDir) paths.add(found.real)
  }
  return [...paths]
}

const TOOLCHAIN_HOMES = new Set(TOOLCHAIN_HOME_NAMES)

const LAUNCHER_DIRS = new Set(['bin', 'shims'])

export class GuardPolicyError extends Error {}

function requireExisting(flag: string, raw: string, probe: PolicyInput['probe']): PathProbe {
  const found = probe(isAbsolute(raw) ? raw : resolve(raw))
  if (!found) throw new GuardPolicyError(`${flag} ${raw}: no such file or directory`)
  if (found.real === '/') throw new GuardPolicyError(`${flag} /: that would grant the whole machine`)
  return found
}

// Directly under home, a bin parent is granted only for the named tool managers: ~/.local/bin must not open ~/.local/share.
function pathGrants(input: PolicyInput): string[] {
  const grants: string[] = []
  const home = input.home
  for (const entry of input.path.split(delimiter)) {
    if (!entry || !isAbsolute(entry)) continue
    const found = input.probe(entry)
    if (!found || !found.isDir || found.real === '/' || found.real === home) continue
    grants.push(found.real)
    if (!LAUNCHER_DIRS.has(basename(found.real))) continue
    const parent = dirname(found.real)
    const underHome = home !== null && dirname(parent) === home
    const tooBroad = parent === '/' || parent === home || (underHome && !TOOLCHAIN_HOMES.has(basename(parent)))
    if (!tooBroad) grants.push(parent)
  }
  return grants
}

export function buildGuardPolicy(input: PolicyInput): GuardPolicy {
  const readExecute = new Set<string>()
  const readWrite = new Set<string>([input.tmpDir])
  const summary: string[] = [`project   ${input.projectDir}  (rights from ${POLICY_FILE}, see below)`, `temp      ${input.tmpDir}  (private to this run, removed at exit)`]

  const runDirs = [input.commandDir, ...(input.agentCommandDirs ?? [])].filter((dir): dir is string => !!dir && dir !== '/' && dir !== input.home)
  for (const path of [...pathGrants(input), ...runDirs, ...SYSTEM_READ, ...dnsReadPaths(input.probe)]) {
    const found = input.probe(path)
    if (found) readExecute.add(found.real)
  }
  // Rustup proxies live in ~/.cargo/bin, whose parent must stay closed because it can hold credentials.
  if (input.home) {
    const rustupHome = input.probe(`${input.home}/.rustup`)
    if (rustupHome?.isDir && basename(rustupHome.real) === '.rustup' && rustupHome.real !== '/') {
      readExecute.add(rustupHome.real)
      summary.push(`read+run  ${rustupHome.real} (rustup settings and toolchains; read-only)`)
    }
  }
  if (input.home) {
    for (const path of [`${input.home}/.gitconfig`, `${input.home}/.config/git`]) {
      const found = input.probe(path)
      if (found) readExecute.add(found.real)
    }
  }
  for (const path of DEVICES) {
    const found = input.probe(path)
    if (found) readWrite.add(found.real)
  }

  const agentPaths = new Set<string>()
  const agentLines: string[] = []
  for (const agent of input.agents) {
    const granted: string[] = []
    for (const path of agent.read) {
      const found = input.probe(path)
      if (found && found.real !== '/') {
        readExecute.add(found.real)
        agentPaths.add(found.real)
        granted.push(`${found.real} (read)`)
      }
    }
    for (const path of agent.write) {
      const found = input.probe(path)
      if (found && found.real !== '/') {
        readWrite.add(found.real)
        agentPaths.add(found.real)
        granted.push(`${found.real} (write)`)
      }
    }
    agentLines.push(`agent     ${agent.name}: ${granted.join(', ') || 'none of its directories exist yet'}`)
    if (agent.note) agentLines.push(`          ${agent.note}`)
  }

  for (const raw of input.allowRead) readExecute.add(requireExisting('--allow-read', raw, input.probe).real)
  for (const raw of input.allowWrite) readWrite.add(requireExisting('--allow-write', raw, input.probe).real)

  summary.push(`read+run  ${readExecute.size} paths from PATH and the system${input.allowRead.length ? `, plus ${input.allowRead.length} you allowed` : ''}`)
  if (input.agents.length > 1) {
    summary.push(`agents    every known agent's own directories: one agent can read another's login. Start a shell with --agent <name> to give only one`)
  }
  summary.push(...agentLines)
  summary.push(`writable  ${[...readWrite].filter(p => p !== input.tmpDir && !DEVICES.includes(p) && !agentPaths.has(p)).join(', ') || 'nothing else beyond the project and the temp directory'}`)
  summary.push('denied    everything else, including the home directory and /tmp')

  // A grant inside the project would override the policy file, since the kernel adds rights up.
  const inside = (path: string): boolean => path === input.projectDir || path.startsWith(`${input.projectDir}/`)
  const dropped = [...readExecute, ...readWrite].filter(inside)
  for (const path of dropped) {
    readExecute.delete(path)
    readWrite.delete(path)
  }
  if (dropped.length > 0) summary.push(`ignored   ${dropped.join(', ')}: inside the project, so ${POLICY_FILE} decides`)

  return { readExecute: [...readExecute], readWrite: [...readWrite], summary }
}
