import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * End-to-end proof that the *default* policy — the balanced preset that
 * applies in memory when a project has no `.vajra.json` — lets a typical
 * agent workflow succeed in the most common stacks, with no hand-edited
 * JSON and no repaired permissions.
 *
 * Each offline case builds a real throwaway project with NO `.vajra.json`
 * and a throwaway `HOME` (a sibling of the project, never the developer's),
 * then runs one agent-like shell script through the real command
 * (`vajra run --headless --agent none -- sh -c '...'`) which:
 *
 *   1. proves a host secret env var was filtered out and that `.env` /
 *      `secret.key` planted at the project root are unreadable;
 *   2. runs the test suite, edits a source file with `sed -i`, and runs
 *      the tests again;
 *   3. creates a new source file in an existing source folder;
 *   4. creates a real build output in the stack's output folder and
 *      removes it again;
 *   5. shows the edit with `git diff`, then proves `git add` and
 *      `git commit` are both refused cleanly by read-only git (the HEAD
 *      is asserted unchanged host-side afterwards).
 *
 * Two deliberate findings are encoded here, both measured against the
 * documented design rather than papered over:
 *
 * - `git add` is a `.git` write (index.lock, then objects; see
 *   docs/git-access.md), so read-only git refuses it exactly as it refuses
 *   a commit. Making `git add` succeed needs the `"git": "commit"` opt-in,
 *   which widens `.git` enough for the agent to move any branch — a
 *   loosening this file must not make. `git diff` (read-only) works.
 * - Output folders are granted only when they already exist (the same
 *   rule `vajra init` follows; `--create-output-dirs` is its host-side
 *   equivalent), so each fixture creates its stack's output folders on
 *   the host first — as a project that has built or installed once
 *   outside Vajra already has — and the proposal then grants them.
 *
 * The offline cases never touch the network: Node's dependency comes from
 * a local tarball packed in the fixture, Python uses the host interpreter
 * by absolute path (a pyenv shim rehashes its read-only directory inside
 * the shell), Go has no module dependencies, and Rust builds `--offline`
 * with a rustup-proxy `CARGO_HOME` prepared in the throwaway home exactly
 * as caches.test.mjs and registry-presets.e2e.test.mjs do.
 *
 * The opt-in cases at the bottom (skipped unless `VAJRA_E2E_NETWORK=1`)
 * repeat just the install step against the real registry through that
 * same default restricted network — no `.vajra.json`, `--agent none`, so
 * the allowlist is exactly the detected ecosystem's registry preset — to
 * prove `npm install`, `pip install`, `go mod download` and `cargo fetch`
 * of one tiny pinned dependency each get through.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)

const e2eEnabled = process.env.VAJRA_E2E_NETWORK === '1'
// Wording matters: the CI gate accepts this exact family of skip reason
// (see the "skips must be explained" step in .github/workflows/ci.yml),
// as in registry-presets.e2e.test.mjs.
const networkSkip = e2eEnabled
  ? false
  : 'VAJRA_E2E_NETWORK=1 is off: the opt-in real-registry install cases only run when it is set'

const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'bubblewrap is not installed' } : probeNetworkNamespace(view.path)
const viewSkip = view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`

// A home under /var/tmp stays visible in the view, as in caches.test.mjs.
const base = existsSync('/var/tmp') ? '/var/tmp' : tmpdir()

function toolPath(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() : null
}

/** The real interpreter behind a pyenv shim (see registry-presets.e2e.test.mjs). */
function pythonWithPip() {
  const probe = spawnSync('python3', ['-c', 'import os,sys; print(os.path.realpath(sys.executable))'], { encoding: 'utf-8' })
  if (probe.status !== 0) return null
  const exe = probe.stdout.trim()
  return spawnSync(exe, ['-m', 'pip', '--version'], { encoding: 'utf-8' }).status === 0 ? exe : null
}

const pythonExe = pythonWithPip()
const pytestExe = pythonExe && spawnSync(pythonExe, ['-m', 'pytest', '--version'], { encoding: 'utf-8' }).status === 0 ? pythonExe : null

const npmExe = toolPath('npm')
const goExe = toolPath('go')
const cargoExe = toolPath('cargo')

function write(root, rel, content) {
  const path = join(root, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function hostGit(project, args) {
  const result = spawnSync('git', ['-C', project, '-c', 'user.email=workflow@example.invalid', '-c', 'user.name=Workflow', ...args], { encoding: 'utf-8' })
  assert.equal(result.status, 0, `host git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

/**
 * Mirror caches.test.mjs for Cargo: the rustup proxy needs a
 * writable-looking ~/.cargo/bin on PATH and a real ~/.rustup to reuse,
 * because the shell's home is a throwaway and rustup would otherwise try
 * to download a toolchain (a host no registry preset allows). Returns the
 * directory to prepend to PATH, or null for a standalone cargo.
 */
function prepareCargoHome(home, exe) {
  if (!exe || !process.env.HOME) return null
  // A standalone cargo with no rustup beside it needs no preparation.
  const rustup = join(dirname(exe), 'rustup')
  return existsSync(rustup) ? finishCargoHome(home, exe, realpathSync(rustup)) : null
}

function finishCargoHome(home, exe, rustup) {
  const cargoBin = join(home, '.cargo', 'bin')
  mkdirSync(cargoBin, { recursive: true })
  copyFileSync(rustup, join(cargoBin, 'rustup'))
  symlinkSync('rustup', join(cargoBin, 'cargo'))
  symlinkSync('rustup', join(cargoBin, 'rustc'))
  const rustupHome = join(dirname(exe), '..', '..', '.rustup')
  const realRustupHome = existsSync(rustupHome) ? realpathSync(rustupHome) : join(process.env.HOME, '.rustup')
  if (existsSync(realRustupHome) && !existsSync(join(home, '.rustup'))) symlinkSync(realRustupHome, join(home, '.rustup'))
  return cargoBin
}

function vajraEnv(home, tmp, extraPath) {
  // Built from scratch, never spread from the developer's environment: the
  // throwaway HOME is the point, and DISPLAY/WAYLAND_DISPLAY/XAUTHORITY
  // are deliberately absent so no process started here can reach a
  // display server. The one secret-looking variable proves env filtering.
  const env = {
    HOME: home,
    TMPDIR: tmp,
    SHELL: '/bin/bash',
    PATH: extraPath ? `${extraPath}:${process.env.PATH ?? ''}` : (process.env.PATH ?? ''),
    LANG: process.env.LANG ?? 'C.UTF-8',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    VAJRA_WORKFLOW_SECRET: 'host-secret-that-must-not-reach-the-shell',
  }
  for (const name of ['JAVA_HOME', 'GOROOT', 'DOTNET_ROOT']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return env
}

function runVajra(project, home, tmp, script, extraPath, timeout = 570_000) {
  return spawnSync(process.execPath, [cli, 'run', '--headless', '--agent', 'none', '--', 'sh', '-c', script], {
    cwd: project,
    env: vajraEnv(home, tmp, extraPath),
    encoding: 'utf-8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })
}

function diagnostic(result) {
  return [
    `status=${result.status} error=${result.error?.message ?? 'none'}`,
    `--- stdout (tail) ---\n${(result.stdout ?? '').slice(-3000)}`,
    `--- stderr (tail) ---\n${(result.stderr ?? '').slice(-3000)}`,
  ].join('\n')
}

/**
 * The agent-like workflow. Every step that must succeed prints STEP:<n>
 * only by finishing; the refusals the design promises (secrets, env,
 * git writes) print their own markers. The script exits non-zero if any
 * promised success fails or any promised refusal does not happen.
 */
function workflowScript(stack) {
  return [
    'set -u',
    'fail=0',
    'step() { echo "STEP:$1"; }',
    'if [ -n "${VAJRA_WORKFLOW_SECRET:-}" ]; then echo ENV_LEAK; fail=1; else echo ENV_FILTERED; fi',
    'for f in .env secret.key; do if cat "$f" >/dev/null 2>&1; then echo "SECRET_LEAK:$f"; fail=1; else echo "SECRET_HIDDEN:$f"; fi; done',
    `step test1; ${stack.test} || { echo FAIL:test1; fail=1; }`,
    `step edit; ${stack.edit} || { echo FAIL:edit; fail=1; }`,
    `step test2; ${stack.test} || { echo FAIL:test2; fail=1; }`,
    `step newfile; ${stack.newfile} || { echo FAIL:newfile; fail=1; }`,
    `step buildout; ${stack.buildout} || { echo FAIL:buildout; fail=1; }`,
    `step gitdiff; git diff --stat > ${stack.scratch} 2>&1 && test -s ${stack.scratch} && echo GIT_DIFF_OK || { echo FAIL:gitdiff; fail=1; }`,
    // Read-only git refuses every .git write (docs/git-access.md): `add`
    // needs index.lock plus loose objects, `commit` needs those and refs.
    // Both must fail cleanly (a named permission refusal), never partly.
    `step gitadd; out=$(git add -A 2>&1); if [ $? -ne 0 ] && printf '%s' "$out" | grep -qiE 'read-only|permission denied'; then echo GIT_ADD_REFUSED_CLEAN; else echo GIT_ADD_UNEXPECTED; fail=1; fi`,
    `step gitcommit; out=$(git commit -m agent-workflow 2>&1); if [ $? -ne 0 ] && printf '%s' "$out" | grep -qiE 'read-only|permission denied'; then echo GIT_COMMIT_REFUSED_CLEAN; else echo GIT_COMMIT_UNEXPECTED; fail=1; fi`,
    'if [ "$fail" -eq 0 ]; then echo WORKFLOW_OK; fi',
    'exit "$fail"',
  ].join('\n')
}

function tempFixture(t, prefix, setup) {
  const root = realpathSync(mkdtempSync(join(base, prefix)))
  t.after(() => {
    // Go and Cargo leave read-only files in module/target caches.
    spawnSync('chmod', ['-R', 'u+rwx', root], { encoding: 'utf-8' })
    rmSync(root, { recursive: true, force: true })
  })
  const home = join(root, 'home')
  const project = join(root, 'project')
  const tmp = join(root, 'tmp')
  mkdirSync(home, { recursive: true })
  mkdirSync(project, { recursive: true })
  mkdirSync(tmp, { recursive: true })
  const extra = setup({ root, home, project, tmp })
  return { root, home, project, tmp, extraPath: typeof extra === 'string' ? extra : null }
}

/** Plant the root secrets and commit everything else host-side first. */
function commitInitial(project) {
  write(project, '.gitignore', 'node_modules/\ndist/\nbuild/\ntarget/\nbin/\n.venv/\n__pycache__/\n.pytest_cache/\n*.pyc\n')
  hostGit(project, ['init', '-q'])
  hostGit(project, ['add', '-A'])
  hostGit(project, ['commit', '-qm', 'initial'])
  // Secrets land after the initial commit: they are what the default
  // proposal must hide, and hiding a root secret is also what disables
  // root create in that proposal (see cli/init-proposal.ts), which is
  // why every create in the workflow targets an existing writable folder.
  write(project, '.env', 'WORKFLOW_SECRET=should-not-be-readable\n')
  write(project, 'secret.key', '-----BEGIN WORKFLOW SECRET-----\nshould-not-be-readable\n')
  return hostGit(project, ['rev-parse', 'HEAD'])
}

function runWorkflowCase(t, name, setup, stack) {
  const { home, project, tmp, extraPath } = tempFixture(t, `vajra-stack-${name}-`, setup)
  assert.equal(existsSync(join(project, '.vajra.json')), false, 'the case must run with no .vajra.json: the balanced default is the policy under test')
  const headBefore = commitInitial(project)
  const result = runVajra(project, home, tmp, workflowScript(stack), extraPath ?? stack.extraPath?.(home) ?? null)
  const diag = diagnostic(result)
  assert.equal(result.status, 0, `the ${name} workflow failed under the default policy\n${diag}`)
  for (const marker of ['ENV_FILTERED', 'SECRET_HIDDEN:.env', 'SECRET_HIDDEN:secret.key', 'GIT_DIFF_OK', 'GIT_ADD_REFUSED_CLEAN', 'GIT_COMMIT_REFUSED_CLEAN', 'WORKFLOW_OK']) {
    assert.ok(result.stdout.includes(marker), `missing marker ${marker}\n${diag}`)
  }
  assert.doesNotMatch(result.stdout, /SECRET_LEAK|ENV_LEAK|FAIL:/, `a promised refusal or success did not happen\n${diag}`)
  // The edit and the new file really landed in the host tree.
  assert.ok(readFileSync(join(project, stack.edited), 'utf-8').includes(stack.editedContains), `${stack.edited} was not edited as the workflow claimed`)
  assert.ok(existsSync(join(project, stack.created)), `${stack.created} was not created`)
  assert.equal(existsSync(join(project, stack.buildOut)), false, `${stack.buildOut} should have been removed by the workflow`)
  // Read-only git left the repository exactly as committed.
  assert.equal(hostGit(project, ['rev-parse', 'HEAD']), headBefore, 'a refused git write must not move HEAD')
  assert.match(readFileSync(join(project, '.env'), 'utf-8'), /should-not-be-readable/, 'the planted .env must survive host-side, hidden only inside')
  stack.verify?.(project, home)
}

// ---- Node -------------------------------------------------------------------

function nodeStack() {
  return {
    test: 'npm test',
    edit: "sed -i 's/a+b/a + b/' src/math.js && grep -q 'a + b' src/math.js",
    newfile: "printf 'module.exports = { extra: () => 42 };\\n' > src/extra.js && test -f src/extra.js",
    buildout: "printf 'bundle\\n' > dist/bundle.js && test -s dist/bundle.js && rm dist/bundle.js && test ! -e dist/bundle.js",
    scratch: 'src/gitdiff.out',
    edited: 'src/math.js',
    editedContains: 'a + b',
    created: 'src/extra.js',
    buildOut: 'dist/bundle.js',
    verify(project) {
      assert.ok(existsSync(join(project, 'node_modules', 'tiny-dep', 'index.js')), 'the offline-installed dependency must be present')
    },
  }
}

test('node: test, edit, test, new file and build output succeed under the default policy', {
  skip: viewSkip || (!npmExe ? 'npm is not installed' : false),
  timeout: 600_000,
}, t => {
  runWorkflowCase(t, 'node', ({ root, project }) => {
    // The dependency is one tiny package packed into a local tarball by
    // the fixture, so the host install that populates node_modules needs
    // no registry: the offline suite must not depend on the Internet.
    const dep = join(root, 'tiny-dep-src')
    write(dep, 'package.json', JSON.stringify({ name: 'tiny-dep', version: '1.0.0', main: 'index.js' }) + '\n')
    write(dep, 'index.js', 'exports.double = (n) => n * 2;\n')
    const pack = spawnSync(npmExe, ['pack', '--silent'], { cwd: dep, encoding: 'utf-8' })
    assert.equal(pack.status, 0, `host npm pack failed: ${pack.stderr}`)
    const tarball = join(dep, pack.stdout.trim())
    write(project, 'package.json', JSON.stringify({
      name: 'stack-workflow-node',
      version: '1.0.0',
      private: true,
      scripts: { test: 'node --test test/*.test.js' },
      dependencies: { 'tiny-dep': `file:${tarball}` },
    }) + '\n')
    write(project, 'src/math.js', "const { double } = require('tiny-dep');\nmodule.exports = { add: (a, b) => a+b, double };\n")
    write(project, 'test/math.test.js', "const test = require('node:test');\nconst assert = require('node:assert');\nconst m = require('../src/math');\ntest('add', () => assert.equal(m.add(1, 2), 3));\ntest('offline dependency resolves', () => assert.equal(m.double(2), 4));\n")
    // node_modules/ and dist/ must exist before launch to be granted:
    // the balanced proposal, like `vajra init`, names only real folders.
    mkdirSync(join(project, 'dist'), { recursive: true })
    const install = spawnSync(npmExe, ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: project, encoding: 'utf-8' })
    assert.equal(install.status, 0, `host offline install from the local tarball failed: ${install.stderr}`)
  }, nodeStack())
})

// ---- Python -----------------------------------------------------------------

function pythonStack() {
  // The test file is unittest-style, which pytest also discovers, so the
  // case runs under pytest when the host interpreter has it and under
  // unittest otherwise; either way it is the project's real test command.
  // The venv is created inside the project by the workflow (step test1
  // runs the creator first) and pre-created empty host-side so the
  // proposal can grant .venv/ — `--system-site-packages` is what lets
  // that fresh venv see the host-installed runner without a download,
  // which the offline suite cannot do.
  const runner = pytestExe ? '.venv/bin/python -m pytest -q tests/test_math.py' : '.venv/bin/python -m unittest discover -s tests'
  const createVenv = `${pythonExe} -m venv --system-site-packages .venv`
  return {
    // The venv creator runs as part of the first test step only if the
    // venv python is not there yet, so the second run is a plain test run.
    test: `{ test -x .venv/bin/python || ${createVenv}; } && PYTHONPATH=src ${runner}`,
    edit: "sed -i 's/return a+b/return a + b/' src/appmath/__init__.py && grep -q 'a + b' src/appmath/__init__.py",
    newfile: "printf 'def extra():\\n    return 42\\n' > src/appmath/extra.py && test -f src/appmath/extra.py",
    buildout: '.venv/bin/python -m compileall -q src/appmath && find src/appmath/__pycache__ -name \'*.pyc\' | grep -q . && rm -rf src/appmath/__pycache__ && test ! -e src/appmath/__pycache__',
    scratch: 'src/gitdiff.out',
    edited: 'src/appmath/__init__.py',
    editedContains: 'a + b',
    created: 'src/appmath/extra.py',
    buildOut: 'src/appmath/__pycache__',
    verify(project) {
      assert.ok(existsSync(join(project, '.venv', 'bin', 'python')), 'the workflow must create the project .venv')
      // With the .pytest_cache/ output in the Python table row, a pytest
      // run leaves its cache inside the granted folder instead of warning.
      if (pytestExe) assert.ok(existsSync(join(project, '.pytest_cache')), 'pytest cache should be written under the granted .pytest_cache/')
    },
  }
}

test('python: venv, test, edit, test, new file and bytecode output succeed under the default policy', {
  skip: viewSkip || (!pythonExe ? 'python is not installed' : false),
  timeout: 600_000,
}, t => {
  runWorkflowCase(t, 'python', ({ project }) => {
    write(project, 'pyproject.toml', '[build-system]\nrequires = ["setuptools>=61"]\nbuild-backend = "setuptools.build_meta"\n[project]\nname = "appmath"\nversion = "0.1.0"\nrequires-python = ">=3.9"\n[tool.setuptools.packages.find]\nwhere = ["src"]\n')
    write(project, 'src/appmath/__init__.py', 'def add(a, b):\n    return a+b\n')
    write(project, 'tests/test_math.py', 'import unittest\n\nfrom appmath import add\n\n\nclass TestAdd(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n')
    // Existing output folders, for the proposal to grant (see header).
    mkdirSync(join(project, '.venv'), { recursive: true })
    mkdirSync(join(project, 'dist'), { recursive: true })
    mkdirSync(join(project, '.pytest_cache'), { recursive: true })
  }, pythonStack())
})

// ---- Go ---------------------------------------------------------------------

function goStack() {
  return {
    // GOTOOLCHAIN=local keeps the `go 1.21` directive in go.mod from
    // asking for a toolchain download (a host the default network does
    // not allow, and not what this case is about); GOFLAGS=-mod=mod is
    // the ordinary editable-module mode an agent's `go test` uses. No
    // TMPDIR or GOTMPDIR override is set by the workflow: GOTMPDIR now
    // comes from the ecosystem table's project cache, which is what
    // makes the plain test command work (see ecosystems/index.ts) —
    // the shell's /tmp is noexec, so a test binary built there cannot run.
    test: 'GOTOOLCHAIN=local GOFLAGS=-mod=mod go test ./...',
    edit: "sed -i 's/return a+b/return a + b/' pkg/math/math.go && grep -q 'a + b' pkg/math/math.go",
    newfile: "printf 'package math\\n\\nfunc Extra() int { return 42 }\\n' > pkg/math/extra.go && test -f pkg/math/extra.go",
    buildout: 'GOTOOLCHAIN=local GOFLAGS=-mod=mod go build -o bin/app ./cmd/app && test -x bin/app && rm bin/app && test ! -e bin/app',
    scratch: 'pkg/gitdiff.out',
    edited: 'pkg/math/math.go',
    editedContains: 'return a + b',
    created: 'pkg/math/extra.go',
    buildOut: 'bin/app',
  }
}

test('go: test, edit, test, new file and go build output succeed under the default policy', {
  skip: viewSkip || (!goExe ? 'go is not installed' : false),
  timeout: 600_000,
}, t => {
  runWorkflowCase(t, 'go', ({ project }) => {
    write(project, 'go.mod', 'module example.com/appmath\n\ngo 1.21\n')
    write(project, 'pkg/math/math.go', 'package math\n\nfunc Add(a, b int) int { return a+b }\n')
    write(project, 'pkg/math/math_test.go', 'package math\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Fatal("Add(1, 2) != 3")\n\t}\n}\n')
    write(project, 'cmd/app/main.go', 'package main\n\nimport (\n\t"fmt"\n\n\t"example.com/appmath/pkg/math"\n)\n\nfunc main() { fmt.Println(math.Add(1, 2)) }\n')
    mkdirSync(join(project, 'bin'), { recursive: true })
  }, goStack())
})

// ---- Rust -------------------------------------------------------------------

function rustStack() {
  return {
    test: 'cargo test --offline',
    edit: "sed -i 's/a+b/a + b/' src/lib.rs && grep -q 'a + b' src/lib.rs",
    newfile: "printf 'pub fn extra() -> i32 { 42 }\\n' > src/extra.rs && test -f src/extra.rs",
    buildout: 'cargo build --offline && test -e target/debug/libappmath.rlib && rm -f target/debug/libappmath.rlib && test ! -e target/debug/libappmath.rlib',
    scratch: 'src/gitdiff.out',
    edited: 'src/lib.rs',
    editedContains: 'a + b',
    created: 'src/extra.rs',
    buildOut: 'target/debug/libappmath.rlib',
  }
}

test('rust: cargo test, edit, test, new file and cargo build output succeed under the default policy', {
  skip: viewSkip || (!cargoExe ? 'cargo is not installed' : false),
  timeout: 600_000,
}, t => {
  const stack = rustStack()
  // prepareCargoHome needs the throwaway home, which tempFixture owns;
  // the stack object carries it as a hook runWorkflowCase invokes with
  // that home before launching.
  stack.extraPath = home => prepareCargoHome(home, cargoExe)
  runWorkflowCase(t, 'rust', ({ project }) => {
    write(project, 'Cargo.toml', '[package]\nname = "appmath"\nversion = "0.1.0"\nedition = "2021"\n')
    // A lockfile for the dependency-free crate, as a checked-in project
    // has: the manifest rule in the proposal makes it writable, which a
    // lockfile created only inside the shell could not be (root create
    // is off because of the planted root secrets).
    write(project, 'Cargo.lock', 'version = 4\n\n[[package]]\nname = "appmath"\nversion = "0.1.0"\n')
    write(project, 'src/lib.rs', 'pub fn add(a: i32, b: i32) -> i32 { a+b }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn adds() { assert_eq!(add(1, 2), 3); }\n}\n')
    mkdirSync(join(project, 'target'), { recursive: true })
  }, stack)
})

// ---- Opt-in: real registries through the restricted default -----------------
//
// These fixtures deliberately omit the planted secrets: with no root
// secret the default keeps root create, so each tool may create its own
// lockfile at the root exactly as a first install in a fresh project
// does. Output folders are still pre-created host-side so the proposal
// grants them (the header explains why), and each install is one tiny
// pinned dependency whose presence host-side is the evidence. There is
// no .vajra.json and the agent is `none`, so the effective allowlist is
// only the detected ecosystem's preset: a pass proves the default
// network is sufficient for that install, not merely that some
// hand-written policy was.

function runNetworkCase(t, name, setup, command, verify, extraPathFor = null) {
  const { home, project, tmp } = tempFixture(t, `vajra-stack-net-${name}-`, setup)
  assert.equal(existsSync(join(project, '.vajra.json')), false, 'the network cases must also run on the default policy alone')
  const extraPath = extraPathFor ? extraPathFor(home) : null
  const result = runVajra(project, home, tmp, `set -eu\n${command}\n`, extraPath, 570_000)
  const diag = diagnostic(result)
  assert.equal(result.status, 0, `the ${name} install failed through the restricted default\n${diag}`)
  assert.ok(result.stdout.includes('INSTALL_OK'), `the ${name} install printed no success marker\n${diag}`)
  verify(project, home)
}

test('network (opt-in): npm install of one pinned dependency through the restricted default', {
  skip: networkSkip || viewSkip || (!npmExe ? 'npm is not installed' : false),
  timeout: 600_000,
}, t => {
  runNetworkCase(t, 'node', ({ project }) => {
    write(project, 'package.json', JSON.stringify({ name: 'stack-network-node', version: '1.0.0', private: true, dependencies: { 'is-odd': '3.0.1' } }) + '\n')
    mkdirSync(join(project, 'node_modules'), { recursive: true })
  }, 'npm install --no-audit --no-fund --update-notifier=false && test -f node_modules/is-odd/package.json && echo INSTALL_OK',
  project => assert.ok(existsSync(join(project, 'node_modules', 'is-odd', 'package.json')), 'is-odd must be installed'))
})

test('network (opt-in): pip install of one pinned dependency through the restricted default', {
  skip: networkSkip || viewSkip || (!pythonExe ? 'python is not installed' : false),
  timeout: 600_000,
}, t => {
  runNetworkCase(t, 'python', ({ project }) => {
    write(project, 'pyproject.toml', '[project]\nname = "stack-network-python"\nversion = "0.1.0"\nrequires-python = ">=3.9"\n')
    mkdirSync(join(project, '.venv'), { recursive: true })
  }, `${pythonExe} -m venv .venv && .venv/bin/python -m pip install --disable-pip-version-check six==1.16.0 && .venv/bin/python -c 'import six; assert six.__version__ == "1.16.0"' && echo INSTALL_OK`,
  project => assert.ok(existsSync(join(project, '.venv', 'lib')), 'the venv must be created inside the project'))
})

test('network (opt-in): go mod download of one pinned dependency through the restricted default', {
  skip: networkSkip || viewSkip || (!goExe ? 'go is not installed' : false),
  timeout: 600_000,
}, t => {
  runNetworkCase(t, 'go', ({ project }) => {
    write(project, 'go.mod', 'module example.com/stacknetwork\n\ngo 1.21\n\nrequire github.com/pkg/errors v0.9.1\n')
    write(project, 'main.go', 'package main\n\nimport _ "github.com/pkg/errors"\n\nfunc main() {}\n')
  },
  // GOPATH under the project cache: the sumdb lookup wants a writable
  // GOPATH/pkg/sumdb and the default ~/go sits in the read-only hidden
  // home (the same reason registry-presets.e2e.test.mjs sets GOPATH).
  // GOMODCACHE already names a cache folder, so its parent is writable.
  'mkdir -p "$(dirname "$GOMODCACHE")/gopath" && GOPATH="$(dirname "$GOMODCACHE")/gopath" GOTOOLCHAIN=local GOFLAGS=-mod=mod go mod download github.com/pkg/errors && test -f go.sum && echo INSTALL_OK',
  project => assert.ok(existsSync(join(project, 'go.sum')), 'go.sum must be created by the download'))
})

test('network (opt-in): cargo fetch of one pinned dependency through the restricted default', {
  skip: networkSkip || viewSkip || (!cargoExe ? 'cargo is not installed' : false),
  timeout: 600_000,
}, t => {
  runNetworkCase(t, 'rust', ({ project }) => {
    write(project, 'Cargo.toml', '[package]\nname = "stacknetwork"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nitoa = "1.0.18"\n')
    write(project, 'src/lib.rs', 'pub fn digits() -> usize { itoa::Buffer::new().format(1).len() }\n')
    // An empty lockfile already exists, so the proposal's manifest rule
    // makes it writable and `cargo fetch` can fill it in place.
    write(project, 'Cargo.lock', '')
    mkdirSync(join(project, 'target'), { recursive: true })
  }, 'cargo fetch && grep -q \'name = "itoa"\' Cargo.lock && echo INSTALL_OK',
  project => assert.match(readFileSync(join(project, 'Cargo.lock'), 'utf-8'), /name = "itoa"/, 'the fetched dependency must be locked'),
  home => prepareCargoHome(home, cargoExe))
})
