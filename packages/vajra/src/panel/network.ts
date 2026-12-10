import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isValidDnsName, looksLikeIpLiteral } from '../network/address.js'
import type { NetworkDenial } from '../network/session.js'
import { parseNetworkPolicy, type NetworkMode, type NetworkPolicy } from '../guard/network-policy.js'
import { POLICY_FILE } from '../guard/project-policy.js'
import { checkedPolicyText, panelBaseNetwork, readPanelPolicyObject, RightsError, writePolicyFile, type PanelPreset } from './rights.js'

/**
 * The control page's network section: adding an allowed `host:443`, switching between
 * open and restricted networking, and summarising the running proxy's denials.
 *
 * Every save goes through the same validate-before-keep path as a rights change: the
 * new file is written to a temporary name, renamed into place, then checked the way a
 * shell start would check it. If it cannot start, the old text is put back and the
 * reason is returned. The running shell is never touched; a restart applies the change.
 */

/**
 * The text a person must approve before the mode changes. It names what stops working,
 * because the mode switch is the one edit here that can break a running workflow.
 */
export function modeConfirmation(mode: NetworkMode): string {
  return mode === 'restricted'
    ? "Switch to restricted networking: the shell will reach only the allowlist, tools that ignore the proxy variables will fail closed, and services on the host's 127.0.0.1 will stop working."
    : 'Switch to open networking: the network restriction is removed, the shell shares the host network again, and the allowlist is cleared.'
}

/** The `network` object as the file writes it: only the keys that have content, in a stable order. */
function networkObject(mode: NetworkMode, presets: readonly string[], allow: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { mode }
  if (presets.length > 0) out.presets = [...presets]
  if (allow.length > 0) out.allow = [...allow]
  return out
}

/**
 * The object an edit starts from: the current file, or the running
 * in-memory preset when there is no file yet, so the file written keeps
 * the balanced rights and filtered env the session already has. A file
 * that is not a JSON object cannot be edited.
 */
function readTop(projectRoot: string, preset: PanelPreset | undefined): Record<string, unknown> {
  const file = join(projectRoot, POLICY_FILE)
  // Judged first, like every other read of the file on the page (see `checkedPolicyText`).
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

/**
 * The network an edit starts from. A file that wrote no `network` key runs with the default (docs/network-policy.md), and the
 * page shows that list as the applied one, so an edit adds to it: reading the missing key as the format's own "open" refused the
 * edit with a message that contradicted the page, and a switch to restricted wrote an empty allowlist, cutting the agent off
 * from its model API.
 */
function networkOf(top: Record<string, unknown>): unknown {
  return top.network === undefined ? panelBaseNetwork() : top.network
}

/**
 * Add one exact `host:443` to `network.allow`. The entry is validated by the same parser
 * the shell uses before anything is written, so an IP literal, another port, a wildcard,
 * uppercase or a duplicate is refused with its own reason and the file is untouched.
 */
export function saveNetworkAllow(projectRoot: string, rawEntry: unknown, preset: PanelPreset | undefined = undefined): NetworkPolicy {
  if (typeof rawEntry !== 'string') throw new RightsError('"host" must be a string')
  const entry = rawEntry
  const top = readTop(projectRoot, preset)
  // The on-disk policy decides: adding an allow entry while the file says open would make
  // the file unusable, so the mode has to be restricted first.
  const current = parseNetworkPolicy(networkOf(top))
  if (current.mode !== 'restricted') {
    throw new RightsError('the network is open, so there is no allowlist to add to. Switch the mode to restricted first')
  }
  if (current.allow.includes(entry)) throw new RightsError(`${JSON.stringify(entry)} is already in the allowlist`)
  // Parsed on its own first, so a refusal names the entry rather than an index in the list.
  parseNetworkPolicy({ mode: 'restricted', allow: [entry] })
  const nextNetwork = networkObject('restricted', current.presets, [...current.allow, entry])
  writePolicyFile(projectRoot, { ...top, version: 1, network: nextNetwork }, preset)
  return parseNetworkPolicy(nextNetwork)
}

/**
 * Switch `network.mode`. The exact confirmation text has to be sent back: a button that
 * silently changes the mode would break a running workflow with no stated consequence.
 * Open mode cannot carry presets or allow entries (the parser refuses it), so switching
 * to open clears them; switching to restricted keeps what is already listed.
 */
export function saveNetworkMode(projectRoot: string, rawMode: unknown, confirmation: unknown, preset: PanelPreset | undefined = undefined): NetworkPolicy {
  if (rawMode !== 'open' && rawMode !== 'restricted') throw new RightsError('"mode" must be "open" or "restricted"')
  const mode: NetworkMode = rawMode
  const expected = modeConfirmation(mode)
  if (confirmation !== expected) throw new RightsError(`the mode change was not confirmed. The confirmation text is: ${expected}`)

  const top = readTop(projectRoot, preset)
  let presets: string[] = []
  let allow: string[] = []
  try {
    const current = parseNetworkPolicy(networkOf(top))
    presets = [...current.presets]
    allow = [...current.allow]
  } catch {
    // The existing network key cannot start a shell. Replacing it is how the page fixes
    // that, so it does not block the mode change; the lists are rebuilt from empty.
  }
  const nextNetwork = mode === 'restricted' ? networkObject(mode, presets, allow) : { mode: 'open' }
  writePolicyFile(projectRoot, { ...top, version: 1, network: nextNetwork }, preset)
  return parseNetworkPolicy(nextNetwork)
}

/** The `host:443` targets from a denial log that can be offered an Allow button. */
export function offerableTargets(denials: readonly NetworkDenial[]): Set<string> {
  const targets = new Set<string>()
  for (const denial of denials) {
    // A failed entry is a host that policy already allowed and that could not be reached,
    // so allowlisting it again would only repeat "already in the allowlist". Only a policy
    // denial is offerable. An entry with no kind predates the distinction and was a denial.
    if (denial?.kind === 'failed') continue
    if (typeof denial?.host !== 'string' || denial.port !== 443) continue
    // The proxy reports valid names already lowercased; a log entry that is not a DNS
    // name (an IP literal, or something forged) has nothing the policy could accept.
    // `isValidDnsName` alone accepts 127.0.0.1, because that is a legal DNS spelling;
    // the policy refuses it as an IP literal, so the offer must too.
    if (!isValidDnsName(denial.host) || looksLikeIpLiteral(denial.host)) continue
    targets.add(`${denial.host}:443`)
  }
  return targets
}

/** One denial target, grouped so a retry is a count rather than another row. */
export interface DenialSummary {
  host: string
  port: number
  /** `host:port`, or `request:reason` when the proxy had no usable target (a malformed CONNECT or an IP literal). */
  target: string
  /**
   * Policy denial or upstream failure for an allowed host. The two are grouped separately
   * because the remedy differs: a denial may be allowlisted, a failure is already allowed.
   */
  kind: 'denied' | 'failed'
  reason: string
  count: number
  /** Milliseconds since the epoch of the most recent occurrence, or 0 when older data had none. */
  lastSeen: number
  /** True only for a denied, valid lowercase DNS name on port 443: the only entry an Allow button may send. */
  offerable: boolean
}

/**
 * Group the running proxy's bounded denial log for the page. Everything here is data,
 * never markup: a host name comes from a CONNECT request and may look like HTML, so the
 * page writes each field with `textContent`, and a name the policy cannot accept is not
 * offered for one click.
 */
export function summariseDenials(denials: readonly NetworkDenial[]): DenialSummary[] {
  const byTarget = new Map<string, DenialSummary>()
  for (const denial of denials) {
    if (typeof denial !== 'object' || denial === null) continue
    const host = typeof denial.host === 'string' ? denial.host : ''
    const port = typeof denial.port === 'number' ? denial.port : 0
    const reason = typeof denial.reason === 'string' ? denial.reason : ''
    const at = typeof denial.at === 'number' && Number.isFinite(denial.at) ? denial.at : 0
    // Missing kind predates the distinction, when this log held only policy refusals.
    const kind = denial.kind === 'failed' ? 'failed' : 'denied'
    const target = host === '' ? `request:${reason}` : `${host}:${port}`
    // Group by kind as well as target, so the same host refused by policy and later failing
    // upstream stays two rows with different remedies instead of merging into one.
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
