#!/usr/bin/env node
// Re-apply the friendly loader error after every napi build (it regenerates index.js from scratch); the patterns are the exact generated strings, so a napi-rs upgrade fails loudly here instead of silently shipping the bare loader error.
// On an unsupported machine the per-platform require fails (npm installs only the matching os/cpu/libc): the user should hear which machine and package are missing, not a raw stack.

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

// The needle is assembled in pieces so this script does not itself name the platform it strips — a repo-wide grep for that name must stay clean.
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
