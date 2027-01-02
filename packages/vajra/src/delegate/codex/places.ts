import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { activityRoot } from '../../activity/log.js'

// Every Codex helper is one thread of a single `codex app-server`, the brain, which alone holds a sign-in kept for helpers. What a thread runs goes to a `codex exec-server`, the hands, in that helper's own Vajra session, which holds no login. So one process uses one login file, as OpenAI asks, and each helper keeps its own sandbox.

export const HANDS_COMMAND = ['codex', 'exec-server', '--listen', 'stdio'] as const

// Socket, lock and notes of the service, in the state folder no session can reach.
export function serviceFolder(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(activityRoot(env)), 'codex-helpers')
}

// The Codex home of the brain, with the sign-in for helpers. The brain's own session is the only one that gets it (refuseOwnPlaces).
export const helperCodexHome = (env?: NodeJS.ProcessEnv): string => join(serviceFolder(env), 'home')

export const socketOf = (env?: NodeJS.ProcessEnv): string => join(serviceFolder(env), 'ask.sock')

export function privateFolder(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const info = lstatSync(path)
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error(`${path} is not a folder of yours; move it away`)
  chmodSync(path, 0o700)
  return path
}

// Codex takes a key or another setting from these, and neither the shared one nor a helper of it is to have the user's.
export const withoutKeys = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => !/^(OPENAI|CODEX)_/.test(name)))

export function signedIn(home: string): boolean {
  try { return lstatSync(join(home, 'auth.json')).isFile() } catch { return false }
}

// One place for one helper, used once. Codex starts a connection only when a thread first needs it.
export const SLOTS = 400
export const slotName = (index: number): string => `helper-${index}`

const relay = fileURLToPath(new URL('./relay.js', import.meta.url))

// Off, because each of these acts in the brain itself, past the helper's sandbox and its limits, or uses the account for something else.
const OFF = ['apps', 'plugins', 'remote_plugin', 'plugin_sharing', 'hooks', 'multi_agent', 'multi_agent_v2', 'image_generation', 'browser_use', 'browser_use_external', 'computer_use', 'memories', 'goals', 'tool_suggest', 'skill_mcp_dependency_install', 'statsig_gates', 'daemon_auto_start', 'daemon_updates', 'in_app_browser', 'realtime_conversation']

// Written anew at every start, with everything but the sign-in taken away first: nothing an earlier run left decides about the next.
export function writeHome(home: string, handsSocket: string): void {
  privateFolder(home)
  for (const name of readdirSync(home)) if (name !== 'auth.json') rmSync(join(home, name), { recursive: true, force: true })
  const text = (value: string): string => JSON.stringify(value)
  writeFileSync(join(home, 'config.toml'), [
    'cli_auth_credentials_store = "file"', 'check_for_update_on_startup = false', 'web_search = "disabled"',
    '[analytics]', 'enabled = false', '[history]', 'persistence = "none"', '[agents]', 'enabled = false',
    '[features]', ...OFF.map(name => `${name} = false`), '',
  ].join('\n'), { mode: 0o600 })
  // Without the local one there is nowhere to run a command but a helper's session.
  writeFileSync(join(home, 'environments.toml'), [
    'include_local = false',
    ...Array.from({ length: SLOTS }, (_, index) => `[[environments]]\nid = ${text(slotName(index))}\nprogram = ${text(process.execPath)}\nargs = [${[relay, handsSocket, slotName(index)].map(text).join(', ')}]\ninitialize_timeout_sec = 60`), '',
  ].join('\n'), { mode: 0o600 })
}

export function forgetSignIn(home: string): boolean {
  if (!existsSync(home)) return false
  const had = signedIn(home)
  rmSync(home, { recursive: true, force: true })
  return had
}
