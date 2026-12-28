// Vajra and the agents as programs on this machine: where they are, which version, and the one command
// that installs, updates or signs in to each. These commands run outside the sandbox, because they
// change the programs themselves, so they are fixed here and shown to the person before they start.

import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, realpathSync } from 'node:fs'
import { basename, delimiter, dirname, join } from 'node:path'
import { cleanOutput, failureReason } from './updates.js'
import { findExecutable } from './vajra.js'

export const TOOLS = ['vajra', 'claude', 'codex', 'opencode'] as const
export type ToolId = (typeof TOOLS)[number]
export const ACTIONS = ['install', 'update', 'login', 'helper-login'] as const
export type ToolAction = (typeof ACTIONS)[number]

export type UpdateState =
  | { status: 'idle' }
  | { status: 'queued' }
  | { status: 'running'; line: string | null }
  | { status: 'succeeded'; from: string | null; to: string | null; output: string }
  | { status: 'unchanged'; message: string; output: string }
  | { status: 'failed'; reason: string; output: string }

interface Tool {
  name: string
  npm: string
  /** The package older OpenCode releases came in. */
  legacyNpm?: string
  /** Its own updater, for a copy npm did not install. */
  update: readonly string[] | null
  login: readonly string[] | null
  status: { args: readonly string[]; read(code: number, output: string): boolean | null } | null
  /** For a tool that signs in to many services: lists them. */
  providers?: { args: readonly string[]; read(output: string): Provider[] | null }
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
  // It signs in to many providers, so one that is connected is signed in. None is no answer: its free
  // models need no sign-in. --standalone leaves no OpenCode server running behind the question. 2.x and later are @opencode/cli.
  opencode: { name: 'OpenCode', npm: '@opencode/cli', legacyNpm: 'opencode-ai', update: ['upgrade'], login: ['auth', 'login'], status: null, providers: { args: ['auth', 'list', '--format', 'json', '--standalone'], read: readProviders } },
}

export interface Provider { name: string; how: string | null }

const HOW: Readonly<Record<string, string>> = { key: 'API key', api: 'API key', oauth: 'account', env: 'environment variable' }

/** The providers OpenCode has a connection for. Only the name and the kind of sign-in are kept, never an account or a key. */
export function readProviders(output: string): Provider[] | null {
  let list: unknown
  try { list = JSON.parse(output) } catch { return null }
  if (!Array.isArray(list)) return null
  return list.slice(0, 200).flatMap(one => {
    const connection = Array.isArray(one?.connections) ? one.connections[0] : undefined
    if (connection === undefined || typeof one.name !== 'string') return []
    const kind = [connection?.method, connection?.type].find(word => typeof word === 'string' && Object.hasOwn(HOW, word)) as string | undefined
    const name = cleanOutput(one.name).replace(/\s+/g, ' ').trim().slice(0, 60)
    return name === '' ? [] : [{ name, how: kind === undefined ? null : HOW[kind]! }]
  })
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
  /** The services it is signed in to, for a tool that has many. */
  providers: Provider[] | null
  canLogin: boolean
  /** For Codex: whether its helpers have the sign-in of their own that Vajra keeps for them. Null when this vajra has no such thing. */
  helperSignIn: boolean | null
  update: UpdateState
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

function pathOf(path: string): string {
  try { return realpathSync(path) } catch { return path }
}

function hasPackage(path: string, pkg: string): boolean {
  const marker = `/node_modules/${pkg}/`
  return path.includes(marker) || pathOf(path).includes(marker)
}

function packagesOf(id: ToolId): string[] {
  const { npm, legacyNpm } = DETAILS[id]
  return legacyNpm === undefined ? [npm] : [npm, legacyNpm]
}

/** OpenCode 2.x and later come from @opencode/cli; 1.x came from opencode-ai. */
function openCodePackage(installed?: { version?: string | null; path?: string | null } | null, hint?: string): string {
  const { npm, legacyNpm } = DETAILS.opencode
  if (installed == null) return npm
  if (installed.path == null && installed.version == null) return npm
  const major = /^(\d+)/.exec(installed.version ?? '')?.[1]
  if (major !== undefined && Number(major) >= 2) return npm
  if (installed.path != null && hasPackage(installed.path, npm)) return npm
  if (hint !== undefined && hasPackage(hint, npm)) return npm
  return legacyNpm ?? npm
}

function npmPackage(id: ToolId, installed?: { version?: string | null; path?: string | null } | null): string {
  return id === 'opencode' ? openCodePackage(installed) : DETAILS[id].npm
}

/** The npm prefix that holds this copy, or null when npm did not install it. */
export function npmPrefix(id: ToolId, path: string): string | null {
  let real: string
  try { real = realpathSync(path) } catch { return null }
  for (const pkg of packagesOf(id)) {
    const at = real.indexOf(`/lib/node_modules/${pkg}/`)
    if (at > 0) return real.slice(0, at)
  }
  return null
}

export type Command = { file: string; args: string[]; text: string; lock: string } | { manual: string }

function writable(folder: string): boolean {
  try { accessSync(folder, constants.W_OK); return true } catch { return false }
}

/** The program a command starts, as the person is shown it before saying yes. */
export function shownProgram(file: string): string {
  const real = pathOf(file)
  return real === file ? file : `${file}, which is ${real}`
}

function executable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true } catch { return false }
}

function adminOnly(text: string, place: string): Command {
  return { manual: `${text} changes files in ${place}, which only an administrator can change. In a terminal, run it as an administrator: ${text}` }
}

function missingManager(manager: string, text: string): Command {
  return { manual: `${manager} was not found on this machine. In a terminal, run: ${text}` }
}

function npmCommand(id: ToolId, prefix: string, npm: string | null, pkg: string): Command {
  const text = `npm install -g ${pkg}@latest`
  if (npm === null) return { manual: `npm was not found on this machine. Install Node.js with npm, then run: ${text}` }
  if (!writable(join(prefix, 'lib', 'node_modules'))) return { manual: `npm installs programs in ${prefix}, which only an administrator can change. In a terminal, run: sudo ${text}` }
  return { file: npm, args: ['install', '-g', '--prefix', prefix, `${pkg}@latest`], text: `npm install -g --prefix ${prefix} ${pkg}@latest`, lock: 'npm' }
}

function packagePlace(real: string): string {
  const at = real.indexOf('/node_modules/')
  return at > 0 ? join(real.slice(0, at), 'node_modules') : dirname(real)
}

function isPnpmPath(path: string): boolean {
  const normalized = path.toLowerCase()
  return normalized.includes('/.local/share/pnpm/') || normalized.includes('/library/pnpm/') || normalized.includes('/local/share/pnpm/') || normalized.includes('/appdata/local/pnpm/') || normalized.includes('/pnpm/global/')
}

function isBunPath(path: string, real: string): boolean {
  const all = `${path}\n${real}`
  return /\/\.bun\/bin\/[^/]+$/.test(path) || /\/\.bun\/(?:bin|install)\//.test(all)
}

function isYarnPath(path: string, real: string): boolean {
  const all = `${path}\n${real}`.toLowerCase()
  return /\/yarn\/(?:data\/)?global\/node_modules\//.test(all)
}

function voltaHome(path: string, id: ToolId): string | null {
  const home = dirname(dirname(path))
  for (const pkg of packagesOf(id)) {
    if (existsSync(join(home, 'tools', 'image', 'packages', ...pkg.split('/')))) return home
  }
  return null
}

function isMisePath(path: string, env: Record<string, string>): boolean {
  const normalized = path.replaceAll('\\', '/')
  if (normalized.includes('/mise/installs/')) return !normalized.includes('/mise/installs/node/')
  if (normalized.includes('/mise/shims/') || normalized.includes('/mise/command-wrappers/')) return true
  for (const [name, suffix] of [['MISE_DATA_DIR', 'installs'], ['MISE_SYSTEM_DATA_DIR', 'installs'], ['MISE_DATA_DIR', 'shims'], ['MISE_SYSTEM_DATA_DIR', 'shims']] as const) {
    const root = env[name]
    if (root === undefined) continue
    const base = `${root.replaceAll('\\', '/').replace(/\/+$/, '')}/${suffix}/`
    if (normalized.startsWith(base) && !normalized.startsWith(`${base}node/`)) return true
  }
  for (const name of ['MISE_INSTALLS_DIR', 'MISE_INSTALL_STORE_DIR', 'MISE_SYSTEM_INSTALLS_DIR'] as const) {
    const root = env[name]
    if (root !== undefined && normalized.startsWith(`${root.replaceAll('\\', '/').replace(/\/+$/, '')}/`) && !normalized.includes('/installs/node/')) return true
  }
  return false
}

function homebrewOwnership(real: string): { kind: 'formula' | 'cask'; name: string; prefix: string } | null {
  const match = /^(.*)\/(cellar|caskroom)\/([^/]+)\/[^/]+\//i.exec(real.replaceAll('\\', '/'))
  if (match === null) return null
  return { kind: match[2]!.toLowerCase() === 'cellar' ? 'formula' : 'cask', name: match[3]!, prefix: match[1]! }
}

async function findBrew(prefix: string, search: string, env: Record<string, string>, keepOut: readonly string[]): Promise<string | null> {
  const candidates = [findExecutable('brew', search, keepOut), findExecutable('brew', join(prefix, 'bin'), keepOut)].filter((one): one is string => one !== null)
  for (const brew of candidates) {
    const found = (await run(brew, ['--prefix'], env)).output.trim()
    if (found !== '' && pathOf(found) === pathOf(prefix)) return brew
  }
  return null
}

/** What `action` runs, or what to tell the person when the app cannot run it. Finding that out runs programs too, so nothing from `keepOut`, where agents work, is used. */
export async function commandFor(id: ToolId, action: ToolAction, env: Record<string, string>, keepOut: readonly string[] = []): Promise<Command> {
  const { name, update, login } = DETAILS[id]
  const search = env.PATH ?? ''
  const path = findExecutable(id, search, keepOut)
  if (action === 'install') {
    if (path !== null) return { manual: `${name} is already installed.` }
    const npm = findExecutable('npm', search, keepOut)
    const prefix = npm === null ? '' : (await run(npm, ['prefix', '-g'], env)).output.trim()
    return npmCommand(id, prefix, npm, npmPackage(id))
  }
  if (path === null) return { manual: `${name} is not installed.` }
  if (action === 'helper-login') return { manual: 'Only Codex helpers have a sign-in of their own.' }
  if (action === 'login') {
    if (login === null) return { manual: `${name} has no sign-in.` }
    return { file: path, args: [...login], text: [id, ...login].join(' '), lock: id }
  }
  const real = pathOf(path)
  let pkg = npmPackage(id)
  if (id === 'opencode') {
    if (hasPackage(path, DETAILS.opencode.npm)) pkg = DETAILS.opencode.npm
    else pkg = openCodePackage({ version: readVersion((await run(path, ['--version'], env)).output), path }, path)
  }
  if (isMisePath(path, env) || isMisePath(real, env)) {
    const mise = findExecutable('mise', search, keepOut) ?? (basename(real) === 'mise' && executable(real) ? real : null)
    const text = `mise upgrade ${id}`
    if (mise === null) return missingManager('mise', text)
    const installed = [path, real].find(one => one.includes('/mise/installs/'))
    // mise names a tool after where it came from, and only the plain names are known here.
    if (installed !== undefined && !installed.includes(`/mise/installs/${id}/`)) return { manual: `mise installed this copy of ${name} (${path}) under another name. Update it with "mise upgrade" in a terminal.` }
    const place = installed === undefined ? dirname(real) : installed.slice(0, installed.indexOf('/mise/installs/') + '/mise/installs'.length)
    if (!writable(place)) return adminOnly(text, place)
    return { file: mise, args: ['upgrade', id], text, lock: 'mise' }
  }
  if (path.startsWith('/nix/store/') || real.startsWith('/nix/store/')) {
    return { manual: `This copy of ${name} is in the Nix store, which is read-only. Update it with your Nix configuration.` }
  }
  if (isBunPath(path, real)) {
    const bun = findExecutable('bun', search, keepOut) ?? findExecutable('bun', dirname(path), keepOut)
    const text = `bun i -g ${pkg}@latest`
    if (bun === null) return missingManager('bun', text)
    const place = packagePlace(real)
    if (!writable(place)) return adminOnly(text, place)
    return { file: bun, args: ['i', '-g', `${pkg}@latest`], text, lock: 'bun' }
  }
  if (isPnpmPath(path) || isPnpmPath(real)) {
    const pnpm = findExecutable('pnpm', search, keepOut)
    const text = `pnpm add -g ${pkg}@latest`
    if (pnpm === null) return missingManager('pnpm', text)
    const place = packagePlace(real)
    if (!writable(place)) return adminOnly(text, place)
    return { file: pnpm, args: ['add', '-g', `${pkg}@latest`], text, lock: 'pnpm' }
  }
  if (isYarnPath(path, real)) {
    const yarn = findExecutable('yarn', search, keepOut)
    const text = `yarn global add ${pkg}@latest`
    if (yarn === null) return missingManager('yarn', text)
    const place = packagePlace(real)
    if (!writable(place)) return adminOnly(text, place)
    return { file: yarn, args: ['global', 'add', `${pkg}@latest`], text, lock: 'yarn' }
  }
  const home = voltaHome(path, id)
  if (home !== null) {
    const volta = findExecutable('volta', search, keepOut) ?? findExecutable('volta', join(home, 'bin'), keepOut)
    const text = `volta install ${pkg}@latest`
    if (volta === null) return missingManager('volta', text)
    const place = join(home, 'tools', 'image')
    if (!writable(place)) return adminOnly(text, place)
    return { file: volta, args: ['install', `${pkg}@latest`], text, lock: 'volta' }
  }
  const prefix = npmPrefix(id, path)
  if (prefix !== null) {
    // The npm of the same Node, so the copy that is updated is the one in use.
    const beside = findExecutable('npm', join(prefix, 'bin'), keepOut)
    return npmCommand(id, prefix, beside ?? findExecutable('npm', search, keepOut), pkg)
  }
  const brew = homebrewOwnership(real)
  if (brew !== null) {
    const brewPath = await findBrew(brew.prefix, search, env, keepOut)
    const args = brew.kind === 'cask' ? ['upgrade', '--cask', brew.name] : ['upgrade', brew.name]
    const text = `brew ${args.join(' ')}`
    if (brewPath === null) return missingManager('Homebrew', text)
    const cellar = join(brew.prefix, brew.kind === 'formula' ? 'Cellar' : 'Caskroom')
    const place = existsSync(cellar) ? cellar : brew.prefix
    if (!writable(place)) return adminOnly(text, place)
    return { file: brewPath, args, text, lock: 'brew' }
  }
  if (update === null) return { manual: `This copy of ${name} (${path}) was not installed with npm. Update it the way it was installed.` }
  return { file: path, args: [...update], text: [id, ...update].join(' '), lock: id }
}

function run(file: string, args: readonly string[], env: Record<string, string>, cwd?: string): Promise<{ code: number; stdout: string; output: string }> {
  return new Promise(done => {
    const child = execFile(file, [...args], { env, timeout: 15_000, maxBuffer: 1024 * 1024, ...(cwd === undefined ? {} : { cwd }) }, (error, stdout, stderr) => {
      done({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, stdout: String(stdout), output: `${stdout}\n${stderr}` })
    })
    child.stdin?.end()
  })
}

/** Asks the program itself, outside the sandbox and without the person: never one from `keepOut`, the folders agents work in. */
export async function installed(id: ToolId, env: Record<string, string>, home: string, keepOut: readonly string[] = []): Promise<ToolState> {
  const { name, login, status, providers } = DETAILS[id]
  const path = findExecutable(id, env.PATH ?? '', keepOut)
  const state: ToolState = { id, name, path, version: null, latest: null, outdated: null, signedIn: null, providers: null, canLogin: login !== null, helperSignIn: null, update: { status: 'idle' } }
  if (path === null) return state
  const [version, signed, listed] = await Promise.all([
    run(path, ['--version'], env, home),
    status === null ? null : run(path, status.args, env, home),
    providers === undefined ? null : run(path, providers.args, env, home),
  ])
  state.version = readVersion(version.output)
  if (status !== null && signed !== null) state.signedIn = status.read(signed.code, signed.output)
  if (providers !== undefined && listed !== null) {
    state.providers = providers.read(listed.stdout)
    if (state.providers !== null && state.providers.length > 0) state.signedIn = true
  }
  return state
}

/** The one sign-in all Codex helpers share, made and kept by Vajra. */
export async function helperSignIn(vajra: string, env: Record<string, string>, home: string): Promise<boolean | null> {
  const { code, stdout } = await run(vajra, ['helper-login', '--status'], env, home)
  return code !== 0 ? null : /have a sign-in of their own/.test(stdout) ? true : /have no sign-in/.test(stdout) ? false : null
}

/** The newest release npm lists. It is asked for by package name and told nothing else. */
export async function latestVersion(id: ToolId, get: typeof fetch = fetch, installed?: { version?: string | null; path?: string | null } | null): Promise<string | null> {
  try {
    const pkg = npmPackage(id, installed)
    const answer = await get(`https://registry.npmjs.org/-/package/${pkg}/dist-tags`, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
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

export interface UpdateCheck {
  id: ToolId
  before: { version: string | null }
  after: ToolState
  latest: string | null
  code: number | null
  timedOut: boolean
  output: string
}

/** Decides what an update did from the version found afterwards, not from the exit code alone. */
export function decideUpdate(check: UpdateCheck): UpdateState {
  const { id, after, latest, code, timedOut, output } = check
  const name = toolName(id)
  if (timedOut) return { status: 'failed', reason: 'The command took longer than 10 minutes and was stopped.', output }
  if (after.path === null) {
    const reason = code === 0 ? `${name} was not found after the command finished.` : failureReason(code, output)
    return { status: 'failed', reason, output }
  }
  if (after.version === null) {
    const reason = code === 0 ? `Could not read the version of ${name} after the command finished.` : failureReason(code, output)
    return { status: 'failed', reason, output }
  }
  const older = latest !== null && isOlder(after.version, latest) === true
  const changed = after.version !== check.before.version
  if (changed && !older) return { status: 'succeeded', from: check.before.version, to: after.version, output }
  if (code === 0) {
    const message = older
      ? changed ? `Updated to ${after.version}, but ${latest} is still newer.` : `Still ${after.version}; ${latest} is available.`
      : `Still ${after.version}.`
    return { status: 'unchanged', message, output }
  }
  return { status: 'failed', reason: failureReason(code, output), output }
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

export interface DefaultRow { name: DefaultName; label: string; about: string; values: readonly string[]; value: string; /** What the value in force gives up, or null when it gives up nothing. */ risk: string | null }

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
    return [{ name, label, about, values, value: value as string, risk: riskOf(name, value as string) }]
  })
}

/** The same settings for one project: its own value, or null where it follows every other project. */
export interface ProjectDefaultRow extends DefaultRow { own: string | null; inherited: string }

export function readProjectDefaults(output: string): ProjectDefaultRow[] | null {
  const general = readDefaults(output)
  if (general === null) return null
  const list = (JSON.parse(output) as { settings: { name?: unknown; layers?: Record<string, unknown> }[] }).settings
  return general.map(row => {
    const raw = list.find(one => one?.name === row.name)?.layers?.project
    const own = raw === true ? 'on' : raw === false ? 'off' : raw
    const kept = isDefault(row.name, own) ? own as string : null
    const value = kept ?? row.value
    return { ...row, own: kept, inherited: row.value, value, risk: riskOf(row.name, value) }
  })
}

/** What `vajra config show` says of one agent. Its own section, or the review preset, can differ from the defaults above. */
export interface AgentRules { preset: string; values: Partial<Record<DefaultName, string>> }

export function readRules(output: string): AgentRules | null {
  const line = (key: string): string | undefined => new RegExp(`^${key.replace('.', '\\.')}: (\\S+)`, 'm').exec(output)?.[1]
  const preset = line('preset')
  if (preset === undefined) return null
  const enabled = line('overload.enabled')
  const found = { network: line('network.mode'), env: line('env.mode'), clipboardImages: line('clipboardImages'), tracing: line('tracing'), overloadGuard: enabled === 'true' ? 'on' : enabled === 'false' ? 'off' : undefined }
  // One that is missing or not understood could be the looser one.
  if (!Object.entries(found).every(([name, value]) => isDefault(name, value))) return null
  return { preset, values: found as Partial<Record<DefaultName, string>> }
}

/** `at` is the project's folder. A plain shell follows the default section. */
export async function agentRules(vajra: string, env: Record<string, string>, at: string, agent: string): Promise<AgentRules | null> {
  const { code, stdout } = await run(vajra, ['config', 'show', '--agent', agent === 'shell' ? 'default' : agent], env, at)
  return code === 0 ? readRules(stdout) : null
}

/** A project's setting. `usual` are the agents that get something else than `inherited` when the project has no value of its own, because of their own section. */
export interface ProjectSetting extends ProjectDefaultRow { usual: { agents: string[]; value: string; risk: string | null }[] }

export function withAgents(rows: readonly ProjectDefaultRow[], rules: readonly { name: string; rules: AgentRules }[]): ProjectSetting[] {
  return rows.map(row => {
    const usual = new Map<string, string[]>()
    for (const one of rules) {
      const value = one.rules.values[row.name]
      if (value !== undefined && value !== row.inherited) usual.set(value, [...usual.get(value) ?? [], one.name])
    }
    return { ...row, usual: [...usual].map(([value, agents]) => ({ agents, value, risk: riskOf(row.name, value) })) }
  })
}

/** What is given up by a change, for the person to agree to first: null when nothing is. Going back to the usual value can loosen it for some agents only. */
export function riskOfChange(row: ProjectSetting, value: string | null): string | null {
  if (value !== null) return value === row.value && row.own !== null ? null : riskOf(row.name, value)
  if (row.own === null) return null
  const all = row.inherited === row.own ? null : riskOf(row.name, row.inherited)
  return [...(all === null ? [] : [all]), ...row.usual.filter(one => one.risk !== null && one.value !== row.own).map(one => `${one.agents.join(', ')}: ${one.risk}`)].join('\n') || null
}

// These three work in the folder they are started in, not at a path that may lead elsewhere by then.
export async function projectDefaults(vajra: string, env: Record<string, string>, at: string): Promise<ProjectDefaultRow[] | null> {
  const { code, stdout } = await run(vajra, ['settings', 'list', '--json'], env, at)
  return code === 0 ? readProjectDefaults(stdout) : null
}

/** Null takes the project's own value away. */
export async function setProjectDefault(vajra: string, env: Record<string, string>, at: string, name: DefaultName, value: string | null): Promise<boolean> {
  return (await run(vajra, ['settings', ...(value === null ? ['clear', name] : ['set', name, value])], env, at)).code === 0
}

/** What Vajra would propose for a project, as text: read for the names it hides by itself. Empty when it could not. */
export async function proposal(vajra: string, env: Record<string, string>, at: string): Promise<string> {
  const { code, stdout } = await run(vajra, ['init', '--json'], env, at)
  return code === 0 ? stdout : ''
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
