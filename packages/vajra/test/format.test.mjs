import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { formatTable, hangingIndentFor, printWrapped, terminalWidth, visibleLength, wrapText } = await import(pathToFileURL(join(dist, 'cli', 'format.js')).href)
const { renderChecklist } = await import(pathToFileURL(join(dist, 'cli', 'doctor.js')).href)

function fakeStream({ tty = false, columns = undefined } = {}) {
  const chunks = []
  return {
    isTTY: tty,
    columns,
    write(chunk) { chunks.push(chunk) },
    text: () => chunks.join(''),
  }
}

test('terminalWidth is null off a terminal and the column count on one', () => {
  assert.equal(terminalWidth(fakeStream({ tty: false, columns: 80 })), null)
  assert.equal(terminalWidth(fakeStream({ tty: true, columns: 80 })), 80)
  assert.equal(terminalWidth(fakeStream({ tty: true, columns: undefined })), null)
  assert.equal(terminalWidth({}), null)
})

test('wrapText leaves a fitting line alone, spacing included', () => {
  assert.deepEqual(wrapText('ID   NAME  STATE', 80), ['ID   NAME  STATE'])
  assert.deepEqual(wrapText('', 80), [''])
})

test('wrapText wraps with a hanging indent under the label value', () => {
  const lines = wrapText('  rule: the path is granted by the project policy for reading and writing files', 40)
  assert.equal(lines[0], '  rule: the path is granted by the')
  for (const line of lines.slice(1)) assert.ok(line.startsWith(' '.repeat(8)), line)
  assert.ok(lines.every(line => line.length <= 40), lines.join('\n'))
  assert.equal(lines.join(' ').replace(/\s+/g, ' '), ' rule: the path is granted by the project policy for reading and writing files')
})

test('wrapText never breaks or truncates a long word', () => {
  const path = '/a/very/long/path/that/keeps/going/and/going/secret.txt'
  const lines = wrapText(`project: ${path} is outside`, 30)
  assert.ok(lines.some(line => line.includes(path)), lines.join('\n'))
  assert.ok(lines.join('\n').includes(path))
})

test('wrapText preserves aligned columns on the first line when it wraps', () => {
  const [first] = wrapText('src/   write: true   Source files need editing by the agent', 34)
  assert.ok(first.startsWith('src/   write: true'), first)
})

test('wrapText measures ANSI codes as zero width', () => {
  const painted = `\x1b[32m✔\x1b[0m  Kernel      6.8.0-136-generic (linux) extra words here to wrap around`
  assert.equal(visibleLength(painted), [...painted.replace(/\x1b\[[0-9;]*m/g, '')].length)
  const lines = wrapText(painted, 40, ' '.repeat(20))
  assert.ok(lines.length > 1, lines.join('\n'))
  for (const line of lines) assert.ok(line.replace(/\x1b\[[0-9;]*m/g, '').length <= 40, line)
})

test('hangingIndentFor aligns under values, bullets and padded labels', () => {
  assert.equal(hangingIndentFor('  rule: value'), ' '.repeat(8))
  assert.equal(hangingIndentFor('- the network is restricted:'), ' '.repeat(2))
  assert.equal(hangingIndentFor('  Cause   something failed'), ' '.repeat(10))
  assert.equal(hangingIndentFor('plain words with no label at all here'), '')
  assert.equal(hangingIndentFor('vajra: stop: nope'), ' '.repeat(7))
  assert.equal(hangingIndentFor('network.effective-hosts: a, b, c'), ' '.repeat(25))
  // A sentence that merely contains a colon is not a label: its continuation stays flush.
  assert.equal(hangingIndentFor('Files changed in the project: 0 created, 1 modified, 2 deleted'), '')
})

test('formatTable aligns every column but the last and sanitises cells', () => {
  const lines = formatTable(['ID', 'NAME'], [
    ['a', 'one'],
    ['longer-id', 'two'],
    ['x\ny\u001b[31mEVIL', 'three'],
  ])
  assert.ok(lines[1].startsWith('a'), lines.join('\n'))
  assert.equal(lines[1].indexOf('one'), lines[2].indexOf('two'))
  assert.ok(!lines.some(line => line.includes('\nEVIL') || line.includes('\u001b')), lines.join('\n'))
  assert.ok(lines[3].includes('\\x0a'), lines.join('\n'))
  assert.ok(lines[3].includes('\\x1b'), lines.join('\n'))
  assert.ok(!lines.some(line => line.startsWith('vajra:')), lines.join('\n'))
})

test('doctor rows align their text column and wrap under it at a width', () => {
  const caps = { platform: 'linux', filesystem: 'enforced', mechanism: 'landlock', details: 'ok', abi: 5 }
  const view = { path: '/usr/bin/bwrap', works: true, detail: 'ok', reason: null }
  const netns = { works: true, detail: 'works', reason: null }
  const extra = [{ id: 'overload-guard', name: 'Overload guard', status: 'ok', text: `on: ${'many thresholds and limits spelled out here '.repeat(4).trim()}`, detail: null, fix: null, data: {} }]
  const plain = renderChecklist(caps, '6.8.0', view, [], netns, false, undefined, { rows: extra })
  const headLines = plain.lines.filter(line => /^  [✔✘ℹ]  /.test(line))
  assert.ok(headLines.length >= 2, plain.lines.join('\n'))
  // Every row's text starts in the same column: 2 spaces, the tick, 2 spaces, then the name
  // padded to the longest name ('Overload guard', 14) plus its one separating space.
  for (const line of headLines) {
    assert.ok(line.slice(20).trim().length > 0, line)
    assert.match(line.slice(5, 20), /^[^ ]+(?: [^ ]+)* *$/, line)
  }
  assert.equal(headLines.at(-1).indexOf('on: many'), 20, headLines.at(-1))
  assert.equal(headLines[0].indexOf('6.8.0'), 20, headLines[0])
  const narrow = renderChecklist(caps, '6.8.0', view, [], netns, false, undefined, { rows: extra }, 50)
  for (const line of narrow.lines) assert.ok(line.replace(/\x1b\[[0-9;]*m/g, '').length <= 50, line)
  const wrapped = narrow.lines.find(line => line.includes('thresholds'))
  assert.ok(wrapped !== undefined && narrow.lines[narrow.lines.indexOf(wrapped) + 1].startsWith(' '.repeat(20)), narrow.lines.join('\n'))
})

test('printWrapped is verbatim off a terminal and wrapped on one', () => {
  const long = `vajra: ${'word '.repeat(30).trim()}`
  const piped = fakeStream({ tty: false, columns: 40 })
  printWrapped(long, piped)
  assert.equal(piped.text(), `${long}\n`)
  const term = fakeStream({ tty: true, columns: 40 })
  printWrapped(long, term, { indent: ' '.repeat(7) })
  const lines = term.text().trimEnd().split('\n')
  assert.ok(lines.length > 1, term.text())
  for (const line of lines.slice(1)) assert.ok(line.startsWith(' '.repeat(7)), line)
})
