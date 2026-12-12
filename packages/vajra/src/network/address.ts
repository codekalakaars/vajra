// The proxy must refuse a name resolving anywhere private or special-use, and policy must refuse IP literals in any spelling without waiting for DNS; failing closed beats accepting an unusual but public name.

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

function ipv6Bytes(address: string): number[] | null {
  let text = address.toLowerCase()
  const zone = text.indexOf('%')
  if (zone >= 0) text = text.slice(0, zone)
  if (!text.includes(':')) return null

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

function blockedIpv4(bytes: number[]): string | null {
  const [a, b, c] = bytes as [number, number, number, number]
  if (a === 0) return 'unspecified or this-network range'
  if (a === 10) return 'private range'
  if (a === 100 && b >= 64 && b <= 127) return 'carrier-grade NAT range'
  if (a === 127) return 'loopback range'
  if (a === 169 && b === 254) return 'link-local range'
  if (a === 172 && b >= 16 && b <= 31) return 'private range'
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

function blockedIpv6(bytes: number[]): string | null {
  const [b0, b1, b2, b3] = bytes as [number, number, number, number]
  const allZero = bytes.every(byte => byte === 0)
  if (allZero) return 'unspecified address'
  if (bytes.slice(0, 15).every(byte => byte === 0) && bytes[15] === 1) return 'loopback range'

  if (bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return blockedIpv4(bytes.slice(12)) ?? null
  }
  if (bytes.slice(0, 12).every(byte => byte === 0)) {
    return blockedIpv4(bytes.slice(12)) ?? 'IPv4-compatible address'
  }

  if (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b && bytes.slice(4, 12).every(byte => byte === 0)) {
    return blockedIpv4(bytes.slice(12)) ?? null
  }
  if (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b && bytes[4] === 0x00 && bytes[5] === 0x01) {
    return 'local-use translation range'
  }

  if (b0 === 0x01 && b1 === 0x00 && bytes.slice(2, 8).every(byte => byte === 0)) return 'discard-only range'
  if (b0 === 0x20 && b1 === 0x01 && b2 <= 0x01) return 'IETF protocol-assignment range'
  if (b0 === 0x20 && b1 === 0x01 && b2 === 0x0d && b3 === 0xb8) return 'documentation range'
  if (b0 === 0x20 && b1 === 0x02) return '6to4 range'
  if (b0 === 0x3f && b1 === 0xff && (b2 & 0xf0) === 0x00) return 'documentation range'
  if (b0 === 0x5f && b1 === 0x00) return 'segment-routing range'
  if ((b0 & 0xfe) === 0xfc) return 'unique-local range'
  if (b0 === 0xfe && (b1 & 0xc0) === 0x80) return 'link-local range'
  if (b0 === 0xfe && (b1 & 0xc0) === 0xc0) return 'site-local range'
  if (b0 === 0xff) return 'multicast range'

  if ((b0 & 0xe0) !== 0x20) return 'not global unicast'
  return null
}

// An unknown or malformed address is refused too: the proxy must never treat a parse failure as permission.
export function blockedAddress(address: string): string | null {
  if (typeof address !== 'string' || address === '') return 'invalid address'
  const v4 = ipv4Bytes(address)
  if (v4) return blockedIpv4(v4)
  const v6 = ipv6Bytes(address)
  if (v6) return blockedIpv6(v6)
  return 'invalid address'
}

export function isPublicAddress(address: string): boolean {
  return blockedAddress(address) === null
}

export function looksLikeIpLiteral(host: string): boolean {
  if (host === '') return false
  if (host.includes('[') || host.includes(']') || host.includes(':')) return true
  const labels = host.split('.')
  if (labels.length === 0) return false
  return labels.every(label => /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(label))
}

export function isValidDnsName(name: string): boolean {
  if (name.length === 0 || name.length > 253) return false
  for (const label of name.split('.')) {
    if (label.length === 0 || label.length > 63) return false
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return false
  }
  return true
}
