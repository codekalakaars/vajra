import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { trustPolicyFile } from './support/trust.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { ECOSYSTEMS } = await import(pathToFileURL(join(dist, 'ecosystems', 'index.js')).href)
const { NETWORK_PRESETS } = await import(pathToFileURL(join(dist, 'guard', 'network-policy.js')).href)
const { projectCacheDir } = await import(pathToFileURL(join(dist, 'session', 'caches.js')).href)
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)

const e2eEnabled = process.env.VAJRA_E2E_NETWORK === '1'
const envSkip = e2eEnabled
  ? false
  : 'VAJRA_E2E_NETWORK=1 is off: the opt-in real-network registry harness only runs in its own CI job'

const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'bubblewrap is not installed' } : probeNetworkNamespace(view.path)
const viewSkip = envSkip || (view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`)

const base = existsSync('/var/tmp') ? '/var/tmp' : tmpdir()

function toolPath(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() : null
}

function pythonTool() {
  const exe = toolPath('python3')
  if (!exe) return null
  const probe = spawnSync(exe, ['-c', 'import venv, ensurepip'], { encoding: 'utf-8' })
  return probe.status === 0 ? exe : null
}

function deniedHosts(stderr) {
  const seen = new Set()
  for (const match of String(stderr).matchAll(/network denied (\S+) \(([^)]*)\)/g)) seen.add(`${match[1]} (${match[2]})`)
  return [...seen]
}

const NEGATIVE_PROBE = `
import net from 'node:net'
const proxy = new URL(process.env.HTTPS_PROXY)
const socket = net.connect(Number(proxy.port), proxy.hostname)
let buffer = ''
const timer = setTimeout(() => { console.log('negative-connect:timeout'); socket.destroy(); process.exit(1) }, 10000)
socket.on('connect', () => socket.write('CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n\\r\\n'))
socket.on('data', chunk => {
  buffer += chunk.toString('latin1')
  if (!buffer.includes('\\r\\n\\r\\n')) return
  clearTimeout(timer)
  const line = buffer.split('\\r\\n')[0]
  console.log('negative-connect:' + line)
  socket.destroy()
  process.exit(line.includes('403') ? 0 : 1)
})
socket.on('error', error => { clearTimeout(timer); console.log('negative-connect:error:' + error.code); process.exit(1) })
`

const NEGATIVE_LINE = /negative-connect:HTTP\/1\.1 403 Forbidden/

function write(root, rel, content) {
  const path = join(root, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function countFiles(dir) {
  if (!existsSync(dir)) return 0
  let count = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countFiles(join(dir, entry.name))
    else count += 1
  }
  return count
}

function ecosystemById(id) {
  const ecosystem = ECOSYSTEMS.find(entry => entry.id === id)
  assert.ok(ecosystem, `no ${id} row in the ecosystem table`)
  assert.ok(ecosystem.preset, `${id} row declares no network preset`)
  return ecosystem
}

const CASES = [
  {
    id: 'go',
    toolLabel: 'go',
    tool: () => toolPath('go'),
    writableDirs: ecosystemById('go').outputs.filter(name => ['bin/', 'build/'].includes(name)).map(name => name.replace(/\/$/, '')),
    setup(project) {
      write(project, 'go.mod', 'module example.com/probe\n\ngo 1.21\n\nrequire github.com/pkg/errors v0.9.1\n')
      write(project, 'main.go', 'package main\n\nimport (\n\t"fmt"\n\n\t"github.com/pkg/errors"\n)\n\nfunc main() { fmt.Println(errors.New("probe")) }\n')
    },
    script: [
      'printf "GOENV GOPATH=%s GOMODCACHE=%s GOCACHE=%s GOTMPDIR=%s\\n" "$(go env GOPATH)" "$(go env GOMODCACHE)" "$(go env GOCACHE)" "$(go env GOTMPDIR)"',
      'GOTOOLCHAIN=local GOFLAGS=-mod=mod go mod download github.com/pkg/errors; s=$?; if [ $s -ne 0 ]; then echo "DOWNLOAD_FAILED:$s"; exit $s; fi',
      'echo DOWNLOAD_OK',
      'GOTOOLCHAIN=local go build ./...; s=$?; if [ $s -ne 0 ]; then echo "BUILD_FAILED:$s"; exit $s; fi',
      'echo GO_BUILD_OK',
      'GOTOOLCHAIN=local go vet ./...; s=$?; if [ $s -ne 0 ]; then echo "VET_FAILED:$s"; exit $s; fi',
      'echo GO_VET_OK',
    ].join('\n'),
    checkOutput(stdout, cacheDir) {
      assert.ok(stdout.includes(`GOPATH=${join(cacheDir, 'gopath')}`), `GOPATH should name the project-cache gopath folder\n${stdout}`)
      assert.ok(stdout.includes(`GOMODCACHE=${join(cacheDir, 'go-mod')}`), `GOMODCACHE should name the project-cache go-mod folder\n${stdout}`)
      assert.ok(stdout.includes('GO_BUILD_OK') && stdout.includes('GO_VET_OK'), 'go build/vet success markers missing')
    },
    verify(project, home, cacheDir) {
      assert.ok(existsSync(join(project, 'go.sum')), 'go mod download should have created go.sum in the project')
      assert.ok(existsSync(join(project, 'probe')) && statSync(join(project, 'probe')).isFile(), 'go build ./... should have produced the probe binary in the project')
      assert.ok(existsSync(join(cacheDir, 'go-mod', 'github.com', 'pkg', 'errors@v0.9.1')), 'the module should be cached under the project cache go-mod folder')
      assert.ok(existsSync(join(cacheDir, 'gopath', 'pkg', 'sumdb', 'sum.golang.org', 'latest')), 'the sumdb lookup state should be under the project-cache GOPATH')
      assert.ok(countFiles(join(cacheDir, 'go-build')) > 0, 'the build cache should be under the project cache go-build folder')
      assert.equal(existsSync(join(home, 'go')), false, 'go must not write its default GOPATH under the home directory')
    },
  },
  {
    id: 'python',
    toolLabel: 'python3',
    tool: () => pythonTool(),
    writableDirs: ecosystemById('python').outputs.filter(name => ['.venv/'].includes(name)).map(name => name.replace(/\/$/, '')),
    setup(project) {
      write(project, 'requirements.txt', 'six==1.16.0\n')
    },
    script: [
      'printf "PYENV PIP_CACHE_DIR=%s\\n" "$PIP_CACHE_DIR"',
      'python3 -m venv .venv; s=$?; if [ $s -ne 0 ]; then echo "VENV_FAILED:$s"; exit $s; fi',
      'echo VENV_OK',
      '.venv/bin/python -m pip install --disable-pip-version-check -r requirements.txt; s=$?; if [ $s -ne 0 ]; then echo "PIP_FAILED:$s"; exit $s; fi',
      'echo PIP_OK',
      '.venv/bin/python -c \'import six; assert six.__version__ == "1.16.0", six.__version__\'; s=$?; if [ $s -ne 0 ]; then echo "IMPORT_FAILED:$s"; exit $s; fi',
      'echo SIX_OK',
    ].join('\n'),
    checkOutput(stdout, cacheDir) {
      assert.ok(stdout.includes(`PIP_CACHE_DIR=${join(cacheDir, 'pip')}`), `PIP_CACHE_DIR should name the project-cache pip folder\n${stdout}`)
      assert.ok(stdout.includes('SIX_OK'), 'the venv interpreter did not import six 1.16.0')
    },
    verify(project, home, cacheDir) {
      const lib = join(project, '.venv', 'lib')
      assert.ok(existsSync(lib), 'the workflow must create the project .venv')
      const sitePackages = readdirSync(lib).flatMap(version => {
        const candidate = join(lib, version, 'site-packages')
        return existsSync(join(candidate, 'six.py')) ? [candidate] : []
      })
      assert.equal(sitePackages.length, 1, 'six should be installed in the venv site-packages')
      assert.ok(countFiles(join(cacheDir, 'pip')) > 0, 'pip should have cached under the project cache pip folder')
      assert.ok(existsSync(join(cacheDir, 'pip', 'http-v2')) || existsSync(join(cacheDir, 'pip', 'http')), 'pip http cache should be under the project cache')
      assert.equal(existsSync(join(home, '.cache', 'pip')), false, 'pip must not write its default cache under the home directory')
    },
  },
]

function fixture(t, case_) {
  const root = realpathSync(mkdtempSync(join(base, 'vajra-ecosystem-compat-')))
  t.after(() => {
    spawnSync('chmod', ['-R', 'u+rwx', root], { encoding: 'utf-8' })
    rmSync(root, { recursive: true, force: true })
  })
  const home = join(root, 'home')
  const project = join(root, 'project')
  const tmp = join(root, 'tmp')
  mkdirSync(home, { recursive: true })
  mkdirSync(project, { recursive: true })
  mkdirSync(tmp, { recursive: true })
  case_.setup(project)
  const paths = {}
  for (const dir of case_.writableDirs) {
    mkdirSync(join(project, dir), { recursive: true })
    paths[`${dir}/`] = { write: true, delete: true }
  }
  write(project, '.vajra.json', JSON.stringify({
    version: 1,
    default: { create: true },
    paths,
    network: { mode: 'restricted', presets: [ecosystemById(case_.id).preset] },
  }))
  write(project, 'negative-probe.mjs', NEGATIVE_PROBE)
  return { root, home, project, tmp }
}

function vajraEnv(home, tmp) {
  return {
    HOME: home,
    TMPDIR: tmp,
    SHELL: '/bin/bash',
    PATH: process.env.PATH ?? '',
    LANG: process.env.LANG ?? 'C.UTF-8',
    XDG_DATA_HOME: '',
    XDG_STATE_HOME: '',
    XDG_CACHE_HOME: '',
    XDG_CONFIG_HOME: '',
    XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    DISPLAY: '',
    WAYLAND_DISPLAY: '',
  }
}

for (const case_ of CASES) {
  const exe = case_.tool()
  const skip = viewSkip || (exe ? false : `${case_.toolLabel} is not installed`)
  test(`ecosystem ${case_.id}: ordinary workflow succeeds restricted to the ${ecosystemById(case_.id).preset} preset, example.com is refused`, {
    skip,
    timeout: 600_000,
  }, async t => {
    const { home, project, tmp } = fixture(t, case_)
    trustPolicyFile(project, vajraEnv(home, tmp))
    const cacheDir = projectCacheDir(project, home)
    const script = [
      case_.script,
      'echo INSTALL_OK',
      'node negative-probe.mjs; n=$?; if [ $n -ne 0 ]; then echo "NEGATIVE_FAILED:$n"; exit 3; fi',
    ].join('\n')
    const result = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', script], {
      cwd: project,
      env: vajraEnv(home, tmp),
      encoding: 'utf-8',
      timeout: 570_000,
      maxBuffer: 16 * 1024 * 1024,
    })
    const stdout = result.stdout ?? ''
    const stderr = result.stderr ?? ''
    const denials = deniedHosts(stderr)
    const diagnostic = [
      `status=${result.status} error=${result.error?.message ?? 'none'}`,
      denials.length ? `denied hosts: ${denials.join('; ')}` : 'denied hosts: (none in stderr)',
      `--- stdout (tail) ---\n${stdout.slice(-3000)}`,
      `--- stderr (tail) ---\n${stderr.slice(-3000)}`,
    ].join('\n')
    t.diagnostic(diagnostic)

    const failed = (message) => assert.fail(`${message}\n${diagnostic}`)
    if (result.error) failed(`vajra run did not complete (${result.error.message})`)
    if (result.status !== 0) {
      if (/DOWNLOAD_FAILED|BUILD_FAILED|VET_FAILED|VENV_FAILED|PIP_FAILED|IMPORT_FAILED/.test(stdout)) failed(`the ordinary ${case_.toolLabel} workflow failed restricted to the ${ecosystemById(case_.id).preset} preset; a denied host above is a missing preset host, not a tool failure to paper over`)
      else if (stdout.includes('NEGATIVE_FAILED')) failed('the workflow ran, but the negative request to example.com was not refused with a proxy 403')
      else failed(`vajra run exited ${result.status}`)
    }
    assert.ok(stdout.includes('INSTALL_OK'), `install success marker missing\n${diagnostic}`)
    if (!NEGATIVE_LINE.test(stdout)) failed(`the negative probe did not report a proxy 403 for example.com\n${diagnostic}`)
    if (!denials.some(line => line.startsWith('example.com:443'))) {
      failed(`the proxy denial log does not name example.com:443, so the refusal cannot be credited to the allowlist\n${diagnostic}`)
    }
    try {
      case_.checkOutput(stdout, cacheDir)
      case_.verify(project, home, cacheDir)
    } catch (error) {
      failed(error.message)
    }
    const presetHosts = new Set(NETWORK_PRESETS[ecosystemById(case_.id).preset] ?? [])
    const unexpected = denials.filter(line => {
      const host = line.split(' ')[0]
      if (host === 'request') return false
      return host !== 'example.com:443' && !presetHosts.has(host)
    })
    if (unexpected.length > 0) {
      failed(`the workflow touched hosts outside the ${ecosystemById(case_.id).preset} preset: ${unexpected.join('; ')} (add the exact host to the ecosystem table if the tool really needs it)`)
    }
  })
}
