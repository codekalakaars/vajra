import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isValidDnsName, looksLikeIpLiteral } from '../network/address.js'
import type { NetworkDenial } from '../network/session.js'
import { NETWORK_PRESETS, parseNetworkPolicy, type NetworkMode, type NetworkPolicy } from '../guard/network-policy.js'
import { POLICY_FILE } from '../guard/project-policy.js'
import { checkedPolicyText, panelBaseNetwork, readPanelPolicyObject, RightsError, writePolicyFile, type PanelPreset } from './rights.js'

// Every save goes through validate-before-keep: write to a temporary name, rename into place, then check it the way a shell start would; if it cannot start, the old text is put back. The running shell is never touched; a restart applies the change.

export function modeConfirmation(mode: NetworkMode): string {
  return mode === 'restricted'
    ? "Switch to restricted networking: the shell will reach only the allowlist, tools that ignore the proxy variables will fail closed, and services on the host's 127.0.0.1 will stop working."
    : 'Switch to open networking: the network restriction is removed, the shell shares the host network again, and the allowlist is cleared.'
}

function networkObject(mode: NetworkMode, presets: readonly string[], allow: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { mode }
  if (presets.length > 0) out.presets = [...presets]
  if (allow.length > 0) out.allow = [...allow]
  return out
}

function readTop(projectRoot: string, preset: PanelPreset | undefined): Record<string, unknown> {
  const file = join(projectRoot, POLICY_FILE)
  const judged = checkedPolicyText(projectRoot)
  if (judged === null && !existsSync(file)) return readPanelPolicyObject(projectRoot, preset)
  let raw: unknown
  try {
    raw = JSON.parse(judged ?? readFileSync(file, 'utf-8'))
  } catch (error) {
    throw new RightsError(`the current policy is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new RightsError('the current policy is not a JSON object')
  }
  return raw as Record<string, unknown>
}

function networkOf(top: Record<string, unknown>): unknown {
  return top.network === undefined ? panelBaseNetwork() : top.network
}

// The list an edit starts from. When --network or the Settings tab restricts a session whose own policy is open, that list is not in the policy yet, so the one the session resolves to is written down with the edit.
function listToEdit(top: Record<string, unknown>, resolved: NetworkPolicy | null): NetworkPolicy {
  const own = parseNetworkPolicy(networkOf(top))
  return own.mode !== 'restricted' && resolved?.mode === 'restricted' ? resolved : own
}

// The same two edits worked out against a pending top instead of the file, for the per-session
// store: the caller replaces the store's policy with the returned top (which validates it), and
// a live allow addition is then applied to the running proxy by the session, with its durable
// permissions record, exactly as the file save below was applied before.
export function networkAllowTop(top: Record<string, unknown>, rawEntry: unknown, resolved: NetworkPolicy | null = null): { top: Record<string, unknown>; network: NetworkPolicy } {
  if (typeof rawEntry !== 'string') throw new RightsError('"host" must be a string')
  const entry = rawEntry
  const current = listToEdit(top, resolved)
  if (current.mode !== 'restricted') {
    throw new RightsError('the network is open, so there is no allowlist to add to. Switch the mode to restricted first')
  }
  if (current.allow.includes(entry)) throw new RightsError(`${JSON.stringify(entry)} is already in the allowlist`)
  parseNetworkPolicy({ mode: 'restricted', allow: [entry] })
  const nextNetwork = networkObject('restricted', current.presets, [...current.allow, entry])
  return { top: { ...top, version: 1, network: nextNetwork }, network: parseNetworkPolicy(nextNetwork) }
}

// A preset is a fixed list, so taking one of its hosts away replaces the preset with the hosts that are left.
export function networkRemoveTop(top: Record<string, unknown>, rawEntry: unknown, resolved: NetworkPolicy | null = null): { top: Record<string, unknown>; network: NetworkPolicy } {
  if (typeof rawEntry !== 'string') throw new RightsError('"host" must be a string')
  const current = listToEdit(top, resolved)
  if (current.mode !== 'restricted') {
    throw new RightsError('the network is open, so there is no allowlist to remove from. Switch the mode to restricted first')
  }
  if (!current.effective.includes(rawEntry)) throw new RightsError(`${JSON.stringify(rawEntry)} is not in the allowlist`)
  const holds = (preset: string): boolean => (NETWORK_PRESETS[preset] ?? []).includes(rawEntry)
  const presets = current.presets.filter(preset => !holds(preset))
  const covered = new Set(presets.flatMap(preset => [...(NETWORK_PRESETS[preset] ?? [])]))
  const left = current.presets.filter(holds).flatMap(preset => [...(NETWORK_PRESETS[preset] ?? [])]).filter(host => !covered.has(host))
  const allow = [...new Set([...current.allow, ...left])].filter(host => host !== rawEntry)
  const nextNetwork = networkObject('restricted', presets, allow)
  return { top: { ...top, version: 1, network: nextNetwork }, network: parseNetworkPolicy(nextNetwork) }
}

export function networkModeTop(top: Record<string, unknown>, rawMode: unknown, confirmation: unknown): { top: Record<string, unknown>; network: NetworkPolicy } {
  if (rawMode !== 'open' && rawMode !== 'restricted') throw new RightsError('"mode" must be "open" or "restricted"')
  const mode: NetworkMode = rawMode
  const expected = modeConfirmation(mode)
  if (confirmation !== expected) throw new RightsError(`the mode change was not confirmed. The confirmation text is: ${expected}`)

  let presets: string[] = []
  let allow: string[] = []
  try {
    const current = parseNetworkPolicy(networkOf(top))
    presets = [...current.presets]
    allow = [...current.allow]
  } catch {
  }
  const nextNetwork = mode === 'restricted' ? networkObject(mode, presets, allow) : { mode: 'open' }
  return { top: { ...top, version: 1, network: nextNetwork }, network: parseNetworkPolicy(nextNetwork) }
}

export function saveNetworkAllow(projectRoot: string, rawEntry: unknown, preset: PanelPreset | undefined = undefined): NetworkPolicy {
  const result = networkAllowTop(readTop(projectRoot, preset), rawEntry)
  writePolicyFile(projectRoot, result.top, preset)
  return result.network
}

export function saveNetworkRemove(projectRoot: string, rawEntry: unknown, preset: PanelPreset | undefined = undefined): NetworkPolicy {
  const result = networkRemoveTop(readTop(projectRoot, preset), rawEntry)
  writePolicyFile(projectRoot, result.top, preset)
  return result.network
}

export function saveNetworkMode(projectRoot: string, rawMode: unknown, confirmation: unknown, preset: PanelPreset | undefined = undefined): NetworkPolicy {
  const result = networkModeTop(readTop(projectRoot, preset), rawMode, confirmation)
  writePolicyFile(projectRoot, result.top, preset)
  return result.network
}

export function offerableTargets(denials: readonly NetworkDenial[]): Set<string> {
  const targets = new Set<string>()
  for (const denial of denials) {
    if (denial?.kind === 'failed') continue
    if (typeof denial?.host !== 'string' || denial.port !== 443) continue
    if (!isValidDnsName(denial.host) || looksLikeIpLiteral(denial.host)) continue
    targets.add(`${denial.host}:443`)
  }
  return targets
}

export interface DenialSummary {
  host: string
  port: number
  target: string
  kind: 'denied' | 'failed'
  reason: string
  count: number
  lastSeen: number
  offerable: boolean
}

// Everything here is data, never markup: a host name comes from a CONNECT request and may look like HTML, and a name the policy cannot accept is not offered for one click.
export function summariseDenials(denials: readonly NetworkDenial[]): DenialSummary[] {
  const byTarget = new Map<string, DenialSummary>()
  for (const denial of denials) {
    if (typeof denial !== 'object' || denial === null) continue
    const host = typeof denial.host === 'string' ? denial.host : ''
    const port = typeof denial.port === 'number' ? denial.port : 0
    const reason = typeof denial.reason === 'string' ? denial.reason : ''
    const at = typeof denial.at === 'number' && Number.isFinite(denial.at) ? denial.at : 0
    const kind = denial.kind === 'failed' ? 'failed' : 'denied'
    const target = host === '' ? `request:${reason}` : `${host}:${port}`
    const key = `${kind}:${target}`
    const existing = byTarget.get(key)
    if (existing !== undefined) {
      existing.count++
      existing.reason = reason
      existing.lastSeen = Math.max(existing.lastSeen, at)
      continue
    }
    byTarget.set(key, { host, port, target, kind, reason, count: 1, lastSeen: at, offerable: kind === 'denied' && port === 443 && isValidDnsName(host) && !looksLikeIpLiteral(host) })
  }
  return [...byTarget.values()].sort((a, b) => b.lastSeen - a.lastSeen)
}
