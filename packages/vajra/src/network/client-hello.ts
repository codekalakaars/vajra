import { isValidDnsName } from './address.js'

// Reads the server name (SNI) out of the first TLS message a client sends, so the proxy can hold it to the name it allowed.
// The bytes come from the confined program. Anything a server might read differently from this parser (a repeated extension, a second name, bytes left over) is refused rather than interpreted.

export type HelloResult =
  | { kind: 'wait' }
  | { kind: 'name'; name: string }
  | { kind: 'refused'; tls: boolean; reason: string }

const RECORD_HEADER = 5
const HANDSHAKE_HEADER = 4
const MAX_RECORD = 16384
const MAX_HELLO = 65536
// One-byte records cost six bytes on the wire for each byte of the hello, so the raw input needs its own limit.
const MAX_RAW = 2 * MAX_HELLO
const HANDSHAKE_RECORD = 22
const CLIENT_HELLO = 1
const SERVER_NAME = 0
const HOST_NAME = 0

const refused = (reason: string, tls = true): HelloResult => ({ kind: 'refused', tls, reason })

/** Work is linear in the bytes pushed, however small the chunks are: the caller is the program being confined, and this runs in the host's process. */
export class ClientHelloReader {
  private readonly record = Buffer.alloc(RECORD_HEADER)
  private recordFill = 0
  private recordLeft = 0
  private message = Buffer.alloc(4096)
  private messageFill = 0
  private messageLength = -1
  private raw = 0

  push(chunk: Buffer): HelloResult {
    let at = 0
    while (at < chunk.length) {
      if (this.recordLeft === 0) {
        this.record[this.recordFill++] = chunk[at++] as number
        if (this.recordFill === 1 && this.record[0] !== HANDSHAKE_RECORD) return refused('it is not a TLS handshake', false)
        if (this.recordFill === 2 && this.record[1] !== 3) return refused('it is not a TLS handshake', false)
        if (this.recordFill < RECORD_HEADER) continue
        this.recordFill = 0
        this.recordLeft = this.record.readUInt16BE(3)
        if (this.recordLeft === 0 || this.recordLeft > MAX_RECORD) return refused('its TLS handshake is malformed')
        // Counted by record, not by read, so the answer does not depend on how the bytes arrive.
        this.raw += RECORD_HEADER + this.recordLeft
        if (this.raw > MAX_RAW) return refused('its TLS handshake is too large')
        continue
      }
      const take = Math.min(this.recordLeft, chunk.length - at)
      this.append(chunk.subarray(at, at + take))
      at += take
      this.recordLeft -= take
      if (this.messageLength < 0 && this.messageFill >= HANDSHAKE_HEADER) {
        if (this.message[0] !== CLIENT_HELLO) return refused('its TLS handshake is malformed')
        this.messageLength = HANDSHAKE_HEADER + this.message.readUIntBE(1, 3)
        if (this.messageLength > MAX_HELLO) return refused('its TLS handshake is too large')
      }
      if (this.messageLength < 0 || this.messageFill < this.messageLength) continue
      // The hello has to end its record: a client has nothing more to say until the server answers.
      if (this.messageFill > this.messageLength || this.recordLeft > 0) return refused('its TLS handshake is malformed')
      return serverNameOf(this.message.subarray(HANDSHAKE_HEADER, this.messageLength))
    }
    return { kind: 'wait' }
  }

  private append(part: Buffer): void {
    const needed = this.messageFill + part.length
    if (needed > this.message.length) {
      const larger = Buffer.alloc(Math.max(needed, this.message.length * 2))
      this.message.copy(larger, 0, 0, this.messageFill)
      this.message = larger
    }
    part.copy(this.message, this.messageFill)
    this.messageFill = needed
  }
}

/** Takes a length-prefixed field off the front of `data`, or null when the length runs past the end. */
function field(data: Buffer, prefix: 1 | 2): { value: Buffer; rest: Buffer } | null {
  if (data.length < prefix) return null
  const end = prefix + data.readUIntBE(0, prefix)
  if (data.length < end) return null
  return { value: data.subarray(prefix, end), rest: data.subarray(end) }
}

function serverNameOf(body: Buffer): HelloResult {
  const malformed = refused('its TLS handshake is malformed')
  if (body.length < 34) return malformed
  const session = field(body.subarray(34), 1)
  if (session === null || session.value.length > 32) return malformed
  const ciphers = field(session.rest, 2)
  if (ciphers === null || ciphers.value.length === 0 || ciphers.value.length % 2 !== 0) return malformed
  const compression = field(ciphers.rest, 1)
  if (compression === null || compression.value.length === 0) return malformed
  if (compression.rest.length === 0) return refused('its TLS handshake names no server')
  const extensions = field(compression.rest, 2)
  if (extensions === null || extensions.rest.length !== 0) return malformed

  let list: Buffer | null = null
  let rest = extensions.value
  while (rest.length > 0) {
    if (rest.length < 4) return malformed
    const type = rest.readUInt16BE(0)
    const extension = field(rest.subarray(2), 2)
    if (extension === null) return malformed
    rest = extension.rest
    if (type !== SERVER_NAME) continue
    if (list !== null) return refused('its TLS handshake names more than one server')
    list = extension.value
  }
  if (list === null) return refused('its TLS handshake names no server')

  const names = field(list, 2)
  if (names === null || names.rest.length !== 0) return malformed
  if (names.value.length === 0) return refused('its TLS handshake names no server')
  if (names.value[0] !== HOST_NAME) return malformed
  const entry = field(names.value.subarray(1), 2)
  if (entry === null) return malformed
  if (entry.rest.length !== 0) return refused('its TLS handshake names more than one server')
  // The same reading as a CONNECT target: any case, and one trailing dot.
  const name = entry.value.toString('latin1').toLowerCase().replace(/\.$/, '')
  if (!isValidDnsName(name)) return refused('its TLS handshake names an invalid server')
  return { kind: 'name', name }
}
