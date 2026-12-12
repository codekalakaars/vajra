#!/usr/bin/env node
// Write SHA256SUMS and a CycloneDX SBOM beside the tarballs in dist-packages/ (called by scripts/package.mjs; the standalone form regenerates them for a both-platforms directory).
// Pure Node, no downloaded tool to trust; the SBOM lists exactly the five first-party packages, not a transitive-dependency SBOM.
// Determinism and privacy by construction: basenames only, sorted components/sums, and no timestamp unless SOURCE_DATE_EPOCH is set.

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const SUMS_FILE = 'SHA256SUMS'
export const SBOM_FILE = 'vajra-sbom.cyclonedx.json'

// The other platform's addon is named even when only one platform was built in this run: its component carries no hash until its tarball is present.
export const PUBLISHED_PACKAGE_DIRS = [
  'packages/native-linux-x64-gnu',
  'packages/native-linux-arm64-gnu',
  'packages/native',
  'packages/sandbox',
  'packages/vajra',
]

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

export function tarballFileName(name, version) {
  return `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`
}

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
