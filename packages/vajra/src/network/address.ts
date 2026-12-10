/**
 * Address classification for the egress proxy and the network policy.
 *
 * One table, used by both: the proxy must refuse a name that resolves anywhere
 * private or special-use, and `.vajra.json` must refuse an IP literal in any
 * spelling without waiting for DNS. Failing closed matters more than accepting
 * an unusual but public name.
 */

/** Bytes of an IPv4 address, or null when `address` is not dotted decimal. */
function ipv4Bytes(address: string): number[] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const bytes: number[] = []
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part)) return null
    const value = Number(part)
    if (value > 255) return null
    bytes.push(value)
  }
  return bytes
}

/** Bytes of an IPv6 address, or null when it is not valid. */
function ipv6Bytes(address: string): number[] | null {
  let text = address.toLowerCase()
  const zone = text.indexOf('%')
  if (zone >= 0) text = text.slice(0, zone)
  if (!text.includes(':')) return null

  // An embedded IPv4 tail stands for two 16-bit groups.
  const lastColon = text.lastIndexOf(':')
  const last = text.slice(lastColon + 1)
  if (last.includes('.')) {
    const tail = ipv4Bytes(last)
    if (!tail) return null
    const high = ((tail[0] as number) << 8) | (tail[1] as number)
    const low = ((tail[2] as number) << 8) | (tail[3] as number)
    text = `${text.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`
  }

  const halves = text.split('::')
  if (halves.length > 2) return null
  const groups = (part: string): number[] | null => {
    if (part === '') return []
    const out: number[] = []
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null
      out.push(Number.parseInt(group, 16))
    }
    return out
  }
  const left = groups(halves[0])
  const right = halves.length === 2 ? groups(halves[1]) : []
  if (left === null || right === null) return null

  let values: number[]
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    values = [...left, ...new Array<number>(missing).fill(0), ...right]
  } else {
    if (left.length !== 8) return null
    values = left
  }

  const bytes: number[] = []
  for (const value of values) bytes.push(value >> 8, value & 0xff)
  return bytes
}

/** The IPv4 special-use ranges, checked in one place. */
function blockedIpv4(bytes: number[]): string | null {
  const [a, b, c] = bytes as [number, number, number, number]
  // 0.0.0.0/8: "this network" and the unspecified address.
  if (a === 0) return 'unspecified or this-network range'
  if (a === 10) return 'private range'
  if (a === 100 && b >= 64 && b <= 127) return 'carrier-grade NAT range'
  if (a === 127) return 'loopback range'
  if (a === 169 && b === 254) return 'link-local range'
  if (a === 172 && b >= 16 && b <= 31) return 'private range'
  // 192.0.0.0/24 and the documentation/relay rows inside 192.0.0.0/16.
  if (a === 192 && b === 0 && c === 0) return 'IETF protocol-assignment range'
  if (a === 192 && b === 0 && c === 2) return 'documentation range'
  if (a === 192 && b === 31 && c === 196) return 'AS112 protocol-assignment range'
  if (a === 192 && b === 52 && c === 193) return 'AMT protocol-assignment range'
  if (a === 192 && b === 88 && c === 99) return '6to4 relay range'
  if (a === 192 && b === 168) return 'private range'
  if (a === 192 && b === 175 && c === 48) return 'AS112 direct-delegation range'
  if (a === 198 && (b === 18 || b === 19)) return 'benchmarking range'
  if (a === 198 && b === 51 && c === 100) return 'documentation range'
  if (a === 203 && b === 0 && c === 113) return 'documentation range'
  if (a >= 224) return 'multicast or reserved range'
  return null
}

/** Why an IPv6 address is not public, or null when it is global unicast. */
function blockedIpv6(bytes: number[]): string | null {
  const [b0, b1, b2, b3] = bytes as [number, number, number, number]
  const allZero = bytes.every(byte => byte === 0)
  if (allZero) return 'unspecified address'
  if (bytes.slice(0, 15).every(byte => byte === 0) && bytes[15] === 1) return 'loopback range'

  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) addresses get the
  // IPv4 table, so ::ffff:127.0.0.1 and ::7f00:1 are both refused.
  if (bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return blockedIpv4(bytes.slice(12)) ?? null
  }
  if (bytes.slice(0, 12).every(byte => byte === 0)) {
    return blockedIpv4(bytes.slice(12)) ?? 'IPv4-compatible address'
  }

  // NAT64 well-known prefix (64:ff9b::/96) and the local-use NAT64 prefix.
  if (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b && bytes.slice(4, 12).every(byte => byte === 0)) {
    return blockedIpv4(bytes.slice(12)) ?? null
  }
  if (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b && bytes[4] === 0x00 && bytes[5] === 0x01) {
    return 'local-use translation range'
  }

  if (b0 === 0x01 && b1 === 0x00 && bytes.slice(2, 8).every(byte => byte === 0)) return 'discard-only range'
  // 2001::/23 (Teredo, ORCHID, benchmarking and other IETF assignments).
  if (b0 === 0x20 && b1 === 0x01 && b2 <= 0x01) return 'IETF protocol-assignment range'
  if (b0 === 0x20 && b1 === 0x01 && b2 === 0x0d && b3 === 0xb8) return 'documentation range'
  if (b0 === 0x20 && b1 === 0x02) return '6to4 range'
  if (b0 === 0x3f && b1 === 0xff && (b2 & 0xf0) === 0x00) return 'documentation range'
  if (b0 === 0x5f && b1 === 0x00) return 'segment-routing range'
  if ((b0 & 0xfe) === 0xfc) return 'unique-local range'
  if (b0 === 0xfe && (b1 & 0xc0) === 0x80) return 'link-local range'
  if (b0 === 0xfe && (b1 & 0xc0) === 0xc0) return 'site-local range'
  if (b0 === 0xff) return 'multicast range'

  // Only 2000::/3 is global unicast. Everything else is reserved or special.
  if ((b0 & 0xe0) !== 0x20) return 'not global unicast'
  return null
}

/**
 * The range that makes `address` unusable, or null when it is public.
 * An unknown or malformed address is refused too: the proxy must never treat a
 * parse failure as permission.
 */
export function blockedAddress(address: string): string | null {
  if (typeof address !== 'string' || address === '') return 'invalid address'
  const v4 = ipv4Bytes(address)
  if (v4) return blockedIpv4(v4)
  const v6 = ipv6Bytes(address)
  if (v6) return blockedIpv6(v6)
  return 'invalid address'
}

/** True when DNS may return this address; the proxy uses this after every answer. */
export function isPublicAddress(address: string): boolean {
  return blockedAddress(address) === null
}

/**
 * True when the host is an IP address in any spelling: dotted IPv4, decimal,
 * hexadecimal, octal, shortened IPv4, bracketed or bare IPv6, and an IPv4 tail
 * after a colon. Policy entries and CONNECT targets refuse all of these.
 */
export function looksLikeIpLiteral(host: string): boolean {
  if (host === '') return false
  if (host.includes('[') || host.includes(']') || host.includes(':')) return true
  // Every dot-separated label is decimal or hexadecimal and nothing else. A
  // real name such as 12.example.com has a non-numeric label and is not here.
  const labels = host.split('.')
  if (labels.length === 0) return false
  return labels.every(label => /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(label))
}

/** A lowercase ASCII DNS name, without its optional trailing dot. */
export function isValidDnsName(name: string): boolean {
  if (name.length === 0 || name.length > 253) return false
  for (const label of name.split('.')) {
    if (label.length === 0 || label.length > 63) return false
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return false
  }
  return true
}
