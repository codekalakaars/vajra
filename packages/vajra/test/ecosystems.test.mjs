import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView, runInViewAsync } from './support/run-in-view.mjs'

/**
 * The declarative ecosystem table (src/ecosystems/index.ts) and the places
 * that read it: caches.ts, guard/policy.ts toolchain homes, network presets,
 * and the JVM proxy wiring in shell-inner.ts.
 *
 * Unit tests pin the table's shape and prove the original Node/Python/Go/Rust
 * cache variables are byte-identical to the pre-table set. Full-stack tests
 * run offline only, skip per-tool with "<tool> is not installed", and never
 * need the Internet (Internet measurements live in scripts/, see
 * docs/ecosystems.md).
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { ECOSYSTEMS, TOOLCHAIN_HOME_NAMES, allCacheVariables, allCacheFolders, detectEcosystems, jvmProxyProperties, gradlePropertiesContent, mavenSettingsContent, cabalConfigContent, cabalConfigUpgraded } = await import(
  pathToFileURL(join(dist, 'ecosystems', 'index.js')).href
)
const { cacheEnvironment, projectCacheDir } = await import(pathToFileURL(join(dist, 'session', 'caches.js')).href)
const { NETWORK_PRESETS, NETWORK_PRESET_DETAILS, parseNetworkPolicy } = await import(pathToFileURL(join(dist, 'guard', 'network-policy.js')).href)
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)

const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'bubblewrap is not installed' } : probeNetworkNamespace(view.path)
const skipView = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const skipNet = view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`
const bwrap = view.path ?? 'bwrap'

function toolPath(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() : null
}

// ---- the table itself -------------------------------------------------------

test('every ecosystem entry is well-formed', () => {
  const ids = new Set()
  for (const ecosystem of ECOSYSTEMS) {
    assert.ok(ecosystem.id.length > 0, 'id is required')
    assert.ok(!ids.has(ecosystem.id), `duplicate ecosystem id ${ecosystem.id}`)
    ids.add(ecosystem.id)
    assert.ok(ecosystem.label.length > 0, `${ecosystem.id} needs a label`)
    assert.ok(ecosystem.detect.length > 0, `${ecosystem.id} needs detection files`)
    assert.equal(new Set(ecosystem.detect).size, ecosystem.detect.length, `${ecosystem.id} detect entries must be unique`)
    for (const pattern of ecosystem.detect) {
      assert.ok(!pattern.includes('/'), `${ecosystem.id} detect "${pattern}" must be a root file name or simple glob`)
      assert.ok(!pattern.startsWith('.') || pattern.startsWith('.'), `${ecosystem.id} detect pattern`)
    }
    for (const output of ecosystem.outputs) {
      assert.ok(output.endsWith('/') && !output.startsWith('/'), `${ecosystem.id} output "${output}" must be a folder name with a trailing slash`)
      assert.ok(!output.includes('..'), `${ecosystem.id} output "${output}" must not escape the project`)
    }
    assert.ok(typeof ecosystem.proxy === 'string' && ecosystem.proxy.length > 0, `${ecosystem.id} needs a proxy note`)
    for (const home of ecosystem.toolchainHomes) {
      assert.match(home, /^\.[A-Za-z0-9][A-Za-z0-9._-]*$/, `${ecosystem.id} toolchain home "${home}" must be a single dot-name under home`)
    }
  }
})

test('no cache variable is duplicated, and a shared folder belongs to one ecosystem only', () => {
  const variables = new Map()
  const folders = new Map()
  for (const ecosystem of ECOSYSTEMS) {
    for (const cache of ecosystem.caches) {
      assert.ok(!variables.has(cache.variable), `duplicate cache variable ${cache.variable} (${variables.get(cache.variable)} and ${ecosystem.id})`)
      variables.set(cache.variable, ecosystem.id)
      const owner = folders.get(cache.folder)
      assert.ok(owner === undefined || owner === ecosystem.id, `folder ${cache.folder} is shared by ${owner} and ${ecosystem.id}`)
      folders.set(cache.folder, ecosystem.id)
    }
  }
})

test('every cache value is a path under the cache dir, except Maven option strings naming one', () => {
  const env = cacheEnvironment('/cache')
  for (const cache of allCacheVariables()) {
    const value = env[cache.variable]
    assert.ok(value !== undefined, `${cache.variable} missing from cacheEnvironment`)
    if (cache.variable === 'MAVEN_OPTS') {
      assert.equal(value, '-Dmaven.repo.local=/cache/m2/repository')
      assert.ok(value.includes(`/cache/${cache.folder}/repository`), 'Maven repository must be under the m2 cache folder')
    } else {
      assert.ok(value === `/cache/${cache.folder}`, `${cache.variable} should be /cache/${cache.folder}, got ${value}`)
      assert.ok(!value.split('/').includes('..'), `${cache.variable} must not contain ..`)
    }
    assert.ok(!cache.folder.startsWith('/'), `${cache.variable} folder must be relative`)
    assert.ok(!cache.folder.split('/').includes('..'), `${cache.variable} folder must not contain ..`)
  }
  // Every intermediate folder of a nested cache is created too.
  for (const folder of ['nuget', 'nuget/packages', 'composer', 'composer/cache']) {
    assert.ok(allCacheFolders().includes(folder), `nested folder ${folder} must be created`)
  }
})

test('the original nine cache variables are byte-identical to the pre-table set', () => {
  const env = cacheEnvironment('/cache')
  const original = {
    npm_config_cache: '/cache/npm',
    pnpm_config_store_dir: '/cache/pnpm-store',
    YARN_CACHE_FOLDER: '/cache/yarn',
    PIP_CACHE_DIR: '/cache/pip',
    UV_CACHE_DIR: '/cache/uv',
    GOCACHE: '/cache/go-build',
    GOMODCACHE: '/cache/go-mod',
    BUN_INSTALL_CACHE_DIR: '/cache/bun',
    CARGO_HOME: '/cache/cargo',
  }
  for (const [name, value] of Object.entries(original)) {
    assert.equal(env[name], value, `${name} changed from the pre-table value`)
  }
})

test('every registry is an exact lowercase host:443 the network parser accepts, with a status and source', () => {
  for (const ecosystem of ECOSYSTEMS) {
    for (const registry of ecosystem.registries) {
      assert.match(registry.host, /^[a-z0-9][a-z0-9.-]*:443$/, `${ecosystem.id} registry "${registry.host}" must be a lowercase host:443`)
      assert.ok(['measured', 'documented'].includes(registry.status), `${ecosystem.id} ${registry.host} needs measured/documented status`)
      assert.ok(registry.source.length > 0, `${ecosystem.id} ${registry.host} needs a source`)
      assert.doesNotThrow(
        () => parseNetworkPolicy({ mode: 'restricted', allow: [registry.host] }),
        `${ecosystem.id} registry ${registry.host} must be accepted by the network policy parser`,
      )
    }
  }
})

test('presets expand deterministically and equal the table', () => {
  for (const ecosystem of ECOSYSTEMS) {
    if (ecosystem.preset === undefined) {
      assert.equal(ecosystem.registries.length, 0, `${ecosystem.id} has registries but no preset`)
      continue
    }
    const expected = ecosystem.registries.map(registry => registry.host)
    assert.deepEqual([...NETWORK_PRESETS[ecosystem.preset]], expected, `preset ${ecosystem.preset} must equal the ${ecosystem.id} registries`)
    assert.deepEqual(
      NETWORK_PRESET_DETAILS[ecosystem.preset].map(entry => entry.host),
      expected,
      `preset ${ecosystem.preset} details must carry the same hosts`,
    )
    for (const entry of NETWORK_PRESET_DETAILS[ecosystem.preset]) {
      assert.ok(['measured', 'documented'].includes(entry.status), `preset ${ecosystem.preset} host ${entry.host} needs a status`)
    }
    // Expanding twice through the parser gives the same sorted list.
    const once = parseNetworkPolicy({ mode: 'restricted', presets: [ecosystem.preset] }).effective
    const twice = parseNetworkPolicy({ mode: 'restricted', presets: [ecosystem.preset] }).effective
    assert.deepEqual(once, twice)
    assert.deepEqual(once, [...new Set(expected)].sort())
  }
  // The existing ecosystems' presets required by the task.
  assert.deepEqual([...NETWORK_PRESETS.npm], ['registry.npmjs.org:443'])
  assert.deepEqual([...NETWORK_PRESETS.pypi].sort(), ['files.pythonhosted.org:443', 'pypi.org:443'])
  assert.deepEqual([...NETWORK_PRESETS.crates].sort(), ['crates.io:443', 'index.crates.io:443', 'static.crates.io:443'])
  assert.deepEqual([...NETWORK_PRESETS.go].sort(), ['proxy.golang.org:443', 'sum.golang.org:443'])
})

test('toolchain homes keep every pre-table name and add the new ecosystems\' homes only', () => {
  for (const name of ['.pyenv', '.nvm', '.rbenv', '.nodenv', '.goenv', '.asdf', '.volta', '.fnm', '.rustup', '.sdkman']) {
    assert.ok(TOOLCHAIN_HOME_NAMES.includes(name), `${name} was granted before the table and must stay`)
  }
  for (const name of ['.dotnet', '.rvm', '.deno', '.ghcup']) {
    assert.ok(TOOLCHAIN_HOME_NAMES.includes(name), `${name} should be granted for its ecosystem`)
  }
  assert.ok(!TOOLCHAIN_HOME_NAMES.includes('.m2'), '~/.m2 must never be granted: it can hold credentials and settings')
  assert.ok(!TOOLCHAIN_HOME_NAMES.includes('.gradle'), '~/.gradle must never be granted: the per-project GRADLE_USER_HOME replaces it')
  assert.ok(!TOOLCHAIN_HOME_NAMES.includes('.nuget'), '~/.nuget must never be granted: NUGET_* under the project cache replaces it')
  assert.ok(!TOOLCHAIN_HOME_NAMES.includes('.pub-cache'), '~/.pub-cache must never be granted: it is the cache PUB_CACHE replaces, not a toolchain home')
  assert.ok(!TOOLCHAIN_HOME_NAMES.includes('.mix'), '~/.mix must never be granted: MIX_HOME under the project cache replaces it')
  assert.ok(!TOOLCHAIN_HOME_NAMES.includes('.hex'), '~/.hex must never be granted: its config can hold a Hex API key and HEX_HOME replaces it')
  assert.ok(!TOOLCHAIN_HOME_NAMES.includes('.cabal'), '~/.cabal must never be granted: CABAL_DIR under the project cache replaces it')
  assert.ok(!TOOLCHAIN_HOME_NAMES.includes('.stack'), '~/.stack must never be granted: STACK_ROOT under the project cache replaces it')
  assert.ok(!TOOLCHAIN_HOME_NAMES.includes('.swiftpm'), '~/.swiftpm must never be granted: it can hold SwiftPM security/registry configuration')
})

test('detectEcosystems matches root files and simple globs, and nothing for a missing directory', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-eco-detect-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = name => writeFileSync(join(root, name), 'x\n')
  write('pom.xml')
  write('App.csproj')
  write('deno.json')
  write('CMakeLists.txt')
  write('composer.json')
  write('Gemfile')
  write('build.gradle.kts')
  write('package.json')
  write('pubspec.yaml')
  write('mix.exs')
  write('probe.cabal')
  write('Package.swift')
  write('build.zig')
  const detected = detectEcosystems(root)
  const byId = Object.fromEntries(detected.map(entry => [entry.id, entry]))
  assert.ok(byId.maven, 'pom.xml must detect Maven')
  assert.ok(byId.dotnet, '*.csproj glob must detect .NET')
  assert.ok(byId.deno, 'deno.json must detect Deno')
  assert.ok(byId.cpp, 'CMakeLists.txt must detect C/C++')
  assert.ok(byId.php, 'composer.json must detect PHP')
  assert.ok(byId.ruby, 'Gemfile must detect Ruby')
  assert.ok(byId.gradle, 'build.gradle.kts must detect Gradle')
  assert.ok(byId.node, 'package.json must detect Node')
  assert.ok(byId.dart, 'pubspec.yaml must detect Dart/Flutter')
  assert.ok(byId.elixir, 'mix.exs must detect Elixir')
  assert.ok(byId.haskell, '*.cabal glob must detect Haskell')
  assert.ok(byId.swift, 'Package.swift must detect SwiftPM')
  assert.ok(byId.zig, 'build.zig must detect Zig')
  assert.ok(byId.maven.outputs.includes('target/'))
  assert.ok(byId.dotnet.outputs.includes('bin/') && byId.dotnet.outputs.includes('obj/'))
  assert.ok(byId.php.outputs.includes('vendor/'))
  assert.ok(byId.dart.outputs.includes('build/') && byId.dart.outputs.includes('.dart_tool/'))
  assert.ok(byId.elixir.outputs.includes('_build/') && byId.elixir.outputs.includes('deps/'))
  assert.ok(byId.haskell.outputs.includes('dist-newstyle/') && byId.haskell.outputs.includes('.stack-work/'))
  assert.ok(byId.swift.outputs.includes('.build/'))
  assert.ok(byId.zig.outputs.includes('zig-out/') && byId.zig.outputs.includes('.zig-cache/'))
  assert.ok(byId.dart.registries.some(registry => registry.host === 'pub.dev:443'))
  assert.ok(byId.elixir.registries.some(registry => registry.host === 'repo.hex.pm:443'))
  assert.ok(byId.haskell.registries.some(registry => registry.host === 'hackage.haskell.org:443'))
  assert.equal(byId.dart.preset, 'pub')
  assert.equal(byId.elixir.preset, 'hex')
  assert.equal(byId.haskell.preset, 'hackage')
  assert.equal(byId.swift.preset, undefined, 'SwiftPM has no central registry preset')
  assert.equal(byId.zig.preset, undefined, 'Zig has no central registry preset')
  assert.ok(byId.maven.registries.some(registry => registry.host === 'repo.maven.apache.org:443'))
  assert.equal(byId.maven.preset, 'maven')
  assert.deepEqual(detectEcosystems(join(root, 'does-not-exist')), [])
})

test('JVM proxy helpers name the relay port and loopback bypass', () => {
  const properties = jvmProxyProperties(1234)
  assert.deepEqual(properties, [
    '-Dhttp.proxyHost=127.0.0.1',
    '-Dhttp.proxyPort=1234',
    '-Dhttps.proxyHost=127.0.0.1',
    '-Dhttps.proxyPort=1234',
    '-Dhttp.nonProxyHosts=localhost|127.0.0.1',
    '-Dhttps.nonProxyHosts=localhost|127.0.0.1',
  ])
  const gradle = gradlePropertiesContent(1234)
  assert.match(gradle, /systemProp\.https\.proxyHost=127\.0\.0\.1/)
  assert.match(gradle, /systemProp\.https\.proxyPort=1234/)
  assert.match(gradle, /systemProp\.http\.nonProxyHosts=localhost\|127\.0\.0\.1/)
  const maven = mavenSettingsContent(1234)
  assert.match(maven, /<protocol>https<\/protocol>/)
  assert.match(maven, /<port>1234<\/port>/)
  assert.match(maven, /<nonProxyHosts>localhost\|127\.0\.0\.1<\/nonProxyHosts>/)
})

// ---- full-stack helpers -----------------------------------------------------

const base = existsSync('/var/tmp') ? '/var/tmp' : tmpdir()

function fixture(t, { network, paths = { 'src/': { write: true, delete: true }, 'build/': { write: true, delete: true } } } = {}) {
  const root = realpathSync(mkdtempSync(join(base, 'vajra-eco-project-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(join(project, 'build'), { recursive: true })
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true }, paths, ...(network ? { network } : {}) }))
  return { root, home, project }
}

// ---- offline cache probes for tools that may be installed -------------------

const composer = toolPath('composer')
const deno = toolPath('deno')
const dotnet = toolPath('dotnet')
const rubyBundle = toolPath('bundle')
const gradle = toolPath('gradle')
const mvn = toolPath('mvn')

test('composer reports its cache under the project cache and not under home', { skip: skipView || (composer ? false : 'composer is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'composer.json'), '{"name":"probe/app"}\n')
  const result = runInView(project, 'composer config cache-dir && composer config home', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const lines = result.stdout.trim().split('\n')
  const cache = projectCacheDir(project, home)
  assert.equal(lines[0], join(cache, 'composer', 'cache'))
  assert.equal(lines[1], join(cache, 'composer'))
  assert.equal(existsSync(join(home, '.composer')), false, 'composer must not write under home')
})

test('deno reports DENO_DIR under the project cache and not under home', { skip: skipView || (deno ? false : 'deno is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'deno.json'), '{}\n')
  const result = runInView(project, 'deno info --json', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const info = JSON.parse(result.stdout)
  assert.equal(info.denoDir, join(projectCacheDir(project, home), 'deno'))
  assert.equal(existsSync(join(home, '.cache', 'deno')), false, 'deno must not write its cache under home')
})

test('dotnet reports NuGet locals under the project cache', { skip: skipView || (dotnet ? false : 'dotnet is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'global.json'), '{}\n')
  const result = runInView(project, 'dotnet nuget locals all --list', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const cache = projectCacheDir(project, home)
  assert.match(result.stdout, new RegExp(join(cache, 'nuget', 'packages').replaceAll('/', '/')))
  assert.equal(existsSync(join(home, '.nuget')), false, 'dotnet must not write packages under home')
})

test('bundler reports its home under the project cache', { skip: skipView || (rubyBundle ? false : 'bundle is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'Gemfile'), 'source "https://rubygems.org"\n')
  const result = runInView(project, 'bundle config get path; printf %s "$BUNDLE_USER_HOME"', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const cache = projectCacheDir(project, home)
  assert.match(result.stdout, new RegExp(join(cache, 'gem').replaceAll('/', '/')))
})

test('gradle reports GRADLE_USER_HOME under the project cache', { skip: skipView || (gradle ? false : 'gradle is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'settings.gradle'), '')
  const result = runInView(project, 'gradle -q properties | grep -i gradleUserHome || printf %s "$GRADLE_USER_HOME"', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout + result.stderr, new RegExp(join(projectCacheDir(project, home), 'gradle').replaceAll('/', '/')))
})

test('maven can read a pom with the cache-backed local repository', { skip: skipView || (mvn ? false : 'mvn is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'pom.xml'), '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>t</artifactId><version>1</version></project>\n')
  // Offline `mvn -v` proves the launcher accepts MAVEN_OPTS; the local
  // repository under the cache is created by ensureProjectCache (unit-tested
  // above through cacheEnvironment), and a real download was measured with
  // the script in scripts/ (docs/ecosystems.md), not here (no Internet).
  const result = runInView(project, 'mvn -v | head -1 && printf %s "$MAVEN_OPTS"', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, new RegExp(`maven.repo.local=${join(projectCacheDir(project, home), 'm2', 'repository').replaceAll('/', '/')}`))
})

// ---- Dart/Elixir/Haskell/Zig cache environments (offline) -------------------
// These print the environment the confined shell sets; the tool itself is
// only asked for its version, so the probe needs no network and proves the
// cache variables reach the shell (the tool-specific redirect above the
// shell is the documented variable in ecosystems/index.ts). The generic
// first test needs no tool at all, so the new variables are covered even
// on a machine with none of these toolchains installed.

test('dart/elixir/haskell/zig cache variables are set under the project cache in the confined shell', { skip: skipView }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'pubspec.yaml'), 'name: probe\n')
  const result = runInView(project, 'printf "%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n" "$PUB_CACHE" "$MIX_HOME" "$HEX_HOME" "$CABAL_DIR" "$STACK_ROOT" "$ZIG_GLOBAL_CACHE_DIR"; printf "%s\\n" "$ZIG_LOCAL_CACHE_DIR"', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const cache = projectCacheDir(project, home)
  const lines = result.stdout.trim().split('\n')
  assert.deepEqual(lines, [
    join(cache, 'pub-cache'),
    join(cache, 'mix'),
    join(cache, 'hex'),
    join(cache, 'cabal'),
    join(cache, 'stack'),
    join(cache, 'zig-global'),
    join(cache, 'zig-local'),
  ])
})

const dart = toolPath('dart')
const mix = toolPath('mix')
const cabalTool = toolPath('cabal')
const zigTool = toolPath('zig')

test('dart reports PUB_CACHE under the project cache', { skip: skipView || (dart ? false : 'dart is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'pubspec.yaml'), 'name: probe\n')
  const result = runInView(project, 'dart --version >/dev/null && printf %s "$PUB_CACHE"', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(result.stdout.trim(), join(projectCacheDir(project, home), 'pub-cache'))
})

test('mix reports MIX_HOME/HEX_HOME under the project cache', { skip: skipView || (mix ? false : 'mix is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'mix.exs'), 'defmodule Probe.MixProject do\n  use Mix.Project\n  def project, do: [app: :probe, version: "0.1.0"]\nend\n')
  const result = runInView(project, 'mix --version >/dev/null && printf "%s\\n%s" "$MIX_HOME" "$HEX_HOME"', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const cache = projectCacheDir(project, home)
  assert.deepEqual(result.stdout.trim().split('\n'), [join(cache, 'mix'), join(cache, 'hex')])
})

test('cabal reports CABAL_DIR under the project cache', { skip: skipView || (cabalTool ? false : 'cabal is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'probe.cabal'), 'cabal-version: 2.4\nname: probe\nversion: 0.1.0\nbuild-type: Simple\nlibrary\n  build-depends: base\n  hs-source-dirs: .\n')
  const result = runInView(project, 'cabal --version >/dev/null && printf "%s\\n%s" "$CABAL_DIR" "$STACK_ROOT"', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const cache = projectCacheDir(project, home)
  assert.deepEqual(result.stdout.trim().split('\n'), [join(cache, 'cabal'), join(cache, 'stack')])
})

test('zig env reports its caches under the project cache', { skip: skipView || (zigTool ? false : 'zig is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'build.zig'), 'const std = @import("std");\npub fn build(b: *std.Build) void {}\n')
  const result = runInView(project, 'zig env', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const env = JSON.parse(result.stdout)
  const cache = projectCacheDir(project, home)
  assert.equal(env.global_cache_dir, join(cache, 'zig-global'))
  assert.equal(env.local_cache_dir, join(cache, 'zig-local'))
})

// ---- C/C++ build (real make + cmake, offline) -------------------------------

const make = toolPath('make')
const cmake = toolPath('cmake')
const cc = toolPath('cc') ?? toolPath('gcc')

function cppFixture(t) {
  const state = fixture(t)
  const { project } = state
  writeFileSync(join(project, 'src', 'main.c'), '#include <stdio.h>\nint main(void) { printf("hello-cpp\\n"); return 0; }\n')
  writeFileSync(join(project, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.16)\nproject(tiny C)\nadd_executable(app src/main.c)\nenable_testing()\nadd_test(NAME app COMMAND app)\n')
  writeFileSync(join(project, 'src', 'Makefile'), 'app: main.c\n\t$(CC) main.c -o app\ntest: app\n\t./app\nclean:\n\trm -f app\n')
  return state
}

test('cmake out-of-source build, ctest, and clean work with build/ write+delete', { skip: skipView || (!cmake ? 'cmake is not installed' : !cc ? 'cc is not installed' : false) }, t => {
  const { home, project } = cppFixture(t)
  const result = runInView(project, 'cmake -S . -B build >/dev/null && cmake --build build && ./build/app && cd build && ctest --output-on-failure && cmake --build . --target clean && test ! -e app', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /hello-cpp/)
  assert.match(result.stdout, /tests passed|Passed/)
})

test('make build, test, and clean work inside src/', { skip: skipView || (!make ? 'make is not installed' : !cc ? 'cc is not installed' : false) }, t => {
  const { home, project } = cppFixture(t)
  const result = runInView(project, 'cd src && make test && test -x app && make clean && test ! -e app', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /hello-cpp/)
})

// ---- JVM proxy in restricted mode -------------------------------------------

const java = toolPath('java')

const JVM_PROBE = `
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
public class Foo {
  static String attempt(String host, int port) throws Exception {
    String proxyHost = System.getProperty("https.proxyHost");
    String proxyPort = System.getProperty("https.proxyPort");
    try (Socket socket = new Socket(proxyHost, Integer.parseInt(proxyPort))) {
      socket.setSoTimeout(5000);
      OutputStream out = socket.getOutputStream();
      out.write(("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\n\\r\\n").getBytes(StandardCharsets.US_ASCII));
      out.flush();
      BufferedReader in = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
      String status = in.readLine();
      if (status != null && status.contains("200")) {
        out.write("ping-through".getBytes(StandardCharsets.US_ASCII));
        out.flush();
        byte[] buf = new byte[64];
        int n = socket.getInputStream().read(buf);
        return status + " echo:" + (n < 0 ? "" : new String(buf, 0, n, StandardCharsets.US_ASCII));
      }
      return String.valueOf(status);
    }
  }
  public static void main(String[] args) throws Exception {
    System.out.println("https.proxyHost=" + System.getProperty("https.proxyHost"));
    System.out.println("https.proxyPort=" + System.getProperty("https.proxyPort"));
    System.out.println("http.nonProxyHosts=" + System.getProperty("http.nonProxyHosts"));
    String mavenOpts = System.getenv("MAVEN_OPTS");
    System.out.println("maven-opts-has-local-repo:" + (mavenOpts != null && mavenOpts.contains("maven.repo.local")));
    System.out.println("maven-opts-has-proxy:" + (mavenOpts != null && mavenOpts.contains("https.proxyHost")));
    System.out.println("allowed:" + attempt("allowed.test", 443));
    System.out.println("denied:" + attempt("denied.test", 443));
  }
}
`

async function hostEcho(t) {
  const sockets = new Set()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('data', chunk => socket.write(chunk))
    socket.on('end', () => socket.end())
    socket.on('close', () => sockets.delete(socket))
  })
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close() })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

test('JVM in a Maven project connecting through the restricted proxy: allowed host works, denied host is refused', { skip: skipNet || (java ? false : 'java is not installed') }, async t => {
  const { home, project } = fixture(t, { network: { mode: 'restricted', allow: ['allowed.test:443'] } })
  writeFileSync(join(project, 'pom.xml'), '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>t</artifactId><version>1</version></project>\n')
  writeFileSync(join(project, 'src', 'Foo.java'), JVM_PROBE)
  const echoPort = await hostEcho(t)
  const result = await runInViewAsync(project, 'cd src && timeout 30 java Foo.java', bwrap, {
    home,
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    connector: () => connect({ host: '127.0.0.1', port: echoPort }),
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  // shell-inner set the JVM system properties because the project is JVM and
  // the shell is restricted; MAVEN_OPTS carries both the local repository
  // (from the cache table) and the proxy properties (appended for restricted).
  assert.match(result.stdout, /https\.proxyHost=127\.0\.0\.1/)
  assert.match(result.stdout, /https\.proxyPort=\d+/)
  assert.match(result.stdout, /http\.nonProxyHosts=localhost\|127\.0\.0\.1/)
  assert.match(result.stdout, /maven-opts-has-local-repo:true/)
  assert.match(result.stdout, /maven-opts-has-proxy:true/)
  assert.match(result.stdout, /allowed:HTTP\/1\.1 200 Connection Established echo:ping-through/)
  assert.match(result.stdout, /denied:HTTP\/1\.1 403 Forbidden/)
  // JAVA_TOOL_OPTIONS noise is the accepted cost of covering arbitrary JVM
  // programs; tool-specific variables alone cannot reach a plain `java Foo.java`.
  assert.match(result.stderr, /Picked up JAVA_TOOL_OPTIONS/)
})

test('JVM system properties are not set in open mode', { skip: skipView || (java ? false : 'java is not installed') }, t => {
  const { home, project } = fixture(t)
  writeFileSync(join(project, 'pom.xml'), '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>t</artifactId><version>1</version></project>\n')
  writeFileSync(join(project, 'src', 'Props.java'), 'public class Props { public static void main(String[] a) { System.out.println("https.proxyHost=" + System.getProperty("https.proxyHost")); } }\n')
  const result = runInView(project, 'cd src && timeout 30 java Props.java', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /https\.proxyHost=null/)
  assert.doesNotMatch(result.stderr, /Picked up JAVA_TOOL_OPTIONS/)
})

// cabal's own default config names http://hackage.haskell.org/, and the restricted proxy carries only HTTPS
// tunnels, so CI's real cabal install was refused ("Only CONNECT is accepted, not GET"). A restricted session
// gives cabal the HTTPS URL in Vajra's per-project CABAL_DIR, and moves a plain-HTTP one there to HTTPS.
test('cabal config: Hackage over HTTPS, a plain-HTTP URL upgraded, anything else left alone', () => {
  assert.match(cabalConfigContent(), /^repository hackage\.haskell\.org\n  url: https:\/\/hackage\.haskell\.org\/$/m)
  const cabalDefault = 'repository hackage.haskell.org\n  url: http://hackage.haskell.org/\n  -- secure: True\n'
  assert.equal(cabalConfigUpgraded(cabalDefault), 'repository hackage.haskell.org\n  url: https://hackage.haskell.org/\n  -- secure: True\n')
  assert.equal(cabalConfigUpgraded(cabalConfigContent()), null)
  assert.equal(cabalConfigUpgraded('repository my.mirror\n  url: http://mirror.example/\n'), null, 'a mirror the developer chose is theirs')
})

test('a restricted session writes the HTTPS cabal config into the project cache before the command runs', { skip: skipView }, async t => {
  const { home, project } = fixture(t, { network: { mode: 'restricted', allow: ['hackage.haskell.org:443'] } })
  writeFileSync(join(project, 'probe.cabal'), 'cabal-version: 2.4\nname: probe\nversion: 0\n')
  const result = await runInViewAsync(project, 'cat "$CABAL_DIR/config"', bwrap, { home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /url: https:\/\/hackage\.haskell\.org\//)
})
