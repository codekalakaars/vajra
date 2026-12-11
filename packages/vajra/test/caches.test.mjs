import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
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
const pnpm = toolPath('pnpm')
const yarn = toolPath('yarn')
const bun = toolPath('bun')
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
function fixture(t, rights = { write: true }) {
  const root = tempRoot(t, 'vajra-cache-project-')
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home)
  mkdirSync(join(project, 'src'), { recursive: true })
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': rights } }))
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
    // MAVEN_OPTS is an option string naming a path under dir, not a path
    // itself, so only values that are paths under dir are statted here.
    for (const path of [dir, ...Object.values(cacheEnvironment(dir)).filter(value => value.startsWith(`${dir}/`))]) {
      assert.equal(statSync(path).mode & 0o777, 0o700, `${path} must be 0700`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  }
})

test('the environment names each tool and keeps HOME and XDG_CACHE_HOME alone', () => {
  // The nine original entries are unchanged (asserted as a subset in
  // ecosystems.test.mjs); the full set now also covers the ecosystems in the
  // table (Maven, Gradle, C/C++, .NET, PHP, Ruby, Deno, Dart/Flutter,
  // Elixir, Haskell, Zig; SwiftPM has no cache variable to name).
  assert.deepEqual(cacheEnvironment('/cache'), {
    npm_config_cache: '/cache/npm',
    pnpm_config_store_dir: '/cache/pnpm-store',
    YARN_CACHE_FOLDER: '/cache/yarn',
    PIP_CACHE_DIR: '/cache/pip',
    UV_CACHE_DIR: '/cache/uv',
    GOCACHE: '/cache/go-build',
    GOMODCACHE: '/cache/go-mod',
    // GOPATH joins the set so the go command can keep its sumdb lookup state
    // (GOPATH/pkg/sumdb) in the project cache instead of the denied home
    // directory; see the Go row in src/ecosystems/index.ts.
    GOPATH: '/cache/gopath',
    // GOTMPDIR joins the set so `go test` can execute its test binary from
    // the project cache instead of the noexec view /tmp (see the Go row in
    // src/ecosystems/index.ts and test/stack-workflows.test.mjs).
    GOTMPDIR: '/cache/go-tmp',
    BUN_INSTALL_CACHE_DIR: '/cache/bun',
    CARGO_HOME: '/cache/cargo',
    MAVEN_OPTS: '-Dmaven.repo.local=/cache/m2/repository',
    GRADLE_USER_HOME: '/cache/gradle',
    CCACHE_DIR: '/cache/ccache',
    NUGET_PACKAGES: '/cache/nuget/packages',
    NUGET_HTTP_CACHE_PATH: '/cache/nuget/http-cache',
    DOTNET_CLI_HOME: '/cache/dotnet',
    XDG_RUNTIME_DIR: '/cache/dotnet/run',
    COMPOSER_HOME: '/cache/composer',
    COMPOSER_CACHE_DIR: '/cache/composer/cache',
    BUNDLE_USER_HOME: '/cache/bundle',
    GEM_HOME: '/cache/gem',
    BUNDLE_PATH: '/cache/gem',
    DENO_DIR: '/cache/deno',
    PUB_CACHE: '/cache/pub-cache',
    MIX_HOME: '/cache/mix',
    HEX_HOME: '/cache/hex',
    CABAL_DIR: '/cache/cabal',
    STACK_ROOT: '/cache/stack',
    ZIG_GLOBAL_CACHE_DIR: '/cache/zig-global',
    ZIG_LOCAL_CACHE_DIR: '/cache/zig-local',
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

test('a read-only home refuses the cache with the reason and the fix, not a raw EACCES', () => {
  const home = mkdtempSync(join(tmpdir(), 'vajra-cache-home-'))
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-cache-proj-')))
  try {
    const dir = projectCacheDir(project, home)
    chmodSync(home, 0o555)
    assert.throws(() => ensureProjectCache(dir), error => {
      assert.ok(error instanceof ProjectCacheError)
      assert.match(error.message, /cannot create the tool cache directory/)
      assert.match(error.message, /not writable/)
      assert.match(error.message, /HOME=\S* writable|writable directory/)
      assert.doesNotMatch(error.message, /^EACCES/)
      return true
    })
  } finally {
    chmodSync(home, 0o755)
    rmSync(home, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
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
    launch = prepareLaunch(project, bwrap, null, { networkMode: 'open', verbose: true })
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

test('npm does not warn about an unknown store-dir environment config', { skip: skipView || (npm ? false : 'npm is not installed') }, t => {
  const { home, project } = fixture(t)
  const app = join(project, 'src', 'app')
  mkdirSync(app, { recursive: true })
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true }))

  // `npm_config_store_dir` was the old pnpm variable; npm read it as its own config and warned on every
  // run. These are the commands that printed the warning, so a regression shows up here.
  for (const command of ['npm --version', 'npm config get cache', 'cd src/app && npm ls']) {
    const result = runInView(project, command, bwrap, { home })
    assert.equal(result.status, 0, `${command}: ${result.stderr}`)
    assert.doesNotMatch(result.stderr, /Unknown env config/, `${command} must not warn about an unknown environment config`)
  }
})

// ---- pnpm ----------------------------------------------------------------------------------------

// pnpm writes a lockfile and replaces files while it links packages, so its folder needs delete as well
// as write. `src/` covers `src/app/node_modules`; the test does not add a rule for node_modules itself.
const pnpmPolicy = { write: true, delete: true }

test('pnpm store path points under the project cache', { skip: skipView || (pnpm ? false : 'pnpm is not installed') }, t => {
  const { home, project } = fixture(t)
  const result = runInView(project, 'pnpm store path', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const store = join(projectCacheDir(project, home), 'pnpm-store')
  const printed = result.stdout.trim()
  assert.ok(printed === store || printed.startsWith(`${store}/`), `${printed} should be under ${store}`)
})

test('an offline pnpm install writes its store under the project cache and not under home', { skip: skipView || (pnpm ? false : 'pnpm is not installed') }, t => {
  const { home, project } = fixture(t, pnpmPolicy)
  const app = join(project, 'src', 'app')
  mkdirSync(join(app, 'localpkg'), { recursive: true })
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true, dependencies: { localpkg: 'file:./localpkg' } }))
  writeFileSync(join(app, 'localpkg', 'package.json'), JSON.stringify({ name: 'localpkg', version: '1.0.0', main: 'index.js' }))
  writeFileSync(join(app, 'localpkg', 'index.js'), 'module.exports = 1\n')

  const result = runInView(project, 'cd src/app && pnpm install --offline --ignore-scripts', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.ok(existsSync(join(app, 'node_modules', 'localpkg', 'package.json')))

  assert.equal(existsSync(join(home, '.local', 'share', 'pnpm')), false, 'pnpm must not write its default store into home')
  const store = join(projectCacheDir(project, home), 'pnpm-store')
  assert.ok(countFiles(store) > 0, `pnpm should have written its store under ${store}`)
})

// ---- yarn ----------------------------------------------------------------------------------------

test('an offline yarn install writes YARN_CACHE_FOLDER under the project cache and not under home', { skip: skipView || (yarn ? false : 'yarn is not installed') }, t => {
  const { home, project } = fixture(t)
  const app = join(project, 'src', 'app')
  mkdirSync(join(app, 'localpkg'), { recursive: true })
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true, dependencies: { localpkg: 'file:./localpkg' } }))
  writeFileSync(join(app, 'localpkg', 'package.json'), JSON.stringify({ name: 'localpkg', version: '1.0.0', main: 'index.js' }))
  writeFileSync(join(app, 'localpkg', 'index.js'), 'module.exports = 1\n')

  const result = runInView(project, 'cd src/app && yarn install --offline --non-interactive', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.ok(existsSync(join(app, 'node_modules', 'localpkg')))

  assert.equal(existsSync(join(home, '.cache', 'yarn')), false, 'yarn must not write its default cache into home')
  const cache = join(projectCacheDir(project, home), 'yarn')
  assert.ok(countFiles(cache) > 0, `yarn should have written its cache under ${cache}`)
})

// ---- bun -----------------------------------------------------------------------------------------

/**
 * Bun's install is not exercised here: it stages files in its cache and renames them into the project,
 * and the cache is a separate bind mount, so that rename fails with EXDEV even though the variable is
 * honoured. `bun pm cache` is the cache bun reports, so it proves the variable without that limitation.
 */
test('bun pm cache names the project cache', { skip: skipView || (bun ? false : 'bun is not installed') }, t => {
  const { home, project } = fixture(t)
  const app = join(project, 'src', 'app')
  mkdirSync(app, { recursive: true })
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true }))

  const result = runInView(project, 'cd src/app && bun pm cache', bwrap, { home })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), join(projectCacheDir(project, home), 'bun'))
  assert.equal(existsSync(join(home, '.bun')), false, 'bun must not report its cache under home')
})

// ---- pip -----------------------------------------------------------------------------------------

/**
 * A wheel of a tiny package, made here so the test needs no index and no network. pip's HTTP cache is
 * only written for an HTTPS index, so the test serves this wheel from a localhost HTTPS server with a
 * self-signed certificate; that is still offline, and it is the only way pip writes under its cache.
 *
 * The folder inside the cache differs by version: pip before 23.3 writes under `http/`, and pip 23.3
 * and later write under `http-v2/`. Both honour `PIP_CACHE_DIR` (verified with pip 22.0.2, which writes
 * under `http/`, and with current pip, which writes under `http-v2/`), so only the subfolder name is
 * version-dependent, not whether the cache is used.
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

  const cache = join(projectCacheDir(project, home), 'pip')

  // The version-independent claim is that pip honours PIP_CACHE_DIR. These two checks prove that inside
  // the shell without depending on where any pip version keeps its files.
  const envResult = runInView(project, 'printf %s "$PIP_CACHE_DIR"', bwrap, { home })
  assert.equal(envResult.status, 0, envResult.stderr)
  assert.equal(envResult.stdout.trim(), cache, 'PIP_CACHE_DIR inside the shell should name the project pip cache')

  const reportedResult = runInView(project, `${quote(python)} -m pip cache dir`, bwrap, { home })
  assert.equal(reportedResult.status, 0, reportedResult.stderr || reportedResult.stdout)
  const reported = reportedResult.stdout.trim()
  assert.ok(reported === cache || reported.startsWith(`${cache}/`), `pip cache dir reported ${reported}, which should be under ${cache}`)

  const result = runInView(project, `${quote(python)} -m pip install --target src/libs --index-url https://127.0.0.1:${port}/simple --trusted-host 127.0.0.1 --no-deps --disable-pip-version-check localpkg`, bwrap, { home })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(existsSync(join(project, 'src', 'libs', 'localpkg', '__init__.py')))

  assert.equal(existsSync(join(home, '.cache', 'pip')), false, 'pip must not write its default cache into home')
  assert.equal(existsSync(join(home, '.pip')), false)

  // pip 22.0.2 was verified to write its HTTP cache too, only under `http/` instead of `http-v2/`, so
  // files being written is asserted for every version and only the subfolder name follows the version.
  const versionResult = spawnSync(python, ['-m', 'pip', '--version'], { encoding: 'utf-8' })
  const versionMatch = /pip (\d+)\.(\d+)(?:\.(\d+))?/.exec(versionResult.stdout ?? '')
  const pipVersion = versionMatch ? [Number(versionMatch[1]), Number(versionMatch[2]), Number(versionMatch[3] ?? 0)] : null
  const atLeastHttpV2 = pipVersion !== null && (pipVersion[0] > 23 || (pipVersion[0] === 23 && pipVersion[1] >= 3))
  if (pipVersion === null) {
    t.diagnostic(`could not parse the pip version from "${(versionResult.stdout ?? '').trim()}"; asserting the HTTP cache is under either http/ or http-v2/`)
  } else if (atLeastHttpV2) {
    t.diagnostic(`pip ${pipVersion.join('.')} writes its HTTP cache under http-v2/`)
  } else {
    t.diagnostic(`pip ${pipVersion.join('.')} predates http-v2 (introduced in pip 23.3) and writes its HTTP cache under http/ instead; the http-v2 assertion is replaced by the http assertion`)
  }
  assert.ok(countFiles(cache) > 0, 'the project pip cache should contain the downloaded index and wheel')
  if (pipVersion === null) {
    assert.ok(existsSync(join(cache, 'http-v2')) || existsSync(join(cache, 'http')), `pip should cache under ${cache}`)
  } else if (atLeastHttpV2) {
    assert.ok(existsSync(join(cache, 'http-v2')), `pip ${pipVersion.join('.')} should cache under ${join(cache, 'http-v2')}`)
  } else {
    assert.ok(existsSync(join(cache, 'http')), `pip ${pipVersion.join('.')} should cache under ${join(cache, 'http')}`)
  }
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

const cargo = toolPath('cargo')

test('rustup cargo works with a read-only toolchain and a project-only Cargo home', { skip: skipView || (!cargo ? 'cargo is not installed' : false) }, t => {
  const { root, home, project } = fixture(t)
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true, delete: true } } }))
  const rustup = realpathSync(join(dirname(cargo), 'rustup'))
  const cargoBin = join(home, '.cargo', 'bin')
  const rustupHome = join(home, '.rustup')
  const realCargoHome = dirname(dirname(cargo))
  const cargoEntriesBefore = readdirSync(realCargoHome).sort()
  mkdirSync(cargoBin, { recursive: true })
  copyFileSync(rustup, join(cargoBin, 'rustup'))
  symlinkSync('rustup', join(cargoBin, 'cargo'))
  symlinkSync('rustup', join(cargoBin, 'rustc'))
  // Reuse the installed toolchain through a symlink, while HOME and all writable cargo state stay fake.
  symlinkSync(realpathSync(join(dirname(cargo), '..', '..', '.rustup')), rustupHome)
  const realRustupHome = realpathSync(rustupHome)
  const rustupSettingsBefore = readFileSync(join(realRustupHome, 'settings.toml'), 'utf-8')
  writeFileSync(join(home, '.cargo', 'credentials.toml'), 'token = "must-not-be-visible"\n')
  writeFileSync(join(home, '.cargo', 'config.toml'), '[net]\noffline = true\n')
  mkdirSync(join(home, '.cargo', 'registry'), { recursive: true })
  writeFileSync(join(home, '.cargo', 'registry', 'must-not-be-visible'), 'private cache')

  const dep = join(project, 'src', 'dep')
  mkdirSync(join(dep, 'src'), { recursive: true })
  writeFileSync(join(dep, 'Cargo.toml'), '[package]\nname = "localdep"\nversion = "0.1.0"\nedition = "2021"\n')
  writeFileSync(join(dep, 'src', 'lib.rs'), 'pub fn answer() -> u32 { 42 }\n')
  writeFileSync(join(project, 'src', 'Cargo.toml'), '[package]\nname = "tiny"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nlocaldep = { path = "dep" }\n')
  writeFileSync(join(project, 'src', 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "localdep"\nversion = "0.1.0"\n\n[[package]]\nname = "tiny"\nversion = "0.1.0"\ndependencies = [\n "localdep",\n]\n')
  mkdirSync(join(project, 'src', 'src'), { recursive: true })
  mkdirSync(join(project, 'src', 'out'))
  writeFileSync(join(project, 'src', 'src', 'main.rs'), 'fn main() { assert_eq!(localdep::answer(), 42); }\n')

  const previousPath = process.env.PATH
  const result = (() => {
    process.env.PATH = `${cargoBin}:${previousPath ?? ''}`
    try {
      return runInView(project,
        `cd src && cargo --version && CARGO_TARGET_DIR=out cargo build --offline && CARGO_TARGET_DIR=out cargo test --offline && ` +
        `! cat "$HOME/.cargo/credentials.toml" >/dev/null 2>&1 && ` +
        `! cat "$HOME/.cargo/config.toml" >/dev/null 2>&1 && ` +
        `! ls "$HOME/.cargo/registry" >/dev/null 2>&1 && ` +
        `! touch "$HOME/.rustup/should-not-write"`, bwrap, { home })
    } finally {
      process.env.PATH = previousPath
    }
  })()
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /cargo 1\./)
  assert.ok(existsSync(join(project, 'src', 'out', 'debug', 'tiny')) || existsSync(join(project, 'src', 'out', 'debug', 'deps')))
  assert.equal(existsSync(join(rustupHome, 'should-not-write')), false)
  assert.ok(existsSync(join(projectCacheDir(project, home), 'cargo')), 'Cargo must use this project\'s CARGO_HOME')
  assert.deepEqual(readdirSync(realCargoHome).sort(), cargoEntriesBefore, 'Cargo must not create files in the developer\'s ~/.cargo')
  assert.equal(readFileSync(join(realRustupHome, 'settings.toml'), 'utf-8'), rustupSettingsBefore, 'rustup settings must stay unchanged')
})

test('cargo build and test use a policy-writable target folder', { skip: skipView || (!cargo ? 'cargo is not installed' : false) }, t => {
  const { project, home } = fixture(t)
  mkdirSync(join(project, 'target'), { recursive: true })
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true }, paths: { 'target/': { write: true, delete: true } } }))

  const cargoBin = join(home, '.cargo', 'bin')
  mkdirSync(cargoBin, { recursive: true })
  copyFileSync(realpathSync(join(dirname(cargo), 'rustup')), join(cargoBin, 'rustup'))
  symlinkSync('rustup', join(cargoBin, 'cargo'))
  symlinkSync('rustup', join(cargoBin, 'rustc'))
  symlinkSync(realpathSync(join(dirname(cargo), '..', '..', '.rustup')), join(home, '.rustup'))

  mkdirSync(join(project, 'dep', 'src'), { recursive: true })
  mkdirSync(join(project, 'src'), { recursive: true })
  writeFileSync(join(project, 'Cargo.toml'), '[package]\nname = "tiny-target"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nlocaldep = { path = "dep" }\n')
  writeFileSync(join(project, 'src', 'main.rs'), 'fn main() { assert_eq!(localdep::answer(), 42); }\n')
  writeFileSync(join(project, 'dep', 'Cargo.toml'), '[package]\nname = "localdep"\nversion = "0.1.0"\nedition = "2021"\n')
  writeFileSync(join(project, 'dep', 'src', 'lib.rs'), 'pub fn answer() -> u32 { 42 }\n')

  const previousPath = process.env.PATH
  let result
  process.env.PATH = `${cargoBin}:${previousPath ?? ''}`
  try {
    result = runInView(project, 'cargo --version && cargo build --offline && cargo test --offline', bwrap, { home })
  } finally {
    process.env.PATH = previousPath
  }
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /cargo 1\./)
  assert.ok(existsSync(join(project, 'target', 'debug', 'tiny-target')) || existsSync(join(project, 'target', 'debug', 'deps')))
})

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
  writeFileSync(join(alphaCache, 'cargo', 'marker'), 'project A cargo home')

  // The project the shell is on can use its own cache; otherwise the denials below would prove nothing.
  const own = runInView(beta, `touch ${quote(join(betaCache, 'npm', 'ok'))}`, bwrap, { home })
  assert.equal(own.status, 0, own.stderr)
  assert.ok(existsSync(join(betaCache, 'npm', 'ok')))

  const listOther = runInView(beta, `ls ${quote(alphaCache)}`, bwrap, { home })
  assert.notEqual(listOther.status, 0, 'another project\'s cache must not be listable')
  const writeOther = runInView(beta, `touch ${quote(join(alphaCache, 'npm', 'intruder'))}`, bwrap, { home })
  assert.notEqual(writeOther.status, 0, 'another project\'s cache must not be writable')
  assert.equal(existsSync(join(alphaCache, 'npm', 'intruder')), false)
  const readOtherCargoHome = runInView(beta, `cat ${quote(join(alphaCache, 'cargo', 'marker'))}`, bwrap, { home })
  assert.notEqual(readOtherCargoHome.status, 0, 'another project\'s CARGO_HOME must not be readable')

  // The view now holds only the current project's cache, so listing a parent may show that one
  // name but must never show another project. (Before the allowlisted view, Landlock denied the
  // listing outright because the parents did not exist in it.)
  const listParent = runInView(beta, `ls ${quote(join(home, '.cache', 'vajra'))} 2>&1`, bwrap, { home })
  assert.ok(listParent.status !== 0 || !listParent.stdout.includes(basename(alphaCache)), 'the shared cache parent must not reveal another project\'s cache')
  const listProjects = runInView(beta, `ls ${quote(join(home, '.cache', 'vajra', 'projects'))} 2>&1`, bwrap, { home })
  assert.ok(listProjects.status !== 0 || !listProjects.stdout.includes(basename(alphaCache)), 'the list of projects must not show another project')
})
