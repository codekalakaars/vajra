import { hasGrants, type PermissionRecord, type PermissionRevision } from './permissions-db.js'
import type { KnownSession } from './permissions-select.js'
import { SETTINGS, SOURCE_TEXT, isSettingName, settingText, type SettingSource } from '../settings/registry.js'

// Recorded names and paths come from the project and the command line, so they are untrusted: the caller says how to make them safe.
export function describePermissions(record: PermissionRecord, safe: (text: string) => string): string[] {
  const list = (items: readonly string[]): string => (items.length === 0 ? 'none' : items.map(safe).join(', '))
  const { overrides, view, network, env, kernel, consent } = record
  return [
    `rules from ${safe(record.policySource)} · git ${record.git} · env ${env.mode}`,
    ...(record.userConfig === undefined ? [] : [`user configuration: ${safe(record.userConfig)}`]),
    ...settingsLines(record, safe),
    `writable: ${list(view.writable)}`,
    `new files allowed in: ${list(view.creatable)}`,
    `hidden: ${list(view.hidden)}`,
    `network: ${network.mode}${network.mode === 'open' ? '' : `: ${list(network.hosts)}`}`,
    ...(network.loopback?.length ? [`host loopback: ${list(network.loopback)}`] : []),
    ...(network.published?.length ? [`published ports: ${network.published.join(', ')}`] : []),
    ...commandLines(record, safe),
    `outside the project, read: ${list(kernel.readOnly)}`,
    `outside the project, read and write: ${list(kernel.readWrite)}`,
    `tool cache: ${safe(kernel.cache)}`,
    hasGrants(overrides) || overrides.network !== null || overrides.git !== null || overrides.from !== null
      ? `given for this session: ${[
          ...overrides.allowWrite.map(path => `--allow-write ${safe(path)}`),
          ...overrides.allowDelete.map(path => `--allow-delete ${safe(path)}`),
          ...overrides.denyRead.map(path => `--deny-read ${safe(path)}`),
          ...(overrides.network === null ? [] : [`--network ${overrides.network}`]),
          ...(overrides.git === null ? [] : [`--git ${overrides.git}`]),
          ...(overrides.from === null ? [] : [`--permissions-from ${safe(overrides.from)}`]),
        ].join(' ')}`
      : 'given for this session: nothing',
    ...(record.clipboard === undefined ? [] : [`clipboard images: ${record.clipboard.images ? 'on (the session can be given an image you copy; each one is noted in the activity record)' : 'off'}`]),
    ...(consent.looser.length > 0 ? [`looser than the defaults: ${list(consent.looser)} (${consent.trusted ? 'you had trusted this file' : 'not applied'})`] : []),
    ...record.ignored.map(line => `ignored: ${safe(line.replace(/^vajra: ignored /, ''))}`),
  ]
}

function commandLines(record: PermissionRecord, safe: (text: string) => string): string[] {
  if (!Array.isArray(record.commands)) return []
  const of = (effect: string): string => record.commands!.filter(rule => rule.effect === effect).map(rule => `${safe(String(rule.rule))}${rule.source === 'built-in' ? '' : ` (${safe(String(rule.source))})`}`).sort().join(', ')
  return [`blocked commands: ${of('block') || 'none'}`, ...(of('allow') === '' ? [] : [`allowed commands: ${of('allow')}`])]
}

// Every setting that was not simply its built-in value, with the layer that decided it. The record's own words are checked
// against this build's registry (a newer record may hold a setting this one does not know) and printed through `safe`.
function settingsLines(record: PermissionRecord, safe: (text: string) => string): string[] {
  const held = record.settings
  if (held === undefined || typeof held !== 'object' || held === null) return []
  const parts: string[] = []
  for (const def of SETTINGS) {
    const entry = held[def.name]
    if (entry === undefined || entry === null || typeof entry !== 'object' || entry.source === 'builtIn') continue
    if (typeof entry.value !== 'string' && typeof entry.value !== 'boolean') continue
    parts.push(`${def.name} ${safe(settingText(entry.value))} (${entry.source in SOURCE_TEXT ? SOURCE_TEXT[entry.source as SettingSource] : safe(String(entry.source))})`)
  }
  const unknown = Object.keys(held).filter(name => !isSettingName(name)).length
  return [`settings: ${parts.length === 0 ? 'all built-in' : parts.join(', ')}${unknown > 0 ? ` (+${unknown} this version does not know)` : ''}`]
}

// When each revision was in force: from its own time to the next revision, or to the end of the session. Nothing
// is claimed for a session that never started, and a revision stamped after the end is marked as not in force.
export interface RevisionWindow {
  revision: number
  from: number
  until: number | null
  inForce: boolean
  note: string | null
}

export function revisionWindows(revisions: readonly PermissionRevision[], session: KnownSession): RevisionWindow[] {
  const ended = session.end === 'ended' ? session.endedAt : null
  return revisions.map((row, index) => {
    const next = revisions[index + 1]?.recordedAt ?? null
    const afterEnd = ended !== null && row.recordedAt > ended
    const inForce = session.end !== 'not-started' && !afterEnd
    return {
      revision: row.revision,
      from: row.recordedAt,
      until: !inForce ? null : next !== null && ended !== null ? Math.min(next, ended) : next ?? ended,
      inForce,
      note: session.end === 'not-started' ? 'the session never started, so these were not in force' : afterEnd ? 'recorded after the session ended, so not in force' : null,
    }
  })
}

const stamp = (at: number): string => new Date(at).toISOString()

export function describeSessionHeader(session: KnownSession, safe: (text: string) => string): string[] {
  const end = session.end === 'not-started' ? 'never started'
    : session.endedAt !== null ? `ended ${stamp(session.endedAt)}${session.exitCode === null ? '' : `, exit code ${session.exitCode}`}`
      : 'end not recorded (it may still be running)'
  return [
    `project ${session.project === null ? 'unknown' : safe(session.project)}`,
    `${session.end === 'not-started' ? 'recorded' : 'started'} ${stamp(session.startedAt)} · ${end}`,
    `activity record: ${session.hasActivity ? 'kept' : 'none (permissions only)'}`,
  ]
}
