// Starts the built AppImage, or the program in the built .deb without installing it, with no display:
//   VAJRA_DESKTOP_VAJRA=$(command -v vajra) node test/smoke/packaged.mjs dist-packages/<file>
// That it runs its own dashboard shows it loaded its code and terminal library and found vajra.
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'vd-'))
const results = []
const check = (name, passed, detail = '') => {
  results.push(passed)
  process.stdout.write(`${passed ? 'ok  ' : 'FAIL'} ${name}${passed || detail === '' ? '' : `  [${detail}]`}\n`)
}
const sleep = ms => new Promise(done => setTimeout(done, ms))
const processes = () => readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(pid => {
  try {
    if (!readFileSync(`/proc/${pid}/environ`, 'utf-8').split('\0').includes(`XDG_STATE_HOME=${join(root, 'state')}`)) return []
    return [{ pid: Number(pid), args: readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0'), status: readFileSync(`/proc/${pid}/status`, 'utf-8') }]
  } catch { return [] }
})
/** The app's own processes. The engine rewrites the names and environment of its views, so they are found by parent. */
function family(pid) {
  const parents = readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => {
    try { return [[Number(name), Number(/^PPid:\s+(\d+)$/m.exec(readFileSync(`/proc/${name}/status`, 'utf-8'))[1])]] } catch { return [] }
  })
  const found = [pid]
  for (const one of found) for (const [child, parent] of parents) if (parent === one) found.push(child)
  return found
}
async function until(read, wanted, ms = 30_000) {
  for (const end = Date.now() + ms; ;) {
    const value = read()
    if (wanted(value) || Date.now() > end) return value
    await sleep(250)
  }
}

try {
  const file = resolve(process.argv[2])
  const appImage = file.endsWith('.AppImage')
  mkdirSync(join(root, 'app'))
  if (appImage) {
    copyFileSync(file, join(root, 'app', 'Vajra.AppImage'))
    chmodSync(join(root, 'app', 'Vajra.AppImage'), 0o755)
  } else execFileSync('dpkg-deb', ['-x', file, join(root, 'app')])
  for (const name of ['state', 'config']) mkdirSync(join(root, name))
  const program = appImage ? join(root, 'app', 'Vajra.AppImage') : join(root, 'app', 'opt', 'Vajra', 'vajra-desktop')
  const env = { ...process.env, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config') }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY

  const refused = spawn(program, ['--ozone-platform=headless', '--no-sandbox'], { env, stdio: 'ignore' })
  const code = await Promise.race([new Promise(done => refused.on('exit', done)), sleep(15_000).then(() => 'still running')])
  check('it refuses to run without its sandbox', code !== 0 && code !== 'still running', String(code))
  refused.kill('SIGKILL')
  await until(processes, all => all.length === 0, 5000)

  // Asked to quit while its dashboard is still starting, it must not leave that behind.
  const early = spawn(program, ['--ozone-platform=headless'], { env, stdio: 'ignore' })
  const earlyGone = new Promise(done => early.on('exit', done))
  await until(processes, all => all.some(one => one.args.includes('--new')))
  early.kill('SIGTERM')
  await Promise.race([earlyGone, sleep(25_000)])
  check('quitting while the dashboard starts leaves nothing running', (await until(processes, all => all.length === 0, 5000)).length === 0, processes().map(one => one.args.join(' ').slice(0, 100)).join(' ; '))
  for (const one of processes()) { try { process.kill(one.pid, 'SIGKILL') } catch {} }

  const app = spawn(program, ['--ozone-platform=headless'], { env, stdio: 'ignore' })
  const exited = new Promise(done => app.on('exit', done))
  const dashboard = await until(processes, all => all.some(one => one.args.includes('--new')))
  check('it starts, finds vajra and runs its own dashboard', dashboard.some(one => one.args.includes('--new')))
  await sleep(2500)
  const views = family(app.pid).flatMap(pid => {
    try {
      const line = readFileSync(`/proc/${pid}/cmdline`, 'utf-8')
      return line.includes('--type=renderer') ? [readFileSync(`/proc/${pid}/status`, 'utf-8')] : []
    } catch { return [] }
  })
  check('its views are sandboxed', views.length >= 2 && views.every(status => /^Seccomp:\s+2$/m.test(status)), `${views.length} views`)
  app.kill('SIGTERM')
  check('it quits when asked', await Promise.race([exited.then(() => true), sleep(20_000).then(() => false)]))
  check('it leaves nothing running', (await until(processes, all => all.length === 0, 10_000)).length === 0, processes().map(one => one.args.join(' ').slice(0, 100)).join(' ; '))
} finally {
  for (const one of processes()) { try { process.kill(one.pid, 'SIGKILL') } catch {} }
  await sleep(300)
  rmSync(root, { recursive: true, force: true })
}
process.exit(results.length > 0 && results.every(Boolean) ? 0 : 1)
