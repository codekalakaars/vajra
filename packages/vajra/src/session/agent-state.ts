import { chmodSync, lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { AgentEnv, AgentProfile } from '../guard/agents.js'

// Only a direct run resolving exactly one agent may make its state dirs (the policy grants only existing dirs, so a fresh home would fail on first write); --agent all / the plain shell never call this.
// Only below the real HOME, every existing component a real user-owned directory (a link is refused, never followed); all targets are checked before anything is made.

export class AgentStateError extends Error {}

export interface CreatedAgentState {
  created: { agent: string; path: string }[]
}

interface Planned {
  agent: string
  target: string
  missing: string[]
}

export function createAgentState(agents: readonly AgentProfile[], env: NodeJS.ProcessEnv): CreatedAgentState {
  if (agents.length === 0) return { created: [] }
  const rawHome = env.HOME ?? homedir()
  let home: string
  try {
    home = realpathSync(rawHome)
  } catch {
    throw new AgentStateError(`cannot create agent state: HOME ${JSON.stringify(rawHome)} does not exist`)
  }
  if (home === '/') throw new AgentStateError('HOME is the filesystem root; refusing to create agent state')
  const uid = process.getuid?.()
  checkRealDirectory(home, uid, 'HOME')

  const profileEnv: AgentEnv = { home, env }
  const planned: Planned[] = []
  for (const agent of agents) {
    const files = new Set(agent.writeFiles?.(profileEnv) ?? [])
    const optional = new Set(agent.readDirs?.(profileEnv) ?? [])
    for (const target of [...agent.write(profileEnv), ...optional]) {
      if (files.has(target)) continue
      try {
        if (!isAbsolute(target)) {
          throw new AgentStateError(`refusing to create ${agent.name} state from the relative path ${JSON.stringify(target)}; an override must be absolute`)
        }
        const directory = resolve(target)
        if (lstatOrNull(directory) !== null) continue
        const relative = below(home, directory)
        if (relative === null) {
          throw new AgentStateError(`refusing to create ${agent.name} state outside HOME: ${directory}`)
        }

        const missing: string[] = []
        let current = home
        for (const part of relative === '' ? [] : relative.split(sep)) {
          current = join(current, part)
          const info = lstatOrNull(current)
          if (info === null) {
            missing.push(current)
            continue
          }
          checkRealDirectory(current, uid, `${agent.name} state`)
        }
        if (missing.length > 0) planned.push({ agent: agent.name, target: directory, missing })
      } catch (error) {
        if (optional.has(target) && error instanceof AgentStateError) continue
        throw error
      }
    }
  }

  const created: { agent: string; path: string }[] = []
  const made = new Set<string>()
  for (const item of planned) {
    for (const path of item.missing) {
      if (made.has(path)) continue
      made.add(path)
      try {
        mkdirSync(path, { mode: 0o700 })
      } catch (error) {
        // Two first runs on a fresh home race here: the other made it between the plan and this mkdir. That is
        // fine once the directory is checked again, exactly as an existing one is.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        checkRealDirectory(path, uid, item.agent)
      }
      chmodSync(path, 0o700)
    }
    if (made.has(item.target)) created.push({ agent: item.agent, path: item.target })
  }
  return { created }
}

function below(root: string, path: string): string | null {
  return path.startsWith(`${root}${sep}`) ? path.slice(root.length + 1) : null
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/** An existing component must be a directory this user owns, never a link that leaves HOME. */
function checkRealDirectory(path: string, uid: number | undefined, what: string): void {
  const info = lstatOrNull(path)
  if (info === null) return
  if (info.isSymbolicLink()) throw new AgentStateError(`refusing to create ${what} through the symbolic link ${path}`)
  if (!info.isDirectory()) throw new AgentStateError(`refusing to create ${what} through ${path}, which is not a directory`)
  if (uid !== undefined && info.uid !== uid) throw new AgentStateError(`refusing to create ${what} in ${path}, which is not owned by you`)
}
