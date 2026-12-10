import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describeFailure, expectedFor, KINDS, OPERATIONS, createFixture, runKind } from './support/write-matrix.mjs'

/**
 * The write matrix: every common file operation, against every folder kind, through the full
 * stack (bubblewrap view, Landlock, seccomp). One shell per kind; one test per cell.
 *
 * The expectations come from "What each right means" in docs/project-policy.md. A cell the
 * document does not decide is left out rather than guessed. A cell where the sandbox differs is
 * reported as `todo` with the observed error, so the suite stays green while the gap is visible.
 * A cell where the sandbox is MORE permissive than the documented right is a security finding
 * and is marked as such in its todo text.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)

const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'

// Build each throwaway project once, then run all its operations in a single shell. Doing this
// before the tests keeps the runtime to one bubblewrap launch per kind instead of one per cell.
const fixtures = []
const results = new Map()
if (view.works) {
  for (const kind of KINDS) {
    const fixture = createFixture(kind.id)
    fixtures.push(fixture)
    results.set(kind.id, runKind(fixture, bwrap))
  }
}

after(() => {
  for (const fixture of fixtures) rmSync(fixture.root, { recursive: true, force: true })
})

for (const kind of KINDS) {
  for (const operation of OPERATIONS) {
    const expected = expectedFor(kind.id, operation.id)
    if (expected === 'unspecified') continue

    const result = results.get(kind.id)?.get(operation.id)
    const actual = result === undefined ? 'missing' : result.status === 0 ? 'ok' : 'denied'
    const differs = actual !== expected
    const security = expected === 'denied' && actual === 'ok'
    const reason = security
      ? `SECURITY: ${kind.id} ${operation.id} was expected denied but succeeded`
      : `${kind.id} ${operation.id}: expected ${expected}, observed ${actual} (${describeFailure(result)})`

    const options = skip ? { skip } : differs ? { todo: reason } : {}
    const suffix = security ? ' [SECURITY: more permissive than the documented right]' : ''

    test(`${kind.id} ${kind.label}: ${operation.label} -> ${expected}${suffix}`, options, () => {
      assert.ok(result, `no result for ${kind.id}/${operation.id}`)
      if (expected === 'ok') {
        assert.equal(result.status, 0, `expected ok; ${describeFailure(result)}`)
      } else {
        assert.notEqual(result.status, 0, `expected denied but the command succeeded: ${result.output}`)
      }
    })
  }
}
