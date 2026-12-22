import { CLIP_SOCKET } from './clipboard.js'

// The script the shims run inside the shell. It is plain JavaScript (no backticks or template placeholders, so it can sit in a template string) and only ever talks to the session's own broker socket. A request it cannot serve is handed to the real tool, so `xclip` and `wl-paste` behave as they did for everything except reading a clipboard image.
export const CLIP_CLIENT_SOURCE = String.raw`
import net from 'node:net'
import { spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOCKET = ${JSON.stringify(CLIP_SOCKET)}
const here = dirname(fileURLToPath(import.meta.url))
const [tool, ...args] = process.argv.slice(2)

function ask(op) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(SOCKET)
    const chunks = []
    socket.on('error', reject)
    socket.on('connect', () => socket.write(JSON.stringify({ op }) + '\n'))
    socket.on('data', chunk => chunks.push(chunk))
    socket.on('end', () => {
      const all = Buffer.concat(chunks)
      const end = all.indexOf(10)
      if (end < 0) return reject(new Error('no answer'))
      try { resolve({ head: JSON.parse(all.subarray(0, end).toString('utf-8')), body: all.subarray(end + 1) }) } catch (error) { reject(error) }
    })
    socket.setTimeout(8000, () => socket.destroy(new Error('timed out')))
  })
}

function realTool(name) {
  for (const dir of (process.env.PATH || '').split(':')) {
    if (dir === '' || dir === here) continue
    const path = join(dir, name)
    try { accessSync(path, constants.X_OK); return path } catch {}
  }
  return null
}

function passThrough(name) {
  const real = realTool(name)
  if (real === null) { process.stderr.write(name + ': not available in this sandbox\n'); process.exit(1) }
  const result = spawnSync(real, args, { stdio: 'inherit' })
  process.exit(result.status === null ? 1 : result.status)
}

async function types() {
  const { head } = await ask('types')
  if (!head.ok) { process.stderr.write('vajra: ' + head.error + '\n'); process.exit(1) }
  process.stdout.write(head.types.join('\n') + '\n')
}

async function bytes() {
  const { head, body } = await ask('get')
  if (!head.ok) { process.stderr.write('vajra: ' + head.error + '\n'); process.exit(1) }
  process.stdout.write(body)
}

async function save() {
  const { head } = await ask('save')
  if (!head.ok) { process.stderr.write('vajra: ' + head.error + '\n'); process.exit(1) }
  process.stdout.write(head.path + '\n')
}

function xclipIntent() {
  // Only a read of the clipboard selection for its type list or an image is ours; copying, the primary selection and text go to the real xclip.
  let out = false
  let selection = 'primary'
  let target = null
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '-o' || arg === '-out') out = true
    else if (arg === '-selection' || arg === '-sel') { selection = args[i + 1] || ''; i += 1 }
    else if (arg === '-t' || arg === '-target') { target = args[i + 1] || ''; i += 1 }
  }
  if (!out || !('clipboard'.startsWith(selection) && selection !== '')) return null
  if (target === 'TARGETS') return 'types'
  if (target === 'image/png' || target === 'image/jpeg') return 'bytes'
  return null
}

function wlPasteIntent() {
  let list = false
  let primary = false
  let target = null
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '-l' || arg === '--list-types') list = true
    else if (arg === '-p' || arg === '--primary') primary = true
    else if (arg === '-t' || arg === '--type') { target = args[i + 1] || ''; i += 1 }
  }
  if (primary) return null
  if (list) return 'types'
  if (target === 'image/png' || target === 'image/jpeg') return 'bytes'
  return null
}

try {
  if (tool === 'save') await save()
  else {
    const intent = tool === 'xclip' ? xclipIntent() : wlPasteIntent()
    if (intent === null) passThrough(tool)
    else if (intent === 'types') await types()
    else await bytes()
  }
} catch (error) {
  if (tool === 'save') { process.stderr.write('vajra: clipboard images are not available in this session\n'); process.exit(1) }
  process.stderr.write('vajra: ' + (error && error.message ? error.message : 'clipboard images are not available in this session') + '\n')
  process.exit(1)
}
`
