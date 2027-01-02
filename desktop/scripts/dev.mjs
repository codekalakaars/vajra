// Runs the app with the Vajra of this checkout, and follows the source of both. A saved page or style
// is loaded into the open window; a change to Vajra restarts the app's dashboard and is used by every
// session started after it; a change to the app itself starts the app again.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readdirSync, rmSync, watch } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const packages = fileURLToPath(new URL('../../packages', import.meta.url))
const require = createRequire(import.meta.url)
const say = text => process.stdout.write(`[dev] ${text}\n`)
const node = (cwd, ...args) => spawnSync(process.execPath, args, {
  cwd,
  stdio: 'inherit',
  // Only a login shell has Rust's folder on its PATH.
  env: { ...process.env, PATH: [process.env.PATH, join(homedir(), '.cargo', 'bin')].join(delimiter) },
}).status === 0

const cli = join(packages, 'vajra', 'dist', 'cli', 'index.js')
// Someone who names a Vajra gets that one, and it is not built or followed here.
const ownVajra = process.env.VAJRA_DESKTOP_VAJRA === undefined
const buildInfo = name => join(packages, name, 'node_modules', '.vajra-dev.tsbuildinfo')

function buildNative() {
  const at = join(packages, 'native')
  return node(at, join(at, 'node_modules', '@napi-rs', 'cli', 'scripts', 'index.js'), 'build', '--platform', '--release', '--cargo-cwd', '.')
    && node(at, join(packages, '..', 'scripts', 'patch-native-loader.mjs'))
}

function buildVajra() {
  // Written over the old files, never removed first: running sessions still use them.
  const built = ['sandbox', 'vajra'].every(name => {
    const at = join(packages, name)
    return node(at, createRequire(join(at, 'package.json')).resolve('typescript/bin/tsc'), '-p', 'tsconfig.json', '--noEmitOnError', '--incremental', '--tsBuildInfoFile', buildInfo(name))
  })
  if (built) chmodSync(cli, 0o755)
  return built
}

const copyPages = () => node(root, 'scripts/copy-assets.mjs')
const buildApp = () => node(root, require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json', '--noEmitOnError') && copyPages()

let running = null
let again = false

function start() {
  const env = { ...process.env, VAJRA_DESKTOP_DEV: '1', ...(ownVajra ? { VAJRA_DESKTOP_VAJRA: cli } : {}) }
  // Set by a terminal that is itself an Electron app; with it Electron would run as plain Node.
  delete env.ELECTRON_RUN_AS_NODE
  again = false
  running = spawn(require('electron'), ['.'], { cwd: root, env, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] })
  running.on('error', error => { say(error.message); process.exit(1) })
  running.on('exit', (code, signal) => {
    if (again) return start()
    say(signal === null ? `the app closed (code ${code})` : `the app was ended by ${signal}`)
    process.exit(code ?? 1)
  })
}

function tell(message) {
  if (running.connected) running.send(message, () => {})
}

/** Runs `changed` with everything saved within a moment of each other. */
function follow(folder, pattern, changed) {
  const pending = new Set()
  let timer
  const saved = file => {
    if (!pattern.test(file)) return
    pending.add(file)
    clearTimeout(timer)
    timer = setTimeout(() => {
      const files = [...pending]
      pending.clear()
      changed(files)
    }, 200)
  }
  // One watch for each folder: Node's recursive one loses a file once an editor saves by replacing it.
  const watched = new Map()
  const look = () => {
    const folders = readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(entry.parentPath, entry.name))
    for (const at of [folder, ...folders]) {
      if (watched.has(at)) continue
      const watcher = watch(at, (event, name) => {
        if (name === null) return
        saved(relative(folder, join(at, name)))
        if (event === 'rename') look()
      })
      const drop = () => { watcher.close(); watched.delete(at) }
      watcher.on('error', drop)
      watched.set(at, drop)
    }
    for (const [at, drop] of watched) if (!existsSync(at)) drop()
  }
  look()
}

function appChanged(files) {
  if (files.every(file => file.startsWith(`views${sep}`))) {
    if (!copyPages()) return
    say('pages changed: loaded into the open window')
    tell('pages')
    return
  }
  if (!buildApp()) return say('the app does not compile: it keeps running as it was')
  say('app changed: starting it again (it asks first if a session is running)')
  again = true
  running.kill('SIGTERM')
}

function vajraChanged(build) {
  if (!build()) return say('Vajra does not compile: the last good build stays in use')
  say('Vajra changed: dashboard restarted; new sessions use it, running ones once restarted')
  tell('vajra')
}

if (ownVajra) {
  if (!existsSync(join(packages, 'vajra', 'node_modules'))) {
    say('run "pnpm install" at the top of this checkout first')
    process.exit(1)
  }
  // Another build may have removed files since these were written, so the first build is a full one.
  for (const name of ['sandbox', 'vajra']) rmSync(buildInfo(name), { force: true })
  say('building Vajra')
  if (!buildNative() || !buildVajra()) process.exit(1)
}
if (!buildApp()) process.exit(1)
start()

follow(join(root, 'src'), /\.(ts|cjs|js|css|html)$/, appChanged)
if (ownVajra) {
  for (const name of ['sandbox', 'vajra']) follow(join(packages, name, 'src'), /\.ts$/, () => vajraChanged(buildVajra))
  follow(join(packages, 'native', 'src'), /\.rs$/, () => vajraChanged(() => buildNative() && buildVajra()))
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { again = false; running.kill('SIGTERM') })
say(`using ${ownVajra ? cli : process.env.VAJRA_DESKTOP_VAJRA}; close the window to stop`)
