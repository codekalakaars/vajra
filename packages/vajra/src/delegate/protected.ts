import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { activityRoot } from '../activity/log.js'
import { AGENTS, type AgentEnv } from '../guard/agents.js'
import { realPathAnywhere } from '../session/opencode-state.js'
import { userConfigPath } from '../guard/user-config.js'

// What a session with helpers, and every helper, must not reach. Checked against the mounts about to be made (refuseReach), so it holds for every way a folder can get in.
export interface Protected {
  // Never part of a folder the session gets, and never writable.
  keepOut: string[]
  // May be read, never changed: these run outside the sandbox.
  unchanged: string[]
}

// Folders of Vajra's own state that stand in for one of an agent's, and are meant to be writable.
export function standIns(places: AgentEnv): string[] {
  return AGENTS.flatMap(agent => agent.concealed?.(places) ?? []).flatMap(folder => (folder.redirectSource === undefined ? [] : [folder.redirectSource(places)]))
}

export const PROGRAMS = [fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, ''), process.execPath]

// Vajra's records and control sockets: the state folder, but for what stands in for an agent's own folder there, and for helpers' copies, which are beside them when XDG_DATA_HOME is the same folder. A helper works in its own copy; `patches` below keeps it out of the others.
export function ownRecords(env: NodeJS.ProcessEnv = process.env): string[] {
  const activity = activityRoot(env)
  const state = dirname(activity)
  const allowed = [...standIns({ home: env.HOME ?? homedir(), env }).map(path => basename(path)), 'delegations']
  // Beside them when XDG_STATE_HOME is ~/.cache; every session gets its own project's.
  const caches = realPathAnywhere(join(env.HOME ?? homedir(), '.cache', 'vajra', 'projects'))
  const present = existsSync(state) ? readdirSync(state).filter(name => !allowed.includes(name) && realPathAnywhere(join(state, name)) !== caches) : []
  return [...new Set([activity, ...['vajra.db', 'control', ...present].map(name => join(state, name))])]
}

// `patches` is where helpers' copies and patches are.
export function protectedPlaces(patches: string, env: NodeJS.ProcessEnv = process.env): Protected {
  return {
    // The database holds the limits and the count, and a session's control socket can approve anything.
    keepOut: [...ownRecords(env), userConfigPath(env), patches],
    unchanged: PROGRAMS,
  }
}
