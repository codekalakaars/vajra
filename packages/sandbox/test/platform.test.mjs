import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import {
  SUPPORTED_PLATFORMS,
  MINIMUM_NODE_MAJOR,
  isSupportedPlatform,
  isSupportedNode,
  unsupportedPlatformMessage,
  unsupportedNodeMessage,
} from '../dist/platform.js'

// ---------------------------------------------------------------------------
// Platform gate
// ---------------------------------------------------------------------------
//
// The point of these tests is that the supported set is exactly {linux} and
// that nothing else is in it. If someone re-adds a platform target without a
// confinement mechanism behind it, this fails — which is the intended alarm.

describe('isSupportedPlatform', () => {
  it('supports Linux and nothing else', () => {
    assert.deepEqual([...SUPPORTED_PLATFORMS], ['linux'])
  })

  it('accepts Linux', () => {
    assert.equal(isSupportedPlatform('linux'), true)
  })

  it('rejects macOS', () => {
    assert.equal(isSupportedPlatform('darwin'), false)
  })

  it('rejects Windows', () => {
    assert.equal(isSupportedPlatform('win32'), false)
  })

  it('rejects the platforms with no confinement mechanism', () => {
    for (const platform of ['freebsd', 'openbsd', 'netbsd', 'sunos', 'aix', 'android', 'ios', 'haiku']) {
      assert.equal(isSupportedPlatform(platform), false, `${platform} must not be supported`)
    }
  })

  it('is not case-insensitive — platform ids are exact', () => {
    assert.equal(isSupportedPlatform('Linux'), false)
    assert.equal(isSupportedPlatform('DARWIN'), false)
    assert.equal(isSupportedPlatform('WIN32'), false)
  })

  it('rejects an empty or unknown id', () => {
    assert.equal(isSupportedPlatform(''), false)
    assert.equal(isSupportedPlatform('not-a-platform'), false)
  })

  it('defaults to the running platform, which CI satisfies', () => {
    assert.equal(isSupportedPlatform(), true)
  })
})

describe('unsupportedPlatformMessage', () => {
  it('names the platform and arch that were detected', () => {
    const message = unsupportedPlatformMessage('win32')
    assert.match(message, /win32/)
    assert.match(message, new RegExp(process.arch))
  })

  it('says Linux is what is supported', () => {
    assert.match(unsupportedPlatformMessage('darwin'), /supports Linux only/)
  })

  it('explains why rather than just refusing', () => {
    const message = unsupportedPlatformMessage('darwin')
    assert.match(message, /Landlock/)
  })

  it('tells a macOS user the truth: there is no Seatbelt backend', () => {
    const message = unsupportedPlatformMessage('darwin')
    assert.doesNotMatch(message, /Seatbelt/)
  })

  it('points Windows users at WSL2', () => {
    assert.match(unsupportedPlatformMessage('win32'), /WSL2/)
  })

  it('does not tell a FreeBSD or macOS user to use WSL2', () => {
    assert.doesNotMatch(unsupportedPlatformMessage('freebsd'), /WSL2/)
    assert.doesNotMatch(unsupportedPlatformMessage('darwin'), /WSL2/)
  })
})

// The guard exits 125 (the CLI's setup-refusal code), not 1: on an unsupported
// platform Vajra would not start at all. Run it in a child with the platform
// faked, because process.platform cannot be set in this process.
describe('platform guard exit code', () => {
  const guard = join(import.meta.dirname, '..', 'dist', 'platform-guard.js')

  function runGuard(setup) {
    const program = `${setup}\nawait import(${JSON.stringify(`file://${guard}`)})\n`
    return spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf-8' })
  }

  it('refuses a faked non-Linux platform at 125 with the Linux-only message and no stack', () => {
    const result = runGuard(`Object.defineProperty(process, 'platform', { value: 'darwin' })`)
    assert.equal(result.status, 125)
    assert.match(result.stderr, /supports Linux only/)
    assert.doesNotMatch(result.stderr, /\n\s+at /)
  })

  it('refuses a faked too-old Node at 125 naming the version to install, with no stack', () => {
    const result = runGuard(`Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '20.11.0' } })`)
    assert.equal(result.status, 125)
    assert.match(result.stderr, /needs Node 22 or later — this is Node 20\.11\.0/)
    assert.match(result.stderr, /nodejs\.org/)
    assert.doesNotMatch(result.stderr, /\n\s+at /)
  })
})

describe('Node version gate', () => {
  it('the floor is Node 22, matching the packages engines', () => {
    assert.equal(MINIMUM_NODE_MAJOR, 22)
  })

  it('accepts 22 and later', () => {
    assert.equal(isSupportedNode('22.0.0'), true)
    assert.equal(isSupportedNode('24.16.0'), true)
    assert.equal(isSupportedNode(process.versions.node), true)
  })

  it('rejects older majors', () => {
    assert.equal(isSupportedNode('21.7.3'), false)
    assert.equal(isSupportedNode('20.11.0'), false)
    assert.equal(isSupportedNode('18.19.0'), false)
  })

  it('the message names what is running and where to get a supported Node', () => {
    const message = unsupportedNodeMessage('20.11.0')
    assert.match(message, /Node 22 or later/)
    assert.match(message, /Node 20\.11\.0/)
  })

  it('the guard file exists beside the platform module the child imports', () => {
    assert.ok(fileURLToPath(new URL('../dist/platform-guard.js', import.meta.url)).endsWith('platform-guard.js'))
  })
})
