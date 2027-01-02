import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { mkdirSync, constants, openSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { safe } from '../activity/sanitize.js'
import { AGENTS, sharesSettings, type AgentName } from '../guard/agents.js'
import { effectiveAllowList } from '../guard/network-policy.js'
import { projectCacheDir } from '../session/caches.js'
import { removeTree } from '../session/remove-tree.js'
import { randomBytes } from 'node:crypto'
import { HELPER_ADAPTERS, taskPrompt } from './adapters.js'
import { HANDS_COMMAND, helperCodexHome, signedIn } from './codex/places.js'
import { SIGN_IN, SharedRefused, startShared, type SharedRun } from './codex/service.js'
import { existingRealPath } from './broker.js'
import { DelegateError, type DelegateRequest } from './ceiling.js'
import { makeCopy } from './copy.js'
import { LoginError, environmentSecrets, fromOpenCodeExport, holdsSecret, loginFileText, loginSecrets, onlyProvider, readLogin, secretPieces, type HelperLogin } from './login.js'
import type { Helper, Outcome } from './desk.js'
import { protectedPlaces } from './protected.js'
import { lineReader } from './progress.js'
import { ResultRefused, collectResult, type Change } from './result.js'

// Runs one approved helper from start to end, on the host: its copy, its own ordinary Vajra session, and the patch from what it left.

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const KEPT_ERRORS = 64 * 1024
const MAX_HOSTS_TOLD = 10
const TITLES: Readonly<Record<AgentName, string>> = { claude: 'Claude', opencode: 'OpenCode', codex: 'Codex' }
const CLAUDE_LOGIN = 'set CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token` makes one) or ANTHROPIC_API_KEY where Vajra is started, then start the session again'
const renewLogin = (agent: AgentName): string => agent === 'claude'
  ? `Claude did not accept the token or key in the environment; the user has to ${CLAUDE_LOGIN}.`
  : `The ${TITLES[agent]} login needs refreshing. Run ${TITLES[agent]} once outside the helper, then try again.`
const KILL_AFTER_MS = 15_000
const DRAIN_MS = 10_000
const EXPORT_MS = 60_000

const NOT_STARTED: Outcome = { kind: 'not-started', message: 'the helper\'s session could not be started; the user can see why in Vajra' }
const UNSAFE_RESULT: Outcome = { kind: 'result-refused', message: 'what the helper left could not be handed on safely; the user can see why in Vajra' }

export interface RunnerOptions {
  project: string
  // The agent that asks: a helper of its own kind gets nothing of its folders.
  main?: AgentName
  // Where each helper gets a folder. Outside the project and every session's view.
  root: string
  // Asked at each start, because a restart may change it.
  hide: readonly string[] | (() => readonly string[])
  home: string
  env?: NodeJS.ProcessEnv
  // Folders beside the project no helper may reach: the main agent's own.
  keepOut?: readonly string[]
  // Makes the reply readable to the main agent.
  publish: (id: string, files: { summary: string; patch: Buffer }) => void
  // For the developer only: may name paths the main agent was not given.
  tell: (id: string, detail: string) => void
  finished?: (id: string, result: { patchFile: string; changes: readonly Change[] }) => void
  // Opened before the main agent of this session first ran, when the runner is made later than that.
  homes?: ReadonlyMap<AgentName, AgentHome>
  // How long a helper may run is the request's minutes; a test makes the minute shorter.
  minuteMs?: number
}

const MODEL_HOSTS = effectiveAllowList({ presets: [...(AGENTS.find(agent => agent.name === 'codex')?.networkPresets ?? [])], allow: [] })

// Every key is stated: one left out would be filled in from the developer's own configuration.
// `apart` is for a helper whose model is asked from outside its session: it needs no host of the provider.
export function helperPolicy(request: DelegateRequest, apart = false): Record<string, unknown> {
  const profile = AGENTS.find(agent => agent.name === request.agent)
  const presets = apart ? [] : [...(profile?.networkPresets ?? [])]
  const loginHosts = profile?.helperLoginHosts ?? []
  const network = loginHosts.length === 0
    ? { presets, allow: [...request.hosts] }
    : { presets: [], allow: effectiveAllowList({ presets, allow: [...request.hosts] }).filter(host => !loginHosts.includes(host)) }
  return {
    version: 1,
    git: 'read-only',
    default: { read: true, write: false, delete: false },
    paths: Object.fromEntries(request.write.map(path => [path, { write: true, delete: true }])),
    network: { mode: 'restricted', ...network },
    env: { mode: 'filtered' },
  }
}

// The hosts the helper's session was refused. The helper can print such a line itself, which gains it nothing: this is only ever text for the main agent, like the reply.
export function refusedHosts(stderr: string, maxHosts = MAX_HOSTS_TOLD): string[] {
  const hosts = [...stderr.matchAll(/^vajra: network denied ([a-z0-9.-]{1,253}:\d{1,5}) /gm)].map(match => match[1] as string)
  return [...new Set(hosts)].slice(0, maxHosts)
}

function isInside(path: string, folder: string): boolean {
  const real = existingRealPath(folder)
  const found = existingRealPath(path)
  return found === real || found.startsWith(`${real}/`)
}

// Every folder on PATH can be read in a session, so one inside the project (.venv/bin, node_modules/.bin) would show the helper the real project, and one inside the main agent's folder part of that.
export function helperEnvironment(env: NodeJS.ProcessEnv, ...keepOut: string[]): NodeJS.ProcessEnv {
  const outside = (entry: string): boolean => entry.startsWith('/') && !keepOut.some(folder => isInside(entry, folder))
  return { ...env, PATH: (env.PATH ?? '').split(delimiter).filter(outside).join(delimiter), VAJRA_DASHBOARD: '0' }
}

// A helper whose model is asked elsewhere holds no key either.
const NO_CODEX_KEYS = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.keys(env).filter(name => /^(OPENAI|CODEX)_/.test(name) && name !== 'CODEX_HOME').map(name => [name, undefined]))

interface Ran {
  code: number | null
  stdout: string
  stderr: string
  // More was printed than is kept, so the reply may lack its end.
  cut: boolean
  // Every process holding the session's output has gone, which is what makes its files safe to read.
  clean: boolean
}

export interface AgentHome {
  path: string
  // Null when there was no such folder.
  fd: number | null
}

// Found and opened once, before the main agent runs. That agent may be able to change a link on the way to its own folder, and could otherwise have Vajra read another account's login for it.
export function openAgentHomes(places: { home: string; env: NodeJS.ProcessEnv }): Map<AgentName, AgentHome> {
  return new Map(AGENTS.flatMap(agent => {
    const settings = agent.helperSettings?.(places, true)
    if (settings === undefined) return []
    const path = existingRealPath(settings.home)
    let fd: number | null = null
    try { fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) } catch { /* said when a helper needs it */ }
    return [[agent.name, { path, fd }]]
  }))
}

export function createRunner(options: RunnerOptions): (job: { id: string; request: DelegateRequest; commit: string }, say?: (text: string) => void) => Helper {
  const places = { home: options.home, env: options.env ?? process.env }
  const homes = options.homes ?? openAgentHomes(places)
  return ({ id, request, commit }, say) => {
    let stopped = false
    let terminate: (() => void) | null = null
    const stop = (): void => {
      stopped = true
      terminate?.()
    }

    const sameKind = request.agent === options.main
    const settings = AGENTS.find(agent => agent.name === request.agent)?.helperSettings?.(places, sameKind)
    const agentHome = settings === undefined ? undefined : homes.get(request.agent)
    const ownHome = settings?.homeVariable === undefined || agentHome === undefined ? {} : { [settings.homeVariable]: agentHome.path }

    const session = (args: string[], limitMs: number, login: HelperLogin | null, read: { line: (text: string) => boolean }, extraEnv: NodeJS.ProcessEnv = {}, shared: { run: SharedRun; feed: (take: (line: string) => void) => void } | null = null): Promise<Ran & { late: boolean }> => new Promise(resolve => {
      const cli = join(fileURLToPath(import.meta.url), '..', '..', 'cli', 'index.js')
      const child = spawn(process.execPath, [cli, ...args], { cwd: '/', env: { ...helperEnvironment(places.env, options.project, ...(options.keepOut ?? [])), ...HELPER_ADAPTERS[request.agent]?.env?.(places.env), ...ownHome, ...extraEnv }, stdio: [shared === null ? 'ignore' : 'pipe', 'pipe', 'pipe', ...(login === null ? [] : ['pipe' as const])] }) as ChildProcessByStdio<Writable | null, Readable, Readable>
      if (login !== null) {
        const pipe = child.stdio[3] as Writable
        // A session that ended before reading it says why itself.
        pipe.on('error', () => {})
        pipe.end(loginFileText(login))
      }
      const out: string[] = []
      let size = 0
      // A line is kept only when the reply needs it, so an agent that repeats what it read does not use up the room.
      const lines = lineReader(MAX_OUTPUT_BYTES, line => {
        if (!read.line(line)) return
        size += Buffer.byteLength(line) + 1
        if (size <= MAX_OUTPUT_BYTES) out.push(line)
      }, () => { size = MAX_OUTPUT_BYTES + 1 })
      let errors = ''
      let late = false
      let settled = false
      const settle = (ran: Ran): void => {
        if (settled) return
        settled = true
        clearTimeout(limit)
        terminate = null
        resolve({ ...ran, late })
      }
      const text = (): string => { lines.end(); return out.join('\n') }
      // Vajra passes the first signal on and ends the sandbox itself; the second is for a Vajra that does not.
      terminate = () => {
        child.kill('SIGTERM')
        setTimeout(() => { if (!settled) child.kill('SIGKILL') }, KILL_AFTER_MS).unref()
      }
      const limit = setTimeout(() => { late = true; terminate?.() }, limitMs)
      if (shared === null) child.stdout.on('data', (chunk: Buffer) => {
        // Read on and forget, so a helper that prints without end neither blocks nor fills this process.
        lines.push(chunk)
      })
      else {
        // The session only runs what Codex asks for; what Codex says comes from the shared one.
        shared.feed(line => lines.push(Buffer.from(`${line}\n`)))
        const { hands } = shared.run
        child.stdin?.on('error', () => {})
        hands.pipe(child.stdin as Writable)
        child.stdout.pipe(hands)
        hands.on('close', () => { child.stdin?.end() })
      }
      child.stderr.on('data', (chunk: Buffer) => { errors = (errors + chunk.toString('utf-8')).slice(-KEPT_ERRORS) })
      child.on('error', error => settle({ code: null, stdout: '', stderr: error.message, cut: false, clean: false }))
      child.on('exit', code => { setTimeout(() => settle({ code, stdout: text(), stderr: errors, cut: size > MAX_OUTPUT_BYTES, clean: false }), DRAIN_MS).unref() })
      child.on('close', code => settle({ code, stdout: text(), stderr: errors, cut: size > MAX_OUTPUT_BYTES, clean: true }))
      if (stopped) terminate()
    })

    const hide = typeof options.hide === 'function' ? options.hide() : options.hide
    // OpenCode's own command prints its sign-ins. It runs in a confined session with the rights the main agent has, because that agent can write what it reads.
    const exportedLogin = async (): Promise<HelperLogin | null> => {
      const asked = join(options.root, `${id}-login`)
      try {
        mkdirSync(join(asked, 'project'), { recursive: true, mode: 0o700 })
        const kept = protectedPlaces(join(options.root, 'patches'), places.env)
        // It can run what the main agent left in these folders, so it states every limit itself: the developer's general settings may allow more than this session does. The export needs no host.
        const policy = join(asked, 'policy.json')
        writeFileSync(policy, JSON.stringify({ version: 1, git: 'read-only', default: { read: true, write: false, delete: false }, network: { mode: 'restricted', presets: [], allow: [] }, env: { mode: 'filtered' } }), { mode: 0o600, flag: 'wx' })
        const ran = await session([
          'run', '--headless', '--stop-with-parent', '--no-trace', '--no-config-grants', '--policy', policy, ...[options.project, ...kept.keepOut].flatMap(path => ['--keep-out', path]), ...kept.unchanged.flatMap(path => ['--keep-unchanged', path]),
          '--project', join(asked, 'project'), '--agent', request.agent, '--', 'opencode', 'auth', 'export',
        ], EXPORT_MS, null, { line: () => true }, { XDG_STATE_HOME: join(asked, 'state') })
        if (ran.code === 0 && !ran.cut) return fromOpenCodeExport(ran.stdout)
      } catch (error) {
        if (!(error instanceof LoginError)) throw error
      } finally {
        removeTree(projectCacheDir(join(asked, 'project'), options.home))
        removeTree(asked)
      }
      // OpenCode 1 has no such command, and keeps the file itself.
      try {
        return agentHome?.fd == null ? null : readLogin(`/proc/self/fd/${agentHome.fd}/auth.json`, 'opencode')
      } catch (error) {
        if (error instanceof LoginError) return null
        throw error
      }
    }

    const run = async (): Promise<Outcome> => {
      const adapter = HELPER_ADAPTERS[request.agent]
      if (adapter === undefined) return { kind: 'not-started', message: `${request.agent} cannot be run as a helper yet` }
      const profile = AGENTS.find(agent => agent.name === request.agent)
      const loginHosts = profile?.helperLoginHosts ?? []
      const loginHost = request.hosts.find(host => loginHosts.includes(host))
      if (loginHost !== undefined) {
        return { kind: 'not-started', message: request.agent === 'claude' ? `${loginHost} is where Claude signs in, which a helper may not do.` : `${loginHost} refreshes the ${TITLES[request.agent]} login. Refreshing the login is disabled for helpers because their home is temporary. Run ${TITLES[request.agent]} once outside the helper.` }
      }
      // The agent's own folders are open to it, some for writing, so none may be part of the project or of the main agent's folder.
      const mine = agentHome !== undefined ? [agentHome.path] : [...(profile?.read(places) ?? []), ...(profile?.write(places) ?? [])]
      // A helper that gets nothing from its agent's folder can run beside a main agent using that same folder.
      const apart = settings !== undefined && (sameKind || !sharesSettings(settings))
      const clash = [options.project, ...(apart ? [] : options.keepOut ?? [])].flatMap(folder => mine.filter(path => isInside(path, folder)).map(path => ({ path, folder })))[0]
      if (clash !== undefined) {
        options.tell(id, `${clash.path} belongs to ${request.agent} and is inside ${clash.folder === options.project ? 'the project, where a helper must not reach' : `${clash.folder}, which it must not reach`}; move it somewhere else`)
        return NOT_STARTED
      }
      // Read once: what is checked here is what the helper gets, whatever happens to the user's own file meanwhile.
      let login: HelperLogin | null = null
      if (settings !== undefined && !settings.loginEnv?.some(name => (places.env[name] ?? '') !== '')) {
        if (settings.login === undefined) return { kind: 'not-started', message: `a ${TITLES[request.agent]} helper needs a token or key of its own, and there is none; the user has to ${CLAUDE_LOGIN}` }
        const folder = agentHome?.fd ?? null
        if (settings.loginFormat === 'opencode') {
          const provider = request.model.split('/')[0] as string
          login = onlyProvider(await exportedLogin(), provider)
          if (stopped) return { kind: 'stopped', message: 'the helper was stopped before it started' }
          // Without one OpenCode may still have a model that needs none, or a key in the environment.
          if (login === null) options.tell(id, `no API key for ${provider} was found among your OpenCode sign-ins, so the helper starts without one. A helper of OpenCode for OpenCode can use only API keys, not other kinds of sign-in`)
        } else try {
          // Through what was opened before the main agent ran, not by a path it may have changed since.
          login = readLogin(folder !== null ? `/proc/self/fd/${folder}/${settings.login}` : join(settings.home, settings.login), settings.loginFormat)
        } catch (error) {
          options.tell(id, `${join(settings.home, settings.login)} is not a login file Vajra can use: ${error instanceof LoginError ? error.message : 'it cannot be read'}`)
          return NOT_STARTED
        }
      }
      // Signed in with ChatGPT, or only for helpers. A key in the environment is Codex's own way to use another account.
      const shares = request.agent === 'codex' && (places.env.CODEX_API_KEY ?? '') === '' && (login === null ? signedIn(helperCodexHome(places.env)) : login.chatgpt === true)
      if (shares) login = null
      const closed = shares ? request.hosts.find(host => MODEL_HOSTS.includes(host)) : undefined
      if (closed !== undefined) return { kind: 'not-started', message: `${closed} is where Codex reaches its model, which the shared Codex does for its helpers; a helper itself gets no such host.` }
      if (shares && !signedIn(helperCodexHome(places.env))) return { kind: 'not-started', message: SIGN_IN }
      const secrets = settings === undefined ? [] : secretPieces([...loginSecrets(login), ...environmentSecrets(places.env, profile?.env ?? [])])
      const givesAway = (where: string, data: string | Buffer | null): boolean => {
        if (data === null || !holdsSecret(data, secrets)) return false
        options.tell(id, `the helper's ${where} holds part of your ${request.agent} login, so nothing was handed on. If you did not expect that, sign out of ${request.agent} and in again`)
        return true
      }
      const dir = join(options.root, id)
      const work = join(dir, 'work')
      let cache: string | null = null
      try {
        const copy = await makeCopy({ project: options.project, commit, dir, read: request.read, write: request.write, hide })
        if (stopped) return { kind: 'stopped', message: 'the helper was stopped before it started' }
        cache = projectCacheDir(work, options.home)
        // The project folder itself is read-only to the helper, so the task stays as it was approved.
        const taskName = `VAJRA-TASK-${id}.md`
        const taskFile = join(work, taskName)
        writeFileSync(taskFile, request.task, { mode: 0o400, flag: 'wx' })
        const policy = join(dir, 'policy.json')
        writeFileSync(policy, JSON.stringify(helperPolicy(request, shares)), { mode: 0o600, flag: 'wx' })
        // The helper's own folder is one of those beside the patches, so a name next to it stands for them all: only a mount that holds every helper's folder holds this.
        const kept = protectedPlaces(join(options.root, 'patches'), places.env)
        // Settings the main agent can only read are safe to read for a helper of its kind too.
        const readable = new Set(sameKind && settings?.keepsReads === true ? (profile?.read(places) ?? []).flatMap(path => [path, existingRealPath(path)]) : [])
        const line = (text: string): boolean => {
          let event: unknown
          try { event = JSON.parse(text) } catch { return adapter.keeps === undefined }
          // Never shown with the login in it, not even to the developer: a screen is easily shared.
          if (say !== undefined && !holdsSecret(text, secrets)) {
            // Again as it is shown: in JSON a key can be written so that the line does not hold it.
            for (const said of adapter.progress(event)) if (said !== null && !holdsSecret(said, secrets)) say(said.split(`${work}/`).join(''))
          }
          return adapter.keeps === undefined || adapter.keeps(event)
        }
        const deadline = Date.now() + request.minutes * (options.minuteMs ?? 60_000)
        let take: ((line: string) => void) | null = null
        const early: string[] = []
        let shared: SharedRun | null = null
        if (shares) {
          // Getting it ready is part of the time the run was given.
          const wait = new AbortController()
          let late = false
          const limit = setTimeout(() => { late = true; wait.abort() }, deadline - Date.now())
          terminate = () => { wait.abort() }
          if (stopped) wait.abort()
          try {
            shared = await startShared(helperEnvironment(places.env, options.project, ...(options.keepOut ?? [])), randomBytes(16).toString('hex'), { model: request.model, prompt: taskPrompt(taskFile), cwd: work }, text => { if (take === null) early.push(text); else take(text) }, wait.signal)
          } catch (error) {
            if (stopped) return { kind: 'stopped', message: 'the helper was stopped before it started' }
            if (late) return { kind: 'limit', message: `the shared Codex was not ready after ${request.minutes} minutes` }
            if (error instanceof SharedRefused) return { kind: 'not-started', message: error.message }
            throw error
          } finally {
            clearTimeout(limit)
            terminate = null
          }
          if (stopped) { shared.stop(); return { kind: 'stopped', message: 'the helper was stopped before it started' } }
        }
        const ran = await session([
          'run', '--headless', '--stop-with-parent', '--no-config-grants', '--lock-agent-settings', ...(sameKind || shares ? ['--agent-apart'] : []), ...(login === null ? [] : ['--agent-login-fd', '3']), ...[options.project, ...(options.keepOut ?? []).filter(path => !readable.has(path)), ...kept.keepOut].flatMap(path => ['--keep-out', path]), ...kept.unchanged.flatMap(path => ['--keep-unchanged', path]), '--project', work, '--policy', policy, '--agent', request.agent, '--name', `helper-${id}`,
          '--', ...(shares ? HANDS_COMMAND : adapter.command(request.model, taskFile)),
        ], Math.max(0, deadline - Date.now()), login, { line }, shares ? NO_CODEX_KEYS(places.env) : {}, shared === null ? null : { run: shared, feed: to => { take = to; for (const text of early.splice(0)) to(text) } })
        shared?.stop()
        // Said at once when the session is gone: its end is the end of the run.
        const unfinished = shared === null ? null : await shared.done
        // Checked before it is recorded: the hosts told to the main agent come from here too.
        if (givesAway('messages', ran.stderr)) return UNSAFE_RESULT
        if (ran.stderr.trim() !== '') options.tell(id, ran.stderr.trim())
        if (stopped) return { kind: 'stopped', message: 'the helper was stopped' }
        if (ran.late) return { kind: 'limit', message: `the helper was still working after ${request.minutes} minutes and was stopped` }
        // Vajra's own exit codes: 124 is a limit it enforced, 125 a session it would not start.
        if (ran.code === 124) return { kind: 'limit', message: 'the helper went over a memory, process or disk limit and was stopped' }
        if (ran.code === 125 || ran.code === 127 || ran.code === null) return NOT_STARTED
        if (ran.cut) return { kind: 'limit', message: `the helper printed more than ${MAX_OUTPUT_BYTES / 1024 / 1024} MiB, so whether it finished is not known` }
        const said = adapter.reply(ran.stdout)
        const reply = said.error === null && unfinished !== null ? { ...said, error: unfinished } : said
        if (givesAway('reply', reply.text) || givesAway('error', reply.error)) return UNSAFE_RESULT
        const refused = refusedHosts(ran.stderr, Infinity)
        // It may also have run out during the run.
        if ((ran.code !== 0 || reply.error !== null) && loginHosts.some(host => refused.includes(host))) {
          return { kind: 'blocked', message: renewLogin(request.agent) }
        }
        const network = refused.length === 0 ? '' : `; the network refused it ${refused.slice(0, MAX_HOSTS_TOLD).join(', ')}`
        if (ran.code !== 0 || reply.error !== null) return { kind: refused.length === 0 ? 'agent-failed' : 'blocked', message: `${reply.error ?? `${request.agent} ended with exit code ${ran.code}`}${network}` }
        if (!ran.clean) return { kind: 'agent-failed', message: 'the helper\'s session did not end cleanly, so its files were not read' }
        rmSync(taskFile, { force: true })
        const { patch, changes } = await collectResult(copy, { write: request.write, hide })
        if (givesAway('patch', patch)) return UNSAFE_RESULT
        // The last moment a stop can still keep the result from the main agent.
        if (stopped) return { kind: 'stopped', message: 'the helper was stopped' }
        const patchFile = join(dir, 'changes.patch')
        writeFileSync(patchFile, patch, { mode: 0o600, flag: 'wx' })
        options.publish(id, { summary: reply.text ?? '(the helper gave no closing message)', patch })
        options.finished?.(id, { patchFile, changes })
        return { kind: 'ok', message: `${changes.length === 0 ? 'the helper finished and changed nothing' : `the helper finished and changed ${changes.length} ${changes.length === 1 ? 'file' : 'files'}`}${network}` }
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error)
        // It can name a file the helper made.
        if (givesAway('files', why)) return UNSAFE_RESULT
        options.tell(id, safe(why))
        if (error instanceof ResultRefused) return UNSAFE_RESULT
        // A path of the request that is not in the commit: the agent named it, so it may hear about it.
        if (error instanceof DelegateError && cache === null) return { kind: 'not-started', message: safe(error.message).slice(0, 1000) }
        return { kind: 'not-started', message: 'the helper could not be run; the user can see why in Vajra' }
      } finally {
        // Only the patch is kept.
        for (const path of [work, join(dir, 'record.git'), ...(cache === null ? [] : [cache])]) removeTree(path)
        rmSync(join(dir, 'policy.json'), { force: true })
        // Fails, as it should, when there is a patch in it.
        try { rmdirSync(dir) } catch { /* kept */ }
      }
    }
    return { done: run(), stop }
  }
}
