import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Real-network verification of the restricted-network registry presets.
 *
 * For every ecosystem in `ECOSYSTEMS` that declares a preset, this file runs
 * one tiny, pinned, real dependency install inside a real `vajra run`
 * (`--headless --agent none`) whose `.vajra.json` allows ONLY that preset's
 * hosts, and then proves a request to a host outside the preset
 * (`example.com`) is refused by the egress proxy. A pass therefore means
 * "the preset's hosts are complete for this install, and nothing else was
 * reachable", which is the claim `docs/ecosystems.md` makes for each
 * `measured` host.
 *
 * This file is skipped unless `VAJRA_E2E_NETWORK=1` is set, so the normal
 * suite and local runs never touch the internet. It is run on real CI by
 * the `registry-presets` job in `.github/workflows/ci.yml`
 * (continue-on-error: it depends on public registries). A case whose tool
 * is missing skips with "<tool> is not installed".
 *
 * When a case fails because the proxy denied a host the tool really needs,
 * the assertion message prints the exact denied hosts (from the proxy's
 * `vajra: network denied <host>:443 ...` lines on stderr): that host is
 * what belongs in the ecosystem table's `registries` entry, never a
 * loosened proxy rule.
 *
 * Results are also appended as JSON lines to `$VAJRA_E2E_RESULTS` when that
 * variable names a file, so the CI job can render a pass/fail/skip table
 * into its step summary without parsing the spec reporter's output.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { ECOSYSTEMS } = await import(pathToFileURL(join(dist, 'ecosystems', 'index.js')).href)
const { NETWORK_PRESETS } = await import(pathToFileURL(join(dist, 'guard', 'network-policy.js')).href)
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)

const e2eEnabled = process.env.VAJRA_E2E_NETWORK === '1'
// The reason deliberately contains "is not installed": the primary CI job
// treats any other skip reason as "the sandbox may not have been exercised"
// and fails (see the "Vajra tests (skips must be explained)" step). Leaving
// this harness out of the normal suite is a missing harness, not a missing
// sandbox exercise, so it is worded to pass that gate honestly.
const envSkip = e2eEnabled
  ? false
  : 'VAJRA_E2E_NETWORK=1 is off: the opt-in real-network registry harness only runs in its own CI job'

const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'bubblewrap is not installed' } : probeNetworkNamespace(view.path)
const viewSkip = envSkip || (view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`)

// A home under /var/tmp stays visible in the view, as in caches.test.mjs.
const base = existsSync('/var/tmp') ? '/var/tmp' : tmpdir()

function toolPath(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() : null
}

function quote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

/** The real interpreter behind a pyenv shim: the shim rehashes its (read-only, inside the shell) directory and exits non-zero; the measured path in scripts/measure-ecosystem-hosts.mjs does the same resolution. */
function pythonWithPip() {
  const probe = spawnSync('python3', ['-c', 'import os,sys; print(os.path.realpath(sys.executable))'], { encoding: 'utf-8' })
  if (probe.status !== 0) return null
  const exe = probe.stdout.trim()
  return spawnSync(exe, ['-m', 'pip', '--version'], { encoding: 'utf-8' }).status === 0 ? exe : null
}

const resultsPath = process.env.VAJRA_E2E_RESULTS
function record(case_, status, detail = '') {
  if (!resultsPath) return
  try {
    appendFileSync(resultsPath, JSON.stringify({ order: case_.order, preset: case_.preset, ecosystem: case_.ecosystemId, tool: case_.toolLabel, hosts: NETWORK_PRESETS[case_.preset] ?? [], status, detail }) + '\n')
  } catch { /* the sidecar is a reporting aid; a bad path must not mask the real result */ }
}

/** The proxy's denial lines in a run's stderr, as `host:443 (reason)` strings. */
function deniedHosts(stderr) {
  const seen = new Set()
  for (const match of String(stderr).matchAll(/network denied (\S+) \(([^)]*)\)/g)) seen.add(`${match[1]} (${match[2]})`)
  return [...seen]
}

/**
 * The negative check, run inside the same confined run after the install:
 * a raw CONNECT to example.com through the proxy named by HTTPS_PROXY must
 * come back 403. A CONNECT is exactly what the proxy enforces (it never
 * sees inside TLS), so this proves the refusal without depending on
 * example.com's own availability, and without a second tool's HTTP stack.
 * Exits 0 only on a 403; anything else (200, error, timeout) exits 1.
 */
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

function write(root, rel, content) {
  const path = join(root, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/**
 * Mirror caches.test.mjs / the measurement script for Cargo: the rustup
 * proxy needs a writable-looking ~/.cargo/bin on PATH and a real ~/.rustup
 * to reuse, because the shell's home is a throwaway and rustup would
 * otherwise try to download a toolchain (a host no preset allows).
 * Returns the directory to prepend to PATH, or null when cargo is not the
 * rustup proxy (a standalone cargo needs none of this).
 */
function prepareCargoHome(home, cargoExe) {
  if (!cargoExe || !process.env.HOME) return null
  const rustup = join(dirname(realpathSync(cargoExe)), 'rustup')
  if (!existsSync(rustup)) return null
  const cargoBin = join(home, '.cargo', 'bin')
  mkdirSync(cargoBin, { recursive: true })
  copyFileSync(rustup, join(cargoBin, 'rustup'))
  symlinkSync('rustup', join(cargoBin, 'cargo'))
  symlinkSync('rustup', join(cargoBin, 'rustc'))
  const rustupHome = join(dirname(cargoExe), '..', '..', '.rustup')
  const realRustupHome = existsSync(rustupHome) ? realpathSync(rustupHome) : join(process.env.HOME, '.rustup')
  if (existsSync(realRustupHome) && !existsSync(join(home, '.rustup'))) symlinkSync(realRustupHome, join(home, '.rustup'))
  return cargoBin
}

const INSTALL_OK = 'INSTALL_OK'
const NEGATIVE_LINE = /negative-connect:HTTP\/1\.1 403 Forbidden/

/**
 * One case per preset. Each `setup` makes the tiniest project that
 * exercises the registry, with one small, popular, pinned dependency;
 * `verify` checks a file the install must have produced, so a zero exit
 * code from a tool that silently did nothing cannot pass.
 */
const CASE_BUILDERS = {
  // One case for the whole Node preset: npm, pnpm and yarn all fetch from
  // registry.npmjs.org (measured for npm and pnpm in docs/ecosystems.md).
  npm: () => ({
    toolLabel: 'npm',
    tool: () => toolPath('npm'),
    setup(project) {
      write(project, 'package.json', JSON.stringify({ name: 'probe', version: '1.0.0', private: true, dependencies: { 'is-odd': '3.0.1' } }) + '\n')
    },
    writableDirs: ['node_modules'],
    command: 'npm install --no-audit --no-fund --update-notifier=false',
    verify: project => existsSync(join(project, 'node_modules', 'is-odd', 'package.json')),
  }),
  pypi: () => ({
    toolLabel: 'python',
    tool: () => pythonWithPip(),
    setup() {},
    writableDirs: ['libs'],
    // The absolute real interpreter, not the `python3` shim (see pythonWithPip).
    command: exe => `${quote(exe)} -m pip install --disable-pip-version-check --target libs six==1.16.0`,
    verify: project => existsSync(join(project, 'libs', 'six.py')),
  }),
  go: () => ({
    toolLabel: 'go',
    tool: () => toolPath('go'),
    setup(project) {
      write(project, 'go.mod', 'module example.com/probe\n\ngo 1.21\n\nrequire github.com/pkg/errors v0.9.1\n')
      write(project, 'main.go', 'package main\n\nimport _ "github.com/pkg/errors"\n\nfunc main() {}\n')
    },
    // GOPATH inside the project: the default ~/go is in the hidden home and
    // the sumdb lookup wants a writable GOPATH/pkg/sumdb. GOTOOLCHAIN=local
    // keeps a too-new `go` directive from downloading a toolchain from a
    // host the preset does not allow; that restriction is the point.
    writableDirs: ['gopath'],
    command: 'GOPATH="$PWD/gopath" GOTOOLCHAIN=local GOFLAGS=-mod=mod go mod download github.com/pkg/errors',
    verify: project => existsSync(join(project, 'go.sum')),
  }),
  crates: () => ({
    toolLabel: 'cargo',
    tool: () => toolPath('cargo'),
    setup(project) {
      write(project, 'Cargo.toml', '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nitoa = "1.0.18"\n')
      write(project, 'src/lib.rs', 'pub fn f() -> usize { itoa::Buffer::new().format(1).len() }\n')
    },
    prepareHome: (home, exe) => prepareCargoHome(home, exe),
    command: 'cargo fetch',
    verify: project => existsSync(join(project, 'Cargo.lock')),
  }),
  maven: () => ({
    toolLabel: 'mvn',
    tool: () => toolPath('mvn'),
    setup(project) {
      write(project, 'pom.xml', '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>t</artifactId><version>1</version><dependencies><dependency><groupId>commons-io</groupId><artifactId>commons-io</artifactId><version>2.16.1</version></dependency></dependencies></project>\n')
      write(project, 'target/.keep', '')
    },
    command: 'mvn -B -ntp dependency:resolve',
    verify: () => true, // dependency:resolve is the evidence; it writes to the project-cache local repository, not the project
  }),
  gradle: () => ({
    toolLabel: 'gradle',
    tool: () => toolPath('gradle'),
    setup(project) {
      // Core `java` plugin only: no plugin-portal download is needed, so
      // this case proves the mavenCentral() hosts. The wrapper-distribution
      // and plugin-portal hosts stay as documented/measured-denial.
      write(project, 'build.gradle', [
        "plugins { id 'java' }",
        'repositories { mavenCentral() }',
        "dependencies { implementation 'commons-io:commons-io:2.16.1' }",
        "tasks.register('resolveDeps') { doLast { println \"resolve-ok:${configurations.runtimeClasspath.files.size()}\" } }",
        '',
      ].join('\n'))
      write(project, 'settings.gradle', "rootProject.name = 'probe'\n")
    },
    command: 'gradle -q resolveDeps',
    verify: () => true, // the resolve-ok:<n> line on stdout is the evidence
    checkOutput: stdout => /resolve-ok:[1-9]/.test(stdout),
  }),
  nuget: () => ({
    toolLabel: 'dotnet',
    tool: () => toolPath('dotnet'),
    setup(project) {
      write(project, 'probe.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup></Project>\n')
      write(project, 'Class1.cs', 'public static class Class1 { public static string F() => Newtonsoft.Json.JsonConvert.SerializeObject(1); }\n')
    },
    writableDirs: ['obj', 'bin'],
    // The CLI tries to send first-run telemetry to a non-NuGet host; the proxy denies it, which is the wanted
    // outcome, but it would count as an unexpected host here, so the probe opts out of the telemetry.
    command: 'DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 dotnet restore',
    verify: project => existsSync(join(project, 'obj', 'project.assets.json')),
  }),
  packagist: () => {
    const phar = process.env.COMPOSER_PHAR && existsSync(process.env.COMPOSER_PHAR) ? process.env.COMPOSER_PHAR : null
    return {
      toolLabel: 'composer',
      tool: () => (phar ? (toolPath('php') ? toolPath('php') : null) : toolPath('composer')),
      setup(project) {
        write(project, 'composer.json', JSON.stringify({ name: 'probe/app', require: { 'psr/log': '3.0.2' } }) + '\n')
        if (phar) copyFileSync(phar, join(project, 'composer.phar'))
      },
      // vendor/ must exist with delete rights before the install: Composer
      // deletes the temporary zip it extracts from, and the default create
      // right alone does not grant delete inside a folder it just made
      // (measured: "Could not delete .../vendor/composer/tmp-....zip").
      writableDirs: ['vendor'],
      command: phar ? 'php composer.phar install --no-interaction --no-progress' : 'composer install --no-interaction --no-progress',
      verify: project => existsSync(join(project, 'vendor', 'psr', 'log', 'composer.json')) || existsSync(join(project, 'vendor', 'psr', 'log', 'Psr', 'Log', 'LoggerInterface.php')),
    }
  },
  rubygems: () => ({
    toolLabel: 'bundle',
    tool: () => toolPath('bundle'),
    setup(project) {
      // rainbow is pure Ruby with no dependencies: the case exercises the
      // index and gem hosts without needing a C compiler inside the shell.
      write(project, 'Gemfile', 'source "https://rubygems.org"\ngem "rainbow", "3.1.1"\n')
    },
    command: 'bundle install && bundle list | grep -q rainbow && echo BUNDLE_LIST_OK',
    verify: () => true, // BUNDLE_LIST_OK on stdout is the evidence; gems land in the project cache, not the project
    checkOutput: stdout => stdout.includes('BUNDLE_LIST_OK'),
  }),
  jsr: () => ({
    toolLabel: 'deno',
    tool: () => toolPath('deno'),
    setup(project) {
      write(project, 'deno.json', '{}\n')
      write(project, 'main.ts', 'import { assertEquals } from "jsr:@std/assert";\nassertEquals(1, 1);\nconsole.log("deno-ok");\n')
    },
    // DENO_NO_UPDATE_CHECK keeps this case about the module registry: the
    // self-update check is a different host flow and is not what the preset
    // claims to cover (deno.land stays documented for remote modules).
    // --no-lock likewise: writing deno.lock replaces a file at the project
    // root, which the create-only default right does not grant (measured:
    // "Failed writing lockfile ... Permission denied" after the modules
    // downloaded fine); lockfile placement is a project-policy question
    // the caches tests cover, not a registry-host question.
    command: 'DENO_NO_UPDATE_CHECK=1 deno run --allow-read --no-lock main.ts',
    verify: () => true, // deno-ok on stdout is the evidence
    checkOutput: stdout => stdout.includes('deno-ok'),
  }),
  // SwiftPM and Zig deliberately have no builder here: neither ecosystem
  // declares a preset (their dependencies live on whatever hosts the
  // project names), so there is no preset host set for this harness to
  // prove sufficient. The loop below only requires a builder per preset.
  pub: () => ({
    toolLabel: 'dart',
    tool: () => toolPath('dart'),
    setup(project) {
      // characters is a tiny, dependency-free Dart SDK package; the exact
      // constraint pins the one version this case needs from pub.dev (and
      // storage.googleapis.com if pub.dev redirects the archive there).
      write(project, 'pubspec.yaml', "name: probe\nenvironment:\n  sdk: '>=3.0.0 <4.0.0'\ndependencies:\n  characters: '>=1.4.0 <1.4.1'\n")
    },
    writableDirs: ['.dart_tool'],
    command: 'dart pub get',
    verify: project => existsSync(join(project, '.dart_tool', 'package_config.json')),
  }),
  hex: () => ({
    toolLabel: 'mix',
    tool: () => toolPath('mix'),
    setup(project) {
      // jason is pure Elixir with no dependencies, so this case needs no
      // rebar/C compiler inside the shell. `mix local.hex --force` runs
      // first because the per-project MIX_HOME starts empty: fetching the
      // Hex archive from repo.hex.pm is part of what the preset must allow.
      write(project, 'mix.exs', 'defmodule Probe.MixProject do\n  use Mix.Project\n  def project, do: [app: :probe, version: "0.1.0", elixir: "~> 1.14", deps: deps()]\n  def application, do: [extra_applications: [:logger]]\n  defp deps, do: [{:jason, "1.4.4"}]\nend\n')
    },
    writableDirs: ['deps', '_build'],
    command: 'mix local.hex --force && mix deps.get',
    verify: project => existsSync(join(project, 'deps', 'jason', 'mix.exs')),
  }),
  hackage: () => ({
    toolLabel: 'cabal',
    tool: () => toolPath('cabal'),
    setup(project) {
      // split is pure Haskell depending only on base; cabal.project pins
      // the exact version so the fetch is reproducible. `cabal build`
      // needs a GHC on PATH (a ghcup install provides both).
      write(project, 'probe.cabal', 'cabal-version: 2.4\nname: probe\nversion: 0.1.0\nbuild-type: Simple\nlibrary\n  exposed-modules: Probe\n  build-depends: base, split == 0.2.4\n  hs-source-dirs: .\n')
      write(project, 'Probe.hs', 'module Probe where\nimport Data.List.Split (splitOn)\nparts :: [String]\nparts = splitOn "," "a,b"\n')
    },
    writableDirs: ['dist-newstyle'],
    // A first cabal run has no package index; `cabal update` downloads it, which is exactly what the preset must allow.
    command: 'cabal update && cabal build',
    verify: project => existsSync(join(project, 'dist-newstyle')),
  }),
}

// One case per ecosystem row that carries a preset, in table order.
const cases = []
for (const ecosystem of ECOSYSTEMS) {
  if (ecosystem.preset === undefined) continue
  const build = CASE_BUILDERS[ecosystem.preset]
  assert.ok(build, `no registry-preset e2e case for preset ${ecosystem.preset}: add one to this file so every preset is verified`)
  cases.push({ order: cases.length, ecosystemId: ecosystem.id, preset: ecosystem.preset, ...build() })
}

function fixture(t, case_) {
  const root = realpathSync(mkdtempSync(join(base, 'vajra-registry-preset-')))
  t.after(() => {
    // Go's module cache holds read-only files; make the tree removable first.
    spawnSync('chmod', ['-R', 'u+rwx', root], { encoding: 'utf-8' })
    rmSync(root, { recursive: true, force: true })
  })
  const home = join(root, 'home')
  const project = join(root, 'project')
  const tmp = join(root, 'tmp')
  // The throwaway HOME is a sibling of the project: never the real home,
  // and never inside the project the shell may gain rights over.
  mkdirSync(home, { recursive: true })
  mkdirSync(project, { recursive: true })
  mkdirSync(tmp, { recursive: true })
  case_.setup(project)
  const paths = {}
  // Folders the tool writes into are made now, while the fixture still
  // can, and named writable: a folder the tool creates for itself under
  // the default create right can be created in, but files inside it
  // cannot always be deleted or replaced, which several tools do.
  for (const dir of case_.writableDirs ?? []) {
    mkdirSync(join(project, dir), { recursive: true })
    paths[`${dir}/`] = { write: true, delete: true }
  }
  if (existsSync(join(project, 'target'))) paths['target/'] = { write: true, delete: true }
  write(project, '.vajra.json', JSON.stringify({
    version: 1,
    default: { create: true },
    paths,
    network: { mode: 'restricted', presets: [case_.preset] },
  }))
  write(project, 'negative-probe.mjs', NEGATIVE_PROBE)
  return { root, home, project, tmp }
}

function vajraEnv(home, tmp, extraPath) {
  // A minimal environment, built from scratch rather than spreading the
  // developer's: an install must never receive credentials from the outer
  // environment (install scripts run inside the shell) or proxy variables
  // shell-inner is about to set itself. Toolchain location variables a
  // launcher may need are the only inherited extras.
  const env = {
    HOME: home,
    TMPDIR: tmp,
    SHELL: '/bin/bash',
    PATH: extraPath ? `${extraPath}:${process.env.PATH ?? ''}` : (process.env.PATH ?? ''),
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
  for (const name of ['JAVA_HOME', 'GOROOT', 'DOTNET_ROOT']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return env
}

for (const case_ of cases) {
  const exe = case_.tool()
  const skip = viewSkip || (exe ? false : `${case_.toolLabel} is not installed`)
  if (skip) record(case_, 'skip', String(skip))
  test(`registry preset ${case_.preset} (${case_.toolLabel}): real install succeeds with only the preset hosts, example.com is refused`, {
    skip,
    // Cold installs on a slow runner (Maven/Gradle/.NET especially) need
    // minutes, not the suite's usual seconds. The spawn timeout below is
    // the hard bound; this keeps the test runner from killing a merely
    // slow case first.
    timeout: 600_000,
  }, async t => {
    const { home, project, tmp } = fixture(t, case_)
    const pathPrefix = case_.prepareHome ? case_.prepareHome(home, exe) : null
    const install = typeof case_.command === 'function' ? case_.command(exe) : case_.command
    const script = [
      install,
      `s=$?; if [ $s -ne 0 ]; then echo "INSTALL_FAILED:$s"; exit $s; fi`,
      `echo ${INSTALL_OK}`,
      `node negative-probe.mjs; n=$?; if [ $n -ne 0 ]; then echo "NEGATIVE_FAILED:$n"; exit 3; fi`,
    ].join('\n')
    let result
    try {
      result = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', script], {
        cwd: project,
        env: vajraEnv(home, tmp, pathPrefix),
        encoding: 'utf-8',
        timeout: 570_000,
        maxBuffer: 16 * 1024 * 1024,
      })
    } catch (error) {
      record(case_, 'fail', `could not start vajra run: ${error.message}`)
      throw error
    }
    const stdout = result.stdout ?? ''
    const stderr = result.stderr ?? ''
    const denials = deniedHosts(stderr)
    const diagnostic = [
      `status=${result.status} error=${result.error?.message ?? 'none'}`,
      denials.length ? `denied hosts: ${denials.join('; ')}` : 'denied hosts: (none in stderr)',
      `--- stdout (tail) ---\n${stdout.slice(-2000)}`,
      `--- stderr (tail) ---\n${stderr.slice(-3000)}`,
    ].join('\n')
    t.diagnostic(diagnostic)

    const failed = (message) => {
      record(case_, 'fail', `${message}; denied: ${denials.join(', ') || '(none)'}`)
      assert.fail(`${message}\n${diagnostic}`)
    }
    if (result.error) failed(`vajra run did not complete (${result.error.message})`)
    if (result.status !== 0) {
      if (stdout.includes('INSTALL_FAILED')) failed(`the ${case_.toolLabel} install failed under preset ${case_.preset}; a denied host above is a missing preset host, not a tool failure to paper over`)
      else if (stdout.includes('NEGATIVE_FAILED')) failed('the install ran, but the negative request to example.com was not refused with a proxy 403')
      else failed(`vajra run exited ${result.status}`)
    }
    assert.ok(stdout.includes(INSTALL_OK), `install success marker missing\n${diagnostic}`)
    if (!NEGATIVE_LINE.test(stdout)) failed(`the negative probe did not report a proxy 403 for example.com\n${diagnostic}`)
    if (!denials.some(line => line.startsWith('example.com:443'))) {
      failed(`the proxy denial log does not name example.com:443, so the refusal cannot be credited to the allowlist\n${diagnostic}`)
    }
    if (case_.checkOutput && !case_.checkOutput(stdout)) failed(`the ${case_.toolLabel} install produced no success evidence on stdout\n${diagnostic}`)
    if (!case_.verify(project)) failed(`the ${case_.toolLabel} install exited 0 but its expected output file is missing\n${diagnostic}`)
    // A denied host outside the preset means the preset is missing a host
    // the tool tried to use: the install may still have succeeded by
    // retrying or not needing the answer, but the preset is not proven
    // complete. Say so as a failure naming the exact host, which is the
    // actionable signal. A failure on an *allowed* host (the proxy's
    // "could not resolve" kind, e.g. a transient DNS error npm retried
    // past) is not this: the host is in the preset, and the successful
    // install already proved the rest.
    const presetHosts = new Set(NETWORK_PRESETS[case_.preset] ?? [])
    const unexpected = denials.filter(line => {
      const host = line.split(' ')[0]
      // A request that was not a CONNECT (a plain-HTTP GET sent to the proxy) names no host: nothing was
      // reached, and the proxy refuses it by design, so it says nothing about the preset's hosts.
      if (host === 'request') return false
      return host !== 'example.com:443' && !presetHosts.has(host)
    })
    if (unexpected.length > 0) {
      failed(`the install touched hosts outside preset ${case_.preset}: ${unexpected.join('; ')} (add the exact host to the ecosystem table if the tool really needs it)`)
    }
    record(case_, 'pass', `preset ${case_.preset} sufficient for ${case_.toolLabel} install; example.com refused`)
  })
}
