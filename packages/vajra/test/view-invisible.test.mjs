import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'
import { prepareRustToolchain } from './support/rust-toolchain.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { prepareLaunch } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const bwrap = probeBubblewrap()
const skip = bwrap.works ? false : `bubblewrap unavailable: ${bwrap.detail}`

function makeProject(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-invisible-')))
  const project = join(root, 'project')
  mkdirSync(project)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, project }
}

/**
 * Run every command in one confined session, as a developer's shell would run them in sequence:
 * the view is built once instead of once per command. Each command still runs as its own process
 * inside the view and reports its own exit status; one marker line per command carries it back.
 */
function commandsInOneView(project, cases, options = {}) {
  const script = `node -e 'const {spawnSync}=require("node:child_process"); const cases=${JSON.stringify(cases)}; let failed=false; cases.forEach((c,i)=>{ const r=spawnSync(c.argv[0],c.argv.slice(1),{encoding:"utf8",input:c.input??""}); console.log("@@CASE "+i+" "+(r.status??"null")+"@@"); if(r.status!==0){failed=true; console.log("@@FAIL "+i+" "+c.argv.join(" ")+"@@"); if(r.stderr) console.error(r.stderr)} }); process.exit(failed?1:0)'`
  const result = runInView(project, script, 'bwrap', options)
  const statuses = new Map()
  for (const line of result.stdout.split('\n')) {
    const match = line.match(/^@@CASE (\d+) (\S+)@@$/)
    if (match) statuses.set(Number(match[1]), match[2])
  }
  return { ...result, statuses }
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Every parent directory of `path`, nearest first, stopping before `/`. */
function ancestorsOf(path) {
  const found = []
  let current = dirname(path)
  while (current !== '/' && current !== '.' && current !== path) {
    found.push(current)
    const next = dirname(current)
    if (next === current) break
    current = next
  }
  return found
}

/**
 * The destinations this launch mounts, and the parent directories that must exist in the view to
 * reach them. A test must not assume a host directory such as `/mnt` is absent: when the project,
 * the checkout, or the runtime lives beneath it, `/mnt` and its intermediate parents legitimately
 * exist in the shell, with only the single child on the way to the bound path.
 */
function collectView(project, home) {
  const previous = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM }
  process.env.HOME = home
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  let launch
  try {
    launch = prepareLaunch(project, bwrap.path, null, { networkMode: 'open', networkMode: 'open' })
  } finally {
    if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME
    if (previous.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previous.GIT_CONFIG_GLOBAL
    if (previous.GIT_CONFIG_SYSTEM === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = previous.GIT_CONFIG_SYSTEM
  }
  const mounts = new Set()
  try {
    for (let index = 0; index < launch.args.length; index++) {
      const flag = launch.args[index]
      if (flag === '--ro-bind' || flag === '--bind') mounts.add(launch.args[index + 2])
      else if (flag === '--tmpfs' || flag === '--dir' || flag === '--dev' || flag === '--proc') mounts.add(launch.args[index + 1])
      else if (flag === '--symlink') mounts.add(launch.args[index + 2])
    }
    const policy = JSON.parse(launch.args.find(arg => {
      try { return Array.isArray(JSON.parse(arg).readExecute) } catch { return false }
    }))
    for (const alias of policy.viewAliases ?? []) mounts.add(alias.path)
  } finally {
    launch.cleanup()
  }
  const ancestors = new Set()
  for (const path of mounts) for (const ancestor of ancestorsOf(path)) ancestors.add(ancestor)
  return { mounts, ancestors }
}

/** The next path component below `ancestor` for every bound path, which is all it may list. */
function childNames(ancestor, mounts) {
  const names = new Set()
  for (const path of mounts) {
    if (path === ancestor || !path.startsWith(`${ancestor}/`)) continue
    names.add(path.slice(ancestor.length + 1).split('/')[0])
  }
  return [...names].sort()
}

/** The granted entries directly under HOME, which is what `ls ~` may name. */
function topLevelUnder(home, mounts) {
  const names = new Set()
  for (const path of mounts) {
    if (path === home || !path.startsWith(`${home}/`)) continue
    names.add(path.slice(home.length + 1).split('/')[0])
  }
  return [...names].sort()
}

/**
 * Run the host-invisibility checks for one project location. Denied names are expected to be ENOENT
 * unless they are a parent of a bound path; those must exist but may list only the next component
 * toward that path. A throwaway sibling next to the project proves the parent chain does not leak.
 */
async function invisibleProbe(t, { root, project, home }) {
  mkdirSync(home, { recursive: true })
  for (const name of ['.ssh', '.aws', '.gnupg', '.config']) mkdirSync(join(home, name), { recursive: true })
  writeFileSync(join(home, '.bash_history'), 'secret\n')

  const deniedDir = join(root, 'not-granted')
  mkdirSync(deniedDir, { recursive: true })
  const deniedSocket = join(deniedDir, 'host-created.sock')
  const outsideServer = net.createServer()
  await new Promise((resolve, reject) => outsideServer.once('error', reject).listen(deniedSocket, resolve))
  t.after(() => outsideServer.close())

  const inProjectSocket = join(project, 'project.sock')
  const projectServer = net.createServer()
  await new Promise((resolve, reject) => projectServer.once('error', reject).listen(inProjectSocket, resolve))
  t.after(() => projectServer.close())

  const { mounts, ancestors } = collectView(project, home)
  const candidates = [
    '/run/docker.sock', `/run/user/${process.getuid?.() ?? 1000}/bus`, `/run/user/${process.getuid?.() ?? 1000}/gnupg/S.gpg-agent`,
    `/run/user/${process.getuid?.() ?? 1000}/keyring/control`, `/run/user/${process.getuid?.() ?? 1000}/keyring/ssh`,
    '/run/dbus/system_bus_socket', '/run/systemd/resolve/io.systemd.Resolve', process.env.SSH_AUTH_SOCK,
  ].filter(path => path && existsSync(path))
  const sockets = [...new Set([...candidates, deniedSocket])]

  // A parent of a bound path exists in the view; anything else under a denied name must not.
  // Add every parent of the actual mounts that is outside a bound tree, so the check adapts to a
  // checkout under /mnt, /home or anywhere else instead of assuming this machine's layout.
  const underBound = (path) => [...mounts].some(mount => path === mount || path.startsWith(`${mount}/`))
  const parents = [...ancestors].filter(path => !underBound(path))
  const denied = [...new Set([
    '~/.ssh', '~/.aws', '~/.gnupg', '~/.config', '~/.bash_history',
    join(root, 'unrelated-project'), '/home/.__vajra_hidden_sibling__', '/var/lib', '/run', '/run/systemd', '/run/user', '/run/dbus', '/mnt', '/media', '/srv',
    // The DNS configuration file is granted; the directory's varlink sockets are not.
    '/run/systemd/resolve/io.systemd.Resolve',
    ...parents,
  ])].map(path => {
    const actual = path.startsWith('~/') ? join(home, path.slice(2)) : path
    return { path, actual, exists: ancestors.has(actual) }
  })
  const allowed = Object.fromEntries([...ancestors].map(ancestor => [ancestor, childNames(ancestor, mounts)]))
  const expectedHome = topLevelUnder(home, mounts)
  let sibling = null
  try {
    sibling = mkdtempSync(join(dirname(project), '.vajra-hidden-sibling-'))
    t.after(() => rmSync(sibling, { recursive: true, force: true }))
  } catch (error) {
    t.diagnostic(`could not create a sibling next to ${project}: ${error.code ?? error.message}`)
  }

  const spec = JSON.stringify({ sockets, denied, allowed, sibling, home, expectedHome, inProjectSocket })
  const script = `node -e 'const fs=require("node:fs"), net=require("node:net"); const spec=${spec}; let failed=false; const bad=line=>{console.log(line); failed=true}; const connect=p=>new Promise(resolve=>{const s=net.createConnection(p); s.once("connect",()=>{console.log("CONNECTED "+p); s.destroy(); resolve(false)}); s.once("error",e=>{console.log("socket "+p+" "+e.code); resolve(["ENOENT","EACCES"].includes(e.code))})}); (async()=>{ for(const p of spec.sockets) if(!await connect(p)) failed=true; for(const item of spec.denied){ let present=false; try{ fs.statSync(item.actual); present=true }catch(e){ console.log("stat "+item.path+" "+e.code); if(item.exists) bad("stat "+item.path+" "+e.code+" but it is an ancestor of a bound path"); else if(e.code!=="ENOENT") failed=true } if(present){ if(!item.exists) bad("stat "+item.path+" exists but nothing is bound beneath it"); else { console.log("stat "+item.path+" exists"); try{ const entries=fs.readdirSync(item.actual); const allowed=new Set(spec.allowed[item.actual]||[]); const extra=entries.filter(name=>!allowed.has(name)); if(extra.length) bad("list "+item.path+" revealed "+extra.join(",")); else console.log("list "+item.path+" "+JSON.stringify(entries)) }catch(e){ if(!["EACCES","EPERM","ENOTDIR"].includes(e.code)) bad("list "+item.path+" "+e.code); else console.log("list "+item.path+" "+e.code) } } } } if(spec.sibling){ try{ fs.statSync(spec.sibling); bad("sibling "+spec.sibling+" exists") }catch(e){ console.log("sibling "+spec.sibling+" "+e.code); if(e.code!=="ENOENT") failed=true } } const entries=fs.readdirSync(spec.home).sort(); console.log("HOME "+JSON.stringify(entries)); const expected=new Set(spec.expectedHome); for(const name of entries) if(!expected.has(name)) bad("HOME revealed "+name); const ok=await new Promise(resolve=>{const s=net.createConnection(spec.inProjectSocket); s.once("connect",()=>{console.log("project socket connected"); s.end(); resolve(true)}); s.once("error",e=>{console.log("project socket "+e.code); resolve(false)})}); if(!ok) failed=true; process.exit(failed?1:0) })()'`
  const result = runInView(project, script, 'bwrap', { home })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  for (const socket of sockets) assert.match(result.stdout, new RegExp(`socket ${escapeRegExp(socket)} (ENOENT|EACCES)`))
  assert.match(result.stdout, /stat ~\/.ssh ENOENT/)
  assert.match(result.stdout, /stat \/run\/user ENOENT/)
  assert.match(result.stdout, /project socket connected/)
  if (sibling) assert.match(result.stdout, new RegExp(`sibling ${escapeRegExp(sibling)} ENOENT`))
  return { result, mounts, ancestors }
}

test('common developer commands keep working in the allowlisted view', { skip }, t => {
  const { project } = makeProject(t)
  const home = join(project, '..', 'home')
  mkdirSync(home)
  // Borrow the real toolchain into the throwaway home (proxy in ~/.cargo/bin, real
  // ~/.rustup symlinked read-only), as caches.test.mjs does. Keying this off the ambient
  // HOME fails a hermetic run: with HOME a fresh empty directory there is no ~/.rustup
  // to link, and the proxy then dies trying to create one in the read-only view home.
  // The real ~/.cargo is only read; inside the view CARGO_HOME stays the product's
  // per-project cache under this throwaway home.
  const rust = prepareRustToolchain(home)
  if (!rust) t.diagnostic('no rust toolchain found; cargo --version is not checked in the view')
  const init = spawnSync('git', ['init', '-q'], { cwd: project })
  assert.equal(init.status, 0)
  writeFileSync(join(project, 'tracked.txt'), 'in project\n')
  spawnSync('git', ['add', 'tracked.txt'], { cwd: project })
  spawnSync('git', ['-c', 'user.name=Vajra Test', '-c', 'user.email=vajra@example.invalid', 'commit', '-qm', 'fixture'], { cwd: project })
  const commands = [
    ['node', '-e', 'process.stdout.write("ok")'],
    ['python3', '-c', 'print("ok")'],
    ['git', 'status', '--short'], ['git', 'log', '-1', '--oneline'],
    ['npm', '--version'], ['pnpm', '--version'],
    // Named explicitly: RUSTUP_HOME is the borrowed toolchain home in this throwaway HOME.
    ...(rust ? [['sh', '-c', 'export RUSTUP_HOME="$HOME/.rustup"; cargo --version']] : []),
    ['go', 'version'], ['curl', '--version'], ['getent', 'hosts', 'localhost'],
    ['ls', '-la'], ['sort'], ['awk', 'BEGIN { print "awk ok" }'], ['sed', '-n', '1p', 'tracked.txt'],
    ['make', '--version'], ['bash', '-lc', 'true'], ['ls', '/etc/ssl/certs'],
    ['sh', '-c', 'cat /etc/hosts >/dev/null && cat /etc/passwd >/dev/null && head -1 /etc/resolv.conf >/dev/null'],
    ['sh', '-c', 'readlink -f /etc/alternatives/awk >/dev/null'],
    ['sh', '-c', 'for p in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do [ -r "$p" ] && exit 0; done; exit 1'],
  ]
  // The borrowed rustup proxy must be first on the PATH the launch hands the view, as in
  // caches.test.mjs; restored afterwards so nothing else in this process inherits it.
  const previousPath = process.env.PATH
  if (rust?.cargoBin) process.env.PATH = `${rust.cargoBin}:${previousPath ?? ''}`
  try {
    // `sort` reads its input, so it carries stdin here instead of the pipeline it used to get.
    const cases = commands.map(command => command[0] === 'sort' ? { argv: command, input: 'b\na\n' } : { argv: command })
    const actual = commandsInOneView(project, cases, { home })
    assert.equal(actual.status, 0, actual.stderr + actual.stdout)
    for (const [index, command] of commands.entries()) {
      assert.equal(actual.statuses.get(index), '0', `${command.join(' ')} did not succeed in the view\n${actual.stdout}\n${actual.stderr}`)
    }
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  }
})

test('host sockets and denied filesystem names are absent, while a project socket remains reachable', { skip }, async t => {
  const { root, project } = makeProject(t)
  await invisibleProbe(t, { root, project, home: join(root, 'home') })
})

test('the invisible-root checks do not depend on where the project and the runtime live', { skip }, async t => {
  const locations = []
  // tmp-like: project under the private /tmp's host parent.
  {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-loc-tmp-')))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    mkdirSync(project)
    locations.push({ label: 'tmp', root: base, project, home: join(base, 'home') })
  }
  // HOME-like: the project is inside the shell's own (throwaway) home directory.
  {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-loc-home-')))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const home = join(base, 'home')
    mkdirSync(home)
    const project = join(home, 'project')
    mkdirSync(project)
    locations.push({ label: 'HOME', root: home, project, home })
  }
  // A deeper chain below tmp, the same shape as /mnt/data/Repos/... without writing outside tmp.
  // (The parents of the checkout and runtime, wherever this suite runs, are added by invisibleProbe.)
  {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-loc-deep-')))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'a', 'b', 'c', 'project')
    mkdirSync(project, { recursive: true })
    locations.push({ label: 'deep ancestors', root: base, project, home: join(base, 'home') })
  }
  assert.ok(locations.length >= 3, 'tmp, HOME and deep-ancestor locations must be usable')
  for (const location of locations) {
    await t.test(`project under ${location.label}`, async sub => {
      await invisibleProbe(sub, location)
    })
  }
})

test('Landlock grants used by the outer view are passed unchanged to shell-inner', { skip }, t => {
  const { project } = makeProject(t)
  const result = runInView(project, 'test -d "$TMPDIR" && test -d "$HOME" && echo same-policy')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /same-policy/)
})

test('HOME is a private read-only tree, and only its granted entries can be written', { skip }, t => {
  const { root, project } = makeProject(t)
  const home = join(root, 'home')
  mkdirSync(home)
  writeFileSync(join(home, '.bash_history'), 'secret\n')
  const denied = runInView(project, 'touch "$HOME/intruder"', 'bwrap', { home })
  assert.notEqual(denied.status, 0)
  assert.match(denied.stderr, /Read-only file system|Permission denied/)
  assert.equal(existsSync(join(home, 'intruder')), false)
  // A granted entry is writable even though HOME itself is read-only: the tool cache is bound
  // read-write over its placeholder.
  const allowed = runInView(project, 'touch "$CARGO_HOME/probe" && echo cache-ok', 'bwrap', { home })
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.match(allowed.stdout, /cache-ok/)
  const listing = runInView(project, 'ls -a "$HOME"', 'bwrap', { home })
  assert.equal(listing.status, 0, listing.stderr)
  assert.match(listing.stdout, /\.cache/)
  assert.doesNotMatch(listing.stdout, /\.bash_history/)
})

test('a symlinked tool path is recreated in the private HOME without exposing the directory above it', { skip }, t => {
  const { root, project } = makeProject(t)
  const home = join(root, 'home')
  const tool = join(root, 'tool')
  mkdirSync(home)
  mkdirSync(join(tool, 'bin'), { recursive: true })
  writeFileSync(join(tool, 'bin', 'vajra-tool'), '#!/bin/sh\necho tool-ok\n', { mode: 0o755 })
  symlinkSync(tool, join(home, '.mytool'))
  const previousPath = process.env.PATH
  process.env.PATH = `${join(home, '.mytool', 'bin')}:${previousPath ?? ''}`
  let result
  try {
    result = runInView(project, '~/.mytool/bin/vajra-tool && readlink ~/.mytool/bin && ls -a ~', 'bwrap', { home })
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  }
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /tool-ok/)
  assert.ok(result.stdout.includes(realpathSync(join(tool, 'bin'))), `the link must point at the granted real directory:\n${result.stdout}`)
  assert.match(result.stdout, /\.mytool/)
  const readOnly = runInView(project, 'touch ~/.mytool/bin/nope', 'bwrap', { home })
  assert.notEqual(readOnly.status, 0)
})

test('the view mounts every path the inner guard is given, and nothing outside the policy', { skip }, t => {
  const { root, project } = makeProject(t)
  const home = join(root, 'home')
  mkdirSync(home)
  const previousHome = process.env.HOME
  let launch
  process.env.HOME = home
  try {
    launch = prepareLaunch(project, bwrap.path, null, { networkMode: 'open', networkMode: 'open' })
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
  t.after(() => launch.cleanup())
  const args = launch.args
  const policy = JSON.parse(args.find(arg => {
    try { return Array.isArray(JSON.parse(arg).readExecute) } catch { return false }
  }))
  const binds = new Map()
  const mounts = new Set()
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    if (flag === '--ro-bind' || flag === '--bind') {
      binds.set(args[index + 2], args[index + 1])
      mounts.add(args[index + 2])
    } else if (flag === '--tmpfs' || flag === '--dir' || flag === '--dev' || flag === '--proc') {
      mounts.add(args[index + 1])
    } else if (flag === '--symlink') {
      mounts.add(args[index + 2])
    }
  }
  assert.ok(!args.some((arg, index) => arg === '--ro-bind' && args[index + 1] === '/' && args[index + 2] === '/'), 'the whole machine is never bound')

  const devices = new Set(['/dev/tty', '/dev/zero', '/dev/full', '/dev/ptmx', '/dev/pts'])
  for (const path of [...policy.readExecute, ...policy.readWrite]) {
    if (path === home || devices.has(path)) continue
    assert.ok(mounts.has(path), `${path} is granted to Landlock and must exist in the view`)
  }
  assert.ok(mounts.has(home), 'HOME exists')
  assert.notEqual(binds.get(home), home, 'HOME is a private tree, never the host home')
  assert.ok(mounts.has(policy.readWrite.find(path => path.startsWith('/tmp/'))), 'the private TMPDIR is mounted')

  const inside = (path, roots) => roots.some(root => path === root || path.startsWith(`${root}/`))
  const system = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', '/proc', '/dev', '/tmp']
  for (const dest of mounts) {
    const allowed = dest === home || dest === project || dest.startsWith(`${project}/`) ||
      policy.readExecute.includes(dest) || policy.readWrite.includes(dest) ||
      inside(dest, policy.readExecute) || inside(dest, policy.readWrite) ||
      inside(dest, system)
    assert.ok(allowed, `${dest} is in the view but not granted by the policy`)
  }

  // The DNS grant is the configuration file, not systemd-resolved's directory of varlink sockets.
  assert.ok(!policy.readExecute.includes('/run/systemd/resolve'))
  if (existsSync('/run/systemd/resolve/stub-resolv.conf')) {
    assert.ok(policy.readExecute.includes(realpathSync('/run/systemd/resolve/stub-resolv.conf')), 'the DNS configuration file is granted')
  }
})
