// The existing dashboard, shown in the app. `vajra ui` starts it (or names the running one) and prints
// its address with the sign-in token. The token stays in this process and in that one view: it is
// never logged, written down or given to a terminal.

import { execFile } from 'node:child_process'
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

export function openDashboard(programs: Programs, env: Record<string, string>, home: string): Promise<Address> {
  return new Promise((done, fail) => {
    execFile(programs.vajra, ['ui', '--idle-exit', '600'], { cwd: home, env, timeout: 20_000 }, (error, stdout, stderr) => {
      const address = parseAddress(`${stderr}\n${stdout}`)
      // The message must not carry the command's output, which may hold the token.
      if (address === null) fail(new Error(`vajra ui did not give a dashboard address${error === null ? '' : ' and failed'}`))
      else done(address)
    })
  })
}

export interface Watched {
  id: string
  pid: number | null
  state: string
  waiting: boolean
  overload: boolean
}

export function readSessions(body: unknown): Watched[] {
  const list = (body as { sessions?: unknown } | null)?.sessions
  if (!Array.isArray(list)) return []
  return list.flatMap(entry => {
    const session = entry as Record<string, unknown> | null
    if (typeof session?.id !== 'string') return []
    const running = session.state === 'running'
    return [{
      id: session.id,
      pid: Number.isInteger(session.pid) ? session.pid as number : null,
      state: typeof session.state === 'string' ? session.state : '',
      waiting: running && session.helperWaiting === true,
      overload: running && typeof session.overload === 'object' && session.overload !== null,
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

export type Alert = 'approval' | 'overload'

/** Counts what needs a person, and says each new thing once. Its words never come from a session. */
export class Attention {
  private waiting = new Set<string>()
  private overloaded = new Set<string>()

  update(sessions: readonly Watched[]): { waiting: number; overloaded: number; fresh: Alert[] } {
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
