// Rights, env and git access are fixed at start (Landlock cannot change for a running process and mounts are laid down once), so changes to them need a restart.
// Network alone can change live: the proxy runs on the host and the shell cannot reach it, so a changed allowlist can be handed to the running proxy. An added host works on the next connection, and removing one also closes its open connections.

export type ChangeKind = 'none' | 'live' | 'restart'

export interface ChangeReport {
  kind: ChangeKind
  reasons: string[]
  added: string[]
  removed?: string[]
}

export interface ChangeInput {
  appliedText: string
  appliedBaseline: () => Record<string, unknown>
  pendingText: string
  appliedNetwork: { mode: string; effective: readonly string[] }
  pendingNetwork: { mode: string; effective: readonly string[] }
  liveAllowed: boolean
}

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
    if (removed.length > 0 && !input.liveAllowed) reasons.push(`a host was removed (${show(removed)}), and this session cannot take it live`)
    if (added.length > 0 && !input.liveAllowed) reasons.push(`a host was added (${show(added)}), and this session cannot take it live`)
  }

  if (reasons.length > 0) return { kind: 'restart', reasons, added }
  if (canonical(applied) === canonical(pending)) return { kind: 'none', reasons: [], added: [] }
  return { kind: 'live', reasons: [], added, ...(removed.length > 0 ? { removed } : {}) }
}
