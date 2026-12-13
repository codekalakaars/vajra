import { displaySafe } from '../cli/display.js'
import { shortNetworkReason } from '../guard/network-policy.js'
import type { FinishedActivity } from './session.js'
import { deniedFileAttempts, suggest } from './summary.js'

const MAX_SHOWN = 3
const MAX_NAME = 48

function preview(value: string): string {
  const trimmed = value.length > MAX_NAME ? `${value.slice(0, MAX_NAME - 1)}…` : value
  return displaySafe(trimmed)
}

function shown(names: readonly string[]): string {
  const visible = names.slice(0, MAX_SHOWN).map(preview)
  if (names.length > visible.length) visible.push(`… +${names.length - visible.length} more`)
  return visible.join(', ')
}

export function sessionSummaryLines(finished: FinishedActivity): string[] {
  const { summary } = finished
  const changed = [...summary.changes.created, ...summary.changes.modified, ...summary.changes.deleted]
  const refused = summary.hosts.filter(host => host.denied > 0)
  const denied = deniedFileAttempts(summary)
  const deniedTotal = denied.reduce((sum, entry) => sum + entry.count, 0)
  const limitHit = summary.notes.find(note => note.startsWith('kernel process limit hit:'))
  const limitHitPart = (() => {
    if (limitHit === undefined) return null
    const match = /pids\.max (\d+)/.exec(limitHit)
    return match === null
      ? 'hit its kernel process limit (raise --max-processes or limits.maxProcesses)'
      : `hit its kernel process limit (pids.max ${match[1]}; raise --max-processes or limits.maxProcesses)`
  })()
  if (changed.length === 0 && refused.length === 0 && denied.length === 0 && limitHitPart === null) return []

  const parts: string[] = []
  if (changed.length > 0) {
    parts.push(`${changed.length} file${changed.length === 1 ? '' : 's'} changed (${shown(changed)})`)
  }
  if (refused.length > 0) {
    const reasons = new Set(refused.map(host => host.reason === undefined ? '' : shortNetworkReason(host.reason)))
    const reason = reasons.size === 1 && refused[0]?.reason !== undefined ? ` — ${preview([...reasons][0] ?? '')}` : ''
    parts.push(`${refused.length} host${refused.length === 1 ? '' : 's'} refused (${shown(refused.map(host => `${host.host}:${host.port}`))}${reason})`)
  }
  if (denied.length > 0) {
    // A recorded path is untrusted and usually absolute: show one inside the project in the same
    // short form as a changed file, and let shown() bound and sanitize whatever remains.
    const inProject = (path: string): string =>
      finished.project && path.startsWith(`${finished.project}/`) ? path.slice(finished.project.length + 1) : path
    parts.push(`${deniedTotal} denied file attempt${deniedTotal === 1 ? '' : 's'} by policy evaluation (${shown(denied.map(entry => inProject(entry.path)))})`)
  }
  if (limitHitPart !== null) parts.push(limitHitPart)
  parts.push('see vajra activity show last')
  const label = finished.name ? ` ${preview(finished.name)}` : ''
  const lines = [`vajra: session${label}: ${parts.join('; ')}`]

  if (refused.length > 0 && finished.exitCode === 0) {
    lines.push('vajra: the run succeeded without them, so nothing needs allowing; allow one only if the agent lacked something')
  } else if (refused.length > 0) {
    const first = refused[0] as (typeof refused)[number]
    const picked = suggest(summary, finished.agent, finished.network)
      .find(item => item.command !== null && item.command.includes('network.allow') && item.command.includes(`${first.host}:${first.port}`))
    if (picked?.command !== undefined && picked.command !== null) {
      lines.push(`vajra: suggestion: ${displaySafe(picked.command.split('\n')[0] ?? '')}`)
    }
  }
  // A denied file attempt is named with its fix even when the run went on to succeed (a shell
  // script's last command decides its exit code, so exit 0 says nothing about the earlier
  // attempt), and alongside a network suggestion when both happened. The fix is advice recorded
  // with the verdict: for a hidden or protected path it says to leave it or work outside the
  // shell, never to allow it.
  if (denied.length > 0) {
    const first = denied[0]!
    lines.push(`vajra: suggestion: ${displaySafe(first.fix.split('\n')[0] ?? '').slice(0, 240)}`)
  }
  return lines.slice(0, 4)
}
