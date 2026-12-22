// Builds TLS ClientHello bytes by hand, so a test can make the malformed and split ones that no TLS library will send.
const u16 = n => Buffer.from([n >> 8, n & 0xff])
const vec16 = data => Buffer.concat([u16(data.length), data])

export const nameEntry = (name, type = 0) => Buffer.concat([Buffer.from([type]), vec16(Buffer.from(name, 'latin1'))])
export const extension = (type, data) => Buffer.concat([u16(type), vec16(data)])
export const serverName = (...names) => extension(0, vec16(Buffer.concat(names.map(name => typeof name === 'string' ? nameEntry(name) : name))))

export function helloMessage(extensions) {
  const body = Buffer.concat([
    Buffer.from([3, 3]), Buffer.alloc(32, 7),
    Buffer.from([0]),
    vec16(Buffer.from([0x13, 0x01])),
    Buffer.from([1, 0]),
    ...(extensions === null ? [] : [vec16(Buffer.concat(extensions))]),
  ])
  return Buffer.concat([Buffer.from([1, 0]), u16(body.length), body])
}

export function records(message, size = 16384) {
  const out = []
  for (let at = 0; at < message.length; at += size) {
    const part = message.subarray(at, at + size)
    out.push(Buffer.from([22, 3, 1]), vec16(part))
  }
  return Buffer.concat(out)
}

export const clientHello = name => records(helloMessage([extension(10, Buffer.from([0, 2, 0, 29])), serverName(name)]))
