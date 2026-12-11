import { PolicyFileError, describeValue } from './policy-error.js'
import { isValidDnsName, looksLikeIpLiteral } from '../network/address.js'
import { ECOSYSTEMS, type RegistryEntry } from '../ecosystems/index.js'

export { PolicyFileError }

/**
 * The optional `network` key in `.vajra.json`.
 *
 * This file parses and validates the policy. The shell applies it in
 * `network/session.ts`, `network/relay.ts`, `view/launch.ts` and `cli/shell-inner.ts`;
 * the effective list here is exactly what the egress proxy receives.
 */

export type NetworkMode = 'open' | 'restricted'

/**
 * Versioned, local preset data. Each preset names the hosts measured for
 * that agent in docs/agent-hosts.md: the model-API host, and for OpenCode
 * also the model-catalog host it contacts at startup. Login, telemetry and
 * product-service hosts are not included because their exact use has not been
 * verified; a developer who needs one writes it in `allow` explicitly.
 */
const MEASURED = 'docs/agent-hosts.md (measured in restricted mode with an empty allowlist)'

/**
 * Each agent preset host with how it is known. `measured`: seen in a confined run (docs/agent-hosts.md and
 * `--learn-network`). `documented`: the token-refresh endpoint named in the installed agent's own binary; a
 * signed-in agent refreshes its login there when the token expires, which a short measured run does not reach,
 * and a refusal there would end the session long after it started.
 */
const AGENT_PRESET_DETAILS: Readonly<Record<string, readonly RegistryEntry[]>> = {
  'opencode-go': [
    { host: 'models.opencode.ai:443', status: 'measured', source: MEASURED },
    { host: 'opencode.ai:443', status: 'measured', source: MEASURED },
  ],
  anthropic: [
    { host: 'api.anthropic.com:443', status: 'measured', source: MEASURED },
    { host: 'platform.claude.com:443', status: 'documented', source: 'token endpoint https://platform.claude.com/v1/oauth/token in the installed claude binary (Claude Code 2.1.341)' },
  ],
  // An API-key login talks to the OpenAI API.
  openai: [{ host: 'api.openai.com:443', status: 'measured', source: MEASURED }],
  // A ChatGPT login talks to ChatGPT's backend instead: measured with a confined `codex exec` (Codex 0.175.0,
  // `--learn-network`, 2026-12-11), and refreshes at OpenAI's auth host.
  chatgpt: [
    { host: 'chatgpt.com:443', status: 'measured', source: 'confined codex exec with a ChatGPT login (--learn-network, Codex 0.175.0)' },
    { host: 'auth.openai.com:443', status: 'documented', source: 'token endpoint https://auth.openai.com/oauth/token in the installed codex binary (0.175.0)' },
  ],
  // Measured only (docs/agent-hosts.md): confined `agy -p` and ACP startup with an
  // empty allowlist attempted just this host before stopping at sign-in. The model
  // API host was not reached in that state, so it is not in the preset; a developer
  // who is signed in adds the host Vajra reports, as for the other agents' login.
  antigravity: [
    { host: 'play.googleapis.com:443', status: 'measured', source: MEASURED },
    // The sign-in Vajra gives agy (file token storage: a URL, then a pasted code) exchanges the code here; without it
    // the first sign-in inside a restricted session fails. Its model API is not listed until a signed-in run measures it.
    { host: 'oauth2.googleapis.com:443', status: 'documented', source: 'token endpoint https://oauth2.googleapis.com/token in the installed agy binary (1.5.28)' },
  ],
}

/**
 * Every preset with the status of each host. Ecosystem presets are read from
 * the ecosystem table; the agent presets above are measured (docs/agent-hosts.md).
 * The control page and docs/ecosystems.md show this status; expansion into
 * NETWORK_PRESETS below stays exactly the old visible list shape.
 */
export const NETWORK_PRESET_DETAILS: Readonly<Record<string, readonly RegistryEntry[]>> = (() => {
  const details: Record<string, RegistryEntry[]> = {}
  for (const [name, entries] of Object.entries(AGENT_PRESET_DETAILS)) details[name] = [...entries]
  for (const ecosystem of ECOSYSTEMS) {
    if (ecosystem.preset === undefined) continue
    details[ecosystem.preset] = [...ecosystem.registries]
  }
  return details
})()

/**
 * Presets expanded into exact `host:443` entries: the agent presets above and
 * one preset per ecosystem that declares registries (npm, pypi, go, crates,
 * maven, gradle, nuget, packagist, rubygems, jsr). Local, visible, sorted by
 * the parser where it lists valid names; never fetched.
 */
export const NETWORK_PRESETS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  Object.entries(NETWORK_PRESET_DETAILS).map(([name, entries]) => [name, entries.map(entry => entry.host)]),
)

export interface NetworkPolicy {
  mode: NetworkMode
  /** The presets as written, without duplicates, in file order. */
  presets: string[]
  /** The exact `host:port` entries as written, in file order. */
  allow: string[]
  /** Presets expanded with `allow`, sorted and de-duplicated: what a shell would be allowed to reach. */
  effective: string[]
}

const NETWORK_KEYS = new Set(['mode', 'presets', 'allow'])

/** The one command that adds a host to the restricted network for good, in the user's own configuration. */
export function networkAllowCommand(agent: string, target: string): string {
  return `vajra config set ${agent} network.allow ${target}`
}

/**
 * The one hint text for adding a refused host, shared by the first-denial
 * line, `vajra why` and the activity suggestions, so every place says the
 * same thing: the command *adds* the host to the restricted default, which
 * the agent keeps (its model API is not lost by running it).
 */
export function networkAllowHint(agent: string, target: string): string {
  return `to add ${target}: ${networkAllowCommand(agent, target)} (adds the host to the restricted default); for this run only: --network open`
}

/**
 * A readable one-phrase form of a proxy denial reason, for the one line a
 * developer sees (the first-denial terminal line, the session-end summary,
 * `vajra activity show`, `vajra status`). The full sentence stays in the
 * activity record and on the control page; this only shortens the known
 * refusals and leaves any other reason's words, minus its final full stop.
 */
export function shortNetworkReason(reason: string): string {
  if (/add it to the network allowlist/.test(reason)) return 'not in the allowlist'
  if (/only TCP 443/.test(reason)) return 'only port 443 is permitted'
  if (/resolved to a loopback, private, link-local or special-use address/.test(reason)) return 'resolved to a blocked address'
  if (/IP-literal CONNECT targets/.test(reason)) return 'IP-literal targets are denied'
  if (/Could not resolve/.test(reason)) return 'could not resolve'
  if (/Could not connect/.test(reason)) return 'could not connect'
  if (/connection limit/.test(reason)) return 'the proxy is at its connection limit'
  return reason.replace(/\.$/, '')
}

/** The effective, sorted, de-duplicated list a later task prints or applies. */
export function effectiveAllowList(network: Pick<NetworkPolicy, 'presets' | 'allow'>): string[] {
  const entries = new Set<string>()
  for (const preset of network.presets) {
    for (const entry of NETWORK_PRESETS[preset] ?? []) entries.add(entry)
  }
  for (const entry of network.allow) entries.add(entry)
  return [...entries].sort()
}

/**
 * Parse a `network` key. `label` names the file the key came from in refusals
 * (`.vajra.json` for a project policy, the user config path for a user-level
 * one), so a refusal always names the file that is actually wrong.
 */
export function parseNetworkPolicy(value: unknown, label = '.vajra.json'): NetworkPolicy {
  if (value === undefined) return { mode: 'open', presets: [], allow: [], effective: [] }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PolicyFileError(`${label}: "network" must be an object`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!NETWORK_KEYS.has(key)) throw new PolicyFileError(`${label}: unknown key "${key}" in "network"`)
  }

  const rawMode = record.mode ?? 'open'
  if (rawMode !== 'open' && rawMode !== 'restricted') {
    throw new PolicyFileError(`${label}: "network.mode" must be "open" or "restricted", not ${describeValue(rawMode)}`)
  }
  const mode: NetworkMode = rawMode

  const presets = parsePresets(record.presets, label)
  const allow = parseAllow(record.allow, label)

  if (mode === 'open' && (presets.length > 0 || allow.length > 0)) {
    throw new PolicyFileError(`${label}: "network.mode" is "open", so "presets" and "allow" would look restrictive without restricting anything. Remove them or set "mode": "restricted"`)
  }

  const network: NetworkPolicy = { mode, presets, allow, effective: [] }
  network.effective = effectiveAllowList(network)
  return network
}

function parsePresets(value: unknown, label: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PolicyFileError(`${label}: "network.presets" must be an array of preset names`)
  const valid = Object.keys(NETWORK_PRESETS).sort()
  const out: string[] = []
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string') {
      throw new PolicyFileError(`${label}: "network.presets[${index}]" must be a string, not ${describeValue(entry)}`)
    }
    // `in` would accept inherited names such as "toString"; only own keys are presets.
    if (!Object.hasOwn(NETWORK_PRESETS, entry)) {
      throw new PolicyFileError(`${label}: unknown network preset "${entry}"; valid presets are ${valid.join(', ')}`)
    }
    // A repeated preset is the same permission twice; keep it out of the
    // visible list instead of making the developer remove a harmless repeat.
    if (!out.includes(entry)) out.push(entry)
  }
  return out
}

function parseAllow(value: unknown, label: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PolicyFileError(`${label}: "network.allow" must be an array of exact "host:port" strings`)
  const out: string[] = []
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string') {
      throw new PolicyFileError(`${label}: "network.allow[${index}]" must be a string, not ${describeValue(entry)}`)
    }
    validateEntry(entry, `network.allow[${index}]`, label)
    if (out.includes(entry)) {
      throw new PolicyFileError(`${label}: duplicate network allow entry "${entry}"; list each host:port once`)
    }
    out.push(entry)
  }
  return out
}

/** One exact, lowercase, ASCII `host:443` entry. No normalization: the file must say what is enforced. */
function validateEntry(entry: string, where: string, label: string): void {
  const fail = (rule: string): never => {
    throw new PolicyFileError(`${label}: ${where} "${entry}" ${rule}`)
  }
  if (entry === '') fail('is empty; write an exact "host:port" entry')
  if (entry.includes('://')) fail('must be "host:port", not a URL with a scheme')
  if (/[\\/?#]/.test(entry)) fail('must be "host:port", without a path, query or fragment')
  if (entry.includes('*')) fail('must not contain a wildcard; list each exact host:port')
  if (/[^\x20-\x7e]/.test(entry)) fail('must be ASCII; write the punycode form for an internationalized name')
  if (/[A-Z]/.test(entry)) fail('must be lowercase; write the name exactly as it is enforced')
  if (/\s/.test(entry)) fail('must not contain spaces')
  if (entry.startsWith('.')) fail('must not be a subdomain rule; write the exact host, without a leading dot')
  if (entry.includes('_')) fail('must not contain underscores; only letters, digits, hyphens and dots are names')
  if (entry.includes('@')) fail('must not contain userinfo or an at sign')
  if (entry.includes('[') || entry.includes(']') || (entry.match(/:/g) ?? []).length > 1) {
    fail('is an IPv6 or IP-literal target; use a DNS name, because the proxy resolves and checks the name')
  }

  const colon = entry.indexOf(':')
  if (colon < 0) fail('is missing its port; write "host:port"')
  const host = entry.slice(0, colon)
  const portText = entry.slice(colon + 1)
  if (host === '') fail('has an empty host name')
  if (portText === '') fail('is missing its port; write "host:port"')
  if (entry.indexOf(':', colon + 1) >= 0) fail('contains more than one colon; IPv6 literals are not allowed')
  if (!/^[0-9]+$/.test(portText)) fail('has a port that is not a number')
  if (/^0[0-9]+$/.test(portText)) fail('has a port with a leading zero')
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('has a port outside 1-65535')
  if (port !== 443) fail(`uses port ${port}; only port 443 is allowed in this version`)

  if (host.endsWith('.')) fail('must not end with a trailing dot; write the name without it')
  let normalized = host
  if (looksLikeIpLiteral(normalized)) fail('is an IP literal; use a DNS name, because the proxy resolves and checks the name')
  normalized = normalized.toLowerCase()
  if (!isValidDnsName(normalized)) {
    if (normalized.length > 253) fail('is longer than 253 characters')
    if (normalized.split('.').some(label => label.length > 63)) fail('has a label longer than 63 characters')
    fail('is not a valid lowercase DNS name; labels use letters, digits and hyphens, and cannot start or end with a hyphen')
  }
}
