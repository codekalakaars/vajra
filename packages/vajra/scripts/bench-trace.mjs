#!/usr/bin/env node
/**
 * Exec-only tracing benchmark: what recording just the commands a session
 * runs (`--trace-exec`) costs, against no tracing at all.
 *
 * The same four workloads run under `vajra run --headless --no-trace` and
 * under `--headless --trace-exec`, about 15 times each (one warm-up per
 * case and mode, not measured), in a temporary project and HOME, and the
 * median and p90 wall time are reported per case with the overhead of
 * exec-only tracing over no tracing. Headless is used amain so both modes
 * take the identical path except for the trace filter and supervisor; the
 * interactive default is exactly this exec-only mode.
 *
 * Workloads:
 *  - spawn500: a shell loop spawning 500 short processes (/bin/true, an
 *    external binary, so every iteration really execs);
 *  - git: `git status --porcelain` and `git log` over a repo of about
 *    2000 files (read-mostly; execs are a rounding error here);
 *  - npm: an npm-style install of a local tarball (no network: a tiny
 *    package packed here, installed with scripts, audit and fund off,
 *    after removing the previous install so every run really installs);
 *  - build: a build-like loop writing 2000 small files (shell builtins
 *    only, so almost no execs; file writes are not traced exec-only).
 *
 * Usage:
 *   node scripts/bench-trace.mjs [--runs N] [--keep] [case ...]
 *
 * Case names: spawn500, git, npm, build. With none named, all run.
 * Temporary directories are removed afterwards unless `--keep`.
 *
 * The vajra under test is this package's built entry point
 * (`dist/cli/index.js`): build first (`pnpm -r build` from the repo root).
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, release } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const args = process.argv.slice(2)
let runs = 15
let keep = false
const wanted = []
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]
  if (arg === '--runs') { runs = Number(args[++i]); if (!Number.isInteger(runs) || runs < 1) { console.error('--runs needs a positive integer'); process.exit(2) } }
  else if (arg === '--keep') keep = true
  else if (arg === '--help' || arg === '-h') { console.log('Usage: node scripts/bench-trace.mjs [--runs N] [--keep] [case ...]'); process.exit(0) }
  else wanted.push(arg)
}

const here = dirname(fileURLToPath(import.meta.url))
const vajraBin = join(here, '..', 'dist', 'cli', 'index.js')

function cleanEnv(home) {
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local', 'state') }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.VAJRA_HEADLESS
  delete env.VAJRA_TEST_COMMAND
  delete env.VAJRA_TEST_TRACE_FAIL
  return env
}

/** Run one workload under vajra in one tracing mode; resolve with its wall time in ms. */
function runOnce(project, home, mode, script) {
  return new Promise((resolve, reject) => {
    // The network is open in both modes: this measures tracing, and an open
    // network keeps the npm case from spending its time on the proxy or,
    // worse, on a registry the local tarball never needs.
    const argv = [vajraBin, 'run', '--headless', '--no-notice', '--network', 'open', '--agent', 'none', mode === 'off' ? '--no-trace' : '--trace-exec', '--', 'sh', '-c', script]
    const started = performance.now()
    const child = spawn(process.execPath, argv, { cwd: project, env: cleanEnv(home), stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.setEncoding('utf-8')
    child.stderr.on('data', chunk => { stderr += chunk })
    child.stdout.resume()
    child.once('error', reject)
    child.once('close', code => {
      if (code !== 0) reject(new Error(`exit ${code}\n${stderr}`))
      else resolve(performance.now() - started)
    })
  })
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function p90(sorted) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.9 * sorted.length) - 1)]
}

const CASES = [
  {
    name: 'spawn500',
    script: 'i=0; while [ $i -lt 500 ]; do /bin/true; i=$((i+1)); done',
  },
  {
    name: 'git',
    script: 'cd repo && git status --porcelain >/dev/null && git log --oneline -5 >/dev/null',
  },
  {
    name: 'npm',
    script: 'cd out && rm -rf node_modules package-lock.json && npm install --ignore-scripts --no-audit --no-fund ../pkg.tgz >/dev/null',
  },
  {
    name: 'build',
    script: 'rm -rf out/gen && mkdir -p out/gen && i=0; while [ $i -lt 2000 ]; do printf x > out/gen/f$i.txt; i=$((i+1)); done',
  },
]

const root = mkdtempSync(join(tmpdir(), 'vajra-bench-trace-'))
const home = join(root, 'home')
const project = join(root, 'project')
mkdirSync(home, { recursive: true })
mkdirSync(project, { recursive: true })

function runOrFail(producer, producerArgs, options, what) {
  const result = spawnSync(producer, producerArgs, { encoding: 'utf-8', env: cleanEnv(home), ...options })
  if (result.status !== 0) {
    console.error(`${what} failed (${result.status}):\n${result.stderr ?? ''}${result.stdout ?? ''}`)
    process.exit(1)
  }
  return result
}

try {
  // One writable folder for the workloads that write (npm install, the
  // build loop); everything else is the read-only default view.
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true, delete: true } } }))
  mkdirSync(join(project, 'out'), { recursive: true })
  writeFileSync(join(project, 'out', 'package.json'), JSON.stringify({ name: 'bench-app', version: '0.0.0', private: true }))

  // A repo of about 2000 files for `git status`/`git log`.
  const repo = join(project, 'repo')
  mkdirSync(repo, { recursive: true })
  runOrFail('git', ['init', '-q'], { cwd: repo }, 'git init')
  for (let d = 0; d < 20; d += 1) {
    const folder = join(repo, `pkg-${String(d).padStart(2, '0')}`)
    mkdirSync(folder, { recursive: true })
    for (let f = 0; f < 100; f += 1) writeFileSync(join(folder, `file-${f}.txt`), 'x\n')
  }
  runOrFail('git', ['add', '-A'], { cwd: repo }, 'git add')
  runOrFail('git', ['-c', 'user.email=bench@example.invalid', '-c', 'user.name=bench', 'commit', '-qm', 'bench'], { cwd: repo }, 'git commit')

  // A tiny local package, packed once; installing it needs no network.
  const pkg = join(root, 'pkg-src')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'bench-pkg', version: '0.0.0', main: 'index.js' }))
  writeFileSync(join(pkg, 'index.js'), 'module.exports = 1\n')
  runOrFail('npm', ['pack', '--pack-destination', project], { cwd: pkg }, 'npm pack')
  const tarball = readdirSync(project).find(name => name.endsWith('.tgz'))
  if (tarball === undefined) { console.error('npm pack produced no tarball'); process.exit(1) }
  renameSync(join(project, tarball), join(project, 'pkg.tgz'))

  const selected = CASES.filter(c => wanted.length === 0 || wanted.includes(c.name))
  if (selected.length === 0) {
    console.error(`no such case: ${wanted.join(', ')} (cases: ${CASES.map(c => c.name).join(', ')})`)
    process.exit(2)
  }

  console.log(`exec-only tracing benchmark: ${runs} runs per case and mode (plus one warm-up each), median and p90 wall time`)
  console.log(`kernel ${release()}; vajra: ${vajraBin}`)
  console.log('mode off = --no-trace; mode exec = --trace-exec (the interactive default)')
  for (const c of selected) {
    const stats = { off: [], exec: [] }
    for (const mode of ['off', 'exec']) {
      try {
        await runOnce(project, home, mode, c.script)
      } catch (error) {
        console.error(`case ${c.name} (${mode}) warm-up failed: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(1)
      }
    }
    // The modes alternate run by run, so a machine that drifts over the
    // minute this takes drifts both ways alike instead of favouring one.
    for (let i = 0; i < runs; i += 1) {
      for (const mode of ['off', 'exec']) {
        try {
          stats[mode].push(await runOnce(project, home, mode, c.script))
        } catch (error) {
          console.error(`case ${c.name} (${mode}) run ${i + 1} failed: ${error instanceof Error ? error.message : String(error)}`)
          process.exit(1)
        }
      }
    }
    // Paired overhead: the modes alternated, so each exec run has an off run
    // beside it under the same machine load; the median of those pairs is
    // stabler than the difference of two medians on a shared machine.
    const paired = stats.off.map((offMs, i) => (stats.exec[i] / offMs - 1) * 100).sort((a, b) => a - b)
    const pairedMedian = median(paired)
    for (const mode of ['off', 'exec']) {
      const samples = stats[mode].sort((a, b) => a - b)
      stats[mode] = { median: median(samples), p90: p90(samples) }
    }
    const overhead = stats.off.median === 0 ? 0 : (stats.exec.median / stats.off.median - 1) * 100
    const overheadP90 = stats.off.p90 === 0 ? 0 : (stats.exec.p90 / stats.off.p90 - 1) * 100
    console.log(`${c.name.padEnd(10)} off  median ${stats.off.median.toFixed(1)} ms   p90 ${stats.off.p90.toFixed(1)} ms`)
    console.log(`${''.padEnd(10)} exec median ${stats.exec.median.toFixed(1)} ms   p90 ${stats.exec.p90.toFixed(1)} ms   overhead ${overhead >= 0 ? '+' : ''}${overhead.toFixed(1)}% (median), ${overheadP90 >= 0 ? '+' : ''}${overheadP90.toFixed(1)}% (p90), paired median ${pairedMedian >= 0 ? '+' : ''}${pairedMedian.toFixed(1)}%`)
  }
} finally {
  if (keep) console.log(`kept temporary directory: ${root}`)
  else rmSync(root, { recursive: true, force: true })
}
