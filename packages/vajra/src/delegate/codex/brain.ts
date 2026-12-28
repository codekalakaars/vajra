import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTree } from '../../session/remove-tree.js'
import { projectCacheDir } from '../../session/caches.js'
import { SLOTS, slotName, writeHome } from './places.js'
import { firstLine, join2, readObjects } from './wire.js'

// The one `codex app-server`, in a Vajra session of its own: no project, no file of the user's but its sign-in, and only the hosts ChatGPT needs.

const cli = fileURLToPath(new URL('../../cli/index.js', import.meta.url))
const standIn = fileURLToPath(new URL('./stand-in.js', import.meta.url))
const START_MS = 60_000
const ASK_MS = 60_000
const KEPT_ERRORS = 8 * 1024
const INSTRUCTIONS = 'You are a helper working on a copy of a project, in a Vajra sandbox. Some files, folders and hosts are closed to you on purpose. When something is refused, do not look for a way around it: go on without it and say so in your closing message. Your closing message is all the one who asked will read.'

type Fields = Record<string, unknown>
const at = (value: unknown, ...names: string[]): unknown => names.reduce<unknown>((from, name) => (typeof from === 'object' && from !== null && Object.hasOwn(from, name) ? (from as Fields)[name] : undefined), value)
const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined)

// In the words of `codex exec --json`, which the rest of Vajra already reads. Only what is needed is taken over: other fields can hold account details.
export function asExecEvent(method: string, params: unknown): Fields | null {
  const item = at(params, 'item')
  const kind = at(item, 'type')
  if (method === 'item/started' && kind === 'commandExecution') return { type: 'item.started', item: { type: 'command_execution', command: words(at(item, 'command')) ?? '' } }
  if (method === 'item/completed' && kind === 'agentMessage') return { type: 'item.completed', item: { type: 'agent_message', text: words(at(item, 'text')) ?? '' } }
  if (method === 'item/completed' && kind === 'fileChange') {
    const changes = at(item, 'changes')
    return { type: 'item.completed', item: { type: 'file_change', changes: Array.isArray(changes) ? changes.map(change => ({ path: words(at(change, 'path')) ?? '' })) : [] } }
  }
  if (method === 'error') return { type: 'error', message: words(at(params, 'error', 'message')) ?? '' }
  if (method !== 'turn/completed') return null
  return at(params, 'turn', 'status') === 'completed' ? { type: 'turn.completed' } : { type: 'turn.failed', error: { message: words(at(params, 'turn', 'error', 'message')) ?? 'Codex ended the task early' } }
}

export interface Work {
  model: string
  prompt: string
  // Where the helper's copy is, as its own session sees it.
  cwd: string
  event: (event: Fields) => void
  // Null when Codex ended by itself, else why it could not go on.
  ended: (why: string | null) => void
  // For the check alone: go on without hands, to see what Codex does then.
  evenAlone?: true
}

export class Brain {
  // Used once each, so nothing of one helper can meet the next. When they run out a new brain is started.
  private slot = 0
  private readonly waiting = new Map<string, (relay: Socket) => void>()
  private readonly answers = new Map<number, { done: (value: unknown) => void; fail: (error: Error) => void }>()
  private readonly threads = new Map<string, Work>()
  private asked = 0
  private errors = ''
  private over: string | null = null
  readonly gone: Promise<void>

  private constructor(private readonly child: ReturnType<typeof spawn>, private readonly dir: string, private readonly server: ReturnType<typeof createServer>) {
    this.gone = new Promise(resolve => {
      const end = (why: string): void => {
        if (this.over !== null) return
        this.over = why
        server.close()
        for (const { fail } of this.answers.values()) fail(new Error(why))
        this.answers.clear()
        for (const work of [...this.threads.values()]) work.ended(why)
        this.threads.clear()
        removeTree(projectCacheDir(dir, process.env.HOME ?? ''))
        removeTree(dir)
        resolve()
      }
      child.on('error', error => end(`the shared Codex could not be started: ${error.message}`))
      child.on('close', code => end(`the shared Codex ended (${code ?? 'killed'})`))
    })
    child.stderr?.on('data', (chunk: Buffer) => { this.errors = (this.errors + chunk.toString('utf-8')).slice(-KEPT_ERRORS) })
    child.stdin?.on('error', () => {})
    readObjects(child.stdout as NodeJS.ReadableStream, message => this.read(message), () => { this.close() })
  }

  static async start(options: { home: string; env: NodeJS.ProcessEnv; standIn?: boolean }): Promise<Brain> {
    // Its project is an empty folder that holds only the socket its relays need.
    const dir = mkdtempSync(join(tmpdir(), 'vajra-codex-'))
    chmodSync(dir, 0o700)
    const socket = join(dir, 'hands.sock')
    writeHome(options.home, socket)
    const policy = join(options.home, 'policy.json')
    writeFileSync(policy, JSON.stringify({
      version: 1, git: 'read-only', default: { read: true, write: false, delete: false },
      network: { mode: 'restricted', presets: options.standIn === true ? [] : ['chatgpt'], allow: [] }, env: { mode: 'filtered' },
    }), { mode: 0o600 })
    let brain: Brain | null = null
    const server = createServer(relay => {
      relay.on('error', () => {})
      firstLine(relay, 64, 10_000).then(slot => {
        const take = brain?.waiting.get(slot)
        brain?.waiting.delete(slot)
        if (take === undefined) relay.destroy()
        else take(relay)
      }, () => {})
    })
    await new Promise<void>((done, fail) => { server.on('error', fail); server.listen(socket, done) })
    chmodSync(socket, 0o600)
    // No key and no setting of the user's: only the sign-in for helpers counts.
    const env = Object.fromEntries(Object.entries(options.env).filter(([name]) => !/^(OPENAI|CODEX)_/.test(name)))
    const child = spawn(process.execPath, [
      cli, 'run', '--headless', '--stop-with-parent', '--no-trace', '--no-config-grants', '--policy', policy, '--project', dir, '--agent', 'codex', '--name', 'codex-for-helpers',
      '--', ...(options.standIn === true ? [process.execPath, standIn] : ['codex', 'app-server']),
    ], { cwd: '/', env: { ...env, CODEX_HOME: options.home, VAJRA_DASHBOARD: '0' }, stdio: ['pipe', 'pipe', 'pipe'] })
    brain = new Brain(child, dir, server)
    try {
      await brain.ask('initialize', { clientInfo: { name: 'vajra', title: 'Vajra', version: '1' }, capabilities: { experimentalApi: true } }, START_MS)
      brain.send({ method: 'initialized' })
      return brain
    } catch (error) {
      brain.close()
      await brain.gone
      throw new Error(`the shared Codex did not start: ${error instanceof Error ? error.message : String(error)}\n${brain.errors.trim()}`)
    }
  }

  get usedUp(): boolean { return this.over !== null || this.slot >= SLOTS }
  get busy(): boolean { return this.threads.size > 0 }

  private send(message: Fields): void {
    this.child.stdin?.write(`${JSON.stringify(message)}\n`)
  }

  private ask(method: string, params: Fields, ms = ASK_MS): Promise<unknown> {
    if (this.over !== null) return Promise.reject(new Error(this.over))
    this.asked += 1
    const id = this.asked
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { this.answers.delete(id); fail(new Error(`Codex did not answer ${method}`)) }, ms)
      this.answers.set(id, { done: value => { clearTimeout(timer); done(value) }, fail: error => { clearTimeout(timer); fail(error) } })
      this.send({ id, method, params })
    })
  }

  private read(message: Fields): void {
    const { id, method, params } = message
    if (typeof method === 'string' && id !== undefined) {
      // It asks for an approval, a sign-in or an answer from a person. Nobody is there, and none of it is a helper's to have.
      this.send({ id, error: { code: -32601, message: 'not available to a helper' } })
      return
    }
    if (typeof method !== 'string') {
      const answer = typeof id === 'number' ? this.answers.get(id) : undefined
      if (answer === undefined) return
      this.answers.delete(id as number)
      if (message.error !== undefined) answer.fail(new Error(words(at(message.error, 'message')) ?? 'Codex refused'))
      else answer.done(message.result)
      return
    }
    const thread = at(params, 'threadId')
    const work = typeof thread === 'string' ? this.threads.get(thread) : undefined
    if (work === undefined) return
    const event = asExecEvent(method, params)
    if (event === null) return
    work.event(event)
    if (method === 'turn/completed') {
      this.threads.delete(thread as string)
      work.ended(null)
    }
  }

  // Gives a thread these hands and nothing else. What it returns stops the work.
  start(work: Work, hands: Socket): () => void {
    const slot = slotName(this.slot)
    this.slot += 1
    let stopped = false
    let thread: string | null = null
    let turn: string | null = null
    const end = (why: string | null): void => {
      if (stopped) return
      stopped = true
      this.waiting.delete(slot)
      hands.destroy()
      if (thread !== null) {
        this.threads.delete(thread)
        if (why !== null && turn !== null) void this.ask('turn/interrupt', { threadId: thread, turnId: turn }).catch(() => {})
        void this.ask('thread/unsubscribe', { threadId: thread }).catch(() => {})
      }
      work.ended(why)
    }
    this.waiting.set(slot, relay => { join2(relay, hands) })
    if (work.evenAlone !== true) hands.on('close', () => end('the helper\'s session or the shared Codex ended'))
    void (async () => {
      const made = await this.ask('thread/start', { model: work.model, ephemeral: true, approvalPolicy: 'never', sandbox: 'danger-full-access', developerInstructions: INSTRUCTIONS, environments: [{ environmentId: slot, cwd: work.cwd }] })
      const id = at(made, 'thread', 'id')
      if (typeof id !== 'string') throw new Error('Codex did not name the thread it made')
      thread = id
      if (stopped) return
      this.threads.set(id, { ...work, ended: end })
      const begun = at(await this.ask('turn/start', { threadId: id, input: [{ type: 'text', text: work.prompt }] }), 'turn', 'id')
      if (typeof begun === 'string') turn = begun
      // Stopped while it was being started: only now is there something to interrupt.
      if (stopped && turn !== null) void this.ask('turn/interrupt', { threadId: id, turnId: turn }).catch(() => {})
    })().catch((error: unknown) => end(error instanceof Error ? error.message : String(error)))
    return () => end('the helper was stopped')
  }

  close(): void {
    this.child.stdin?.end()
    this.child.kill('SIGTERM')
    setTimeout(() => { if (this.over === null) this.child.kill('SIGKILL') }, 10_000).unref()
  }
}
