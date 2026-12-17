import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { ECOSYSTEMS } = await import(pathToFileURL(join(dist, 'ecosystems', 'index.js')).href)
const { NETWORK_PRESETS } = await import(pathToFileURL(join(dist, 'guard', 'network-policy.js')).href)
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

function quote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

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
  } catch {}
}

function deniedHosts(stderr) {
  const seen = new Set()
  for (const match of String(stderr).matchAll(/network denied (\S+) \(([^)]*)\)/g)) seen.add(`${match[1]} (${match[2]})`)
  return [...seen]
}

function unexpectedDenials(denials, presetHosts) {
  return denials.filter(line => {
    const host = line.split(' ')[0]
    if (host === 'request') return false
    return host !== 'example.com:443' && !presetHosts.has(host)
  })
}

const TRANSIENT_HTTP = /status code:?\s*(?:429|5\d\d)\b|HTTP\/[\d.]+\s+(?:429|5\d\d)\b|\b429\b[^\n]{0,80}Too Many Requests|Too Many Requests[^\n]{0,40}\b429\b|returned error:?\s*(?:429|5\d\d)\b/i
const TRANSIENT_PROXY_REASON = /^(?:resolved to a blocked address|could not resolve|could not connect|the proxy is at its connection limit)$/
// A registry answering 429 has rate-limited this machine's address. Vajra's
// proxy never sends that status, so the request got through, and the failed
// install says nothing about the preset either way.
const RATE_LIMITED = /status code:?\s*429\b|HTTP\/[\d.]+\s+429\b|\b429\b[^\n]{0,80}Too Many Requests|Too Many Requests[^\n]{0,40}\b429\b|returned error:?\s*429\b/i

function transientFailure(stdout, stderr, denials, presetHosts) {
  if (TRANSIENT_HTTP.test(`${stdout}\n${stderr}`)) return true
  return denials.some(line => {
    const match = /^(\S+) \(([^)]*)\)$/.exec(line)
    return match !== null && presetHosts.has(match[1]) && TRANSIENT_PROXY_REASON.test(match[2])
  })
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

function write(root, rel, content) {
  const path = join(root, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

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

const CASE_BUILDERS = {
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
    verify: () => true,
  }),
  gradle: () => ({
    toolLabel: 'gradle',
    tool: () => toolPath('gradle'),
    setup(project) {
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
    verify: () => true,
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
      writableDirs: ['vendor'],
      command: phar ? 'php composer.phar install --no-interaction --no-progress' : 'composer install --no-interaction --no-progress',
      verify: project => existsSync(join(project, 'vendor', 'psr', 'log', 'composer.json')) || existsSync(join(project, 'vendor', 'psr', 'log', 'Psr', 'Log', 'LoggerInterface.php')),
    }
  },
  rubygems: () => ({
    toolLabel: 'bundle',
    tool: () => toolPath('bundle'),
    setup(project) {
      write(project, 'Gemfile', 'source "https://rubygems.org"\ngem "rainbow", "3.1.1"\n')
    },
    command: 'bundle install && bundle list | grep -q rainbow && echo BUNDLE_LIST_OK',
    verify: () => true,
    checkOutput: stdout => stdout.includes('BUNDLE_LIST_OK'),
  }),
  jsr: () => ({
    toolLabel: 'deno',
    tool: () => toolPath('deno'),
    setup(project) {
      write(project, 'deno.json', '{}\n')
      write(project, 'main.ts', 'import { assertEquals } from "jsr:@std/assert";\nassertEquals(1, 1);\nconsole.log("deno-ok");\n')
    },
    command: 'DENO_NO_UPDATE_CHECK=1 deno run --allow-read --no-lock main.ts',
    verify: () => true,
    checkOutput: stdout => stdout.includes('deno-ok'),
  }),
  pub: () => ({
    toolLabel: 'dart',
    tool: () => toolPath('dart'),
    setup(project) {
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
      write(project, 'probe.cabal', 'cabal-version: 2.4\nname: probe\nversion: 0.1.0\nbuild-type: Simple\nlibrary\n  exposed-modules: Probe\n  build-depends: base, split == 0.2.4\n  hs-source-dirs: .\n')
      write(project, 'Probe.hs', 'module Probe where\nimport Data.List.Split (splitOn)\nparts :: [String]\nparts = splitOn "," "a,b"\n')
    },
    writableDirs: ['dist-newstyle'],
    command: 'cabal update && cabal build',
    verify: project => existsSync(join(project, 'dist-newstyle')),
  }),
}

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
  for (const dir of case_.writableDirs ?? []) {
    mkdirSync(join(project, dir), { recursive: true })
    paths[`${dir}/`] = { write: true, delete: true }
  }
  if (existsSync(join(project, 'target'))) paths['target/'] = { write: true, delete: true }
  write(project, '.vajra.json', JSON.stringify({
    version: 1,
    default: { create: true },
    // These cases check network presets, not env filtering. Tools such as cabal read host variables (for example CABAL_DIR), and an imported policy that omits env is now filtered, so passthrough is stated as it was before.
    env: { mode: 'passthrough' },
    paths,
    network: { mode: 'restricted', presets: [case_.preset] },
  }))
  write(project, 'negative-probe.mjs', NEGATIVE_PROBE)
  return { root, home, project, tmp }
}

function vajraEnv(home, tmp, extraPath) {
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
    timeout: 1_200_000,
  }, async t => {
    const presetHosts = new Set(NETWORK_PRESETS[case_.preset] ?? [])
    for (let attempt = 1; attempt <= 2; attempt += 1) {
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
        result = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--headless', '--policy', '.vajra.json', '--agent', 'none', '--', 'sh', '-c', script], {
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
      t.diagnostic(`attempt ${attempt}\n${diagnostic}`)
      const unexpected = unexpectedDenials(denials, presetHosts)

      let failure = null
      if (result.error) failure = `vajra run did not complete (${result.error.message})`
      else if (result.status !== 0) {
        if (stdout.includes('INSTALL_FAILED')) failure = `the ${case_.toolLabel} install failed under preset ${case_.preset}; a denied host above is a missing preset host, not a tool failure to paper over`
        else if (stdout.includes('NEGATIVE_FAILED')) failure = 'the install ran, but the negative request to example.com was not refused with a proxy 403'
        else failure = `vajra run exited ${result.status}`
      } else if (!stdout.includes(INSTALL_OK)) failure = 'install success marker missing'
      else if (!NEGATIVE_LINE.test(stdout)) failure = 'the negative probe did not report a proxy 403 for example.com'
      else if (!denials.some(line => line.startsWith('example.com:443'))) {
        failure = 'the proxy denial log does not name example.com:443, so the refusal cannot be credited to the allowlist'
      } else if (case_.checkOutput && !case_.checkOutput(stdout)) failure = `the ${case_.toolLabel} install produced no success evidence on stdout`
      else if (!case_.verify(project)) failure = `the ${case_.toolLabel} install exited 0 but its expected output file is missing`
      if (failure === null && unexpected.length > 0) {
        failure = `the install touched hosts outside preset ${case_.preset}: ${unexpected.join('; ')} (add the exact host to the ecosystem table if the tool really needs it)`
      }

      if (failure === null) {
        record(case_, 'pass', `preset ${case_.preset} sufficient for ${case_.toolLabel} install; example.com refused${attempt === 2 ? ' (on the one transient retry)' : ''}`)
        return
      }
      // Only a failed install that stayed inside the preset can be excused.
      const installFailed = !result.error && stdout.includes('INSTALL_FAILED') && unexpected.length === 0
      if (attempt === 1 && installFailed && transientFailure(stdout, stderr, denials, presetHosts)) {
        t.diagnostic(`attempt 1 failed with a transient registry/proxy signal for preset ${case_.preset}; retrying once with a fresh fixture and tool cache`)
        await new Promise(resolve => setTimeout(resolve, 30_000))
        continue
      }
      if (installFailed && RATE_LIMITED.test(`${stdout}\n${stderr}`)) {
        const reason = `not verified: the registry answered 429 Too Many Requests${attempt === 2 ? ', also after one retry' : ''}`
        record(case_, 'skip', reason)
        t.skip(reason)
        return
      }
      record(case_, 'fail', `${failure}; denied: ${denials.join(', ') || '(none)'}`)
      assert.fail(`${failure}\n${diagnostic}`)
    }
  })
}
