// The existing dashboard, shown in the app. `vajra ui` serves it and prints its address with the
// sign-in token. The token stays in this process and in that one view: it is never logged, written
// down or given to a terminal.

import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import type { Programs } from './vajra.js'

export interface Address {
  origin: string
  url: string
  token: string
}

const LINE = /^vajra: dashboard(?: already running)?: (http:\/\/127\.0\.0\.1:(\d{1,5}))\/#([A-Za-z0-9_-]{20,128})\r?$/gm

/** The one loopback address the command announced, or null when it announced none or two different ones. */
export function parseAddress(output: string): Address | null {
  const found = new Map<string, Address>()
  for (const match of output.matchAll(LINE)) {
    const [, origin, port, token] = match as unknown as [string, string, string, string]
    if (Number(port) < 1 || Number(port) > 65535) return null
    const url = `${origin}/#${token}`
    found.set(url, { origin, url, token })
  }
  return found.size === 1 ? [...found.values()][0]! : null
}

export interface Dashboard {
  address: Address
  alive(): boolean
  stop(): void
  exited: Promise<void>
}

/**
 * The app's own dashboard. `--new` keeps it unrecorded, so its token is written nowhere, and keeps it
 * a child of the app, so the app knows the moment its port stops being its own.
 */
export function startDashboard(programs: Programs, env: Record<string, string>, home: string): Promise<Dashboard> {
  return new Promise((done, fail) => {
    // A port of its own, so sessions started in a terminal still get the usual one.
    const child = spawn(programs.vajra, ['ui', '--new', '--idle-exit', '600', '--port', String(randomInt(20000, 60000))], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let seen = ''
    let gone = false
    let settled = false
    let ended = (): void => {}
    const exited = new Promise<void>(end => { ended = end })
    // The message must not carry the command's output, which may hold the token.
    const giveUp = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill()
      fail(new Error('vajra ui did not give a dashboard address'))
    }
    const timer = setTimeout(giveUp, 20_000)
    const stopped = (): void => { gone = true; ended(); giveUp() }
    child.once('exit', stopped)
    child.once('error', stopped)
    const read = (chunk: Buffer): void => {
      if (settled) return
      seen = (seen + chunk.toString('utf-8')).slice(-8192)
      // Whole lines only: half a token would parse as a token.
      const address = parseAddress(seen.slice(0, seen.lastIndexOf('\n') + 1))
      if (address === null) return
      settled = true
      clearTimeout(timer)
      seen = ''
      done({ address, alive: () => !gone, stop: () => { child.kill('SIGTERM') }, exited })
    }
    // Read to the end so the child never blocks on a full pipe.
    child.stdout.on('data', read)
    child.stderr.on('data', read)
  })
}

export interface Watched {
  id: string
  pid: number | null
  state: string
  waiting: boolean
  overload: boolean
  project: string | null
  agent: string | null
  name: string | null
  command: string[]
  startedAt: number | null
  exitCode: number | null
}

/** The longest path Linux takes. */
const MAX_TEXT = 4096

export function readSessions(body: unknown): Watched[] {
  const list = (body as { sessions?: unknown } | null)?.sessions
  if (!Array.isArray(list)) return []
  return list.flatMap(entry => {
    const session = entry as Record<string, unknown> | null
    if (typeof session?.id !== 'string') return []
    const running = session.state === 'running'
    const text = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value.slice(0, MAX_TEXT) : null
    const started = typeof session.startedAt === 'string' ? Date.parse(session.startedAt) : NaN
    return [{
      id: session.id,
      pid: Number.isInteger(session.pid) ? session.pid as number : null,
      state: typeof session.state === 'string' ? session.state : '',
      waiting: running && session.helperWaiting === true,
      overload: running && typeof session.overload === 'object' && session.overload !== null,
      project: text(session.project),
      agent: text(session.agent),
      name: text(session.name),
      command: Array.isArray(session.command) ? session.command.filter((word): word is string => typeof word === 'string') : [],
      startedAt: Number.isFinite(started) ? started : null,
      exitCode: Number.isInteger(session.exitCode) ? session.exitCode as number : null,
    }]
  })
}

export async function fetchSessions(address: Address): Promise<Watched[]> {
  const response = await fetch(`${address.origin}/api/sessions`, {
    headers: { authorization: `Bearer ${address.token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error(`the dashboard answered ${response.status}`)
  return readSessions(await response.json())
}

/**
 * Shows one session in the dashboard page, by the same clicks a person would make on its list, which
 * the app hides because its own sidebar has it. Every release of the page ends a row's title in the id.
 */
export function showSessionScript(id: string): string {
  return `(id => {
    const find = () => [...document.querySelectorAll('#session-list .session')].find(row => row.title === id || row.title.endsWith(' \u00b7 ' + id))
    const press = name => document.getElementById(name)?.click()
    let row = find()
    if (row === undefined) {
      const back = document.getElementById('view-commands')?.getAttribute('aria-pressed') === 'true' ? 'view-commands' : 'view-sessions'
      press(back === 'view-commands' ? 'view-sessions' : 'view-commands')
      row = find()
      if (row === undefined) press(back)
    }
    if (row === undefined) return false
    if (!row.classList.contains('selected')) row.click()
    return true
  })(${JSON.stringify(id)})`
}

export type Alert = 'approval' | 'overload'

/** Counts what needs a person, and says each new thing once. Its words never come from a session. */
export class Attention {
  private waiting = new Set<string>()
  private overloaded = new Set<string>()

  update(sessions: readonly Pick<Watched, 'id' | 'waiting' | 'overload'>[]): { waiting: number; overloaded: number; fresh: Alert[] } {
    const waiting = new Set(sessions.filter(session => session.waiting).map(session => session.id))
    const overloaded = new Set(sessions.filter(session => session.overload).map(session => session.id))
    const fresh: Alert[] = []
    if ([...waiting].some(id => !this.waiting.has(id))) fresh.push('approval')
    if ([...overloaded].some(id => !this.overloaded.has(id))) fresh.push('overload')
    this.waiting = waiting
    this.overloaded = overloaded
    return { waiting: waiting.size, overloaded: overloaded.size, fresh }
  }
}

export const ALERTS: Record<Alert, { title: string; body: string }> = {
  approval: { title: 'Vajra: a session is waiting for you', body: 'A helper request needs your answer in the dashboard.' },
  overload: { title: 'Vajra: a session is using too much', body: 'Open the dashboard to see which one.' },
}
