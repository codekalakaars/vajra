import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { basename, dirname, join } from 'node:path'
import type { Ceiling } from './ceiling.js'
import type { Desk, State } from './desk.js'

// The main agent's side of delegation: a socket in a folder only its session gets, mounted read-only. It can ask, wait and stop. It has no way to approve: that is the dashboard's, over the session's control socket, which the shell cannot see.

export const DELEGATE_DIR = '/tmp/vajra-delegate'
export const DELEGATE_SOCKET = `${DELEGATE_DIR}/ask.sock`
export const MAX_WAIT_MS = 60_000
// A task may be 64 KiB, and JSON can spend six characters on one byte of it.
export const MAX_LINE_BYTES = 512 * 1024
const MAX_CONNECTIONS = 8
const REQUEST_TIMEOUT_MS = 10_000
const ID = /^[0-9a-f]{12}$/

// Where a path really is, also when its last parts do not exist yet.
export function existingRealPath(path: string): string {
  try { return realpathSync(path) } catch {}
  const parent = dirname(path)
  return parent === path ? path : join(existingRealPath(parent), basename(path))
}

export type Answer = Record<string, unknown> & { ok: boolean }

export interface DelegateBroker {
  dir: string
  // Puts a helper's reply where the main agent can read it. Called before the helper's outcome is known to the agent.
  publish: (id: string, files: { summary: string; patch: Buffer }) => void
  // Takes earlier replies away from the main agent. The patches kept for the developer are elsewhere and stay.
  forget: () => void
  close: () => void
}

function ceilingAnswer(ceiling: Ceiling | null): Answer {
  if (ceiling === null) return { ok: false, error: 'helpers are off in this session' }
  const { helpers, ...rest } = ceiling
  return { ok: true, ceiling: { helpers: Object.fromEntries(helpers), ...rest } }
}

export function startDelegateBroker(options: { parent: string; desk: Desk }): DelegateBroker {
  const { desk } = options
  // A full path: TMPDIR may be relative, and a helper's session starts from another folder.
  const dir = realpathSync(mkdtempSync(join(options.parent, 'vajra-delegate-')))
  chmodSync(dir, 0o700)
  const results = join(dir, 'results')
  mkdirSync(results, { mode: 0o700 })
  const published = new Set<string>()
  const sockets = new Set<Socket>()

  const stateAnswer = (id: string, state: State): Answer => {
    if (state.state !== 'ended') return { ok: true, id, state: state.state }
    return { ok: true, id, state: 'ended', outcome: state.outcome, ...(published.has(id) ? { folder: `${DELEGATE_DIR}/results/${id}` } : {}) }
  }

  const answer = async (request: Record<string, unknown>, gone: AbortSignal): Promise<Answer> => {
    if (request.op === 'ceiling') return ceilingAnswer(desk.ceiling())
    if (request.op === 'start') {
      const submitted = await desk.submit(request.request)
      return 'refused' in submitted ? { ok: false, error: submitted.refused } : { ok: true, ...submitted }
    }
    if (request.op !== 'wait' && request.op !== 'stop') return { ok: false, error: 'unknown request' }
    const id = request.id
    if (typeof id !== 'string' || !ID.test(id)) return { ok: false, error: 'that is not a helper id' }
    if (request.op === 'stop') return desk.stop(id) ? { ok: true, id } : { ok: false, error: 'no running or waiting helper has that id' }
    const state = await desk.wait(id, MAX_WAIT_MS, gone)
    return state === null ? { ok: false, error: 'no helper has that id' } : stateAnswer(id, state)
  }

  const server = createServer(socket => {
    sockets.add(socket)
    const gone = new AbortController()
    socket.on('close', () => { sockets.delete(socket); gone.abort() })
    socket.on('error', () => {})
    const reply = (value: Answer): void => { if (!socket.destroyed) socket.end(`${JSON.stringify(value)}\n`) }
    // Time runs from the connection, not from the last byte, so a request sent a byte at a time cannot hold a place.
    const timer = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS)
    socket.on('close', () => clearTimeout(timer))
    const chunks: Buffer[] = []
    let size = 0
    socket.on('data', function take(chunk: Buffer) {
      const end = chunk.indexOf(0x0a)
      size += end < 0 ? chunk.length : end
      if (size > MAX_LINE_BYTES) {
        socket.removeListener('data', take)
        clearTimeout(timer)
        return reply({ ok: false, error: 'the request is too large' })
      }
      chunks.push(end < 0 ? chunk : chunk.subarray(0, end))
      if (end < 0) return
      socket.removeListener('data', take)
      socket.resume()
      clearTimeout(timer)
      let request: unknown
      try { request = JSON.parse(Buffer.concat(chunks).toString('utf-8')) } catch { return reply({ ok: false, error: 'the request is not valid JSON' }) }
      if (typeof request !== 'object' || request === null || Array.isArray(request)) return reply({ ok: false, error: 'the request must be an object' })
      answer(request as Record<string, unknown>, gone.signal).then(reply, () => reply({ ok: false, error: 'the request could not be handled' }))
    })
  })
  server.maxConnections = MAX_CONNECTIONS
  server.on('error', () => {})
  const socketPath = join(dir, 'ask.sock')
  // The socket exists as soon as listen returns, so its mode is set before anything else runs. If it could not be made, there is no delegation.
  server.listen(socketPath)
  chmodSync(socketPath, 0o600)

  return {
    dir,
    publish: (id, files) => {
      if (!ID.test(id)) throw new Error('not a helper id')
      const folder = join(results, id)
      mkdirSync(folder, { mode: 0o700 })
      try {
        writeFileSync(join(folder, 'summary.txt'), files.summary, { mode: 0o600, flag: 'wx' })
        writeFileSync(join(folder, 'changes.patch'), files.patch, { mode: 0o600, flag: 'wx' })
      } catch (error) {
        rmSync(folder, { recursive: true, force: true })
        throw error
      }
      published.add(id)
    },
    forget: () => {
      for (const id of readdirSync(results)) rmSync(join(results, id), { recursive: true, force: true })
      published.clear()
    },
    close: () => {
      server.close()
      for (const socket of sockets) socket.destroy()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
