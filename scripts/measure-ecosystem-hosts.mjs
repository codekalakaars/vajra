#!/usr/bin/env node
/**
 * Measurement only: find the exact registry hosts a cold install touches.
 *
 * This script is NOT run by `pnpm test`. It uses the Internet on purpose: for
 * each ecosystem it runs one tiny real install/build inside `vajra` in
 * restricted mode, first with an EMPTY allowlist (every attempted host is
 * denied and recorded), then iteratively adding only the hosts that were
 * denied, each time in a fresh project with a fresh throwaway HOME, until the
 * command succeeds. The union of denied hosts across the rounds is the measured
 * host set, and the final successful round proves it suffices.
 *
 * Usage:
 *   node scripts/measure-ecosystem-hosts.mjs [npm|pnpm|pip|go|cargo|composer|maven|java ...]
 *
 * Tools that are not installed are skipped with the reason printed; nothing is
 * guessed. Maven: put a Maven `bin` directory first on PATH (or set
 * MAVEN_HOME) to measure it. Composer: it needs no install when a phar is
 * copied in through COMPOSER_PHAR=/path/to/composer.phar; without that, a
 * `composer` on PATH is used.
 *
 * Results (allowlist per ecosystem and the exact commands above) are recorded
 * in docs/ecosystems.md. Keep requests tiny, no credentials.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const repo = join(import.meta.dirname, '..')
const { probeBubblewrap } = await import(pathToFileURL(join(repo, 'packages/vajra/dist/view/launch.js')).href)
const { runInViewAsync } = await import(pathToFileURL(join(repo, 'packages/vajra/test/support/run-in-view.mjs')).href)

const view = probeBubblewrap()
if (!view.works) {
  console.error(`bubblewrap cannot build the view here: ${view.detail}`)
  process.exit(1)
}
const bwrap = view.path ?? 'bwrap'

function toolPath(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() : null
}

function write(root, rel, content) {
  const path = join(root, rel)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

const JAVA_PROBE = `
import java.io.*;
import java.net.*;
public class Foo {
  public static void main(String[] args) throws Exception {
    System.setProperty("sun.net.client.defaultConnectTimeout", "5000");
    System.setProperty("sun.net.client.defaultReadTimeout", "5000");
    try {
      HttpURLConnection c = (HttpURLConnection) new URL("https://repo.maven.apache.org/maven2/").openConnection();
      c.setConnectTimeout(5000); c.setReadTimeout(5000);
      System.out.println("http:" + c.getResponseCode());
    } catch (Exception e) {
      System.out.println("failed:" + e);
    }
    String host = System.getProperty("https.proxyHost");
    String port = System.getProperty("https.proxyPort");
    System.out.println("proxy:" + host + ":" + port);
  }
}
`

const CASES = {
  npm: {
    tool: () => toolPath('npm'),
    setup(root) {
      write(root, 'src/app/package.json', JSON.stringify({ name: 'probe', version: '1.0.0', private: true }))
    },
    command: 'cd src/app && npm install --no-audit --no-fund --update-notifier=false abab@2.0.6',
  },
  pnpm: {
    tool: () => toolPath('pnpm'),
    setup(root) {
      write(root, 'src/app/package.json', JSON.stringify({ name: 'probe', version: '1.0.0', private: true }))
    },
    command: 'cd src/app && pnpm add abab@2.0.6 --ignore-scripts',
  },
  pip: {
    // Resolve the pyenv shim to the real interpreter: the shim tries to rehash
    // its (read-only, inside the shell) directory and exits non-zero.
    tool: () => {
      const probe = spawnSync('python3', ['-c', 'import os,sys; print(os.path.realpath(sys.executable))'], { encoding: 'utf-8' })
      if (probe.status !== 0) return null
      const exe = probe.stdout.trim()
      return spawnSync(exe, ['-m', 'pip', '--version'], { encoding: 'utf-8' }).status === 0 ? exe : null
    },
    setup(root) {
      write(root, 'src/app/.keep', '')
    },
    command: null, // filled from tool()
  },
  go: {
    tool: () => toolPath('go'),
    setup(root) {
      write(root, 'src/app/go.mod', 'module example.com/probe\n\ngo 1.21\n\nrequire github.com/pkg/errors v0.9.1\n')
      write(root, 'src/app/main.go', 'package main\n\nimport _ "github.com/pkg/errors"\n\nfunc main() {}\n')
    },
    // GOPATH points into the project: the default ~/go is in the hidden home,
    // and the sumdb lookup wants a writable GOPATH/pkg/sumdb there.
    command: 'cd src/app && GOPATH="$PWD/../../gopath" GOTOOLCHAIN=local GOFLAGS=-mod=mod go mod download github.com/pkg/errors',
  },
  cargo: {
    tool: () => toolPath('cargo'),
    // Mirror caches.test.mjs: a fake ~/.cargo/bin with the rustup proxy on
    // PATH and a symlinked real ~/.rustup, so cargo runs without a writable
    // rustup home in the hidden home.
    prepareHome(home) {
      const realCargo = toolPath('cargo')
      const realHome = process.env.HOME
      if (!realCargo || !realHome) return null
      const cargoBin = join(home, '.cargo', 'bin')
      mkdirSync(cargoBin, { recursive: true })
      copyFileSync(realpathSync(join(realCargo, '..', 'rustup')), join(cargoBin, 'rustup'))
      symlinkSync('rustup', join(cargoBin, 'cargo'))
      symlinkSync('rustup', join(cargoBin, 'rustc'))
      const rustupHome = join(realHome, '.rustup')
      if (existsSync(rustupHome)) symlinkSync(realpathSync(rustupHome), join(home, '.rustup'))
      return cargoBin
    },
    setup(root) {
      write(root, 'src/app/Cargo.toml', '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nitoa = "1"\n')
      write(root, 'src/app/src/lib.rs', 'pub fn f() -> usize { itoa::Buffer::new().format(1).len() }\n')
    },
    command: 'cd src/app && cargo fetch',
  },
  composer: {
    tool: () => (process.env.COMPOSER_PHAR && existsSync(process.env.COMPOSER_PHAR) ? 'php' : toolPath('composer')),
    setup(root) {
      write(root, 'src/app/composer.json', JSON.stringify({ name: 'probe/app', require: { 'psr/log': '3.0.2' } }))
      if (process.env.COMPOSER_PHAR && existsSync(process.env.COMPOSER_PHAR)) {
        copyFileSync(process.env.COMPOSER_PHAR, join(root, 'src/app/composer.phar'))
      }
    },
    command: process.env.COMPOSER_PHAR
      ? 'cd src/app && php composer.phar install --no-interaction --no-progress'
      : 'cd src/app && composer install --no-interaction --no-progress',
  },
  maven: {
    tool: () => (process.env.MAVEN_HOME ? join(process.env.MAVEN_HOME, 'bin', 'mvn') : toolPath('mvn')),
    setup(root) {
      write(root, 'src/.keep', '')
      write(root, 'target/.keep', '')
      write(root, 'pom.xml', '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>t</artifactId><version>1</version><dependencies><dependency><groupId>commons-io</groupId><artifactId>commons-io</artifactId><version>2.16.1</version></dependency></dependencies></project>\n')
    },
    command: null, // filled from tool()
  },
  gradle: {
    tool: () => toolPath('gradle'),
    setup(root) {
      write(root, 'src/.keep', '')
      write(root, 'build.gradle', [
        "plugins { id 'java' }",
        'repositories { mavenCentral() }',
        "dependencies { implementation 'commons-io:commons-io:2.16.1' }",
        "tasks.register('resolveDeps') { doLast { println configurations.runtimeClasspath.files.size() } }",
        '',
      ].join('\n'))
      write(root, 'settings.gradle', "rootProject.name = 'probe'\n")
    },
    command: 'gradle -q resolveDeps',
  },
  deno: {
    tool: () => toolPath('deno'),
    setup(root) {
      write(root, 'src/main.ts', 'import { assertEquals } from "jsr:@std/assert";\nassertEquals(1, 1);\nconsole.log("deno-ok");\n')
      write(root, 'src/deno.json', '{}\n')
      write(root, 'deno.json', '{}\n')
    },
    command: 'DENO_NO_UPDATE_CHECK=1 deno run --allow-read src/main.ts',
  },
  java: {
    tool: () => toolPath('java'),
    setup(root) {
      // A pom.xml marks the project as JVM so shell-inner sets the proxy properties.
      write(root, 'pom.xml', '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>t</artifactId><version>1</version></project>\n')
      write(root, 'src/Foo.java', JAVA_PROBE)
    },
    command: 'cd src && timeout 30 java Foo.java',
    // Success for this probe is reaching the host (any HTTP status), not the exit code.
    succeeded: (result) => /http:\d+/.test(result.stdout),
  },
}

async function runOnce(name, allow) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-measure-project-')))
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(project, { recursive: true })
  try {
    const testCase = CASES[name]
    testCase.setup(project)
    writeFileSync(join(project, '.vajra.json'), JSON.stringify({
      version: 1,
      default: { create: true },
      paths: { 'src/': { write: true, delete: true }, ...(existsSync(join(project, 'target')) ? { 'target/': { write: true, delete: true } } : {}) },
      network: { mode: 'restricted', ...(allow.length ? { allow } : {}) },
    }))
    const command = name === 'maven'
      ? `${testCase.tool()} -B -ntp dependency:resolve`
      : name === 'pip'
        ? `${testCase.tool()} -m pip install --disable-pip-version-check --target src/libs iniconfig==2.3.0`
        : testCase.command
    const pathPrefix = testCase.prepareHome ? testCase.prepareHome(home) : null
    const previousPath = process.env.PATH
    if (pathPrefix) process.env.PATH = `${pathPrefix}:${previousPath ?? ''}`
    let result
    try {
      result = await runInViewAsync(project, command, bwrap, { home })
    } finally {
      if (pathPrefix) process.env.PATH = previousPath
    }
    const deniedHosts = [...new Set(result.denials.map(d => `${d.host}:${d.port}`))].sort()
    const ok = testCase.succeeded ? testCase.succeeded(result) : result.status === 0
    return { ok, deniedHosts, status: result.status, stdout: result.stdout.slice(-2000), stderr: result.stderr.slice(-2000) }
  } finally {
    // Go's module cache holds read-only files; make the tree removable first.
    spawnSync('chmod', ['-R', 'u+rwx', root], { encoding: 'utf-8' })
    rmSync(root, { recursive: true, force: true })
  }
}

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CASES)
for (const name of wanted) {
  const testCase = CASES[name]
  if (!testCase) { console.log(`${name}: unknown case`); continue }
  if (!testCase.tool()) { console.log(`${name}: SKIPPED - tool is not installed`); continue }
  const allow = new Set()
  let success = false
  for (let round = 1; round <= 6 && !success; round += 1) {
    const result = await runOnce(name, [...allow].sort())
    const fresh = result.deniedHosts.filter(host => !allow.has(host))
    for (const host of fresh) allow.add(host)
    console.log(`${name} round ${round}: allow=[${[...allow].sort().join(', ')}] denied=[${result.deniedHosts.join(', ')}] ok=${result.ok} status=${result.status}`)
    if (result.ok) success = true
    else if (fresh.length === 0) {
      console.log(`${name} round ${round}: FAILED with no new denied host; stdout tail follows\n${result.stdout}\n--- stderr ---\n${result.stderr}`)
      break
    }
  }
  console.log(`${name}: measured hosts = ${[...allow].sort().join(', ') || '(none)'}; succeeded=${success}`)
}
