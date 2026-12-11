import { displaySafe } from '../cli/display.js'
import { shortNetworkReason } from '../guard/network-policy.js'
import type { FinishedActivity } from './session.js'
import { deniedFileAttempts, suggest } from './summary.js'

/**
 * The short lines printed when a session ends, from what `finishActivity`
 * already computed. At most two lines: one summary line (files changed,
 * hosts refused, and file attempts the session's policy evaluation denied,
 * each part only when it happened), and — only when something was refused
 * or denied and the run did not succeed — one suggestion line. Nothing at
 * all when the session changed nothing, nothing was refused and nothing
 * was denied, so a quiet session stays quiet.
 */

// A name in the summary is evidence, not a full listing: bound each one so a
// long path cannot push the line off the terminal, and say how many were cut.
const MAX_SHOWN = 3
const MAX_NAME = 48

function preview(value: string): string {
  const trimmed = value.length > MAX_NAME ? `${value.slice(0, MAX_NAME - 1)}…` : value
  // File and host names are agent-controlled: shown through displaySafe so a
  // control character or newline in one is visible text, never a forged line.
  return displaySafe(trimmed)
}

function shown(names: readonly string[]): string {
  const visible = names.slice(0, MAX_SHOWN).map(preview)
  if (names.length > visible.length) visible.push(`… +${names.length - visible.length} more`)
  return visible.join(', ')
}

/** Format the session-end summary. Pure and total: the caller prints the lines and treats any failure as non-fatal. */
export function sessionSummaryLines(finished: FinishedActivity): string[] {
  const { summary } = finished
  const changed = [...summary.changes.created, ...summary.changes.modified, ...summary.changes.deleted]
  const refused = summary.hosts.filter(host => host.denied > 0)
  const denied = deniedFileAttempts(summary)
  const deniedTotal = denied.reduce((sum, entry) => sum + entry.count, 0)
  // A kernel process-limit hit (forks refused with EAGAIN at pids.max) is a note in the record; it
  // earns its place on the summary line even when nothing else happened, because the session
  // visibly failed to fork and the remedy names the setting.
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
    // The reason rides on the same line when every refused host shares the
    // first one's, so the line says what and why together; mixed reasons
    // keep the line to the hosts and leave each reason to the record.
    const reasons = new Set(refused.map(host => host.reason === undefined ? '' : shortNetworkReason(host.reason)))
    const reason = reasons.size === 1 && refused[0]?.reason !== undefined ? ` — ${preview([...reasons][0] ?? '')}` : ''
    parts.push(`${refused.length} host${refused.length === 1 ? '' : 's'} refused (${shown(refused.map(host => `${host.host}:${host.port}`))}${reason})`)
  }
  if (denied.length > 0) {
    // The counts are policy evaluations, named as such: the tracer saw the
    // attempts, and the session's policy model judged them (see
    // activity/file-denials.ts). Paths shown get more, in the record.
    parts.push(`${deniedTotal} denied file attempt${deniedTotal === 1 ? '' : 's'} by policy evaluation (${shown(denied.map(entry => entry.path))})`)
  }
  if (limitHitPart !== null) parts.push(limitHitPart)
  parts.push('see vajra activity show last')
  // The name is recorded text like the file and host names below: shown
  // through preview()/displaySafe, so a hostile one cannot forge a line.
  const label = finished.name ? ` ${preview(finished.name)}` : ''
  const lines = [`vajra: session${label}: ${parts.join('; ')}`]

  // After a run that succeeded, the refusals did not stop it: an agent's telemetry or an optional service is the
  // usual case, and suggesting to open one would only widen the allowlist for nothing. Say that instead.
  if (refused.length > 0 && finished.exitCode === 0) {
    lines.push('vajra: the run succeeded without them, so nothing needs allowing; allow one only if the agent lacked something')
  } else if (refused.length > 0) {
    // The first refusal's own suggestion is the useful one: it is the exact
    // `vajra config set … network.allow …` command for that host, taken from
    // suggest() rather than reworded here, so the two cannot disagree.
    const first = refused[0] as (typeof refused)[number]
    const picked = suggest(summary, finished.agent, finished.network)
      .find(item => item.command !== null && item.command.includes('network.allow') && item.command.includes(`${first.host}:${first.port}`))
    if (picked?.command !== undefined && picked.command !== null) {
      // A suggestion command is one line for a refused host; take its first
      // line only, so a multi-line command can never add lines past the cap.
      lines.push(`vajra: suggestion: ${displaySafe(picked.command.split('\n')[0] ?? '')}`)
    }
  } else if (denied.length > 0 && finished.exitCode !== 0) {
    // No refused host took the suggestion line. The first denial's own fix
    // is the useful one, bounded to one line like the host suggestion.
    const first = denied[0]!
    lines.push(`vajra: suggestion: ${displaySafe(first.fix.split('\n')[0] ?? '').slice(0, 240)}`)
  }
  return lines.slice(0, 4)
}
