import { sandboxCapabilities, type SandboxCapabilities } from '@codekalakaars/vajra-sandbox'

/**
 * Whether this kernel can enforce every right Vajra promises, and what to do when it cannot.
 *
 * Landlock grew in steps. ABI 1 (Linux 5.13) had no way to restrict moving a file between
 * directories, and ABI 2 (5.19) none for `truncate`: before ABI 3 (Linux 6.2) a process that may
 * read a file can still empty it with `truncate(2)`, so a "read-only" project is not read-only.
 * Warning about that and carrying on would be exactly the quiet downgrade this tool exists to
 * prevent, so a partly enforced kernel is refused unless the developer knowingly opts in.
 */

/** The Landlock ABI that enforces every right in the policy format. */
export const MINIMUM_LANDLOCK_ABI = 3

/** The Linux release that first has {@link MINIMUM_LANDLOCK_ABI}. */
export const MINIMUM_KERNEL = '6.2'

/** Set to `1` to run anyway on a kernel that enforces Landlock only partly. Never read from the policy file. */
export const ALLOW_DEGRADED = 'VAJRA_ALLOW_DEGRADED'

/**
 * Test-only: pretend the kernel has a LOWER Landlock ABI, to exercise the refusal paths on a machine
 * that is fully capable. It can only make the verdict worse (a value at or above the real ABI is
 * ignored), so it can never make a sandbox look stronger than it is.
 */
export const SIMULATE_ABI = 'VAJRA_TEST_LANDLOCK_ABI'

const SIMULATED_DETAILS: Readonly<Record<number, string>> = {
  1: 'kernel supports Landlock ABI 1 only: file-move (REFER) and truncate restrictions are not enforced',
  2: 'kernel supports Landlock ABI 2 only: truncate restrictions are not enforced',
}

/**
 * What the kernel can enforce, optionally lowered by {@link SIMULATE_ABI} for tests.
 *
 * The native probe is memoized for the life of the process, keyed by the one env
 * value that can change the answer: the kernel's Landlock ABI cannot change while
 * a process runs, and the simulation knob is read from the given env each time, so
 * a different `VAJRA_TEST_LANDLOCK_ABI` still probes again. A session probes in the
 * outer process, again at launch, and again in the inner guard; one probe is enough.
 */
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
  /** Vajra may start. */
  allowed: boolean
  /** It may start only because the developer opted in to a weaker sandbox. */
  degraded: boolean
  /** Why it will not start, or the warning to print when it starts degraded. Empty when fully enforced. */
  message: string
}

/**
 * The decision, as a pure function of what the kernel reports and the developer's environment.
 * `unsupported` is refused even with the opt-in: with no Landlock at all there is nothing to enforce.
 */
export function judgeEnforcement(caps: SandboxCapabilities, env: NodeJS.ProcessEnv = process.env): EnforcementVerdict {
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
