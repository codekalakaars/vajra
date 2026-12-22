import { PolicyFileError, describeValue } from './policy-error.js'
import { isValidDnsName, looksLikeIpLiteral } from '../network/address.js'
import { ECOSYSTEMS, type RegistryEntry } from '../ecosystems/index.js'

export { PolicyFileError }

export type NetworkMode = 'open' | 'restricted'

const MEASURED = 'docs/agent-hosts.md (measured in restricted mode with an empty allowlist)'

const AGENT_PRESET_DETAILS: Readonly<Record<string, readonly RegistryEntry[]>> = {
  'opencode-go': [
    { host: 'models.opencode.ai:443', status: 'measured', source: MEASURED },
    { host: 'opencode.ai:443', status: 'measured', source: MEASURED },
  ],
  anthropic: [
    { host: 'api.anthropic.com:443', status: 'measured', source: MEASURED },
    { host: 'platform.claude.com:443', status: 'documented', source: 'token endpoint https://platform.claude.com/v1/oauth/token in the installed claude binary (Claude Code 2.1.341)' },
  ],
  openai: [{ host: 'api.openai.com:443', status: 'measured', source: MEASURED }],
  chatgpt: [
    { host: 'chatgpt.com:443', status: 'measured', source: 'confined codex exec with a ChatGPT login (--learn-network, Codex 0.175.0)' },
    { host: 'auth.openai.com:443', status: 'documented', source: 'token endpoint https://auth.openai.com/oauth/token in the installed codex binary (0.175.0)' },
  ],
}

export const NETWORK_PRESET_DETAILS: Readonly<Record<string, readonly RegistryEntry[]>> = (() => {
  const details: Record<string, RegistryEntry[]> = {}
  for (const [name, entries] of Object.entries(AGENT_PRESET_DETAILS)) details[name] = [...entries]
  for (const ecosystem of ECOSYSTEMS) {
    if (ecosystem.preset === undefined) continue
    details[ecosystem.preset] = [...ecosystem.registries]
  }
  return details
})()

export const NETWORK_PRESETS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  Object.entries(NETWORK_PRESET_DETAILS).map(([name, entries]) => [name, entries.map(entry => entry.host)]),
)

export interface NetworkPolicy {
  mode: NetworkMode
  presets: string[]
  allow: string[]
  effective: string[]
}

const NETWORK_KEYS = new Set(['mode', 'presets', 'allow'])

export function networkAllowCommand(agent: string, target: string): string {
  return `vajra config set ${agent} network.allow ${target}`
}

export function networkAllowHint(agent: string, target: string): string {
  const aside = agent === '<agent>'
    ? ' (replace <agent> with the agent you use, such as claude; the command adds the host to that agent\'s restricted default)'
    : ' (adds the host to the restricted default)'
  return `to add ${target}: ${networkAllowCommand(agent, target)}${aside}; for this run only: --network open`
}

export function shortNetworkReason(reason: string): string {
  if (/add it to (?:the|this session's) network allowlist/.test(reason)) return 'not in the allowlist'
  if (/only TCP 443/.test(reason)) return 'only port 443 is permitted'
  if (/resolved to a loopback, private, link-local or special-use address/.test(reason)) return 'resolved to a blocked address'
  if (/IP-literal CONNECT targets/.test(reason)) return 'IP-literal targets are denied'
  if (/Could not resolve/.test(reason)) return 'could not resolve'
  if (/Could not connect/.test(reason)) return 'could not connect'
  if (/TLS handshake names (?!no |more |an )/.test(reason)) return 'the TLS handshake names another host'
  if (/connection limit/.test(reason)) return 'the proxy is at its connection limit'
  return reason.replace(/\.$/, '')
}

export function effectiveAllowList(network: Pick<NetworkPolicy, 'presets' | 'allow'>): string[] {
  const entries = new Set<string>()
  for (const preset of network.presets) {
    for (const entry of NETWORK_PRESETS[preset] ?? []) entries.add(entry)
  }
  for (const entry of network.allow) entries.add(entry)
  return [...entries].sort()
}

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
    if (!Object.hasOwn(NETWORK_PRESETS, entry)) {
      throw new PolicyFileError(`${label}: unknown network preset "${entry}"; valid presets are ${valid.join(', ')}`)
    }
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
