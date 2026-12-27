// Runs the app and follows the source: a saved page or style is loaded into the open window and the
// sessions keep running; anything else is compiled and the app started again.
import { spawn, spawnSync } from 'node:child_process'
import { watch } from 'node:fs'
import { createRequire } from 'node:module'
import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const say = text => process.stdout.write(`[dev] ${text}\n`)
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' }).status === 0
const copy = () => node('scripts/copy-assets.mjs')
const compile = () => node(require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json', '--noEmitOnError')

let running = null
let again = false

function start() {
  const env = { ...process.env, VAJRA_DESKTOP_DEV: '1' }
  // Set by a terminal that is itself an Electron app; with it Electron would run as plain Node.
  delete env.ELECTRON_RUN_AS_NODE
  again = false
  running = spawn(require('electron'), ['.'], { cwd: root, env, stdio: 'inherit' })
  running.on('error', error => { say(error.message); process.exit(1) })
  running.on('exit', code => {
    if (!again) process.exit(code ?? 0)
    start()
  })
}

function changed(files) {
  const pagesOnly = files.every(file => file.startsWith(`views${sep}`))
  if (pagesOnly) {
    if (!copy()) return
    say('pages changed: loaded into the open window')
    running.kill('SIGUSR2')
    return
  }
  if (!compile() || !copy()) {
    say('it does not compile: the app keeps running as it was')
    return
  }
  say('app changed: starting it again (it asks first if a session is running)')
  again = true
  running.kill('SIGTERM')
}

if (!compile() || !copy()) process.exit(1)
start()

const pending = new Set()
let timer
watch(fileURLToPath(new URL('../src', import.meta.url)), { recursive: true }, (_event, file) => {
  if (file === null || !/\.(ts|cjs|js|css|html)$/.test(file)) return
  pending.add(file)
  clearTimeout(timer)
  timer = setTimeout(() => {
    const files = [...pending]
    pending.clear()
    changed(files)
  }, 200)
})
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { again = false; running.kill('SIGTERM') })
say('watching src; close the window to stop')
