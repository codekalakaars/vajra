#!/usr/bin/env node
// Stage publishable npm tarballs under dist-packages/ for the CURRENT
// platform. Called by scripts/package.sh after everything is built; see
// docs/releasing.md for the release this feeds.
//
// Why staging instead of `npm pack` in each package directory: the repo
// package.json files use pnpm's `workspace:*` protocol, which only pnpm
// rewrites on publish. A tarball must carry real versions
// ("@codekalakaars/vajra-sandbox": "0.0.1"), so each staged manifest is
// rewritten here, build scripts and devDependencies are dropped (a
// published tarball needs neither), and the root LICENSE (plus, for the
// CLI, the root README) is copied in because the individual packages
// carry no copies of their own.
//
// What ships, and why this split (the standard napi-rs layout):
//   @codekalakaars/vajra                        the CLI (dist + bin). It
//                                               depends on the sandbox
//                                               library and lists both
//                                               platform addons as
//                                               optionalDependencies, so
//                                               npm installs exactly the
//                                               addon for this machine.
//   @codekalakaars/vajra-sandbox                the policy library,
//                                               published as its own
//                                               package instead of being
//                                               bundled into the CLI:
//                                               bundling would mean copying
//                                               its dist into the CLI and
//                                               rewriting its imports,
//                                               which breaks the moment
//                                               either side moves.
//   @codekalakaars/vajra-native                 the napi loader only
//                                               (index.js/index.d.ts). It
//                                               also lists the platform
//                                               addons as optional, because
//                                               it is the package that
//                                               requires them and sandbox
//                                               users may not have the CLI.
//   @codekalakaars/vajra-native-<platform>      one per platform, each
//                                               carrying only its .node
//                                               binary plus os/cpu/libc
//                                               fields so npm installs
//                                               just the matching one.
// Only the current platform's addon tarball is produced here; the other
// platform is built on its own runner (see .github/workflows/package.yml).

import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SBOM_FILE, SUMS_FILE, writeSupplyChainFiles } from './supply-chain.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'dist-packages')
const stagingRoot = join(outDir, 'staging')

const platformSuffix = process.env.VAJRA_PACKAGE_PLATFORM
  ?? (process.arch === 'x64' && process.platform === 'linux'
    ? 'linux-x64-gnu'
    : process.arch === 'arm64' && process.platform === 'linux'
      ? 'linux-arm64-gnu'
      : null)
if (!platformSuffix) {
  throw new Error(`package: unsupported platform ${process.platform}/${process.arch}; Vajra ships for Linux glibc on x86_64 and aarch64 only`)
}
const nodeFile = `vajra-native.${platformSuffix}.node`

const PKG = {
  vajra: join(root, 'packages', 'vajra'),
  sandbox: join(root, 'packages', 'sandbox'),
  native: join(root, 'packages', 'native'),
  platformPkg: join(root, 'packages', `native-${platformSuffix}`),
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

// Versions of the workspace packages, for rewriting workspace:* specs.
// Both platform packages are listed even though only the current one's
// tarball is built here: the published manifests of the CLI and the
// loader name both as optionalDependencies.
const versions = new Map()
for (const dir of [
  ...Object.values(PKG),
  join(root, 'packages', 'native-linux-x64-gnu'),
  join(root, 'packages', 'native-linux-arm64-gnu'),
]) {
  const pkg = readJson(join(dir, 'package.json'))
  versions.set(pkg.name, pkg.version)
}

// A staged manifest: real versions instead of workspace:*, and no build
// scripts or devDependencies (publishing the tarball must not try to
// rebuild anything, and consumers never install devDependencies anyway).
function publishManifest(dir) {
  const pkg = readJson(join(dir, 'package.json'))
  delete pkg.scripts
  delete pkg.devDependencies
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    if (!pkg[field]) continue
    for (const [name, spec] of Object.entries(pkg[field])) {
      if (typeof spec === 'string' && spec.startsWith('workspace:')) {
        const version = versions.get(name)
        if (!version) throw new Error(`package: ${name} uses workspace:* but is not a known workspace package`)
        pkg[field][name] = version
      }
    }
  }
  return pkg
}

function writeManifest(stage, dir) {
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify(publishManifest(dir), null, 2)}\n`)
}

function copyLicense(stage) {
  cpSync(join(root, 'LICENSE'), join(stage, 'LICENSE'))
}

const LIBRARY_README = `# Vajra native loader

The JavaScript loader for Vajra's native addon. The addon binary itself
ships in a per-platform package (@codekalakaars/vajra-native-linux-x64-gnu
or @codekalakaars/vajra-native-linux-arm64-gnu), installed automatically as
an optional dependency on the matching machine. See the
@codekalakaars/vajra package for the command line tool.
`

const SANDBOX_README = `# Vajra sandbox library

File policy, secret masking and process guards for confining a shell,
used by the @codekalakaars/vajra command. See the @codekalakaars/vajra
package for the command line tool.
`

const PLATFORM_README = `# Vajra native addon (prebuilt)

The prebuilt native addon binary for one Linux/glibc platform. It is
installed automatically as an optional dependency of
@codekalakaars/vajra on the matching machine; installing it by hand is
only needed for debugging. Vajra supports Linux with glibc on x86_64 and
aarch64 only today.
`

rmSync(stagingRoot, { recursive: true, force: true })
mkdirSync(stagingRoot, { recursive: true })
mkdirSync(outDir, { recursive: true })
// Stale tarballs (and their stale sums/SBOM) from an earlier run must
// not be uploaded by mistake.
for (const entry of readdirSync(outDir)) {
  if (entry.endsWith('.tgz') || entry === SUMS_FILE || entry === SBOM_FILE) rmSync(join(outDir, entry))
}

function stage(name, fill) {
  const stage = join(stagingRoot, name)
  mkdirSync(stage, { recursive: true })
  fill(stage)
  return stage
}

const stages = []

// The CLI: compiled TypeScript and its bin. The root README is the user
// documentation npm shows on the package page.
stages.push(stage('vajra', (dir) => {
  if (!existsSync(join(PKG.vajra, 'dist'))) throw new Error('package: packages/vajra/dist is missing; build first (scripts/package.sh does)')
  cpSync(join(PKG.vajra, 'dist'), join(dir, 'dist'), { recursive: true })
  // The man page the package's `man` field names: without it npm would
  // install no page (or point at a missing file), so stage it with dist.
  if (existsSync(join(PKG.vajra, 'man'))) cpSync(join(PKG.vajra, 'man'), join(dir, 'man'), { recursive: true })
  // npm fixes the bin's executable bit on install, but keep the staged
  // copy executable too so the tarball is correct however it is unpacked.
  const bin = join(dir, 'dist', 'cli', 'index.js')
  if (!existsSync(bin)) throw new Error('package: packages/vajra/dist/cli/index.js is missing after build')
  chmodSync(bin, 0o755)
  copyLicense(dir)
  cpSync(join(root, 'README.md'), join(dir, 'README.md'))
  writeManifest(dir, PKG.vajra)
}))

stages.push(stage('vajra-sandbox', (dir) => {
  if (!existsSync(join(PKG.sandbox, 'dist'))) throw new Error('package: packages/sandbox/dist is missing; build first')
  cpSync(join(PKG.sandbox, 'dist'), join(dir, 'dist'), { recursive: true })
  copyLicense(dir)
  writeFileSync(join(dir, 'README.md'), SANDBOX_README)
  writeManifest(dir, PKG.sandbox)
}))

stages.push(stage('vajra-native', (dir) => {
  for (const file of ['index.js', 'index.d.ts']) {
    const from = join(PKG.native, file)
    if (!existsSync(from)) throw new Error(`package: packages/native/${file} is missing`)
    cpSync(from, join(dir, file))
  }
  copyLicense(dir)
  writeFileSync(join(dir, 'README.md'), LIBRARY_README)
  writeManifest(dir, PKG.native)
}))

stages.push(stage(`vajra-native-${platformSuffix}`, (dir) => {
  const from = join(PKG.native, nodeFile)
  if (!existsSync(from)) {
    throw new Error(`package: packages/native/${nodeFile} is missing; build the addon for this platform first (scripts/package.sh does)`)
  }
  cpSync(from, join(dir, nodeFile))
  copyLicense(dir)
  writeFileSync(join(dir, 'README.md'), PLATFORM_README)
  // The platform manifest carries no workspace references, so staging it
  // is already the publishable form.
  writeManifest(dir, PKG.platformPkg)
}))

for (const dir of stages) {
  const out = execFileSync('npm', ['pack', '--pack-destination', outDir, dir], {
    cwd: root,
    encoding: 'utf-8',
    env: { ...process.env, npm_config_loglevel: 'error' },
  })
  const tarball = out.trim().split('\n').pop()
  const path = join(outDir, tarball)
  const size = statSync(path).size
  console.log(`packed ${tarball} (${(size / 1024).toFixed(1)} KiB)`)
  const listing = execFileSync('tar', ['-tzf', path], { encoding: 'utf-8' })
  for (const line of listing.trim().split('\n')) console.log(`  ${line}`)
}

// Checksums and SBOM beside the tarballs, from the tarballs just
// packed. Basenames only, so neither file can carry a build path;
// scripts/package.sh greps and verifies both before keeping them.
const supply = writeSupplyChainFiles({ root, distDir: outDir })
console.log(`package: wrote ${SUMS_FILE} (${supply.entries.length} tarballs) and ${SBOM_FILE}`)

console.log(`package: tarballs in ${outDir}`)
