import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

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

function commandCheck(project, command, options = {}) {
  const encoded = JSON.stringify(command)
  return runInView(project, `node -e 'const {spawnSync}=require("node:child_process"); const c=${encoded}; const r=spawnSync(c[0],c.slice(1),{encoding:"utf8"}); if(r.status!==0){console.error(c.join(" ")+" failed: "+r.stderr); process.exit(r.status||1)} console.log(c[0]+" ok")'`, 'bwrap', options)
}

test('common developer commands keep working in the allowlisted view', { skip }, t => {
  const { project } = makeProject(t)
  const home = join(project, '..', 'home')
  mkdirSync(home)
  const rustupHome = join(process.env.HOME ?? '', '.rustup')
  if (existsSync(rustupHome)) symlinkSync(realpathSync(rustupHome), join(home, '.rustup'))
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
    ...(spawnSync('sh', ['-c', 'command -v cargo']).status === 0 ? [['cargo', '--version']] : []),
    ['go', 'version'], ['curl', '--version'], ['getent', 'hosts', 'localhost'],
    ['ls', '-la'], ['sort'], ['awk', 'BEGIN { print "awk ok" }'], ['sed', '-n', '1p', 'tracked.txt'],
    ['make', '--version'], ['bash', '-lc', 'true'], ['ls', '/etc/ssl/certs'],
    ['sh', '-c', 'cat /etc/hosts >/dev/null && cat /etc/passwd >/dev/null && head -1 /etc/resolv.conf >/dev/null'],
    ['sh', '-c', 'readlink -f /etc/alternatives/awk >/dev/null'],
    ['sh', '-c', 'for p in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do [ -r "$p" ] && exit 0; done; exit 1'],
  ]
  for (const command of commands) {
    const actual = command[0] === 'sort' ? runInView(project, `printf 'b\\na\\n' | sort`, 'bwrap', { home }) : commandCheck(project, command, { home })
    assert.equal(actual.status, 0, `${command.join(' ')}\n${actual.stderr}`)
  }
})

test('host sockets and denied filesystem names are absent, while a project socket remains reachable', { skip }, async t => {
  const { root, project } = makeProject(t)
  const home = join(root, 'home')
  mkdirSync(home)
  for (const name of ['.ssh', '.aws', '.gnupg', '.config']) mkdirSync(join(home, name))
  writeFileSync(join(home, '.bash_history'), 'secret\n')

  const deniedDir = join(root, 'not-granted')
  mkdirSync(deniedDir)
  const deniedSocket = join(deniedDir, 'host-created.sock')
  const outsideServer = net.createServer()
  await new Promise((resolve, reject) => outsideServer.once('error', reject).listen(deniedSocket, resolve))
  t.after(() => outsideServer.close())

  const inProjectSocket = join(project, 'project.sock')
  const projectServer = net.createServer()
  await new Promise((resolve, reject) => projectServer.once('error', reject).listen(inProjectSocket, resolve))
  t.after(() => projectServer.close())

  const candidates = [
    '/run/docker.sock', `/run/user/${process.getuid?.() ?? 1000}/bus`, `/run/user/${process.getuid?.() ?? 1000}/gnupg/S.gpg-agent`,
    `/run/user/${process.getuid?.() ?? 1000}/keyring/control`, `/run/user/${process.getuid?.() ?? 1000}/keyring/ssh`,
    '/run/dbus/system_bus_socket', '/run/systemd/resolve/io.systemd.Resolve', process.env.SSH_AUTH_SOCK,
  ].filter(path => path && existsSync(path))
  const paths = [...new Set([...candidates, deniedSocket])]
  const absent = [
    '~/.ssh', '~/.aws', '~/.gnupg', '~/.config', '~/.bash_history',
    join(root, 'unrelated-project'), '/home/.__vajra_hidden_sibling__', '/var/lib', '/run/user', '/run/dbus', '/mnt', '/media', '/srv',
    // The DNS configuration file is granted; the directory's varlink sockets are not.
    '/run/systemd/resolve/io.systemd.Resolve',
  ]
  const script = `node -e 'const fs=require("node:fs"), net=require("node:net"); const sockets=${JSON.stringify(paths)}, absent=${JSON.stringify(absent)}; let failed=false; const connect=p=>new Promise(resolve=>{const s=net.createConnection(p); s.once("connect",()=>{console.log("CONNECTED "+p); s.destroy(); resolve(false)}); s.once("error",e=>{console.log("socket "+p+" "+e.code); resolve(["ENOENT","EACCES"].includes(e.code))})}); (async()=>{for(const p of sockets) if(!await connect(p)) failed=true; for(const p of absent){const actual=p.startsWith("~/")?process.env.HOME+p.slice(1):p; try{fs.statSync(actual); console.log("STAT "+p+" exists"); failed=true}catch(e){console.log("stat "+p+" "+e.code); if(e.code!=="ENOENT") failed=true}} const entries=fs.readdirSync(process.env.HOME).sort(); console.log("HOME "+JSON.stringify(entries)); if(entries.some(x=>![".cache"].includes(x))) failed=true; const ok=await new Promise(resolve=>{const s=net.createConnection(${JSON.stringify(inProjectSocket)}); s.once("connect",()=>{console.log("project socket connected"); s.end(); resolve(true)}); s.once("error",e=>{console.log("project socket "+e.code); resolve(false)})}); if(!ok) failed=true; process.exit(failed?1:0)})()'`
  const result = runInView(project, script, 'bwrap', { home })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  for (const socket of paths) assert.match(result.stdout, new RegExp(`socket ${socket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} (ENOENT|EACCES)`))
  assert.match(result.stdout, /stat ~\/.ssh ENOENT/)
  assert.match(result.stdout, /stat \/run\/user ENOENT/)
  assert.match(result.stdout, /project socket connected/)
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
    launch = prepareLaunch(project, bwrap.path, null)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
  t.after(() => launch.cleanup())
  const args = launch.args
  const policy = JSON.parse(args.at(-1))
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
