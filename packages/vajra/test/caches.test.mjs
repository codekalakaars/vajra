import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

/**
 * The per-project tool caches, through the full stack where a tool exists on this machine.
 *
 * Each test sets HOME to a throwaway directory, so nothing is written to the developer's real home.
 * The cache lives below that HOME, and the shell reaches only the cache of the project it is on.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { prepareLaunch } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const { cacheEnvironment, ensureProjectCache, projectCacheDir, ProjectCacheError } = await import(
  pathToFileURL(join(dist, 'session', 'caches.js')).href
)

const view = probeBubblewrap()
const skipView = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'

// A home under /var/tmp stays visible in the view. /tmp is a private tmpfs inside it, so a home there
// would hide the cache's parent and make the isolation test prove less than it looks.
const base = existsSync('/var/tmp') ? '/var/tmp' : tmpdir()

const quote = value => `'${value.replaceAll("'", "'\\''")}'`

function toolPath(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() : null
}

const npm = toolPath('npm')
const go = toolPath('go')
const openssl = toolPath('openssl')
const python = (() => {
  const found = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf-8' })
  if (found.status !== 0) return null
  const executable = found.stdout.trim()
  return spawnSync(executable, ['-m', 'pip', '--version'], { encoding: 'utf-8' }).status === 0 ? executable : null
})()

function tempRoot(t, prefix) {
  const root = realpathSync(mkdtempSync(join(base, prefix)))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/** A throwaway home and project with the policy these tools need: src/ writable. */
function fixture(t) {
  const root = tempRoot(t, 'vajra-cache-project-')
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home)
  mkdirSync(join(project, 'src'), { recursive: true })
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true } } }))
  return { root, home, project }
}

function countFiles(dir) {
  let count = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countFiles(join(dir, entry.name))
    else count += 1
  }
  return count
}

// ---- the naming and creation rules -------------------------------------------------------------

test('the cache name is stable for one project and differs between two', () => {
  const home = mkdtempSync(join(tmpdir(), 'vajra-cache-home-'))
  const first = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-cache-a-')))
  const otherParent = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-cache-b-')))
  const second = join(otherParent, basename(first))
  mkdirSync(second)
  try {
    const a = projectCacheDir(first, home)
    assert.equal(projectCacheDir(first, home), a, 'the same project must get the same directory')
    const b = projectCacheDir(second, home)
    assert.notEqual(a, b, 'two projects must not share a directory')
    assert.match(basename(a), /^[A-Za-z0-9._-]+-[0-9a-f]{12}$/)
    assert.ok(basename(a).startsWith(`${basename(first)}-`), 'the project name should be readable in the cache name')
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(first, { recursive: true, force: true })
    rmSync(otherParent, { recursive: true, force: true })
  }
})

test('a name that is not safe for a path is reduced to letters, digits, dot, underscore and dash', () => {
  const home = mkdtempSync(join(tmpdir(), 'vajra-cache-home-'))
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-cache-weird-')))
  const project = join(parent, 'my project!')
  mkdirSync(project)
  try {
    const name = basename(projectCacheDir(project, home))
    assert.ok(name.startsWith('my-project-'), name)
    assert.match(name, /^[A-Za-z0-9._-]+$/)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(parent, { recursive: true, force: true })
  }
})

test('the cache directory and every tool folder are made private (0700)', () => {
  const home = mkdtempSync(join(tmpdir(), 'vajra-cache-home-'))
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-cache-proj-')))
  try {
    const dir = projectCacheDir(project, home)
    ensureProjectCache(dir)
    for (const path of [dir, ...Object.values(cacheEnvironment(dir))]) {
      assert.equal(statSync(path).mode & 0o777, 0o700, `${path} must be 0700`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  }
})

test('the environment names each tool and keeps HOME and XDG_CACHE_HOME alone', () => {
  assert.deepEqual(cacheEnvironment('/cache'), {
    npm_config_cache: '/cache/npm',
    npm_config_store_dir: '/cache/pnpm-store',
    YARN_CACHE_FOLDER: '/cache/yarn',
    PIP_CACHE_DIR: '/cache/pip',
    UV_CACHE_DIR: '/cache/uv',
    GOCACHE: '/cache/go-build',
    GOMODCACHE: '/cache/go-mod',
    BUN_INSTALL_CACHE_DIR: '/cache/bun',
  })
})

test('a symlink where the cache belongs is refused instead of followed', () => {
  const home = mkdtempSync(join(tmpdir(), 'vajra-cache-home-'))
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-cache-proj-')))
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-cache-other-')))
  try {
    const dir = projectCacheDir(project, home)
    mkdirSync(dirname(dir), { recursive: true })
    symlinkSync(elsewhere, dir)
    assert.throws(() => ensureProjectCache(dir), ProjectCacheError)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
    rmSync(elsewhere, { recursive: true, force: true })
  }
})

test('a plain file where the cache belongs is refused', () => {
  const home = mkdtempSync(join(tmpdir(), 'vajra-cache-home-'))
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-cache-proj-')))
  try {
    const dir = projectCacheDir(project, home)
    mkdirSync(dirname(dir), { recursive: true })
    writeFileSync(dir, 'not a directory\n')
    assert.throws(() => ensureProjectCache(dir), ProjectCacheError)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  }
})

test('the launch summary names the project cache', t => {
  const { home, project } = fixture(t)
  const previous = process.env.HOME
  process.env.HOME = home
  let launch
  try {
    launch = prepareLaunch(project, bwrap, null)
    const expected = `vajra: tool caches for this project: ${projectCacheDir(project, home)}`
    assert.ok(launch.messages.includes(`${expected}\n`), launch.messages.join(''))
  } finally {
    process.env.HOME = previous
    launch?.cleanup()
  }
})

// ---- npm -----------------------------------------------------------------------------------------

test('npm install writes its logs under the project cache and not under home', { skip: skipView || (npm ? false : 'npm is not installed') }, t => {
  const { home, project } = fixture(t)
  const app = join(project, 'src', 'app')
  mkdirSync(join(app, 'localpkg'), { recursive: true })
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true }))
  writeFileSync(join(app, 'localpkg', 'package.json'), JSON.stringify({ name: 'localpkg', version: '1.0.0', main: 'index.js' }))
  writeFileSync(join(app, 'localpkg', 'index.js'), 'module.exports = 1\n')

  const result = runInView(project, 'cd src/app && npm install --no-audit --no-fund --update-notifier=false ./localpkg', bwrap, { home })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(existsSync(join(app, 'node_modules', 'localpkg', 'package.json')))
  assert.equal(existsSync(join(home, '.npm')), false, 'npm must not write its cache into home')

  const cache = join(projectCacheDir(project, home), 'npm')
  assert.ok(countFiles(cache) > 0, `npm should have written under ${cache}`)
  assert.ok(existsSync(join(cache, '_logs')), 'npm keeps its logs under the cache directory')
})

// ---- pip -----------------------------------------------------------------------------------------

/**
 * A wheel of a tiny package, made here so the test needs no index and no network. pip's HTTP cache is
 * only written for an HTTPS index, so the test serves this wheel from a localhost HTTPS server with a
 * self-signed certificate; that is still offline, and it is the only way pip writes under its cache.
 */
function writeWheel(dir) {
  const script = `
import base64, hashlib, os, zipfile
name, version, out = 'localpkg', '1.0.0', ${JSON.stringify(dir)}
files = {
    f'{name}/__init__.py': b'VALUE = 1\\n',
    f'{name}-{version}.dist-info/METADATA': f'Metadata-Version: 2.1\\nName: {name}\\nVersion: {version}\\n'.encode(),
    f'{name}-{version}.dist-info/WHEEL': b'Wheel-Version: 1.0\\nGenerator: vajra test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n',
}
record = f'{name}-{version}.dist-info/RECORD'
lines = []
for path, data in files.items():
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b'=').decode()
    lines.append(f'{path},sha256={digest},{len(data)}')
lines.append(f'{record},,')
files[record] = ('\\n'.join(lines) + '\\n').encode()
with zipfile.ZipFile(os.path.join(out, f'{name}-{version}-py3-none-any.whl'), 'w', zipfile.ZIP_DEFLATED) as wheel:
    for path, data in files.items():
        wheel.writestr(path, data)
`
  const built = spawnSync(python, ['-c', script], { encoding: 'utf-8' })
  assert.equal(built.status, 0, built.stderr)
  return join(dir, 'localpkg-1.0.0-py3-none-any.whl')
}

function startWheelServer(wheel, sha, certificate, key) {
  const script = `
const https = require('node:https')
const fs = require('node:fs')
const path = require('node:path')
const [wheel, name, sha, certificate, key] = process.argv.slice(1)
const bytes = fs.readFileSync(wheel)
const file = path.basename(wheel)
const server = https.createServer({ cert: fs.readFileSync(certificate), key: fs.readFileSync(key) }, (request, response) => {
  response.setHeader('Cache-Control', 'public, max-age=3600')
  if (request.url === '/simple/' + name + '/') {
    response.setHeader('content-type', 'text/html')
    response.end('<a href="/simple/' + name + '/' + file + '#sha256=' + sha + '">' + file + '</a>')
    return
  }
  if (request.url === '/simple/' + name + '/' + file) {
    response.setHeader('content-type', 'application/octet-stream')
    response.end(bytes)
    return
  }
  response.statusCode = 404
  response.end('not found')
})
server.listen(0, '127.0.0.1', () => console.log(server.address().port))
`
  const child = spawn(process.execPath, ['-e', script, wheel, 'localpkg', sha, certificate, key], { stdio: ['ignore', 'pipe', 'inherit'] })
  const port = new Promise((resolve, reject) => {
    let out = ''
    child.stdout.on('data', chunk => {
      out += chunk
      const first = out.trim().split('\n')[0]
      if (first) resolve(Number(first))
    })
    child.on('error', reject)
    child.on('exit', code => reject(new Error(`the wheel server exited with ${code}`)))
  })
  return { port, close: () => child.kill() }
}

test('pip install writes its HTTP cache under the project cache and not under home', {
  skip: skipView || (python ? false : 'python with pip is not installed') || (openssl ? false : 'openssl is not installed'),
}, async t => {
  const { root, home, project } = fixture(t)
  const wheelhouse = join(root, 'wheelhouse')
  mkdirSync(wheelhouse)
  const wheel = writeWheel(wheelhouse)
  const sha = createHash('sha256').update(readFileSync(wheel)).digest('hex')
  const certificate = join(root, 'certificate.pem')
  const key = join(root, 'key.pem')
  const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', certificate, '-days', '1', '-subj', '/CN=127.0.0.1'], { encoding: 'utf-8' })
  assert.equal(generated.status, 0, generated.stderr)

  const server = startWheelServer(wheel, sha, certificate, key)
  t.after(server.close)
  const port = await server.port

  const result = runInView(project, `${quote(python)} -m pip install --target src/libs --index-url https://127.0.0.1:${port}/simple --trusted-host 127.0.0.1 --no-deps --disable-pip-version-check localpkg`, bwrap, { home })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(existsSync(join(project, 'src', 'libs', 'localpkg', '__init__.py')))

  assert.equal(existsSync(join(home, '.cache', 'pip')), false, 'pip must not write its default cache into home')
  assert.equal(existsSync(join(home, '.pip')), false)
  const cache = join(projectCacheDir(project, home), 'pip')
  assert.ok(existsSync(join(cache, 'http-v2')), `pip should cache under ${cache}`)
  assert.ok(countFiles(cache) > 0, 'the project pip cache should contain the downloaded index and wheel')
})

// ---- go ------------------------------------------------------------------------------------------

test('go build writes GOCACHE under the project cache and not under home', { skip: skipView || (go ? false : 'go is not installed') }, t => {
  const { home, project } = fixture(t)
  const module = join(project, 'src', 'gomod')
  mkdirSync(module, { recursive: true })
  writeFileSync(join(module, 'go.mod'), 'module example.com/tiny\n\ngo 1.20\n')
  writeFileSync(join(module, 'tiny.go'), 'package tiny\n\nfunc Add(a, b int) int { return a + b }\n')

  const result = runInView(project, 'cd src/gomod && GOTOOLCHAIN=local go build ./...', bwrap, { home })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(home, '.cache', 'go-build')), false, 'go must not write its default build cache into home')
  const cache = join(projectCacheDir(project, home), 'go-build')
  assert.ok(countFiles(cache) > 0, `go should have written its build cache under ${cache}`)
})

// ---- isolation -----------------------------------------------------------------------------------

test('a shell on one project can use its own cache but cannot list or write another project\'s', { skip: skipView }, t => {
  const root = tempRoot(t, 'vajra-cache-isolation-')
  const home = join(root, 'home')
  mkdirSync(home)
  const alpha = join(root, 'alpha')
  const beta = join(root, 'beta')
  for (const project of [alpha, beta]) {
    mkdirSync(join(project, 'src'), { recursive: true })
    writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1 }))
  }
  const alphaCache = projectCacheDir(alpha, home)
  const betaCache = projectCacheDir(beta, home)
  ensureProjectCache(alphaCache)
  ensureProjectCache(betaCache)

  // The project the shell is on can use its own cache; otherwise the denials below would prove nothing.
  const own = runInView(beta, `touch ${quote(join(betaCache, 'npm', 'ok'))}`, bwrap, { home })
  assert.equal(own.status, 0, own.stderr)
  assert.ok(existsSync(join(betaCache, 'npm', 'ok')))

  const listOther = runInView(beta, `ls ${quote(alphaCache)}`, bwrap, { home })
  assert.notEqual(listOther.status, 0, 'another project\'s cache must not be listable')
  const writeOther = runInView(beta, `touch ${quote(join(alphaCache, 'npm', 'intruder'))}`, bwrap, { home })
  assert.notEqual(writeOther.status, 0, 'another project\'s cache must not be writable')
  assert.equal(existsSync(join(alphaCache, 'npm', 'intruder')), false)

  const listParent = runInView(beta, `ls ${quote(join(home, '.cache', 'vajra'))}`, bwrap, { home })
  assert.notEqual(listParent.status, 0, 'the shared cache parent must not be listable')
  const listProjects = runInView(beta, `ls ${quote(join(home, '.cache', 'vajra', 'projects'))}`, bwrap, { home })
  assert.notEqual(listProjects.status, 0, 'the list of projects must not be listable')
})
