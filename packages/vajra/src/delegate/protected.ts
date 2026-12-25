import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { activityRoot } from '../activity/log.js'
import { AGENTS, type AgentEnv } from '../guard/agents.js'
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

// `patches` is where helpers' copies and patches are.
export function protectedPlaces(patches: string, env: NodeJS.ProcessEnv = process.env): Protected {
  const activity = activityRoot(env)
  const state = dirname(activity)
  const allowed = standIns({ home: env.HOME ?? homedir(), env }).map(path => basename(path))
  // Not the folder of helpers' copies, when both are kept in one place: a helper works in its own part of it, and `patches` covers the rest.
  const present = existsSync(state) ? readdirSync(state).filter(name => !allowed.includes(name) && !`${patches}/`.startsWith(`${join(state, name)}/`)) : []
  return {
    // The database holds the limits and the count, and a session's control socket can approve anything.
    keepOut: [...new Set([activity, ...['vajra.db', 'control', ...present].map(name => join(state, name)), dirname(userConfigPath(env)), patches])],
    unchanged: PROGRAMS,
  }
}
