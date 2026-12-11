/**
 * What a pending policy change needs from the session that is running.
 *
 * A session's rights, environment and git access are fixed when it starts: Landlock cannot be widened or narrowed for a
 * running process, and the view's mounts are laid down once. So a change to those needs a restart. The network is
 * different: the egress proxy runs on the host, and the shell has no way to reach it, so an allowlist that only grows
 * can be handed to the running proxy and takes effect on the next connection. Everything the developer clicks "Allow"
 * for after a denial is of that kind, and it should not cost a restart.
 *
 * The comparison is on what the file says, with `network` set apart, plus the network each side really resolves to
 * (presets, ecosystems, the user's configuration), because that is what the proxy applies.
 */

export type ChangeKind = 'none' | 'live' | 'restart'

export interface ChangeReport {
  kind: ChangeKind
  /** Why a restart is needed, one short phrase each; empty unless `kind` is `restart`. */
  reasons: string[]
  /** Network entries the pending policy adds to what is running. Listed even when a restart is needed for something else. */
  added: string[]
}

export interface ChangeInput {
  /** The policy file text the session started from; empty when it started from an in-memory preset with no file. */
  appliedText: string
  /** The object an in-memory preset stands for, to compare against when the session started with no file. */
  appliedBaseline: () => Record<string, unknown>
  /** The policy file text now; empty when there is none. */
  pendingText: string
  /** The network the session runs, as resolved at its start. */
  appliedNetwork: { mode: string; effective: readonly string[] }
  /** The network a restart would run, resolved the same way. */
  pendingNetwork: { mode: string; effective: readonly string[] }
  /** False for a session whose proxy cannot take an addition (a learning session lets everything through already). */
  liveAllowed: boolean
}

/** Keys sorted at every level, so key order and whitespace in the file are never a difference. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

const KEY_REASONS: Record<string, string> = {
  default: 'rights changed (the project defaults)',
  paths: 'rights changed (a path rule)',
  git: 'git access changed',
  env: 'environment settings changed',
}

function parse(text: string, baseline: () => Record<string, unknown>): Record<string, unknown> {
  if (text === '') return baseline()
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object')
  return value as Record<string, unknown>
}

function show(hosts: readonly string[]): string {
  const shown = hosts.slice(0, 3).join(', ')
  return hosts.length > 3 ? `${shown} and ${hosts.length - 3} more` : shown
}

export function classifyChange(input: ChangeInput): ChangeReport {
  const added = input.pendingNetwork.effective.filter(host => !input.appliedNetwork.effective.includes(host))
  const removed = input.appliedNetwork.effective.filter(host => !input.pendingNetwork.effective.includes(host))

  let applied: Record<string, unknown>
  let pending: Record<string, unknown>
  try {
    applied = parse(input.appliedText, input.appliedBaseline)
    pending = parse(input.pendingText, input.appliedBaseline)
  } catch {
    return { kind: 'restart', reasons: ['the policy file could not be read'], added }
  }

  const reasons: string[] = []
  for (const key of new Set([...Object.keys(applied), ...Object.keys(pending)])) {
    if (key === 'network' || key === 'version') continue
    if (canonical(applied[key]) === canonical(pending[key])) continue
    reasons.push(KEY_REASONS[key] ?? `"${key}" changed`)
  }

  const modeChanged = input.appliedNetwork.mode !== input.pendingNetwork.mode
  if (modeChanged) reasons.push(`the network mode changed (${input.appliedNetwork.mode} to ${input.pendingNetwork.mode})`)
  else if (input.appliedNetwork.mode === 'restricted') {
    if (removed.length > 0) reasons.push(`a host was removed (${show(removed)}); an open connection to it would stay until the restart`)
    if (added.length > 0 && !input.liveAllowed) reasons.push(`a host was added (${show(added)}), and this session cannot take it live`)
  }

  if (reasons.length > 0) return { kind: 'restart', reasons, added }
  if (canonical(applied) === canonical(pending)) return { kind: 'none', reasons: [], added: [] }
  return { kind: 'live', reasons: [], added }
}
