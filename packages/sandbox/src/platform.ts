/** The platforms Vajra is built, tested and published for. */
export const SUPPORTED_PLATFORMS = ['linux'] as const

export type SupportedPlatform = (typeof SUPPORTED_PLATFORMS)[number]

/** True when `platform` is one of SUPPORTED_PLATFORMS. */
export function isSupportedPlatform(platform: string = process.platform): platform is SupportedPlatform {
  return (SUPPORTED_PLATFORMS as readonly string[]).includes(platform)
}

/** What to say when someone runs Vajra somewhere it cannot confine anything. */
export function unsupportedPlatformMessage(platform: string = process.platform): string {
  const lines = [
    `Vajra supports Linux only — this is ${platform} (${process.arch}).`,
    '',
    'Confinement is built on Landlock, a Linux kernel feature. It does not',
    'exist on this platform, so there is no native core to load and nothing',
    'Vajra could enforce: an agent run here could read and write every file',
    'you can.',
  ]

  if (platform === 'win32') {
    lines.push('', 'On Windows, run Vajra from WSL2 against a Linux filesystem.')
  }

  return lines.join('\n')
}

/** Exit the process if the platform is unsupported. */
export function assertSupportedPlatform(platform: string = process.platform): void {
  if (isSupportedPlatform(platform)) return

  console.error(unsupportedPlatformMessage(platform))
  process.exit(125)
}

/** The oldest Node major the compiled CLI is built and tested on (the packages' `engines`). */
export const MINIMUM_NODE_MAJOR = 22

/** The running Node major version, or NaN for a version string that does not parse. */
export function nodeMajor(version: string = process.versions.node): number {
  const major = Number.parseInt(version.split('.')[0] as string, 10)
  return Number.isNaN(major) ? NaN : major
}

/** True when `version` is a Node release Vajra can run on. */
export function isSupportedNode(version: string = process.versions.node): boolean {
  return nodeMajor(version) >= MINIMUM_NODE_MAJOR
}

/** What to say when someone runs Vajra on a Node that is too old for it. */
export function unsupportedNodeMessage(version: string = process.versions.node): string {
  return [
    `Vajra needs Node ${MINIMUM_NODE_MAJOR} or later — this is Node ${version}.`,
    '',
    'Install a current Node (https://nodejs.org), put it first on PATH, and run the command again.',
  ].join('\n')
}

/** Exit the process if Node is too old. */
export function assertSupportedNode(version: string = process.versions.node): void {
  if (isSupportedNode(version)) return

  console.error(unsupportedNodeMessage(version))
  process.exit(125)
}
