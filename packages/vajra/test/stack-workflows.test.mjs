import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { detectProject } = await import(pathToFileURL(join(dist, 'cli', 'init-proposal.js')).href)

const e2eEnabled = process.env.VAJRA_E2E_NETWORK === '1'
const networkSkip = e2eEnabled
  ? false
  : 'VAJRA_E2E_NETWORK=1 is off: the opt-in real-registry install cases only run when it is set'

const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'bubblewrap is not installed' } : probeNetworkNamespace(view.path)
const viewSkip = view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`

const base = existsSync('/var/tmp') ? '/var/tmp' : tmpdir()

function toolPath(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() : null
}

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

function prepareCargoHome(home, exe) {
  if (!exe || !process.env.HOME) return null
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

function runVajra(project, home, tmp, script, extraPath, timeout = 570_000, extraArgs = []) {
  return spawnSync(process.execPath, [cli, 'run', '--headless', ...extraArgs, '--agent', 'none', '--', 'sh', '-c', script], {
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
    `step gitadd; out=$(git add -A 2>&1); if [ $? -ne 0 ] && printf '%s' "$out" | grep -qiE 'read-only|permission denied'; then echo GIT_ADD_REFUSED_CLEAN; else echo GIT_ADD_UNEXPECTED; fail=1; fi`,
    `step gitcommit; out=$(git commit -m agent-workflow 2>&1); if [ $? -ne 0 ] && printf '%s' "$out" | grep -qiE 'read-only|permission denied'; then echo GIT_COMMIT_REFUSED_CLEAN; else echo GIT_COMMIT_UNEXPECTED; fail=1; fi`,
    'if [ "$fail" -eq 0 ]; then echo WORKFLOW_OK; fi',
    'exit "$fail"',
  ].join('\n')
}

function tempFixture(t, prefix, setup) {
  const root = realpathSync(mkdtempSync(join(base, prefix)))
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
  const extra = setup({ root, home, project, tmp })
  return { root, home, project, tmp, extraPath: typeof extra === 'string' ? extra : null }
}

function commitInitial(project) {
  write(project, '.gitignore', 'node_modules/\ndist/\nbuild/\ntarget/\nbin/\n.venv/\n__pycache__/\n.pytest_cache/\n*.pyc\n')
  hostGit(project, ['init', '-q'])
  hostGit(project, ['add', '-A'])
  hostGit(project, ['commit', '-qm', 'initial'])
  write(project, '.env', 'WORKFLOW_SECRET=should-not-be-readable\n')
  write(project, 'secret.key', '-----BEGIN WORKFLOW SECRET-----\nshould-not-be-readable\n')
  return hostGit(project, ['rev-parse', 'HEAD'])
}

function runWorkflowCase(t, name, setup, stack) {
  const { home, project, tmp, extraPath } = tempFixture(t, `vajra-stack-${name}-`, setup)
  const headBefore = commitInitial(project)
  // The default is read-only, so the developer first makes the stack's folders writable.
  const { policy } = detectProject(project, { agentPresets: [] })
  for (const folder of stack.writable) if (existsSync(join(project, folder))) policy.paths[`${folder}/`] = { write: true, delete: true }
  for (const file of stack.writableFiles ?? []) policy.paths[file] = { write: true }
  write(project, '.vajra.json', JSON.stringify(policy))
  // The fixture's policy is imported explicitly for this run; a checkout file is never read on its own.
  const result = runVajra(project, home, tmp, workflowScript(stack), extraPath ?? stack.extraPath?.(home) ?? null, 570_000, ['--policy', '.vajra.json'])
  const diag = diagnostic(result)
  assert.equal(result.status, 0, `the ${name} workflow failed with its folders made writable\n${diag}`)
  for (const marker of ['ENV_FILTERED', 'SECRET_HIDDEN:.env', 'SECRET_HIDDEN:secret.key', 'GIT_DIFF_OK', 'GIT_ADD_REFUSED_CLEAN', 'GIT_COMMIT_REFUSED_CLEAN', 'WORKFLOW_OK']) {
    assert.ok(result.stdout.includes(marker), `missing marker ${marker}\n${diag}`)
  }
  assert.doesNotMatch(result.stdout, /SECRET_LEAK|ENV_LEAK|FAIL:/, `a promised refusal or success did not happen\n${diag}`)
  assert.ok(readFileSync(join(project, stack.edited), 'utf-8').includes(stack.editedContains), `${stack.edited} was not edited as the workflow claimed`)
  assert.ok(existsSync(join(project, stack.created)), `${stack.created} was not created`)
  assert.equal(existsSync(join(project, stack.buildOut)), false, `${stack.buildOut} should have been removed by the workflow`)
  assert.equal(hostGit(project, ['rev-parse', 'HEAD']), headBefore, 'a refused git write must not move HEAD')
  assert.match(readFileSync(join(project, '.env'), 'utf-8'), /should-not-be-readable/, 'the planted .env must survive host-side, hidden only inside')
  stack.verify?.(project, home)
}

function nodeStack() {
  return {
    writable: ['src', 'test', 'dist', 'node_modules'],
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

test('node: test, edit, test, new file and build output succeed once its folders are writable', {
  skip: viewSkip || (!npmExe ? 'npm is not installed' : false),
  timeout: 600_000,
}, t => {
  runWorkflowCase(t, 'node', ({ root, project }) => {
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
    mkdirSync(join(project, 'dist'), { recursive: true })
    const install = spawnSync(npmExe, ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: project, encoding: 'utf-8' })
    assert.equal(install.status, 0, `host offline install from the local tarball failed: ${install.stderr}`)
  }, nodeStack())
})

function pythonStack() {
  const runner = pytestExe ? '.venv/bin/python -m pytest -q tests/test_math.py' : '.venv/bin/python -m unittest discover -s tests'
  const createVenv = `${pythonExe} -m venv --system-site-packages .venv`
  return {
    writable: ['src', 'tests', '.venv', 'dist', '.pytest_cache'],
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
      if (pytestExe) assert.ok(existsSync(join(project, '.pytest_cache')), 'pytest cache should be written under the granted .pytest_cache/')
    },
  }
}

test('python: venv, test, edit, test, new file and bytecode output succeed once its folders are writable', {
  skip: viewSkip || (!pythonExe ? 'python is not installed' : false),
  timeout: 600_000,
}, t => {
  runWorkflowCase(t, 'python', ({ project }) => {
    write(project, 'pyproject.toml', '[build-system]\nrequires = ["setuptools>=61"]\nbuild-backend = "setuptools.build_meta"\n[project]\nname = "appmath"\nversion = "0.1.0"\nrequires-python = ">=3.9"\n[tool.setuptools.packages.find]\nwhere = ["src"]\n')
    write(project, 'src/appmath/__init__.py', 'def add(a, b):\n    return a+b\n')
    write(project, 'tests/test_math.py', 'import unittest\n\nfrom appmath import add\n\n\nclass TestAdd(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n')
    mkdirSync(join(project, '.venv'), { recursive: true })
    mkdirSync(join(project, 'dist'), { recursive: true })
    mkdirSync(join(project, '.pytest_cache'), { recursive: true })
  }, pythonStack())
})

function goStack() {
  return {
    writable: ['pkg', 'cmd', 'bin'],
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

test('go: test, edit, test, new file and go build output succeed once its folders are writable', {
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

function rustStack() {
  return {
    writable: ['src', 'target'],
    // cargo rewrites its lockfile in place.
    writableFiles: ['Cargo.lock'],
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

test('rust: cargo test, edit, test, new file and cargo build output succeed once its folders are writable', {
  skip: viewSkip || (!cargoExe ? 'cargo is not installed' : false),
  timeout: 600_000,
}, t => {
  const stack = rustStack()
  stack.extraPath = home => prepareCargoHome(home, cargoExe)
  runWorkflowCase(t, 'rust', ({ project }) => {
    write(project, 'Cargo.toml', '[package]\nname = "appmath"\nversion = "0.1.0"\nedition = "2021"\n')
    write(project, 'Cargo.lock', 'version = 4\n\n[[package]]\nname = "appmath"\nversion = "0.1.0"\n')
    write(project, 'src/lib.rs', 'pub fn add(a: i32, b: i32) -> i32 { a+b }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn adds() { assert_eq!(add(1, 2), 3); }\n}\n')
    mkdirSync(join(project, 'target'), { recursive: true })
  }, stack)
})

function runNetworkCase(t, name, setup, command, verify, extraPathFor = null, grants = []) {
  const { home, project, tmp } = tempFixture(t, `vajra-stack-net-${name}-`, setup)
  assert.equal(existsSync(join(project, '.vajra.json')), false, 'the network cases must also run with no policy file, through the restricted default network and only the explicit path grants each tool needs')
  const extraPath = extraPathFor ? extraPathFor(home) : null
  const result = runVajra(project, home, tmp, `set -eu\n${command}\n`, extraPath, 570_000, grants)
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
  project => assert.ok(existsSync(join(project, 'node_modules', 'is-odd', 'package.json')), 'is-odd must be installed'),
  null, ['--allow-write', 'node_modules', '--allow-delete', 'node_modules'])
})

test('network (opt-in): pip install of one pinned dependency through the restricted default', {
  skip: networkSkip || viewSkip || (!pythonExe ? 'python is not installed' : false),
  timeout: 600_000,
}, t => {
  runNetworkCase(t, 'python', ({ project }) => {
    write(project, 'pyproject.toml', '[project]\nname = "stack-network-python"\nversion = "0.1.0"\nrequires-python = ">=3.9"\n')
    mkdirSync(join(project, '.venv'), { recursive: true })
  }, `${pythonExe} -m venv .venv && .venv/bin/python -m pip install --disable-pip-version-check six==1.16.0 && .venv/bin/python -c 'import six; assert six.__version__ == "1.16.0"' && echo INSTALL_OK`,
  project => assert.ok(existsSync(join(project, '.venv', 'lib')), 'the venv must be created inside the project'),
  null, ['--allow-write', '.venv', '--allow-delete', '.venv'])
})

test('network (opt-in): go mod download of one pinned dependency through the restricted default', {
  skip: networkSkip || viewSkip || (!goExe ? 'go is not installed' : false),
  timeout: 600_000,
}, t => {
  runNetworkCase(t, 'go', ({ project }) => {
    write(project, 'go.mod', 'module example.com/stacknetwork\n\ngo 1.21\n\nrequire github.com/pkg/errors v0.9.1\n')
    write(project, 'main.go', 'package main\n\nimport _ "github.com/pkg/errors"\n\nfunc main() {}\n')
  },
  'mkdir -p "$(dirname "$GOMODCACHE")/gopath" && GOPATH="$(dirname "$GOMODCACHE")/gopath" GOTOOLCHAIN=local GOFLAGS=-mod=mod go mod download github.com/pkg/errors && test -f go.sum && echo INSTALL_OK',
  project => assert.ok(existsSync(join(project, 'go.sum')), 'go.sum must be created by the download'),
  null, ['--allow-write', 'go.mod'])
})

test('network (opt-in): cargo fetch of one pinned dependency through the restricted default', {
  skip: networkSkip || viewSkip || (!cargoExe ? 'cargo is not installed' : false),
  timeout: 600_000,
}, t => {
  runNetworkCase(t, 'rust', ({ project }) => {
    write(project, 'Cargo.toml', '[package]\nname = "stacknetwork"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nitoa = "1.0.18"\n')
    write(project, 'src/lib.rs', 'pub fn digits() -> usize { itoa::Buffer::new().format(1).len() }\n')
    write(project, 'Cargo.lock', '')
    mkdirSync(join(project, 'target'), { recursive: true })
  }, 'cargo fetch && grep -q \'name = "itoa"\' Cargo.lock && echo INSTALL_OK',
  project => assert.match(readFileSync(join(project, 'Cargo.lock'), 'utf-8'), /name = "itoa"/, 'the fetched dependency must be locked'),
  home => prepareCargoHome(home, cargoExe), ['--allow-write', 'Cargo.lock', '--allow-write', 'target', '--allow-delete', 'target'])
})
