#!/usr/bin/env node
// Write the checked-in man page, man/vajra.1, from the parser's own command
// tree (dist must be built first). The same render is what the hidden
// `vajra manpage` command prints, and test/manpage.test.mjs fails if the
// checked-in copy drifts from a fresh render.

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = join(here, '..')
const { buildProgram } = await import(pathToFileURL(join(pkg, 'dist', 'cli', 'program.js')).href)
const { renderManpage } = await import(pathToFileURL(join(pkg, 'dist', 'cli', 'manpage.js')).href)

mkdirSync(join(pkg, 'man'), { recursive: true })
writeFileSync(join(pkg, 'man', 'vajra.1'), renderManpage(buildProgram()))
console.log(`wrote ${join(pkg, 'man', 'vajra.1')}`)
