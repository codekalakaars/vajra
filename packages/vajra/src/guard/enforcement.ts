import { sandboxCapabilities, type SandboxCapabilities } from '@codekalakaars/vajra-sandbox'

// Before ABI 3 (Linux 6.2) a process that may read a file can still empty it with truncate(2), and ABI 1 cannot restrict file moves, so a "read-only" project is not read-only on those kernels.
// Refuse a partly enforced kernel unless the developer knowingly opts in; warning and carrying on would be the quiet downgrade this tool exists to prevent.

export const MINIMUM_LANDLOCK_ABI = 3

export const MINIMUM_KERNEL = '6.2'

/** Set to `1` to run anyway on a kernel that enforces Landlock only partly. Never read from the policy file. */
export const ALLOW_DEGRADED = 'VAJRA_ALLOW_DEGRADED'

// Without the opt-in a session refuses as root: Vajra's state would be created root-owned (poisoning the caller's home if HOME points there), and an escaped agent would start from uid 0 rather than the trusting user.
export const ALLOW_ROOT = 'VAJRA_ALLOW_ROOT'

export function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

export function rootVerdict(uid: number | null, env: NodeJS.ProcessEnv = process.env): EnforcementVerdict {
  if (uid !== 0 || env[ALLOW_ROOT] === '1') return { allowed: true, degraded: false, message: '' }
  return {
    allowed: false,
    degraded: false,
    message: `will not run as root (uid 0): run Vajra as your normal user instead, so the activity record, control sockets and caches are yours and an escaped agent would still start as you. In a disposable container that is root by design, set ${ALLOW_ROOT}=1 to run anyway. \`vajra doctor\` shows the details.`,
  }
}

export const SIMULATE_ABI = 'VAJRA_TEST_LANDLOCK_ABI'

const SIMULATED_DETAILS: Readonly<Record<number, string>> = {
  1: 'kernel supports Landlock ABI 1 only: file-move (REFER) and truncate restrictions are not enforced',
  2: 'kernel supports Landlock ABI 2 only: truncate restrictions are not enforced',
}

let probed: { asked: string | undefined; caps: SandboxCapabilities } | null = null

export function currentCapabilities(env: NodeJS.ProcessEnv = process.env): SandboxCapabilities {
  const askedNow = env[SIMULATE_ABI]
  if (probed !== null && probed.asked === askedNow) return probed.caps
  const real = sandboxCapabilities()
  const asked = askedNow
  let result: SandboxCapabilities
  if (asked === undefined || !/^[0-9]+$/.test(asked)) result = real
  else {
    const abi = Number(asked)
    if (real.abi !== undefined && abi >= real.abi) result = real
    else if (abi < 1) result = { ...real, filesystem: 'unsupported', mechanism: 'none', details: 'simulated: Landlock is not available on this kernel', abi: undefined }
    else if (abi >= MINIMUM_LANDLOCK_ABI) result = { ...real, filesystem: 'enforced', abi, details: `simulated: Landlock ABI ${abi}: all filesystem restrictions enforced` }
    else result = { ...real, filesystem: 'partial', abi, details: `simulated: ${SIMULATED_DETAILS[abi] ?? `Landlock ABI ${abi} only`}` }
  }
  probed = { asked: askedNow, caps: result }
  return result
}

export interface EnforcementVerdict {
  allowed: boolean
  degraded: boolean
  message: string
}

// `unsupported` (no Landlock at all) is refused even with the opt-in: with nothing to enforce there is no sandbox to degrade to.
export function judgeEnforcement(caps: SandboxCapabilities, env: NodeJS.ProcessEnv = process.env, uid: number | null = currentUid()): EnforcementVerdict {
  const root = rootVerdict(uid, env)
  if (!root.allowed) return root
  if (caps.filesystem === 'enforced') return { allowed: true, degraded: false, message: '' }

  if (caps.filesystem === 'partial') {
    const abi = caps.abi === undefined ? 'an old' : `ABI ${caps.abi}`
    if (env[ALLOW_DEGRADED] === '1') {
      return {
        allowed: true,
        degraded: true,
        message: `DEGRADED SANDBOX (${ALLOW_DEGRADED}=1): this kernel has Landlock ${abi}, Vajra needs ABI ${MINIMUM_LANDLOCK_ABI} (Linux ${MINIMUM_KERNEL} or later). ${caps.details}. Some rights are NOT enforced, for example a read-only project can still be truncated.`,
      }
    }
    return {
      allowed: false,
      degraded: false,
      message: `will not run: this kernel has Landlock ${abi}, and Vajra needs ABI ${MINIMUM_LANDLOCK_ABI} (Linux ${MINIMUM_KERNEL} or later) to enforce every right. ${caps.details}. On this kernel a read-only project is not truly read-only, so Vajra refuses instead of running a weaker sandbox. Upgrade the kernel, or set ${ALLOW_DEGRADED}=1 to run anyway knowing that. \`vajra doctor\` shows the details.`,
    }
  }

  return {
    allowed: false,
    degraded: false,
    message: `will not run: this kernel cannot confine file access (${caps.details}). Landlock needs Linux 5.13 or later, and Vajra needs ABI ${MINIMUM_LANDLOCK_ABI} (Linux ${MINIMUM_KERNEL} or later) to enforce every right. \`vajra doctor\` shows the details.`,
  }
}
