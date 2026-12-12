#!/usr/bin/env node
// Startup benchmark for `vajra run --headless` in a temporary project/HOME (build first).
// Usage: node scripts/bench-startup.mjs [--runs N] [--files N] [--keep] [--timing] [case ...]
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
let runs = 20
let largeFiles = 20_000
let keep = false
let timing = false
const wanted = []
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]
  if (arg === '--runs') { runs = Number(args[++i]); if (!Number.isInteger(runs) || runs < 1) { console.error('--runs needs a positive integer'); process.exit(2) } }
  else if (arg === '--files') { largeFiles = Number(args[++i]); if (!Number.isInteger(largeFiles) || largeFiles < 1) { console.error('--files needs a positive integer'); process.exit(2) } }
  else if (arg === '--keep') keep = true
  else if (arg === '--timing') timing = true
  else if (arg === '--help' || arg === '-h') { console.log('Usage: node scripts/bench-startup.mjs [--runs N] [--files N] [--keep] [--timing] [case ...]'); process.exit(0) }
  else wanted.push(arg)
}

const here = dirname(fileURLToPath(import.meta.url))
const vajraBin = join(here, '..', 'dist', 'cli', 'index.js')
if (!existsSync(vajraBin)) {
  console.error(`vajra is not built: ${vajraBin} is missing (run pnpm -r build from the repo root)`)
  process.exit(2)
}

function makeSmallProject(dir) {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'bench-small', version: '0.0.0' }))
  writeFileSync(join(dir, 'src', 'index.js'), 'console.log(1)\n')
  writeFileSync(join(dir, 'README.md'), '# bench\n')
}

function makeLargeProject(dir) {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'bench-large', version: '0.0.0' }))
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'index.js'), 'console.log(1)\n')
  const dirs = Math.max(1, Math.ceil(largeFiles / 200))
  const perDir = Math.floor(largeFiles / dirs)
  for (let d = 0; d < dirs; d += 1) {
    const folder = join(dir, `pkg-${String(d).padStart(3, '0')}`)
    mkdirSync(folder, { recursive: true })
    for (let f = 0; f < perDir; f += 1) writeFileSync(join(folder, `file-${f}.txt`), 'x\n')
  }
}

const POLICY = {
  version: 1,
  paths: {
    'src/': { write: true, delete: true },
  },
}

const CASES = [
  { name: 'small-restricted', size: 'small', policy: false, network: undefined },
  { name: 'small-open', size: 'small', policy: false, network: 'open' },
  { name: 'small-policy-restricted', size: 'small', policy: true, network: undefined },
  { name: 'small-policy-open', size: 'small', policy: true, network: 'open' },
  { name: 'large-restricted', size: 'large', policy: false, network: undefined },
  { name: 'large-open', size: 'large', policy: false, network: 'open' },
  { name: 'large-policy-restricted', size: 'large', policy: true, network: undefined },
  { name: 'large-policy-open', size: 'large', policy: true, network: 'open' },
]

function runOnce(project, home, network) {
  return new Promise((resolve, reject) => {
    const argv = [vajraBin, 'run', '--headless', '--no-notice', '--agent', 'none']
    if (network !== undefined) argv.push('--network', network)
    argv.push('--', 'true')
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache') }
    delete env.DISPLAY
    delete env.WAYLAND_DISPLAY
    delete env.XAUTHORITY
    delete env.VAJRA_HEADLESS
    if (timing) env.VAJRA_TIMING = '1'
    const started = performance.now()
    const child = spawn(process.execPath, argv, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.setEncoding('utf-8')
    child.stderr.on('data', chunk => { stderr += chunk })
    child.stdout.resume()
    child.once('error', reject)
    child.once('close', code => resolve({ ms: performance.now() - started, code, stderr }))
  })
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function p90(sorted) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.9 * sorted.length) - 1)]
}

const root = mkdtempSync(join(tmpdir(), 'vajra-bench-'))
const home = join(root, 'home')
mkdirSync(home, { recursive: true })

const projects = {}
try {
  for (const size of ['small', 'large']) {
    for (const withPolicy of [false, true]) {
      const name = withPolicy ? `${size}-policy` : size
      const dir = join(root, name)
      mkdirSync(dir, { recursive: true })
      if (size === 'small') makeSmallProject(dir)
      else makeLargeProject(dir)
      if (withPolicy) writeFileSync(join(dir, '.vajra.json'), JSON.stringify(POLICY, null, 2))
      projects[name] = dir
    }
  }

  const selected = CASES.filter(c => wanted.length === 0 || wanted.includes(c.name))
  if (selected.length === 0) {
    console.error(`no such case: ${wanted.join(', ')} (cases: ${CASES.map(c => c.name).join(', ')})`)
    process.exit(2)
  }

  console.log(`vajra startup benchmark: ${runs} runs per case (plus one warm-up), median and p90 wall time`)
  console.log(`vajra: ${vajraBin}`)
  const rows = []
  for (const c of selected) {
    const project = projects[c.policy ? `${c.size}-policy` : c.size]
    // One warm-up run so first-touch costs (page cache, project cache directory) are not charged to the case; it is not measured.
    const warm = await runOnce(project, home, c.network)
    if (warm.code !== 0) {
      console.error(`case ${c.name}: warm-up run failed with exit ${warm.code}\n${warm.stderr}`)
      process.exit(1)
    }
    const samples = []
    let lastStderr = ''
    for (let i = 0; i < runs; i += 1) {
      const result = await runOnce(project, home, c.network)
      if (result.code !== 0) {
        console.error(`case ${c.name}: run ${i + 1} failed with exit ${result.code}\n${result.stderr}`)
        process.exit(1)
      }
      samples.push(result.ms)
      lastStderr = result.stderr
    }
    samples.sort((a, b) => a - b)
    rows.push({ name: c.name, median: median(samples), p90: p90(samples), min: samples[0], max: samples[samples.length - 1] })
    console.log(`${c.name.padEnd(28)} median ${rows[rows.length - 1].median.toFixed(1)} ms   p90 ${rows[rows.length - 1].p90.toFixed(1)} ms   min ${samples[0].toFixed(1)}   max ${samples[samples.length - 1].toFixed(1)}`)
    if (timing) {
      const lines = lastStderr.split('\n').filter(line => line.includes('vajra-timing'))
      if (lines.length > 0) console.log(lines.map(line => `  ${line.trim()}`).join('\n'))
    }
  }
} finally {
  if (keep) console.log(`kept temporary directory: ${root}`)
  else rmSync(root, { recursive: true, force: true })
}
