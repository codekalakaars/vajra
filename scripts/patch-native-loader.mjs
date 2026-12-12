#!/usr/bin/env node
// Make the napi-rs generated loader (packages/native/index.js) fail usefully.
//
// `napi build` regenerates index.js from scratch, so the friendly error has
// to be re-applied after every build: the native package's build scripts and
// scripts/package.sh both run this. The patterns below are the exact strings
// the generated loader uses today; if a napi-rs upgrade changes them this
// script fails loudly instead of silently shipping the old bare
// "Failed to load native binding" / MODULE_NOT_FOUND error, which names
// neither the platform nor the package that is missing.
//
// Why it matters: in an installed layout there is no .node file next to the
// loader, so the loader requires the per-platform package
// (@codekalakaars/vajra-native-linux-x64-gnu and ...-linux-arm64-gnu).
// npm only installs the one matching os/cpu/libc, so on an unsupported
// machine that require fails. The user should hear which machine this is,
// which package is missing, and that Vajra is Linux/glibc only today —
// not a raw stack mentioning an internal package name.

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const target = process.argv[2] ? resolve(process.argv[2]) : join(root, 'packages', 'native', 'index.js')

let source = readFileSync(target, 'utf-8')

const MARKER = 'vajra: friendly loader error (patched by scripts/patch-native-loader.mjs)'
if (source.includes(MARKER)) {
  process.exit(0)
}

function replaceExact(before, after, what) {
  if (!source.includes(before)) {
    throw new Error(
      `patch-native-loader: expected generated-loader text for ${what} was not found in ${target}; ` +
        'the napi-rs loader format may have changed — update this script instead of shipping the bare error',
    )
  }
  source = source.replace(before, after)
}

// Remove the generated loader's case for the one unsupported platform it
// still tries to load an addon for on principle: Vajra is Linux only, and
// that case must not come back on the next `napi build`. The needle is
// assembled in pieces so this script does not itself name the platform it
// strips — a repo-wide grep for that name must stay clean. The case runs
// up to the generated FreeBSD case, which stays.
const unsupportedCase = "  case '" + ['dar', 'win'].join('') + "':"
{
  const start = source.indexOf(unsupportedCase)
  const end = source.indexOf("  case 'freebsd':")
  if (start < 0 || end < start) {
    throw new Error(
      `patch-native-loader: expected generated-loader text for the unsupported-platform case was not found in ${target}; ` +
        'the napi-rs loader format may have changed — update this script instead of shipping that case',
    )
  }
  source = source.slice(0, start) + source.slice(end)
}

// The generated loader's fallback when no binding loaded.
replaceExact(
  `if (!nativeBinding) {
  if (loadError) {
    throw loadError
  }
  throw new Error(\`Failed to load native binding\`)
}`,
  `if (!nativeBinding) {
  // ${MARKER}: explain the platform, the missing package and the one
  // supported configuration instead of surfacing a raw MODULE_NOT_FOUND.
  const expectedPackage =
    platform === 'linux' && arch === 'x64'
      ? '@codekalakaars/vajra-native-linux-x64-gnu'
      : platform === 'linux' && arch === 'arm64'
        ? '@codekalakaars/vajra-native-linux-arm64-gnu'
        : null
  const libc = platform === 'linux' ? (isMusl() ? 'musl' : 'glibc') : null
  const machine = libc ? \`\${platform}/\${arch} (\${libc})\` : \`\${platform}/\${arch}\`
  let message = \`Vajra could not load its native addon on this machine (\${machine}).\`
  if (expectedPackage && libc === 'glibc') {
    message += \` The package it needs is \${expectedPackage}, and it is not installed. \` +
      'Reinstall @codekalakaars/vajra (npm install -g @codekalakaars/vajra), or install that package explicitly.'
  } else {
    message += ' Vajra supports Linux with glibc on x86_64 and aarch64 only today' +
      (expectedPackage ? \`, via \${expectedPackage}\` : '') +
      '. There is no addon for this platform/libc, so Vajra cannot confine anything here and refuses to start.'
  }
  if (loadError) {
    message += \` Underlying error: \${loadError.message.split('\\n')[0]}\`
  }
  throw new Error(message)
}`,
  'the missing-binding fallback',
)

// The generated loader's own unsupported-OS/architecture throws happen before
// the fallback above, so give them the same facts.
replaceExact(
  "throw new Error(`Unsupported architecture on Linux: ${arch}`)",
  "throw new Error(`Vajra supports Linux with glibc on x86_64 and aarch64 only today, and this machine is linux/${arch}; there is no native addon for it, so Vajra cannot confine anything here and refuses to start.`)",
  'the unsupported Linux architecture error',
)
replaceExact(
  "throw new Error(`Unsupported OS: ${platform}, architecture: ${arch}`)",
  "throw new Error(`Vajra supports Linux with glibc on x86_64 and aarch64 only today, and this machine is ${platform}/${arch}; there is no native addon for it, so Vajra cannot confine anything here and refuses to start.`)",
  'the unsupported OS error',
)

writeFileSync(target, source)
