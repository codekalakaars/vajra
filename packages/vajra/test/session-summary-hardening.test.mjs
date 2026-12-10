import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Beyond ESC and newline (already pinned in session-summary.test.mjs): 8-bit controls, CR, bidi and invisible text, the agent word, and length. */

const dist = join(import.meta.dirname, '..', 'dist')
const { sessionSummaryLines } = await import(pathToFileURL(join(dist, 'activity', 'session-summary.js')).href)
const { summarize } = await import(pathToFileURL(join(dist, 'activity', 'summary.js')).href)

const CONTROL = new RegExp('[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]')

test('no printed line carries a raw control, 8-bit CSI, CR, bidi override or zero-width character, whatever names the session saw', () => {
  const hostile = ['a\u009b31m.txt', 'b\rvajra: forged', 'c‮FDP.txt', 'd​‎.txt', 'e f', 'x'.repeat(5000), 'g\u001b]0;t\u0007.txt', '\u0085h']
  const events = hostile.map((path, index) => ({ kind: 'change', t: index, op: 'created', path }))
  for (const host of ['evil\u009b.example', 'a\rb.example', 'ok.example', 'x‮y.example']) events.push({ kind: 'net', t: 9, host, port: 443, outcome: 'denied' })
  for (const agent of [null, 'claude', 'cl\u001baude', 'a\nb']) {
    const lines = sessionSummaryLines({ summary: summarize(events), agent, network: 'restricted' })
    assert.ok(lines.length >= 1 && lines.length <= 4, 'at most four lines')
    for (const line of lines) {
      assert.doesNotMatch(line, CONTROL, `a raw control reached: ${JSON.stringify(line.slice(0, 120))}`)
      assert.ok(line.length < 700, 'a long name cannot push the line off the terminal')
      assert.ok(line.startsWith('vajra: '), 'every line is vajra\'s own')
    }
  }
})
