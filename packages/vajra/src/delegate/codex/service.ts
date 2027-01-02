import { spawn } from 'node:child_process'
import { chmodSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { safe } from '../../activity/sanitize.js'
import { executablesOnPath } from '../../guard/agents.js'
import { sqlite } from '../../session/permissions-db.js'
import { Brain } from './brain.js'
import { checkSplit } from './check.js'
import { helperCodexHome, privateFolder, serviceFolder, signedIn, socketOf } from './places.js'
import { firstLine, readObjects } from './wire.js'

// The small process outside every sandbox that owns the brain: started by the first helper that needs it, shared by every session of this user, gone when nothing has used it for a while. Whoever can open its socket is the user, outside Vajra: the folder is one no session can reach.

const IDLE_MS = 5 * 60_000
const FIRST_LINE = 64 * 1024
const HANDS_MS = 30_000
const MAX_RUNS = 32
export const RUN_ID = /^[0-9a-f]{32}$/
export const SIGN_IN = 'Codex helpers need a sign-in of their own; the user has to run `vajra helper-login` once in a terminal'

interface Ask { kind: 'run' | 'hands' | 'stop'; id: string; model: string; prompt: string; cwd: string }

function readAsk(line: string): Ask | null {
  let value: unknown
  try { value = JSON.parse(line) } catch { return null }
  if (typeof value !== 'object' || value === null) return null
  const { kind, id, model, prompt, cwd } = value as Record<string, unknown>
  const text = (one: unknown): string => (typeof one === 'string' ? one : '')
  if (kind === 'stop') return { kind, id: '', model: '', prompt: '', cwd: '' }
  if ((kind !== 'run' && kind !== 'hands') || !RUN_ID.test(text(id))) return null
  if (kind === 'run' && (text(model) === '' || text(prompt) === '' || !text(cwd).startsWith('/'))) return null
  return { kind, id: text(id), model: text(model), prompt: text(prompt), cwd: text(cwd) }
}

// Another one here means that Codex was updated, and that the shared one is of the old version.
function programKey(env: NodeJS.ProcessEnv): string | null {
  const found = executablesOnPath('codex', env.PATH ?? '')[0]
  if (found === undefined) return null
  const real = realpathSync(found)
  const info = statSync(real)
  const vajra = statSync(fileURLToPath(new URL('./brain.js', import.meta.url)))
  return [real, info.size, info.mtimeMs, vajra.size, vajra.mtimeMs].join(' ')
}

export async function runService(env: NodeJS.ProcessEnv = process.env, idleMs = IDLE_MS): Promise<void> {
  const folder = privateFolder(serviceFolder(env))
  // Held by the system for as long as this process lives, so there is never a second one, and none is left locked by one that was killed.
  const lock = new (sqlite().DatabaseSync)(join(folder, 'lock.db'))
  try { lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE') } catch { lock.close(); return }
  const log = join(folder, 'service.log')
  writeFileSync(log, '', { mode: 0o600 })
  const note = (text: string): void => { try { if (statSync(log).size < 1024 * 1024) writeFileSync(log, `${new Date().toISOString()} ${safe(text)}\n`, { flag: 'a' }) } catch { /* only a note */ } }
  const home = helperCodexHome(env)

  let brain: Brain | null = null
  let key: string | null = null
  let starting: Promise<Brain> | null = null
  const runs = new Map<string, { socket: Socket; hands: ((socket: Socket) => void) | null }>()

  const retire = async (): Promise<void> => {
    const old = brain
    brain = null
    old?.close()
    await old?.gone
  }
  const ready = (): Promise<Brain> => (starting ??= (async () => {
    const now = programKey(env)
    if (now === null) throw new Error('Codex is not installed where Vajra was started')
    if (brain !== null && !brain.usedUp && key === now) return brain
    if (brain?.busy === true && !brain.usedUp) throw new Error('Codex was updated while helpers are using it; try again when they have finished')
    if (brain?.busy === true) throw new Error('the shared Codex has to start again first; try again when the running helpers have finished')
    await retire()
    const wrong = await checkSplit(env)
    if (wrong !== null) {
      note(`the check of ${now} failed: ${wrong}`)
      throw new Error(`this version of Codex cannot be used for helpers safely (${wrong.split('\n')[0]}); update Vajra, or use a Codex version that works with it`)
    }
    // Everyone may have been stopped during the check. The sign-in is not used for nobody.
    if (runs.size === 0) throw new Error('no helper waits for the shared Codex any more')
    brain = await Brain.start({ home, env })
    key = now
    const mine = brain
    void mine.gone.then(() => { if (brain === mine) brain = null })
    return mine
  })().finally(() => { starting = null }))

  let closing = false
  let idle: NodeJS.Timeout | undefined
  let finished = (): void => {}
  const over = new Promise<void>(done => { finished = done })
  const close = (): void => {
    if (closing) return
    closing = true
    server.close()
    rmSync(socketOf(env), { force: true })
    for (const { socket } of runs.values()) socket.destroy()
    void retire().then(finished)
    // Codex is ended by force after ten seconds, so by then this has nothing left to wait for.
    setTimeout(finished, 15_000).unref()
  }
  const rest = (): void => {
    clearTimeout(idle)
    if (runs.size === 0 && !closing) idle = setTimeout(close, idleMs)
  }

  const run = async (socket: Socket, ask: Ask): Promise<void> => {
    const tell = (value: Record<string, unknown>): void => { if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`) }
    const refuse = (why: string): void => { tell({ refused: why }); socket.end() }
    if (closing || runs.size >= MAX_RUNS || runs.has(ask.id)) return refuse('the shared Codex is busy; try again later')
    const mine = { socket, hands: null as ((socket: Socket) => void) | null }
    runs.set(ask.id, mine)
    clearTimeout(idle)
    let stop: (() => void) | null = null
    socket.on('close', () => { runs.delete(ask.id); stop?.(); rest() })
    socket.resume()
    if (!signedIn(home)) return refuse(SIGN_IN)
    try {
      const used = await ready()
      if (socket.destroyed) return
      const hands = await new Promise<Socket>((done, fail) => {
        const timer = setTimeout(() => fail(new Error('the helper\'s session did not start in time')), HANDS_MS)
        mine.hands = one => { clearTimeout(timer); mine.hands = null; done(one) }
        socket.on('close', () => { clearTimeout(timer); fail(new Error('stopped')) })
        tell({ ready: true })
      })
      stop = used.start({
        model: ask.model, prompt: ask.prompt, cwd: ask.cwd,
        event: event => tell({ event }),
        ended: why => { stop = null; tell(why === null ? { done: true } : { failed: why }); socket.end() },
      }, hands)
      if (socket.destroyed) stop?.()
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      note(why)
      refuse(why.split('\n')[0] as string)
    }
  }

  const server = createServer(socket => {
    socket.on('error', () => {})
    firstLine(socket, FIRST_LINE, 10_000).then(line => {
      const ask = readAsk(line)
      if (ask === null) socket.destroy()
      else if (ask.kind === 'stop') { socket.end(); close() }
      else if (ask.kind === 'run') void run(socket, ask)
      else {
        const take = runs.get(ask.id)?.hands
        if (take === null || take === undefined) socket.destroy()
        else take(socket)
      }
    }, () => {})
  })
  // Nobody else can hold it: this process has the lock.
  rmSync(socketOf(env), { force: true })
  await new Promise<void>((done, fail) => { server.on('error', fail); server.listen(socketOf(env), done) })
  chmodSync(socketOf(env), 0o600)
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, close)
  rest()
  await over
  lock.close()
}

const cli = fileURLToPath(new URL('../../cli/index.js', import.meta.url))
const REACH_MS = 20_000

const dial = (path: string): Promise<Socket | null> => new Promise(done => {
  const socket = connect(path)
  socket.on('connect', () => done(socket))
  socket.on('error', () => done(null))
})

// Starts the service when it is not there. Two that start at once settle it by the lock.
export async function reachService(env: NodeJS.ProcessEnv, start = true, signal?: AbortSignal): Promise<Socket | null> {
  privateFolder(serviceFolder(env))
  for (let tries = 0; tries * 100 < REACH_MS && signal?.aborted !== true; tries += 1) {
    const socket = await dial(socketOf(env))
    if (socket !== null || !start) return socket
    if (tries % 10 === 0) spawn(process.execPath, [cli, 'codex-service'], { cwd: '/', env, stdio: 'ignore', detached: true }).unref()
    await new Promise(done => setTimeout(done, 100))
  }
  return null
}

// After a new sign-in or none: what runs with the old one ends.
export async function stopService(env: NodeJS.ProcessEnv): Promise<void> {
  const socket = await reachService(env, false)
  if (socket === null) return
  // One that does not answer is not waited for: it finds no sign-in or a new one at its next start.
  await new Promise<void>(done => { setTimeout(() => socket.destroy(), 5000).unref(); socket.on('close', () => done()); socket.write('{"kind":"stop"}\n'); socket.resume() })
  // It has let go of its socket before it has ended Codex.
  const lock = (): boolean => { try { const db = new (sqlite().DatabaseSync)(join(serviceFolder(env), 'lock.db')); try { db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE'); return true } finally { db.close() } } catch { return false } }
  for (let tries = 0; tries < 200 && !lock(); tries += 1) await new Promise(done => setTimeout(done, 100))
}

export interface SharedRun {
  // Joined to the standard input and output of the helper's `codex exec-server`.
  hands: Socket
  // Null when Codex finished the task, else why not.
  done: Promise<string | null>
  stop: () => void
}

export class SharedRefused extends Error {}

export async function startShared(env: NodeJS.ProcessEnv, id: string, work: { model: string; prompt: string; cwd: string }, event: (line: string) => void, signal?: AbortSignal): Promise<SharedRun> {
  const socket = await reachService(env, true, signal)
  if (socket === null) throw new SharedRefused('the shared Codex could not be started')
  let ready = (): void => {}
  let refused = (_error: Error): void => {}
  let ended = (_why: string | null): void => {}
  const begun = new Promise<void>((done, fail) => { ready = done; refused = fail })
  const done = new Promise<string | null>(resolve => { ended = resolve })
  readObjects(socket, value => {
    if (value.ready === true) ready()
    else if (typeof value.refused === 'string') { refused(new SharedRefused(safe(value.refused))); ended(safe(value.refused)) }
    else if (value.event !== undefined) event(JSON.stringify(value.event))
    else if (value.done === true) ended(null)
    else if (typeof value.failed === 'string') ended(safe(value.failed))
  }, () => socket.destroy())
  socket.on('error', () => {})
  // Closing it is how the service hears of a stop, at whatever point.
  signal?.addEventListener('abort', () => { socket.destroy() }, { once: true })
  if (signal?.aborted === true) socket.destroy()
  socket.on('close', () => { refused(new SharedRefused('the shared Codex went away')); ended('the shared Codex went away') })
  socket.write(`${JSON.stringify({ kind: 'run', id, ...work })}\n`)
  await begun
  const hands = await dial(socketOf(env))
  if (hands === null) { socket.destroy(); throw new SharedRefused('the shared Codex went away') }
  hands.on('error', () => {})
  hands.write(`${JSON.stringify({ kind: 'hands', id })}\n`)
  return { hands, done, stop: () => { socket.destroy(); hands.destroy() } }
}
