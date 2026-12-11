#!/usr/bin/env node
// Write SHA256SUMS and a CycloneDX SBOM beside the tarballs in
// dist-packages/, and nothing else.
//
//   node scripts/supply-chain.mjs [--dir dist-packages]
//
// Called by scripts/package.mjs after packing, so every package.sh run
// produces both files; the standalone form regenerates them for a
// directory holding tarballs from both platforms (the combined set a
// maintainer checks before publishing).
//
// Pure Node, no dependencies and nothing installed: a supply-chain
// check that needs a downloaded tool before it can run would be one
// more thing to trust. The SBOM lists exactly the five first-party
// packages that ship (name, version, license, purl), with a SHA-256
// hash for each tarball present in the directory and inter-package
// dependencies between them. It is not a full transitive-dependency
// SBOM: external runtime dependencies and the Rust crate graph are
// resolved by npm/cargo at install/build time and are not itemised
// here (see docs/releasing.md).
//
// Determinism and privacy, by construction: file names are basenames
// (never paths), components are sorted by name, sums are sorted by
// file name, and no timestamp is written unless SOURCE_DATE_EPOCH is
// set, in which case it becomes the SBOM timestamp. A build machine's
// home path or user name therefore has nowhere to enter either file;
// scripts/package.sh still greps both as a backstop.

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const SUMS_FILE = 'SHA256SUMS'
export const SBOM_FILE = 'vajra-sbom.cyclonedx.json'

// The packages that ship, in dependency order. The other platform's
// addon is named here even when only one platform was built in this
// run: its component carries no hash until its tarball is present.
export const PUBLISHED_PACKAGE_DIRS = [
  'packages/native-linux-x64-gnu',
  'packages/native-linux-arm64-gnu',
  'packages/native',
  'packages/sandbox',
  'packages/vajra',
]

/** The date SOURCE_DATE_EPOCH names, or null when it is not set. */
export function parseSourceDateEpoch(value = process.env.SOURCE_DATE_EPOCH) {
  if (value === undefined || value === '') return null
  if (!/^\d+$/.test(value)) {
    throw new Error(`supply-chain: SOURCE_DATE_EPOCH '${value}' is not a non-negative integer`)
  }
  const seconds = Number(value)
  if (!Number.isSafeInteger(seconds)) {
    throw new Error(`supply-chain: SOURCE_DATE_EPOCH '${value}' is too large`)
  }
  return seconds
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** npm's tarball name for a scoped package: @scope/name -> scope-name-<version>.tgz */
export function tarballFileName(name, version) {
  return `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`
}

/** `sha256sum -c`-compatible content: "<hash>  <basename>" lines, sorted. */
export function buildSumsContent(entries) {
  const sorted = [...entries].sort((a, b) => a.fileName.localeCompare(b.fileName))
  return sorted.map(entry => `${entry.hash}  ${entry.fileName}\n`).join('')
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

function purlFor(name, version) {
  return `pkg:npm/${name.replace('@', '%40')}@${version}`
}

/**
 * The five published packages as read from the workspace manifests.
 * `workspace:*` specs become the sibling's real version (the same
 * rewrite scripts/package.mjs stages); external dependencies are
 * deliberately not listed, which is the documented SBOM scope.
 */
export function collectPublishedPackages(root) {
  const packages = PUBLISHED_PACKAGE_DIRS.map(dir => {
    const pkg = readJson(join(root, dir, 'package.json'))
    return {
      name: pkg.name,
      version: pkg.version,
      license: pkg.license ?? 'NOASSERTION',
      description: pkg.description,
    }
  })
  const versionByName = new Map(packages.map(pkg => [pkg.name, pkg.version]))
  for (const [index, dir] of PUBLISHED_PACKAGE_DIRS.entries()) {
    const pkg = readJson(join(root, dir, 'package.json'))
    const internal = new Set()
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
        if (typeof spec === 'string' && spec.startsWith('workspace:')) {
          const version = versionByName.get(name)
          if (!version) throw new Error(`supply-chain: ${name} is not a known workspace package`)
          internal.add(purlFor(name, version))
        }
      }
    }
    packages[index].internalDependencies = [...internal].sort()
  }
  return packages
}

/** A CycloneDX 1.5 document (as a plain object) for the published packages. */
export function buildSbom({ packages, hashByName = new Map(), sourceDateEpoch = null }) {
  const components = [...packages]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(pkg => {
      const purl = purlFor(pkg.name, pkg.version)
      const hash = hashByName.get(pkg.name)
      return {
        type: 'library',
        'bom-ref': purl,
        name: pkg.name,
        version: pkg.version,
        ...(pkg.description ? { description: pkg.description } : {}),
        // A bare token like Apache-2.0 is an SPDX id; anything else is
        // kept as a free-text license name rather than guessed at.
        licenses: [/^[A-Za-z0-9.:-]+$/.test(pkg.license)
          ? { license: { id: pkg.license } }
          : { license: { name: pkg.license } }],
        purl,
        ...(hash ? { hashes: [{ alg: 'SHA-256', content: hash }] } : {}),
      }
    })
  const dependencies = [...packages]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(pkg => ({
      ref: purlFor(pkg.name, pkg.version),
      dependsOn: pkg.internalDependencies ?? [],
    }))
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      tools: [{ vendor: 'Vajra', name: 'scripts/supply-chain.mjs', version: '1' }],
      ...(sourceDateEpoch === null ? {} : { timestamp: new Date(sourceDateEpoch * 1000).toISOString() }),
    },
    components,
    dependencies,
  }
}

/**
 * Hash every *.tgz in distDir, then write SHA256SUMS and the SBOM
 * there. Returns what was written so callers can report basenames.
 */
export function writeSupplyChainFiles({ root, distDir, sourceDateEpoch = parseSourceDateEpoch() }) {
  const fileNames = readdirSync(distDir)
    .filter(name => name.endsWith('.tgz'))
    .sort()
  if (fileNames.length === 0) {
    throw new Error(`supply-chain: no tarballs in ${basename(distDir)}; run scripts/package.sh first`)
  }
  const entries = fileNames.map(fileName => ({
    fileName,
    hash: sha256File(join(distDir, fileName)),
  }))
  const packages = collectPublishedPackages(root)
  const hashByName = new Map()
  for (const pkg of packages) {
    const fileName = tarballFileName(pkg.name, pkg.version)
    const entry = entries.find(candidate => candidate.fileName === fileName)
    if (entry) hashByName.set(pkg.name, entry.hash)
  }
  writeFileSync(join(distDir, SUMS_FILE), buildSumsContent(entries))
  const sbom = buildSbom({ packages, hashByName, sourceDateEpoch })
  writeFileSync(join(distDir, SBOM_FILE), `${JSON.stringify(sbom, null, 2)}\n`)
  return { entries, sbom }
}

function main() {
  const argv = process.argv.slice(2)
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  let distDir = join(root, 'dist-packages')
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) distDir = resolve(argv[++i])
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('usage: node scripts/supply-chain.mjs [--dir <tarball dir, default dist-packages>]')
      return
    } else {
      throw new Error(`supply-chain: unknown argument '${argv[i]}'`)
    }
  }
  const { entries } = writeSupplyChainFiles({ root, distDir })
  for (const entry of entries) console.log(`supply-chain: ${entry.hash}  ${entry.fileName}`)
  console.log(`supply-chain: wrote ${SUMS_FILE} and ${SBOM_FILE} (${entries.length} tarballs)`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
