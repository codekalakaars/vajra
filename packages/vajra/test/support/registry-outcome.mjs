// What a failed real-network install says about a registry preset. Apart from the harness, so that it can be tested against the logs of real failures.

export function deniedHosts(stderr) {
  const seen = new Set()
  for (const match of String(stderr).matchAll(/network denied (\S+) \(([^)]*)\)/g)) seen.add(`${match[1]} (${match[2]})`)
  return [...seen]
}

export function unexpectedDenials(denials, presetHosts) {
  return denials.filter(line => {
    const host = line.split(' ')[0]
    if (host === 'request') return false
    return host !== 'example.com:443' && !presetHosts.has(host)
  })
}

const TRANSIENT_HTTP = /status code:?\s*(?:429|5\d\d)\b|HTTP\/[\d.]+\s+(?:429|5\d\d)\b|\b429\b[^\n]{0,80}Too Many Requests|Too Many Requests[^\n]{0,40}\b429\b|returned error:?\s*(?:429|5\d\d)\b/i
const BLOCKED_ADDRESS = 'resolved to a blocked address'
const TRANSIENT_PROXY_REASON = /^(?:resolved to a blocked address|could not resolve|could not connect|the proxy is at its connection limit)$/
// A registry answering 429 has rate-limited this machine's address. Vajra's
// proxy never sends that status, so the request got through, and the failed
// install says nothing about the preset either way.
const RATE_LIMITED = /status code:?\s*429\b|HTTP\/[\d.]+\s+429\b|\b429\b[^\n]{0,80}Too Many Requests|Too Many Requests[^\n]{0,40}\b429\b|returned error:?\s*429\b/i
// Hackage's index is several files that name each other's hashes, and its CDN keeps each for 60 seconds. Just after
// an update some are new and some old, and cabal gives up within seconds.
const MIXED_INDEX = /Invalid hash for <repo>\/\S+\.(?:json|tar\.gz)/

// The cases install fixed versions that Maven Central has and never removes, yet it has said for some seconds that they do not exist.
const CENTRAL_LOST_IT = /Could not find artifact \S+ in central \(|Could not find \S+:\S+:\S+\.\s+Searched in the following locations:\s+- https:\/\/repo\.maven\.apache\.org\//

export const MAX_ATTEMPTS = 3
export const RETRY_MS = 30_000
export const REGISTRY_RETRY_MS = 75_000

function refusals(denials, presetHosts) {
  return denials.flatMap(line => {
    const match = /^(\S+) \(([^)]*)\)$/.exec(line)
    return match !== null && presetHosts.has(match[1]) ? [{ host: match[1], reason: match[2] }] : []
  })
}

// The preset's hosts that this machine's own DNS sends to the machine itself. `lookup` gives the addresses of a name.
// Checked apart from Vajra's own list of blocked addresses, so a mistake in that list still fails the case.
export async function hostsSentHome(denials, presetHosts, lookup) {
  const found = []
  for (const { host, reason } of refusals(denials, presetHosts)) {
    if (reason !== BLOCKED_ADDRESS) continue
    const addresses = await lookup(host.replace(/:\d+$/, '')).catch(() => [])
    const own = addresses.find(address => /^127\.\d+\.\d+\.\d+$/.test(address) || address === '::1')
    if (own !== undefined) found.push(`${host} to ${own}`)
  }
  return found
}

// Only for an install that failed inside its preset: nothing else may be retried or excused.
export function afterFailedInstall({ attempt, stdout, stderr, denials, presetHosts, sentHome = [] }) {
  const output = `${stdout}\n${stderr}`
  if (sentHome.length > 0) return { step: 'skip', reason: `not verified: this machine's DNS sends ${sentHome.join(', ')}, the machine itself, which Vajra refuses as it should` }
  // The registry's own fault, and over soon: worth more than one try, but never excused.
  const fault = MIXED_INDEX.test(output) ? 'the package index changed during the download' : CENTRAL_LOST_IT.test(output) ? 'Maven Central said a package it has does not exist' : null
  if (fault !== null) return attempt < MAX_ATTEMPTS ? { step: 'retry', waitMs: REGISTRY_RETRY_MS, reason: fault } : { step: 'fail' }
  const transient = TRANSIENT_HTTP.test(output) || refusals(denials, presetHosts).some(({ reason }) => TRANSIENT_PROXY_REASON.test(reason))
  if (attempt === 1 && transient) return { step: 'retry', waitMs: RETRY_MS, reason: 'a transient registry/proxy signal' }
  if (RATE_LIMITED.test(output)) return { step: 'skip', reason: `not verified: the registry answered 429 Too Many Requests${attempt > 1 ? ', also after a retry' : ''}` }
  return { step: 'fail' }
}
