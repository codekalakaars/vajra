import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { findExecutable } from '../guard/launch.js'
import { BWRAP_REFUSAL_FIX } from '../view/bwrap-resolution.js'

/**
 * `vajra doctor --fix`: say what is wrong, show the exact commands that would fix it,
 * and run them only when the person agrees. Anything that needs root goes through
 * `sudo`, so the person sees the password prompt and can read what they are approving.
 */

/** What the diagnosis needs to know about this machine. Gathered once, so a test can describe any machine. */
export interface MachineState {
  landlockEnforced: boolean
  landlockDetail: string
  /** Landlock exists but is older than the ABI Vajra needs: some rights cannot be enforced (see guard/enforcement.ts). */
  landlockPartial?: boolean
  /** Where bwrap really is, after following links: an AppArmor profile is attached to that path. */
  bwrapPath: string | null
  bwrapWorks: boolean
  bwrapDetail: string
  /** The shared refusal text when candidates were found but every one was refused (see view/bwrap-resolution.ts), or null when bwrap is simply absent or trusted. */
  bwrapRejected?: string | null
  /** `kernel.apparmor_restrict_unprivileged_userns`, or null when the kernel has no such setting. */
  apparmorRestrictsUserns: string | null
  /** `kernel.unprivileged_userns_clone` (Debian), or null. */
  unprivilegedUsernsClone: string | null
  /** `user.max_user_namespaces`, or null. */
  maxUserNamespaces: string | null
  hasApparmorParser: boolean
  packageManager: PackageManager | null
  /** `ID` and `VERSION_ID` from /etc/os-release, so kernel advice can name this distribution's own route. Absent when unknown. */
  distro?: { id: string; versionId: string }
}

export type PackageManager = 'apt' | 'dnf' | 'pacman' | 'zypper'

/** One command. `input` is fed to its standard input, so a file can be written through `tee`. */
export interface Command {
  argv: string[]
  input?: string
  sudo: boolean
}

export interface Fix {
  title: string
  commands: Command[]
}

export interface Problem {
  id: 'landlock' | 'bubblewrap-missing' | 'bubblewrap-rejected' | 'bubblewrap-apparmor' | 'bubblewrap-userns-denied' | 'bubblewrap-userns-clone' | 'bubblewrap-max-userns' | 'bubblewrap-unknown'
  message: string
  /** Present when the commands can be run for the person; absent when they have to act themselves. */
  fix?: Fix
  /** What the person has to do when there is no fix to run. */
  manual?: string
}

export const PROFILE_PATH = '/etc/apparmor.d/vajra-bwrap'
const SYSCTL_PATH = '/etc/sysctl.d/60-vajra-userns.conf'

/** The AppArmor profile that lets only bubblewrap make a user namespace. */
export function bwrapProfile(bwrapPath: string): string {
  return ['abi <abi/4.0>,', 'include <tunables/global>', `${bwrapPath} flags=(unconfined) {`, '  userns,', '}', ''].join('\n')
}

const INSTALL: Record<PackageManager, string[]> = {
  apt: ['apt-get', 'install', '-y', 'bubblewrap'],
  dnf: ['dnf', 'install', '-y', 'bubblewrap'],
  pacman: ['pacman', '-S', '--noconfirm', 'bubblewrap'],
  zypper: ['zypper', '--non-interactive', 'install', 'bubblewrap'],
}

function sysctlFix(title: string, key: string, value: string): Fix {
  return {
    title,
    commands: [
      { argv: ['tee', SYSCTL_PATH], input: `${key} = ${value}\n`, sudo: true },
      { argv: ['sysctl', '-w', `${key}=${value}`], sudo: true },
    ],
  }
}


/** Parse the `ID` and `VERSION_ID` of an os-release file. Quotes are stripped; anything unreadable is null. */
export function parseOsRelease(text: string | null): { id: string; versionId: string } | null {
  if (text === null) return null
  const value = (key: string): string => {
    const line = text.split('\n').find(entry => entry.startsWith(`${key}=`))
    return line === undefined ? '' : line.slice(key.length + 1).trim().replace(/^["']|["']$/g, '').toLowerCase()
  }
  const id = value('ID')
  return id === '' ? null : { id, versionId: value('VERSION_ID') }
}

/**
 * What to do about a kernel that is too old (or has no Landlock), in this distribution's own words.
 * Never run for the person: replacing a kernel is theirs to decide, so this is advice only. The
 * commands are the distributions' documented routes to a newer kernel, not something Vajra tests.
 */
export function kernelUpgradeAdvice(distro: { id: string; versionId: string } | undefined): string {
  const generic = 'Upgrade the kernel to Linux 6.2 or later (a newer HWE or backports kernel on most distributions).'
  if (distro === undefined) return generic
  const like = (...ids: string[]): boolean => ids.includes(distro.id)
  if (like('ubuntu') && distro.versionId === '22.04') {
    return 'On Ubuntu 22.04 install the HWE kernel and reboot: `sudo apt install --install-recommends linux-generic-hwe-22.04` (6.5 or later).'
  }
  if (like('ubuntu') && /^(18|20)\./.test(distro.versionId)) {
    return `Ubuntu ${distro.versionId} has no supported kernel of 6.2 or later: upgrade to Ubuntu 22.04 (and its HWE kernel) or newer.`
  }
  if (like('debian') && distro.versionId === '12') {
    return 'On Debian 12 install a backports kernel and reboot: enable bookworm-backports, then `sudo apt install -t bookworm-backports linux-image-amd64` (`linux-image-arm64` on arm64).'
  }
  if (like('debian') && /^(10|11)$/.test(distro.versionId)) {
    return `Debian ${distro.versionId} has no kernel of 6.2 or later: upgrade to Debian 12 (with a backports kernel) or 13.`
  }
  if (like('rhel', 'rocky', 'almalinux', 'centos', 'ol') && /^[789]/.test(distro.versionId)) {
    return `Release ${distro.versionId} of this distribution ships a kernel older than 6.2: use a newer kernel from a source you trust (for example ELRepo's kernel-ml) or move to release 10 or later.`
  }
  return generic
}

/** Work out what is wrong, in the order it has to be fixed. An empty list means the machine is ready. */
export function diagnose(state: MachineState): Problem[] {
  const problems: Problem[] = []

  if (!state.landlockEnforced && state.landlockPartial) {
    problems.push({
      id: 'landlock',
      message: `file access is only partly confined: ${state.landlockDetail}`,
      manual: `Vajra needs Landlock ABI 3, which first shipped in Linux 6.2; on an older ABI a read-only project can still be truncated, so Vajra refuses to run. ${kernelUpgradeAdvice(state.distro)} To run anyway, knowing the sandbox is weaker, set VAJRA_ALLOW_DEGRADED=1. Vajra cannot change the kernel for you.`,
    })
  } else if (!state.landlockEnforced) {
    problems.push({
      id: 'landlock',
      message: `file access cannot be confined: ${state.landlockDetail}`,
      manual: `Landlock needs Linux 5.13 or newer (Vajra needs 6.2 or newer for every right) with "landlock" in the active security modules. Check \`cat /sys/kernel/security/lsm\`; if "landlock" is missing on a kernel that has it, add \`lsm=landlock,<the others listed>\` to the kernel command line and reboot; if the kernel is older, ${kernelUpgradeAdvice(state.distro)} Vajra cannot change this for you.`,
    })
  }

  if (state.bwrapPath === null && state.bwrapRejected) {
    // Candidates exist but none is trusted (inside the project, wrong owner,
    // writable, or under a writable ancestor): installing over them is one
    // remedy and removing the refused PATH entry (or the pin) is the other.
    // Neither is run for the person: which PATH entry is theirs to remove is
    // their call, and `doctor --fix` says so instead of deleting it.
    problems.push({
      id: 'bubblewrap-rejected',
      message: state.bwrapRejected,
      manual: BWRAP_REFUSAL_FIX,
    })
    return problems
  }

  if (state.bwrapPath === null) {
    const manager = state.packageManager
    problems.push(manager
      ? { id: 'bubblewrap-missing', message: 'bubblewrap (bwrap) is not installed', fix: { title: `Install bubblewrap with ${manager}`, commands: [{ argv: INSTALL[manager], sudo: true }] } }
      : { id: 'bubblewrap-missing', message: 'bubblewrap (bwrap) is not installed', manual: 'Install the "bubblewrap" package with your distribution\'s package manager.' })
    return problems
  }

  if (!state.bwrapWorks) {
    // The error bubblewrap itself prints when a user namespace is refused
    // (`bwrap: setting up uid map: Permission denied`): recognised here so the
    // AppArmor restriction behind it is named even when the sysctl cannot be
    // read, or the parser that could load the profile is not installed.
    const uidMapDenied = /setting up uid map/i.test(state.bwrapDetail)
      || (/permission denied/i.test(state.bwrapDetail) && /user namespace|uid map|unshare/i.test(state.bwrapDetail))
    if (state.apparmorRestrictsUserns === '1' && state.hasApparmorParser) {
      const path = state.bwrapPath
      problems.push({
        id: 'bubblewrap-apparmor',
        message: 'AppArmor stops programs from making the user namespace bubblewrap needs (kernel.apparmor_restrict_unprivileged_userns=1)',
        fix: {
          title: `Let only ${path} make user namespaces, through an AppArmor profile`,
          commands: [
            { argv: ['tee', PROFILE_PATH], input: bwrapProfile(path), sudo: true },
            { argv: ['apparmor_parser', '-r', PROFILE_PATH], sudo: true },
          ],
        },
      })
    } else if (state.unprivilegedUsernsClone === '0') {
      problems.push({ id: 'bubblewrap-userns-clone', message: 'the kernel does not allow unprivileged user namespaces (kernel.unprivileged_userns_clone=0)', fix: sysctlFix('Allow unprivileged user namespaces', 'kernel.unprivileged_userns_clone', '1') })
    } else if (state.maxUserNamespaces === '0') {
      problems.push({ id: 'bubblewrap-max-userns', message: 'user namespaces are switched off (user.max_user_namespaces=0)', fix: sysctlFix('Allow user namespaces', 'user.max_user_namespaces', '15000') })
    } else if (state.apparmorRestrictsUserns === '1') {
      problems.push({
        id: 'bubblewrap-apparmor',
        message: 'AppArmor stops programs from making the user namespace bubblewrap needs (kernel.apparmor_restrict_unprivileged_userns=1)',
        manual: `Write the narrow profile ${PROFILE_PATH} for ${state.bwrapPath} only (its whole content is:\n${bwrapProfile(state.bwrapPath)}), then load it with \`sudo apparmor_parser -r ${PROFILE_PATH}\` (install the \`apparmor-parser\` package first if that command is missing), then run \`vajra doctor --fix\` again. Setting \`kernel.apparmor_restrict_unprivileged_userns=0\` also works, but it is broader than Vajra needs.`,
      })
    } else if (uidMapDenied) {
      problems.push({
        id: 'bubblewrap-userns-denied',
        message: `bubblewrap cannot make a user namespace (${state.bwrapDetail})`,
        manual: 'Something refused bubblewrap a user namespace just now. On Ubuntu 24.04 and later this is usually AppArmor: check `cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns` — if it is 1, `vajra doctor --fix` offers a narrow AppArmor profile that allows only bubblewrap (setting that sysctl to 0 also works, but is broader). If it is 0 or absent, the block is likely the container or seccomp policy around this process: run `bwrap --ro-bind / / true` in an ordinary shell here and see whether it works there.',
      })
    } else {
      problems.push({ id: 'bubblewrap-unknown', message: state.bwrapDetail, manual: 'Vajra does not recognise this cause. Run `bwrap --ro-bind / / true` and read what it says; the usual causes are a container that blocks user namespaces, or a security policy other than AppArmor.' })
    }
  }
  return problems
}

/** The commands as a person would type them, for display before anything runs. */
export function describeCommand(command: Command): string[] {
  const line = `${command.sudo ? 'sudo ' : ''}${command.argv.join(' ')}`
  if (command.input === undefined) return [line]
  return [`${line} <<'EOF'`, ...command.input.trimEnd().split('\n'), 'EOF']
}

export function readState(env: NodeJS.ProcessEnv = process.env): Omit<MachineState, 'landlockEnforced' | 'landlockDetail' | 'bwrapWorks' | 'bwrapDetail' | 'bwrapPath'> {
  const read = (path: string): string | null => {
    try {
      return readFileSync(path, 'utf-8').trim()
    } catch {
      return null
    }
  }
  const pathValue = env.PATH ?? ''
  const distro = parseOsRelease(read('/etc/os-release'))
  const manager = (['apt-get', 'dnf', 'pacman', 'zypper'] as const).find(name => findExecutable(name, pathValue) !== null)
  // These three are Linux kernel settings with no macOS equivalent, so they
  // stay as direct reads: `read` already turns a missing file into null, which
  // is the "not applicable here" answer the diagnosis below expects.
  return {
    apparmorRestrictsUserns: read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns'),
    unprivilegedUsernsClone: read('/proc/sys/kernel/unprivileged_userns_clone'),
    maxUserNamespaces: read('/proc/sys/user/max_user_namespaces'),
    hasApparmorParser: findExecutable('apparmor_parser', `${pathValue}:/sbin:/usr/sbin`) !== null && existsSync('/etc/apparmor.d'),
    packageManager: manager === undefined ? null : manager === 'apt-get' ? 'apt' : manager,
    ...(distro === null ? {} : { distro }),
  }
}

export interface FixIO {
  write: (line: string) => void
  /** Ask a yes/no question. Resolves false when the person declines or there is nobody to ask. */
  confirm: (question: string) => Promise<boolean>
  run: (command: Command) => number
  /** Gather the machine's state again after a fix. */
  recheck: () => Problem[]
}

/** Run one fix, command by command, stopping at the first that fails. Returns whether all succeeded. */
function runFix(fix: Fix, io: FixIO): boolean {
  for (const command of fix.commands) {
    const status = io.run(command)
    if (status !== 0) {
      io.write(`  failed (exit ${status}): ${command.sudo ? 'sudo ' : ''}${command.argv.join(' ')}`)
      return false
    }
  }
  return true
}

/**
 * Walk through the problems: show each fix, ask, run it, and check again at the end.
 * Returns whether the machine is ready afterwards. Nothing runs without a yes.
 */
export async function guideFixes(problems: Problem[], io: FixIO): Promise<boolean> {
  if (problems.length === 0) {
    io.write('Nothing to fix.')
    return true
  }
  for (const problem of problems) {
    io.write('')
    io.write(`problem: ${problem.message}`)
    if (!problem.fix) {
      io.write(`  to do yourself: ${problem.manual}`)
      continue
    }
    io.write(`  fix: ${problem.fix.title}`)
    for (const command of problem.fix.commands) for (const line of describeCommand(command)) io.write(`    ${line}`)
    if (!(await io.confirm('  Run these commands?'))) {
      io.write('  skipped.')
      continue
    }
    if (runFix(problem.fix, io)) io.write('  done.')
  }
  io.write('')
  const remaining = io.recheck()
  if (remaining.length === 0) {
    io.write('ok: this machine can run vajra.')
    return true
  }
  io.write('Still not ready:')
  for (const problem of remaining) io.write(`  - ${problem.message}`)
  return false
}

/** Real commands: `sudo` for anything that needs root, with the terminal attached so its password prompt works. */
export function runCommand(command: Command): number {
  const [program, ...args] = command.sudo ? ['sudo', ...command.argv] : command.argv
  const result = spawnSync(program as string, args, {
    input: command.input,
    stdio: [command.input === undefined ? 'inherit' : 'pipe', command.input === undefined ? 'inherit' : 'ignore', 'inherit'],
  })
  return result.status ?? 1
}
