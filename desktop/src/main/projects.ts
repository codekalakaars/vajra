// The projects in the sidebar: the folders the person opened, and what Vajra recorded in each.
// The history is Vajra's own; the app keeps only the list of folders.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute } from 'node:path'
import type { Watched } from './dashboard.js'
import { nothing, readSetup, type Setup } from './setup.js'

const MAX_OPENED = 100
const MAX_TITLE = 80

/** A terminal of the app, as the sidebar needs it. */
export interface OpenTerminal {
  key: number
  project: string
  title: string
  startedAt: number
  /** The record Vajra keeps of it, once known. */
  id: string | null
  exited: number | null
}

export interface SessionRow {
  /** Set while the app has a terminal for it. */
  key: number | null
  id: string | null
  title: string
  startedAt: number | null
  state: 'running' | 'ended' | 'stale'
  exitCode: number | null
  waiting: boolean
}

export interface ProjectRow {
  path: string
  name: string
  /** In the list because the person opened it, and not only because something runs or ran there. */
  opened: boolean
  running: number
  waiting: boolean
  sessions: SessionRow[]
}

const AGENT_TITLES: Record<string, string> = { claude: 'Claude Code', opencode: 'OpenCode', codex: 'Codex', shell: 'Shell' }

export function agentTitle(agent: string): string {
  return Object.hasOwn(AGENT_TITLES, agent) ? AGENT_TITLES[agent]! : agent
}

function shorten(text: string): string {
  return text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE - 1)}…` : text
}

/** The name given with --name, else the agent, else the command that ran. */
export function sessionTitle(session: Watched): string {
  const agent = session.agent !== null && Object.hasOwn(AGENT_TITLES, session.agent) ? session.agent : null
  const usual = session.project === null ? null : `${session.agent ?? 'shell'}@${basename(session.project)}`
  if (session.name !== null && session.name !== usual) return shorten(session.name)
  if (agent !== null) return agentTitle(agent)
  const command = session.command.join(' ').trim()
  return command === '' ? 'Shell' : shorten(command)
}

/** Sessions Vajra itself starts for helpers. They work in folders of its own, which are no projects. */
const FOR_HELPERS = /^(helper-[0-9a-f]{12}|codex-for-helpers|codex-check|codex-sign-in)$/

/** `listed` are the projects to show; `others` have records only, from sessions started elsewhere. */
export function groupProjects(opened: readonly string[], watched: readonly Watched[], terminals: readonly OpenTerminal[]): { listed: ProjectRow[]; others: ProjectRow[] } {
  const rows = new Map<string, SessionRow[]>(opened.map(path => [path, []]))
  const add = (path: string, row: SessionRow): void => { rows.set(path, [...rows.get(path) ?? [], row]) }
  const byId = new Map(watched.map(one => [one.id, one]))
  const mine = new Set<string>()
  for (const terminal of terminals) {
    if (terminal.id !== null) mine.add(terminal.id)
    const record = terminal.id === null ? undefined : byId.get(terminal.id)
    add(terminal.project, {
      key: terminal.key,
      id: terminal.id,
      title: record === undefined ? terminal.title : sessionTitle(record),
      startedAt: terminal.startedAt,
      state: terminal.exited === null ? 'running' : 'ended',
      exitCode: terminal.exited,
      waiting: terminal.exited === null && record?.waiting === true,
    })
  }
  for (const one of watched) {
    if (mine.has(one.id) || (one.name !== null && FOR_HELPERS.test(one.name))) continue
    const state = one.state === 'running' || one.state === 'stale' ? one.state : 'ended'
    add(one.project ?? '', { key: null, id: one.id, title: sessionTitle(one), startedAt: one.startedAt, state, exitCode: one.exitCode, waiting: one.waiting })
  }
  const newest = (row: SessionRow): number => row.startedAt ?? 0
  const all = [...rows].map(([path, sessions]): ProjectRow => ({
    path,
    name: path === '' ? 'Folder not recorded' : basename(path) || path,
    opened: opened.includes(path),
    running: sessions.filter(one => one.state === 'running').length,
    waiting: sessions.some(one => one.waiting),
    // What runs comes first, then the newest.
    sessions: sessions.sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || newest(b) - newest(a)),
  }))
  const inApp = new Set(terminals.map(one => one.project))
  const shown = (project: ProjectRow): boolean => project.opened || project.running > 0 || inApp.has(project.path)
  const last = (project: ProjectRow): number => Math.max(0, ...project.sessions.map(newest))
  return {
    listed: all.filter(shown),
    others: all.filter(project => !shown(project)).sort((a, b) => last(b) - last(a)),
  }
}

/** The folders the person opened, newest first, and the one last shown. Kept between runs. */
export class OpenedProjects {
  paths: string[] = []
  current: string | null = null
  /** Only for folders in the list. */
  private setups = new Map<string, Setup>()

  constructor(private readonly file: string) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf-8')) as { projects?: unknown; current?: unknown; setups?: unknown }
      const isPath = (one: unknown): one is string => typeof one === 'string' && isAbsolute(one)
      if (Array.isArray(saved.projects)) this.paths = [...new Set(saved.projects.filter(isPath))].slice(0, MAX_OPENED)
      if (isPath(saved.current) && this.paths.includes(saved.current)) this.current = saved.current
      if (typeof saved.setups === 'object' && saved.setups !== null) {
        for (const [path, setup] of Object.entries(saved.setups)) if (this.paths.includes(path)) this.setups.set(path, readSetup(setup))
      }
    } catch {}
  }

  /** Each of these answers whether it could be saved. */
  open(path: string): boolean {
    if (!this.paths.includes(path)) this.paths = [path, ...this.paths].slice(0, MAX_OPENED)
    this.current = path
    return this.save()
  }

  show(path: string | null): boolean {
    this.current = path
    return this.save()
  }

  setup(path: string): Setup {
    return this.setups.get(path) ?? nothing()
  }

  configure(path: string, setup: Setup): boolean {
    if (this.paths.includes(path)) this.setups.set(path, setup)
    return this.save()
  }

  /** Its setup goes with it: what was allowed once should not come back unasked. */
  forget(path: string): boolean {
    this.paths = this.paths.filter(one => one !== path)
    this.setups.delete(path)
    if (this.current === path) this.current = null
    return this.save()
  }

  private save(): boolean {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      // Whole or not at all: a half-written file would lose the list.
      writeFileSync(`${this.file}.new`, `${JSON.stringify({ projects: this.paths, current: this.current, setups: Object.fromEntries([...this.setups].filter(([path]) => this.paths.includes(path))) })}\n`, { mode: 0o600 })
      renameSync(`${this.file}.new`, this.file)
      return true
    } catch {
      return false
    }
  }
}
