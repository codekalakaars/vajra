import { basename } from 'node:path'
import type { ActivityEvent, FileOp, Zone } from './events.js'
import { networkAllowCommand } from '../guard/network-policy.js'

/** What a session's events add up to, in the shape the `vajra activity` commands print. */

export interface CommandSummary {
  /** The program, by file name, with how many times it ran. */
  programs: { name: string; count: number }[]
  /** Distinct command lines in first-seen order. */
  lines: string[]
  total: number
}

export interface HostSummary {
  host: string
  port: number
  allowed: number
  denied: number
  failed: number
  /** The first refusal's own reason, in the proxy's full words, when the host was refused or failed; absent for a host only allowed. */
  reason?: string
}

export interface FileAttemptSummary {
  zone: Zone
  /** Paths grouped by operation, first-seen order, each path once. */
  byOp: Partial<Record<FileOp, string[]>>
  /** Paths that did not exist in the view: the attempt failed with ENOENT. */
  notInView: string[]
}

export interface Summary {
  commands: CommandSummary
  hosts: HostSummary[]
  changes: { created: string[]; modified: string[]; deleted: string[] }
  attempts: FileAttemptSummary[]
  notes: string[]
}

export function summarize(events: readonly ActivityEvent[]): Summary {
  const programCounts = new Map<string, number>()
  const lines: string[] = []
  const seenLines = new Set<string>()
  let total = 0
  const hostMap = new Map<string, HostSummary>()
  const changes = { created: [] as string[], modified: [] as string[], deleted: [] as string[] }
  const attempts = new Map<Zone, { byOp: Map<FileOp, Set<string>>; notInView: Set<string> }>()
  const notes: string[] = []

  for (const event of events) {
    if (event.kind === 'exec') {
      total++
      const program = basename(event.argv[0] ?? '?')
      programCounts.set(program, (programCounts.get(program) ?? 0) + 1)
      const line = event.argv.join(' ')
      if (!seenLines.has(line)) { seenLines.add(line); lines.push(line) }
    } else if (event.kind === 'net') {
      const key = `${event.host}:${event.port}`
      let host = hostMap.get(key)
      if (host === undefined) { host = { host: event.host, port: event.port, allowed: 0, denied: 0, failed: 0 }; hostMap.set(key, host) }
      // A tally carries the whole count for a repeated target; its first sighting was written separately,
      // so the tally replaces rather than adds to that one.
      if (event.tally === true) host[event.outcome] = Math.max(host[event.outcome], event.count ?? 0)
      else host[event.outcome] += 1
      // The first refusal's reason is the one the summary and listings shorten onto their
      // one line; later sightings of the same target carry the same words.
      if (host.reason === undefined && event.outcome !== 'allowed' && typeof event.reason === 'string' && event.reason !== '') host.reason = event.reason
    } else if (event.kind === 'change') {
      changes[event.op].push(event.path)
    } else if (event.kind === 'file') {
      let zone = attempts.get(event.zone)
      if (zone === undefined) { zone = { byOp: new Map(), notInView: new Set() }; attempts.set(event.zone, zone) }
      let paths = zone.byOp.get(event.op)
      if (paths === undefined) { paths = new Set(); zone.byOp.set(event.op, paths) }
      paths.add(event.path)
      if (event.inView === false) zone.notInView.add(event.path)
    } else if (event.kind === 'note') {
      if (!notes.includes(event.text)) notes.push(event.text)
    }
  }

  return {
    commands: {
      programs: [...programCounts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      lines,
      total,
    },
    hosts: [...hostMap.values()].sort((a, b) => a.host.localeCompare(b.host) || a.port - b.port),
    changes,
    attempts: [...attempts.entries()].map(([zone, value]) => ({
      zone,
      byOp: Object.fromEntries([...value.byOp.entries()].map(([op, paths]) => [op, [...paths]])) as Partial<Record<FileOp, string[]>>,
      notInView: [...value.notInView],
    })),
    notes,
  }
}

export interface Suggestion {
  /** Why this is offered, in one sentence. */
  why: string
  /** A command or snippet the developer can run or paste, or null for advice only. */
  command: string | null
}

/**
 * Settings worth considering after a session. Every suggestion is a starting point to review, not an
 * instruction: the record says what the agent did, not what it should have been allowed to do.
 */
export function suggest(summary: Summary, agent: string | null, network: 'open' | 'restricted' | 'learning'): Suggestion[] {
  const out: Suggestion[] = []
  const who = agent ?? 'default'
  const denied = summary.hosts.filter(host => host.denied > 0)
  for (const host of denied) {
    out.push({
      why: `${host.host}:${host.port} was refused ${host.denied} time${host.denied === 1 ? '' : 's'}. If the agent needs it, add exactly that host (the command adds it to the restricted default); if not, leave it denied.`,
      command: networkAllowCommand(who, `${host.host}:${host.port}`),
    })
  }
  const reached = summary.hosts.filter(host => host.allowed > 0)
  if (network === 'learning' && reached.length > 0) {
    out.push({
      why: `This was a learning run: ${reached.length === 1 ? 'this host is' : `these ${reached.length} hosts are`} what the agent used. Restrict it to exactly ${reached.length === 1 ? 'it' : 'them'} once you have reviewed the list.`,
      command: reached.map(host => networkAllowCommand(who, `${host.host}:${host.port}`)).join('\n'),
    })
  }
  if (network === 'open') {
    out.push({
      why: 'The network was open, so hosts were not recorded. Run once with --learn-network to see which hosts this agent needs, then restrict it.',
      command: agent === null ? 'vajra run --learn-network --agent <agent> -- <command>' : `vajra --learn-network ${agent === 'antigravity' ? 'agy' : agent}`,
    })
  }
  const changedDirs = new Map<string, number>()
  for (const path of [...summary.changes.created, ...summary.changes.modified, ...summary.changes.deleted]) {
    const top = path.includes('/') ? `${path.split('/')[0]}/` : '(project root)'
    changedDirs.set(top, (changedDirs.get(top) ?? 0) + 1)
  }
  if (changedDirs.size > 0) {
    const list = [...changedDirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([dir, count]) => `${dir} (${count})`).join(', ')
    out.push({ why: `The agent changed files in: ${list}. Those folders need write rights; make sure each one is intended.`, command: null })
  }
  const outside = summary.attempts.find(attempt => attempt.zone === 'outside')
  if (outside !== undefined) {
    const reads = outside.byOp.read ?? []
    const hidden = outside.notInView
    if (hidden.length > 0) out.push({ why: `The agent tried paths that are not in the view (${hidden.slice(0, 5).join(', ')}${hidden.length > 5 ? ', …' : ''}). They are hidden on purpose; grant one only if the agent really needs it.`, command: null })
    else if (reads.length > 0) out.push({ why: `The agent read outside the project: ${reads.slice(0, 5).join(', ')}${reads.length > 5 ? ', …' : ''}.`, command: null })
  }
  return out
}
