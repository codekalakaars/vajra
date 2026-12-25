import { hostCommand, hostEnvironment, hostProgram } from '../guard/host-program.js'
import { execFile } from 'node:child_process'
import { chmodSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { isatty } from 'node:tty'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

// Where the broker's folder appears inside the shell. It holds the socket and the saved images, mounted read-only: the shell can ask for an image and read what it was given, and can change neither.
export const CLIP_DIR = '/tmp/vajra-paste'
export const CLIP_SOCKET = `${CLIP_DIR}/clip.sock`
export const CLIP_IMAGES = `${CLIP_DIR}/images`

// Only these are ever read. A clipboard holding text (a password, a token) is listed as having no image and its text is never requested.
const IMAGE_TYPES = ['image/png', 'image/jpeg'] as const
export type ClipboardImageType = (typeof IMAGE_TYPES)[number]
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const READ_TIMEOUT_MS = 3000
// One real read of the clipboard answers every request made within this window, so a paste that asks "what types?" and then "give me the image" reads it once, and an agent asking in a loop cannot hammer the clipboard owner.
const CACHE_MS = 2000
const KEEP_IMAGES = 20
// A request is served only if the developer's terminal has had input this recently. A paste always has: the keystroke itself refreshes the terminal's access time, which the kernel updates at most once every eight seconds, so a real paste never looks older than that and the limit leaves a margin above it. It is no proof of a person: a program can ask the terminal a question and the terminal's answer refreshes the same time. That is why images are off unless asked for.
export const TYPING_WINDOW_MS = 10_000

// How long ago the terminal this process runs in last had input, from the access time of its device (the kernel updates it when input is read, not when output is written), or null when there is no terminal to ask, in which case nothing can be shown to be at the keyboard.
export function terminalInputAge(fd = 0, now = Date.now()): number | null {
  try {
    if (!isatty(fd)) return null
    return Math.max(0, now - fstatSync(fd).atimeMs)
  } catch {
    return null
  }
}

export interface ClipboardImage { type: ClipboardImageType; bytes: Buffer }
export type ClipboardRead = { image: ClipboardImage } | { none: string }

type Run = (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<Buffer>

const run: Run = (file, args, env) => new Promise((resolve, reject) => {
  execFile(hostCommand(file, env), args, { env: hostEnvironment(env), timeout: READ_TIMEOUT_MS, maxBuffer: MAX_IMAGE_BYTES + 1024, encoding: 'buffer' }, (error, stdout) => {
    if (error) reject(error)
    else resolve(stdout)
  })
})

const onPath = (program: string, env: NodeJS.ProcessEnv): boolean => hostProgram(program, env) !== null

// Wayland first when it is the session type: with both tools installed xclip can answer a Wayland paste with the wrong data.
function backend(env: NodeJS.ProcessEnv): 'wayland' | 'x11' | null {
  if ((env.WAYLAND_DISPLAY ?? '') !== '' && onPath('wl-paste', env)) return 'wayland'
  if ((env.DISPLAY ?? '') !== '' && onPath('xclip', env)) return 'x11'
  if (onPath('wl-paste', env)) return 'wayland'
  return null
}

export function imageKind(bytes: Buffer): ClipboardImageType | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  return null
}

// Lists the clipboard's types first and fetches data only when a PNG or JPEG is offered, so nothing but an image is ever read, and the bytes are checked as an image before they go anywhere.
export async function readClipboardImage(env: NodeJS.ProcessEnv = process.env, runner: Run = run): Promise<ClipboardRead> {
  const tool = backend(env)
  if (tool === null) return { none: 'no clipboard tool is installed (wl-clipboard on Wayland, xclip on X11)' }
  const list = tool === 'wayland' ? ['wl-paste', ['--list-types']] as const : ['xclip', ['-selection', 'clipboard', '-t', 'TARGETS', '-o']] as const
  let offered: string[]
  try {
    offered = (await runner(list[0], [...list[1]], env)).toString('utf-8').split('\n').map(line => line.trim())
  } catch {
    return { none: 'the clipboard could not be read' }
  }
  const type = IMAGE_TYPES.find(candidate => offered.includes(candidate))
  if (type === undefined) return { none: 'the clipboard holds no image' }
  const fetch = tool === 'wayland' ? ['wl-paste', ['--no-newline', '--type', type]] as const : ['xclip', ['-selection', 'clipboard', '-t', type, '-o']] as const
  let bytes: Buffer
  try {
    bytes = await runner(fetch[0], [...fetch[1]], env)
  } catch {
    return { none: 'the image could not be read from the clipboard' }
  }
  if (bytes.length === 0) return { none: 'the clipboard image is empty' }
  if (bytes.length > MAX_IMAGE_BYTES) return { none: `the clipboard image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MiB` }
  const real = imageKind(bytes)
  if (real === null) return { none: 'the clipboard data is not a PNG or JPEG image' }
  return { image: { type: real, bytes } }
}

export interface BrokerOptions {
  parent: string
  env?: NodeJS.ProcessEnv
  // Read on every request alongside the broker's own switch (setServing), so turning the setting off stops the next paste without restarting anything.
  enabled?: () => boolean
  // When given, a request is refused unless the terminal had input within windowMs; age returns null when there is no terminal.
  typing?: { age: () => number | null; windowMs: number }
  // A request that was turned away, for the activity record.
  refused?: (reason: string) => void
  // Every image handed to the session is reported here for the activity record.
  served: (what: { op: 'types' | 'get' | 'save'; type: ClipboardImageType; bytes: number }) => void
  runner?: Run
}

export interface Broker {
  dir: string
  // The Settings tab turns images off and on in a running session through this; requests are refused while it is off.
  setServing(on: boolean): void
  close(): void
}

type Request = { op: 'types' | 'get' | 'save' }

// A private, per-session server for clipboard images, reached through a socket in a folder that only this session's shell gets. It speaks one request per connection: a line of JSON in, a line of JSON out, then the image bytes for "get".
export function startBroker(options: BrokerOptions): Broker {
  const dir = mkdtempSync(join(options.parent, 'vajra-clip-'))
  chmodSync(dir, 0o700)
  const images = join(dir, 'images')
  mkdirSync(images, { mode: 0o700 })
  const socketPath = join(dir, 'clip.sock')
  const env = options.env ?? process.env
  let serving = true
  let cached: { at: number; read: Promise<ClipboardRead> } | null = null
  const snapshot = (): Promise<ClipboardRead> => {
    const now = Date.now()
    if (cached === null || now - cached.at > CACHE_MS) cached = { at: now, read: readClipboardImage(env, options.runner) }
    return cached.read
  }
  const keepNewest = (): void => {
    const names = readdirSync(images).sort()
    for (const name of names.slice(0, Math.max(0, names.length - KEEP_IMAGES))) rmSync(join(images, name), { force: true })
  }

  const answer = async (socket: Socket, request: Request): Promise<void> => {
    const reply = (value: object, bytes?: Buffer): void => {
      socket.write(`${JSON.stringify(value)}\n`)
      if (bytes !== undefined) socket.write(bytes)
      socket.end()
    }
    if (!serving || options.enabled?.() === false) return reply({ ok: false, error: 'clipboard images are turned off for this session' })
    if (options.typing !== undefined) {
      const age = options.typing.age()
      if (age === null) {
        options.refused?.('there is no terminal to show the user is at the keyboard')
        return reply({ ok: false, error: 'no image is given because there is no terminal to show the user is at the keyboard' })
      }
      if (age > options.typing.windowMs) {
        options.refused?.('the user had not typed for more than a few seconds')
        return reply({ ok: false, error: 'the user has not typed in their terminal for a few seconds, so no image is given; ask them to copy the image and paste, or tell you about it, again' })
      }
    }
    const read = await snapshot()
    if ('none' in read) return reply({ ok: false, error: read.none })
    const { type, bytes } = read.image
    if (request.op === 'types') {
      options.served({ op: 'types', type, bytes: 0 })
      return reply({ ok: true, types: [type] })
    }
    if (request.op === 'get') {
      options.served({ op: 'get', type, bytes: bytes.length })
      return reply({ ok: true, type, size: bytes.length }, bytes)
    }
    // A random name keeps one image from overwriting another, and says nothing about the contents.
    const name = `${Date.now()}-${randomBytes(3).toString('hex')}.${type === 'image/png' ? 'png' : 'jpg'}`
    writeFileSync(join(images, name), bytes, { mode: 0o600, flag: 'wx' })
    keepNewest()
    options.served({ op: 'save', type, bytes: bytes.length })
    reply({ ok: true, type, size: bytes.length, path: `${CLIP_IMAGES}/${name}` })
  }

  const server: Server = createServer(socket => {
    let line = ''
    socket.setTimeout(10_000, () => socket.destroy())
    socket.on('error', () => {})
    socket.on('data', chunk => {
      line += chunk.toString('utf-8')
      // A request is one short line; anything longer is not one of ours.
      if (line.length > 256) return void socket.destroy()
      const end = line.indexOf('\n')
      if (end < 0) return
      socket.removeAllListeners('data')
      let request: Request
      try {
        const parsed = JSON.parse(line.slice(0, end)) as { op?: unknown }
        if (parsed.op !== 'types' && parsed.op !== 'get' && parsed.op !== 'save') throw new Error('unknown request')
        request = { op: parsed.op }
      } catch {
        socket.end(`${JSON.stringify({ ok: false, error: 'unknown request' })}\n`)
        return
      }
      answer(socket, request).catch(() => socket.destroy())
    })
  })
  server.listen(socketPath, () => { try { chmodSync(socketPath, 0o600) } catch {} })
  server.on('error', () => {})
  return {
    dir,
    setServing: on => { serving = on },
    close: () => {
      server.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
