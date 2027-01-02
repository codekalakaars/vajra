import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { removeTree } from './support/remove-tree.mjs'
import { affected, buildGraph, references } from '../scripts/affected-tests.mjs'

const packageDir = join(import.meta.dirname, '..')
const suiteScript = join(packageDir, 'scripts', 'run-suite.sh')

// Private lock files, so this can run inside the suite it is testing.
function lanes(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-lanes-')))
  const children = []
  t.after(async () => {
    writeFileSync(join(root, 'go'), '')
    // The whole group, because a script stopped by SIGKILL cannot stop the tail it started.
    for (const child of children) { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
    await Promise.all(children.map(child => child.done))
    await removeTree(root)
  })
  // The stand-in for the test runner says it started, then waits to be let go.
  const start = (name, files) => {
    const child = spawn(suiteScript, files, {
      cwd: packageDir,
      env: {
        ...process.env,
        VAJRA_TEST_LOCK: join(root, 'suite.lock'),
        VAJRA_SUITE_COMMAND: `touch ${root}/${name}.started; while [ ! -e ${root}/go ] && [ ! -e ${root}/${name}.go ] && [ -d ${root} ]; do sleep 0.05; done`,
        VAJRA_SUITE_WATCHDOG_POLL_SECONDS: '0.1',
      },
      stdio: 'ignore',
      detached: true,
    })
    child.done = new Promise(resolve => child.once('exit', resolve))
    children.push(child)
    return child
  }
  const started = name => existsSync(join(root, `${name}.started`))
  const untilStarted = async name => {
    for (const deadline = Date.now() + 30_000; !started(name);) {
      assert.ok(Date.now() < deadline, `${name} did not start`)
      await delay(25)
    }
  }
  return { start, started, untilStarted, release: name => writeFileSync(join(root, `${name}.go`), '') }
}

test('a few named files run beside a full run, and a full run, a pattern or many files wait for it', async t => {
  const { start, started, untilStarted, release } = lanes(t)
  start('full', [])
  await untilStarted('full')
  start('second', [])
  start('pattern', ['test/ui-*.test.mjs'])
  start('many', Array.from({ length: 13 }, (_, i) => `test/f${i}.test.mjs`))
  start('few', ['test/a.test.mjs', 'test/b.test.mjs'])
  await untilStarted('few')
  await delay(500) // a fixed wait, to show the others did not start
  assert.deepEqual(['second', 'pattern', 'many'].filter(started), [])
  release('full')
  for (const deadline = Date.now() + 30_000; !['second', 'pattern', 'many'].some(started);) {
    assert.ok(Date.now() < deadline, 'nothing took the lock after the full run ended')
    await delay(25)
  }
})

test('only two small runs go at once, and one that is killed gives its slot back', async t => {
  const { start, started, untilStarted } = lanes(t)
  const first = start('one', ['test/a.test.mjs'])
  await untilStarted('one')
  start('two', ['test/a.test.mjs'])
  await untilStarted('two')
  start('three', ['test/a.test.mjs'])
  await delay(1200) // a fixed wait, longer than two tries for a slot, to show it did not start
  assert.equal(started('three'), false)
  first.kill('SIGKILL')
  await untilStarted('three')
})

test('the picker reads the ways a test names what it loads', () => {
  assert.deepEqual(references("import { a } from './support/x.mjs'\nconst b = await import(pathToFileURL(join(dist, 'view', 'plan.js')).href)\nload('guard/policy.js')").sort(), ['./support/x.mjs', 'guard/policy.js', 'view/plan.js'])
})

test('a test that only asks launch.js whether bubblewrap works is no test of it, and one that takes more is', () => {
  const path = "await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)"
  for (const probe of [`const { probeBubblewrap } = ${path}`, `  const { probeBubblewrap, probeNetworkNamespace } = ${path}`, "import { probeBubblewrap } from '../dist/view/launch.js'", "const { probeBubblewrap } = await load('view', 'launch.js')"]) {
    assert.deepEqual(references(`${probe}\nload('guard/policy.js')`), ['guard/policy.js'], probe)
  }
  for (const use of [`const { bubblewrapArgs, probeBubblewrap } = ${path}`, `const { probeBubblewrap, requireNetworkNamespace } = ${path}`, `const launch = ${path}`]) {
    assert.deepEqual(references(use), ['view/launch.js'], use)
  }
  assert.deepEqual(references(`const { probeBubblewrap } = ${path}; const { bubblewrapArgs } = ${path}`), ['view/launch.js'], 'both on one line')
  const { tests } = affected(['src/view/launch.ts'], buildGraph())
  for (const name of ['view-launch', 'network-isolation']) assert.ok(tests.includes(`test/${name}.test.mjs`), name)
  assert.ok(tests.length <= 12, `picked ${tests.length}`)
})

test('the picker finds the tests nearest to a change, and says when there are none', () => {
  const graph = buildGraph()
  const pick = file => affected([file], graph).tests.map(name => name.replace(/^test\/|\.test\.mjs$/g, ''))
  assert.deepEqual(pick('test/why.test.mjs'), ['why'])
  assert.ok(pick('src/network/proxy.ts').includes('network-proxy'))
  assert.ok(pick('src/guard/policy.ts').includes('guard'), 'the kernel tests go with a change to the rules')
  assert.ok(pick('test/support/pty.mjs').includes('pty-shell'))
  assert.ok(pick('evals/scenarios.mjs').includes('evals'))
  assert.ok(pick('src/network/proxy.ts').length < graph.tests.length / 4, 'a pick of most of the suite is no use')
  assert.deepEqual(affected(['no/such/file.ts'], graph), { tests: [], alone: ['no/such/file.ts'] })
  const unread = graph.tests.filter(name => graph.edges.get(name).size === 0)
  assert.ok(unread.length <= 3, `the picker no longer understands how these load their subject: ${unread.join(', ')}`)
})
