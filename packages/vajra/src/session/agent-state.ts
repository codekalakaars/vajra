import { chmodSync, lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { AgentEnv, AgentProfile } from '../guard/agents.js'

/**
 * Make the state directories a directly started agent expects, before the guard builds its view.
 *
 * The policy grants an agent directory only if it already exists, so on a fresh home the agent
 * would start and then fail on its first write with a loader error naming a path it cannot make.
 * A direct run that resolves exactly one agent (`vajra <agent>`, `--agent <name>`, or a command
 * recognised by its basename) can make that agent's own directories here. `--agent all` and the
 * plain `vajra` shell grant what exists for every agent but cannot know which one will start, so
 * they never call this; `--agent none` and an unknown command choose no agent.
 *
 * Only paths below the real HOME are made. Every component that already exists must be a real
 * directory owned by this user: a symbolic link could send the write into another tree, so it is
 * refused instead of followed. All targets are checked before anything is made, so a refusal
 * leaves the home exactly as it was.
 */

export class AgentStateError extends Error {}

/** State directories this call made, each with the agent that named it. */
export interface CreatedAgentState {
  created: { agent: string; path: string }[]
}

interface Planned {
  agent: string
  /** The directory the profile named, which is what the startup line shows. */
  target: string
  /** The missing components from HOME down to the target, in creation order. */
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
    // Read-only config directories the agent makes itself at every start are made empty too; the
    // view keeps them read-only, so this grants nothing beyond what the profile already lists.
    // They are a convenience, not state the agent is refused without: where one cannot be made
    // safely (XDG_CONFIG_HOME outside HOME, a ~/.config that is a link into a dotfiles
    // repository) it is left alone, exactly as before, instead of refusing the whole start.
    const optional = new Set(agent.readDirs?.(profileEnv) ?? [])
    for (const target of [...agent.write(profileEnv), ...optional]) {
      // The profile also lists files it updates in place; only directories are state to make.
      if (files.has(target)) continue
      try {
        if (!isAbsolute(target)) {
          throw new AgentStateError(`refusing to create ${agent.name} state from the relative path ${JSON.stringify(target)}; an override must be absolute`)
        }
        const directory = resolve(target)
        // A target that already exists is granted by the policy as it always has been. Only a
        // missing directory is ours to make, so only then is the path checked and created.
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
      // mkdir is subject to the umask, so set the private mode explicitly for what was just made.
      mkdirSync(path, { mode: 0o700 })
      chmodSync(path, 0o700)
    }
    if (made.has(item.target)) created.push({ agent: item.agent, path: item.target })
  }
  return { created }
}

/** The path below `root`, or null when it is not strictly inside it. */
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
