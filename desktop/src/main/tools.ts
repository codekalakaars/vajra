// Vajra and the agents as programs on this machine: where they are, which version, and the one command
// that installs, updates or signs in to each. These commands run outside the sandbox, because they
// change the programs themselves, so they are fixed here and shown to the person before they start.

import { execFile } from 'node:child_process'
import { accessSync, constants, realpathSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { findExecutable } from './vajra.js'

export const TOOLS = ['vajra', 'claude', 'codex', 'opencode'] as const
export type ToolId = (typeof TOOLS)[number]
export const ACTIONS = ['install', 'update', 'login'] as const
export type ToolAction = (typeof ACTIONS)[number]

interface Tool {
  name: string
  npm: string
  /** Its own updater, for a copy npm did not install. */
  update: readonly string[] | null
  login: readonly string[] | null
  status: { args: readonly string[]; read(code: number, output: string): boolean | null } | null
}

const DETAILS: Record<ToolId, Tool> = {
  vajra: { name: 'Vajra', npm: '@codekalakaars/vajra', update: null, login: null, status: null },
  claude: {
    name: 'Claude Code',
    npm: '@anthropic-ai/claude-code',
    update: ['update'],
    login: ['auth', 'login'],
    status: { args: ['auth', 'status'], read: (_code, output) => /"loggedIn":\s*true/.test(output) ? true : /"loggedIn":\s*false/.test(output) ? false : null },
  },
  codex: {
    name: 'Codex',
    npm: '@openai/codex',
    update: ['update'],
    login: ['login'],
    status: { args: ['login', 'status'], read: (code, output) => /not logged in/i.test(output) ? false : code === 0 && /logged in/i.test(output) ? true : null },
  },
  // It signs in to many providers, so there is no single yes or no.
  opencode: { name: 'OpenCode', npm: 'opencode-ai', update: ['upgrade'], login: ['auth', 'login'], status: null },
}

export function isTool(value: unknown): value is ToolId {
  return typeof value === 'string' && (TOOLS as readonly string[]).includes(value)
}

export function isAction(value: unknown): value is ToolAction {
  return typeof value === 'string' && (ACTIONS as readonly string[]).includes(value)
}

export function toolName(id: ToolId): string {
  return DETAILS[id].name
}

export interface ToolState {
  id: ToolId
  name: string
  /** Null when it is not installed. */
  path: string | null
  version: string | null
  latest: string | null
  /** Null when nobody can tell. */
  outdated: boolean | null
  signedIn: boolean | null
  canLogin: boolean
}

/** Only the number: the rest of what a program prints is not shown. */
export function readVersion(output: string): string | null {
  return /(?:^|[\sv])(\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,40})?)(?![\w.])/.exec(output)?.[1] ?? null
}

/** Whether `version` is older than `latest`; null when the two cannot be ranked. */
export function isOlder(version: string, latest: string): boolean | null {
  const parts = (text: string): number[] => text.split('-')[0]!.split('.').map(Number)
  const [have, want] = [parts(version), parts(latest)]
  for (let at = 0; at < 3; at++) {
    if (have[at]! < want[at]!) return true
    // Newer than the registry: it comes from somewhere else, so the registry says nothing about it.
    if (have[at]! > want[at]!) return null
  }
  // The same numbers: a preview comes before its release, and two previews are not ranked.
  if (version === latest) return false
  return version.includes('-') && !latest.includes('-') ? true : null
}

/** The npm prefix that holds this copy, or null when npm did not install it. */
export function npmPrefix(id: ToolId, path: string): string | null {
  let real: string
  try { real = realpathSync(path) } catch { return null }
  const at = real.indexOf(`/lib/node_modules/${DETAILS[id].npm}/`)
  return at <= 0 ? null : real.slice(0, at)
}

export type Command = { file: string; args: string[]; text: string } | { manual: string }

function writable(folder: string): boolean {
  try { accessSync(folder, constants.W_OK); return true } catch { return false }
}

function npmCommand(id: ToolId, prefix: string, npm: string | null): Command {
  const text = `npm install -g ${DETAILS[id].npm}@latest`
  if (npm === null) return { manual: `npm was not found on this machine. Install Node.js with npm, then run: ${text}` }
  if (!writable(join(prefix, 'lib', 'node_modules'))) return { manual: `npm installs programs in ${prefix}, which only an administrator can change. In a terminal, run: sudo ${text}` }
  return { file: npm, args: ['install', '-g', '--prefix', prefix, `${DETAILS[id].npm}@latest`], text }
}

/** What `action` runs, or what to tell the person when the app cannot run it. */
export async function commandFor(id: ToolId, action: ToolAction, env: Record<string, string>): Promise<Command> {
  const { name, update, login } = DETAILS[id]
  const search = env.PATH ?? ''
  const path = findExecutable(id, search)
  if (action === 'install') {
    if (path !== null) return { manual: `${name} is already installed.` }
    const npm = findExecutable('npm', search)
    const prefix = npm === null ? '' : (await run(npm, ['prefix', '-g'], env)).output.trim()
    return npmCommand(id, prefix, npm)
  }
  if (path === null) return { manual: `${name} is not installed.` }
  if (action === 'login') {
    if (login === null) return { manual: `${name} has no sign-in.` }
    return { file: path, args: [...login], text: [id, ...login].join(' ') }
  }
  const prefix = npmPrefix(id, path)
  if (prefix !== null) {
    // The npm of the same Node, so the copy that is updated is the one in use.
    const beside = findExecutable('npm', join(prefix, 'bin'))
    return npmCommand(id, prefix, beside ?? findExecutable('npm', search))
  }
  if (update === null) return { manual: `This copy of ${name} (${path}) was not installed with npm. Update it the way it was installed.` }
  return { file: path, args: [...update], text: [id, ...update].join(' ') }
}

function run(file: string, args: readonly string[], env: Record<string, string>, cwd?: string): Promise<{ code: number; output: string }> {
  return new Promise(done => {
    const child = execFile(file, [...args], { env, timeout: 15_000, maxBuffer: 1024 * 1024, ...(cwd === undefined ? {} : { cwd }) }, (error, stdout, stderr) => {
      done({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, output: `${stdout}\n${stderr}` })
    })
    child.stdin?.end()
  })
}

export async function installed(id: ToolId, env: Record<string, string>, home: string): Promise<ToolState> {
  const { name, login, status } = DETAILS[id]
  const path = findExecutable(id, env.PATH ?? '')
  const state: ToolState = { id, name, path, version: null, latest: null, outdated: null, signedIn: null, canLogin: login !== null }
  if (path === null) return state
  const [version, signed] = await Promise.all([
    run(path, ['--version'], env, home),
    status === null ? null : run(path, status.args, env, home),
  ])
  state.version = readVersion(version.output)
  if (status !== null && signed !== null) state.signedIn = status.read(signed.code, signed.output)
  return state
}

/** The newest release npm lists. It is asked for by package name and told nothing else. */
export async function latestVersion(id: ToolId, get: typeof fetch = fetch): Promise<string | null> {
  try {
    const answer = await get(`https://registry.npmjs.org/-/package/${DETAILS[id].npm}/dist-tags`, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
    if (!answer.ok) return null
    const { latest } = await answer.json() as { latest?: unknown }
    return typeof latest === 'string' ? readVersion(latest) : null
  } catch {
    return null
  }
}

export function withLatest(state: ToolState, latest: string | null): ToolState {
  return { ...state, latest, outdated: state.version === null || latest === null ? null : isOlder(state.version, latest) }
}

/** The person's defaults for every new session, as `vajra settings` keeps them. */
export const DEFAULTS = {
  network: { label: 'Network', about: 'Restricted reaches only the agent’s own service, package registries and hosts you allow.', values: ['restricted', 'open'], risky: { open: 'New sessions will share this machine’s whole network, with no restriction.' } },
  env: { label: 'Environment', about: 'Filtered hides variables that look like secrets.', values: ['filtered', 'passthrough'], risky: { passthrough: 'Agents in new sessions will see every variable you exported, secrets included.' } },
  clipboardImages: { label: 'Clipboard images', about: 'Lets an agent read an image you copy.', values: ['off', 'on'], risky: { on: 'Agents in new sessions can read any image you copy, even while you are away from the keyboard.' } },
  overloadGuard: { label: 'Overload protection', about: 'Warns when the machine is overloaded, and stops what causes it if it lasts.', values: ['on', 'off'], risky: { off: 'A runaway process in a new session will not be stopped before it slows down the machine.' } },
  tracing: { label: 'Recording', about: 'Exec records commands. Full adds file changes and denied attempts. Reads adds file reads.', values: ['off', 'exec', 'full', 'reads'], risky: {} },
} as const satisfies Record<string, { label: string; about: string; values: readonly string[]; risky: Readonly<Record<string, string>> }>
export type DefaultName = keyof typeof DEFAULTS

export interface DefaultRow { name: DefaultName; label: string; about: string; values: readonly string[]; value: string }

export function isDefault(name: unknown, value: unknown): name is DefaultName {
  return typeof name === 'string' && Object.hasOwn(DEFAULTS, name) && (DEFAULTS[name as DefaultName].values as readonly unknown[]).includes(value)
}

export function riskOf(name: DefaultName, value: string): string | null {
  const risky: Readonly<Record<string, string>> = DEFAULTS[name].risky
  return Object.hasOwn(risky, value) ? risky[value]! : null
}

export function readDefaults(output: string): DefaultRow[] | null {
  let list: unknown
  try { list = (JSON.parse(output) as { settings?: unknown }).settings } catch { return null }
  if (!Array.isArray(list)) return null
  return (Object.keys(DEFAULTS) as DefaultName[]).flatMap(name => {
    const layers = (list.find(row => row?.name === name) as { layers?: Record<string, unknown> } | undefined)?.layers
    const raw = layers?.global ?? layers?.builtIn
    const value = raw === true ? 'on' : raw === false ? 'off' : raw
    if (!isDefault(name, value)) return []
    const { label, about, values } = DEFAULTS[name]
    return [{ name, label, about, values, value: value as string }]
  })
}

/** `empty` is a folder with nothing in it: `vajra settings` always speaks for some project. Null when this vajra has no such list. */
export async function defaults(vajra: string, env: Record<string, string>, empty: string): Promise<DefaultRow[] | null> {
  return new Promise(done => {
    execFile(vajra, ['settings', 'list', '--json'], { env, cwd: empty, timeout: 15_000 }, (error, stdout) => done(error === null ? readDefaults(String(stdout)) : null))
  })
}

export async function setDefault(vajra: string, env: Record<string, string>, empty: string, name: DefaultName, value: string): Promise<boolean> {
  return (await run(vajra, ['settings', 'set', name, value, '--global'], env, empty)).code === 0
}

/** PATH as the login shell has it, after the app's own: a program started from a menu lacks what `.bashrc` adds. */
export function joinPaths(...paths: string[]): string {
  return [...new Set(paths.flatMap(path => path.split(delimiter)).filter(entry => entry.startsWith('/')))].join(delimiter)
}
