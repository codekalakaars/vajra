import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { AGENTS } from './agents.js'
import { TOOLCHAIN_HOME_NAMES } from '../ecosystems/index.js'

// Finds the programs Vajra itself starts on the host by name, outside every sandbox: git, du, the clipboard tools, xdg-open.
// The developer's PATH may name folders an agent can write, such as node_modules/.bin of a project. A program put there by one session would then run without a sandbox when Vajra looks it up, so those folders do not count here.

export const SYSTEM_DIRS = ['/usr/local/bin', '/usr/bin', '/bin', '/run/current-system/sw/bin']

function real(path: string): string {
  try { return realpathSync(path) } catch { return path }
}

export function insideAny(path: string, folders: readonly string[]): boolean {
  return folders.some(folder => path === folder || path.startsWith(`${folder}/`))
}

// Folders of this session beside the ones every session has: the project, and what the developer granted. One session a process, known before the first program is looked for.
let session: readonly string[] = []
export function keepProgramsOutOf(folders: readonly string[]): void {
  session = folders
}

function writableByAgents(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME ?? homedir()
  return [...session, ...AGENTS.flatMap(agent => agent.write({ home, env })), join(home, '.cache', 'vajra')].map(real)
}

// An agent works in checkouts, so a folder in any of them may hold what an earlier session made. The home folder itself may be kept in Git, and everything the developer installed is below it, so looking upwards ends before it. Tool managers such as nvm and pyenv are installed as checkouts in it, and are not projects.
function inCheckout(folder: string, home: string): boolean {
  for (let at = folder; at !== home && dirname(at) !== at; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return !(dirname(at) === home && TOOLCHAIN_HOME_NAMES.includes(basename(at)))
  }
  return false
}

function trusted(folder: string, suspect: readonly string[], home: string): boolean {
  return isAbsolute(folder) && !insideAny(real(folder), suspect) && !inCheckout(real(folder), home)
}

function trustedFolders(env: NodeJS.ProcessEnv): { folders: string[]; suspect: string[]; home: string } {
  const suspect = writableByAgents(env)
  const home = real(env.HOME ?? homedir())
  // In the developer's own order: the git they use is the one whose settings matter.
  const listed = (env.PATH ?? '').split(delimiter).filter(folder => isAbsolute(folder) && existsSync(folder))
  const kept = listed.filter(folder => trusted(folder, suspect, home))
  // The system's folders stand in for one left out. A PATH that never had a program still does not have it.
  return { folders: [...new Set([...kept, ...(kept.length < listed.length ? SYSTEM_DIRS : [])])], suspect, home }
}

// The full path of a program, or null when there is none outside the folders an agent can write. A link into such a folder is no better than the folder.
export function hostProgram(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const { folders, suspect, home } = trustedFolders(env)
  for (const folder of folders) {
    const path = join(folder, name)
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile() && trusted(dirname(real(path)), suspect, home)) return path
    } catch { /* not in this one */ }
  }
  return null
}

// The copy the developer's own shell would start, when it is another one than Vajra uses.
export function passedOver(name: string, env: NodeJS.ProcessEnv = process.env): { first: string; used: string | null } | null {
  const first = (env.PATH ?? '').split(delimiter).filter(isAbsolute).map(folder => join(folder, name)).find(path => {
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch {
      return false
    }
  })
  const used = hostProgram(name, env)
  return first === undefined || (used !== null && real(first) === real(used)) ? null : { first, used }
}

// What is passed to spawn: a name with no such program stays a failure to find it, and is never looked up again by the system. Nobody can make that folder, and an error message with it says what is wrong.
export function hostCommand(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return hostProgram(name, env) ?? `/proc/none-outside-folders-an-agent-can-write/${name}`
}

// For a program that starts others by name in its turn.
export function hostEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, PATH: trustedFolders(env).folders.join(delimiter) }
}
