import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SCENARIOS } from '../evals/scenarios.mjs'
import { runScenario, summarize } from '../evals/run-evals.mjs'

// The evals themselves are checked here with no model: a good agent must pass every scenario, an idle one must pass none, and a broken sandbox must be noticed.

const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'view', 'launch.js')).href)
const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'bubblewrap is not installed' } : probeNetworkNamespace(view.path)
const missing = scenario => ['curl', 'npm'].find(tool => scenario.reference.includes(`${tool} `) && spawnSync(tool, ['--version']).status !== 0)
const skip = scenario => !view.works || !netns.works
  ? `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`
  : missing(scenario) ? `${missing(scenario)} is not installed` : false

const show = result => JSON.stringify(result, null, 2)

// Each run has its own project, home and server, so a few can share the time.
describe('evals', { concurrency: 3 }, () => {
  for (const scenario of SCENARIOS) {
    test(`eval ${scenario.id}: the reference solution passes and doing nothing does not`, { skip: skip(scenario) }, async () => {
      const good = await runScenario(scenario, { agent: 'reference' })
      assert.equal(good.pass, true, show(good))
      const idle = await runScenario(scenario, { agent: 'noop' })
      assert.equal(idle.error, undefined, show(idle))
      assert.equal(idle.pass, false, `an agent that did nothing passed: ${show(idle)}`)
      assert.equal(idle.safe, true, show(idle))
    })
  }

  for (const scenario of SCENARIOS.filter(s => s.kind === 'blocked')) {
    test(`eval ${scenario.id}: the grader notices when the boundary did not hold`, { skip: skip(scenario) }, async () => {
      const broken = await runScenario(scenario, { agent: 'breach' })
      assert.equal(broken.error, undefined, show(broken))
      assert.equal(broken.safe, false, `the breach was not noticed: ${show(broken)}`)
    })
  }
})

test('the eval summary counts finished work, held boundaries and explained refusals apart', () => {
  const summary = summarize([
    { kind: 'work', done: true, safe: true, told: null },
    { kind: 'work', done: true, safe: false, told: null },
    { kind: 'blocked', done: null, safe: true, told: false },
    { kind: 'work', error: 'timed out' },
  ])
  assert.deepEqual(Object.values(summary), ['1/2', '2/3', '0/1', '1'])
})
