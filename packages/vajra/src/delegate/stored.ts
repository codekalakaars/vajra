import { describeValue } from '../guard/policy-error.js'
import { safe } from '../activity/sanitize.js'
import { helpsItsOwnKind, type AgentName } from '../guard/agents.js'
import { HELPER_ADAPTERS } from './adapters.js'
import { DelegateError, covers, isHidden, parseCeiling, type Ceiling } from './ceiling.js'
import type { ConfigView } from './shown.js'

// What the developer allows helpers in every session of one main agent, chosen in the dashboard and kept in the user configuration (agents.<main>.helpers) or for one project in vajra.db.
// A project's own choice replaces the general one whole. Two half-applied choices would be hard to read, and a project could not be switched on alone.

export const HELPER_MAINS = ['claude', 'opencode'] as const
export type HelperMain = (typeof HELPER_MAINS)[number]

export function isHelperMain(value: unknown): value is HelperMain {
  return (HELPER_MAINS as readonly unknown[]).includes(value)
}

// An agent of the same kind would share the main agent's own login and settings folder, writable by both, unless its helpers get a folder of their own.
export function helpersFor(main: HelperMain): AgentName[] {
  return (Object.keys(HELPER_ADAPTERS) as AgentName[]).filter(agent => agent !== main || helpsItsOwnKind(agent))
}

// `ceiling` is null while helpers are off. `kept` is the value as stored, so switching off does not lose the choices.
export interface HelperPolicy {
  ceiling: Ceiling | null
  kept: Record<string, unknown>
}

export function parseHelperPolicy(value: unknown, main: HelperMain): HelperPolicy {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new DelegateError(`helpers must be an object, not ${describeValue(value)}`)
  const { enabled, ...rest } = value as Record<string, unknown>
  if (typeof enabled !== 'boolean') throw new DelegateError(`helpers: "enabled" must be true or false, not ${describeValue(enabled)}`)
  if (Object.hasOwn(rest, 'version')) throw new DelegateError('helpers: unknown key "version"')
  // Checked while switched off too, so a mistake is found when it is made. Only a plain "off" may leave the rest out.
  if (!enabled && Object.keys(rest).length === 0) return { ceiling: null, kept: { enabled } }
  const ceiling = parseCeiling({ version: 1, ...rest }, { saved: true })
  for (const agent of ceiling.helpers.keys()) {
    if (!helpersFor(main).includes(agent)) throw new DelegateError(`helpers: ${agent} cannot help ${main}${agent === main ? ', because both would use the same login and settings folder' : ' yet'}; choose from ${helpersFor(main).join(', ')}`)
  }
  return { ceiling: enabled ? ceiling : null, kept: { enabled, ...rest } }
}

// What a new choice allows that the old one did not, in words the developer confirms. Empty when it only takes away.
export function widening(before: Ceiling | null, after: Ceiling | null): string[] {
  if (after === null) return []
  const out: string[] = []
  for (const [agent, models] of after.helpers) {
    const had = before?.helpers.get(agent) ?? []
    const added = models.filter(model => !had.includes(model))
    if (added.length > 0) out.push(`${agent} may help with ${added.join(', ')}`)
  }
  // Quoted, so that a name with a comma in it, or one that reads like these words, is not taken for something else.
  const named = (entries: readonly string[]): string => entries.map(entry => (entry === './' ? 'the whole project' : JSON.stringify(entry))).join(', ')
  const more = (what: string, now: readonly string[], had: readonly string[]): void => {
    const added = now.filter(entry => !had.some(have => covers(have, entry)))
    if (added.length > 0) out.push(`${what} ${named(added)}`)
  }
  more('helpers may read', after.read, before?.read ?? [])
  more('helpers may propose changes to', after.write, before?.write ?? [])
  const shown = (before?.hide ?? []).filter(entry => !isHidden(after.hide, entry))
  if (shown.length > 0) out.push(`no longer hidden: ${named(shown)}`)
  const hosts = after.hosts.filter(host => !(before?.hosts ?? []).includes(host))
  if (hosts.length > 0) out.push(`helpers may reach ${hosts.join(', ')}`)
  const limit = (what: string, now: number | undefined, had: number | undefined): void => {
    if (before !== null && (now === had || (now !== undefined && (had === undefined || now < had)))) return
    out.push(now === undefined ? `no limit on ${what}` : `up to ${now} ${what}`)
  }
  limit('minutes for each run', after.maxMinutes, before?.maxMinutes)
  limit('runs in a session', after.maxRuns, before?.maxRuns)
  limit('runs a day', after.maxRunsPerDay, before?.maxRunsPerDay)
  limit('minutes a day', after.maxMinutesPerDay, before?.maxMinutesPerDay)
  const atOnce = after.maxAtOnce ?? 1
  if (atOnce > (before?.maxAtOnce ?? 1)) out.push(`up to ${atOnce} helpers at once`)
  return out
}

// The sentence the developer must confirm, the same words on the page and in the check behind it. Null when nothing gets wider. It names where the choice applies, so a sentence confirmed for one project never saves it for another or for all.
export function wideningSentence(main: HelperMain, project: string | null, before: Ceiling | null, after: Ceiling | null): string | null {
  const parts = widening(before, after)
  if (parts.length === 0) return null
  // Said too, because a choice that hides less is another choice: otherwise one confirmed with these hidden could save one without.
  const hidden = after === null || after.hide.length === 0 ? '' : ` Never shown to them: ${after.hide.map(entry => JSON.stringify(entry)).join(', ')}.`
  return `Allow helpers for ${main} in ${project === null ? 'every project' : `the project ${safe(JSON.stringify(project))}`}: ${parts.join('; ')}.${hidden} What a helper reads goes to its model's provider and can come back to ${main}, its own login and saved conversations included.`
}

// Saved limits are for every session, also one the developer gave less: a helper then gets no more than the session itself. (A --delegate file is written for one session and may go beyond it, which is said at the start.)
export function withinSession(ceiling: Ceiling, own: ConfigView): Ceiling | null {
  if (!own.default.read) return null
  const denied = Object.entries(own.files).filter(([, rights]) => !rights.read).map(([path]) => path)
  return { ...ceiling, hide: [...new Set([...ceiling.hide, ...denied])] }
}
