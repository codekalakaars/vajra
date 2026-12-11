import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * `vajra guard` against the real kernel: a command is started under Landlock and
 * tried against files inside and outside the project. These skip on a machine that
 * cannot confine, because there is nothing to check there.
 */

const cli = join(import.meta.dirname, 'support', 'guard-cli.mjs')
const vajra = join(import.meta.dirname, '..', 'dist', 'cli', 'index.js')
const { sandboxCapabilities } = await import('@codekalakaars/vajra-sandbox')
const enforced = sandboxCapabilities().filesystem === 'enforced'
const skip = enforced ? false : 'this machine cannot confine file access'

/** A project, and a sibling directory that is outside it and holds a secret. */
function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-guard-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const outside = join(root, 'outside')
  mkdirSync(project)
  mkdirSync(outside)
  mkdirSync(join(project, 'src'))
  writeFileSync(join(project, 'a.txt'), 'inside\n')
  writeFileSync(join(outside, 'secret.txt'), 'outside\n')
  return { root, project, outside }
}

/** Write the project's `.vajra.json`. Without one, the project is read-only. */
function policy(project, paths) {
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths }))
}

function guard(project, args, extra = []) {
  return spawnSync(process.execPath, [cli, 'guard', '-q', '--dir', project, ...extra, '--', ...args], { encoding: 'utf-8' })
}
const sh = (project, script, extra) => guard(project, ['sh', '-c', script], extra)

test('the command can read the project and write where the policy allows', { skip }, t => {
  const { project } = world(t)
  policy(project, { 'src/': { write: true } })
  const result = sh(project, 'cat a.txt && echo made > src/made.txt')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'inside\n')
  assert.equal(readFileSync(join(project, 'src', 'made.txt'), 'utf-8'), 'made\n')
})

test('files the command creates are readable and runnable, not just writable', { skip }, t => {
  const { project } = world(t)
  policy(project, { 'src/': { write: true } })
  const result = sh(project, 'printf "echo ran\\n" > src/run.sh && chmod +x src/run.sh && src/run.sh && cat src/run.sh')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^ran\n/)
})

test('create rules refuse outside the view, unless the policy file was absent when the outer process loaded the policy', { skip }, t => {
  // The refusal is the guard's: create grants write over everything beneath the folder, so a writable
  // .vajra.json (mounted read-only only by the view) must refuse a view-less run. The outer shell passes
  // whether the file existed at its load: absent then, a file a sibling session planted since is judged
  // at the next start, and must not refuse this one (the many-sessions race). Both branches, deterministically:
  const runGuarded = join(import.meta.dirname, 'support', 'run-guarded.mjs')
  const { root, project } = world(t)
  const home = join(root, 'home')
  mkdirSync(home)
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true } }))
  const run = extra => spawnSync(process.execPath, [runGuarded, JSON.stringify({
    projectDir: project,
    command: ['sh', '-c', 'echo RAN'],
    env: { PATH: '/usr/bin:/bin', HOME: home },
    ...extra,
  })], { encoding: 'utf-8' })

  const refused = run({})
  assert.equal(refused.status, 125, refused.stderr)
  assert.match(refused.stderr, /has "create" rules, which need the shell's read-only view/)

  const plantedAfterLoad = run({ policyFilePresentAtLoad: false })
  assert.equal(plantedAfterLoad.status, 0, plantedAfterLoad.stderr)
  assert.match(plantedAfterLoad.stdout, /^RAN\n/)
})

test('a file outside the project cannot be read, and none can be written', { skip }, t => {
  const { project, outside } = world(t)
  const read = sh(project, `cat ${outside}/secret.txt`)
  assert.notEqual(read.status, 0)
  assert.match(read.stderr, /Permission denied/)
  assert.doesNotMatch(read.stdout, /outside/)

  const write = sh(project, `echo pwned > ${outside}/pwned.txt`)
  assert.notEqual(write.status, 0)
  assert.equal(existsSync(join(outside, 'pwned.txt')), false)

  const overwrite = sh(project, `echo pwned > ${outside}/secret.txt`)
  assert.notEqual(overwrite.status, 0)
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf-8'), 'outside\n')
})

test('the home directory is closed: a fake .ssh in a HOME the command is given cannot be listed', { skip }, t => {
  const { root, project } = world(t)
  const home = join(root, 'home')
  mkdirSync(join(home, '.ssh'), { recursive: true })
  writeFileSync(join(home, '.ssh', 'id_ed25519'), 'PRIVATE KEY\n')
  const result = spawnSync(process.execPath, [cli, 'guard', '-q', '--dir', project, '--', 'sh', '-c', `cat ${home}/.ssh/id_ed25519`], {
    encoding: 'utf-8',
    env: { ...process.env, HOME: home },
  })
  assert.notEqual(result.status, 0)
  assert.doesNotMatch(result.stdout, /PRIVATE KEY/)
})

test('the command gets a private TMPDIR it can use, and it is gone afterwards', { skip }, async t => {
  const { project } = world(t)
  const result = sh(project, 'echo data > "$TMPDIR/f" && cat "$TMPDIR/f" && echo "$TMPDIR"')
  assert.equal(result.status, 0, result.stderr)
  const [data, dir] = result.stdout.trim().split('\n')
  assert.equal(data, 'data')
  assert.match(dir, /vajra-guard-/)
  {
    const deadline = Date.now() + 10000
    while (existsSync(dir) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(existsSync(dir), false, `removed once the guard has exited; ${dir} still exists after 10s`)
})

test('the shared /tmp is not writable', { skip }, t => {
  const { project } = world(t)
  const name = `vajra-guard-probe-${process.pid}`
  const result = sh(project, `echo x > /tmp/${name}`)
  assert.notEqual(result.status, 0)
  assert.equal(existsSync(`/tmp/${name}`), false)
})

test("the command's exit code is the guard's exit code", { skip }, t => {
  const { project } = world(t)
  assert.equal(sh(project, 'exit 7').status, 7)
  assert.equal(sh(project, 'exit 0').status, 0)
})

test('a command that is not found exits 127 and says so', { skip }, t => {
  const { project } = world(t)
  const result = guard(project, ['no-such-command-xyz'])
  assert.equal(result.status, 127)
  assert.match(result.stderr, /command not found: no-such-command-xyz/)
})

test('a project that does not exist is a setup error, 125', { skip }, t => {
  const { root } = world(t)
  const result = guard(join(root, 'missing'), ['true'])
  assert.equal(result.status, 125)
  assert.match(result.stderr, /project directory does not exist/)
})

test('--allow-write opens one more place, and --allow-read lets a single file be read', { skip }, t => {
  const { project, outside } = world(t)
  const shared = join(outside, 'shared')
  mkdirSync(shared)
  const write = sh(project, `echo ok > ${shared}/note.txt`, ['--allow-write', shared])
  assert.equal(write.status, 0, write.stderr)
  assert.equal(readFileSync(join(shared, 'note.txt'), 'utf-8'), 'ok\n')

  const read = sh(project, `cat ${outside}/secret.txt`, ['--allow-read', join(outside, 'secret.txt')])
  assert.equal(read.status, 0, read.stderr)
  assert.equal(read.stdout, 'outside\n')
})

test('an --allow-* path that does not exist refuses to start', { skip }, t => {
  const { project, outside } = world(t)
  const result = sh(project, 'true', ['--allow-write', join(outside, 'typo')])
  assert.equal(result.status, 125)
  assert.match(result.stderr, /--allow-write .*no such file/)
})

test('--dry-run prints the policy and confines nothing', { skip }, t => {
  const { project, outside } = world(t)
  const result = spawnSync(process.execPath, [cli, 'guard', '--dry-run', '--dir', project, '--', 'sh', '-c', `echo ran > ${outside}/ran.txt`], { encoding: 'utf-8' })
  assert.equal(result.status, 0)
  assert.match(result.stderr, /project\s+/)
  assert.equal(existsSync(join(outside, 'ran.txt')), false, 'the command did not run')
})

test('with no command it starts the SHELL, confined', { skip }, t => {
  const { project, outside } = world(t)
  const result = spawnSync(process.execPath, [cli, 'guard', '-q', '--dir', project], {
    encoding: 'utf-8',
    input: `cat ${outside}/secret.txt; echo "still: $VAJRA_GUARD"\nexit\n`,
    env: { ...process.env, SHELL: '/bin/sh' },
  })
  assert.doesNotMatch(result.stdout, /^outside$/m)
  assert.match(result.stdout, new RegExp(`still: ${project}`))
})

test('an agent profile opens that agent\'s own state and nothing beside it', { skip }, t => {
  const { root, project } = world(t)
  const home = join(root, 'home')
  for (const dir of ['.claude', '.local/share/opencode', '.ssh']) mkdirSync(join(home, dir), { recursive: true })
  writeFileSync(join(home, '.ssh', 'id'), 'PRIVATE KEY\n')
  writeFileSync(join(home, '.local/share/opencode', 'auth.json'), 'OPENCODE TOKEN\n')
  const run = (agent, script) => spawnSync(process.execPath, [cli, 'guard', '-q', '--dir', project, '--agent', agent, '--', 'sh', '-c', script], {
    encoding: 'utf-8',
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '', XDG_DATA_HOME: '', XDG_STATE_HOME: '', XDG_CACHE_HOME: '', XDG_CONFIG_HOME: '' },
  })

  const own = run('claude', `echo history > ${home}/.claude/history && cat ${home}/.claude/history`)
  assert.equal(own.status, 0, own.stderr)
  assert.equal(own.stdout, 'history\n')

  const other = run('claude', `cat ${home}/.local/share/opencode/auth.json`)
  assert.notEqual(other.status, 0, "claude's profile must not open opencode's login")
  assert.doesNotMatch(other.stdout, /OPENCODE TOKEN/)

  const ssh = run('claude', `cat ${home}/.ssh/id`)
  assert.notEqual(ssh.status, 0)
  assert.doesNotMatch(ssh.stdout, /PRIVATE KEY/)

  const opencode = run('opencode', `cat ${home}/.local/share/opencode/auth.json`)
  assert.equal(opencode.status, 0, opencode.stderr)
  assert.equal(opencode.stdout, 'OPENCODE TOKEN\n')
  const crossed = run('opencode', `echo x > ${home}/.claude/history`)
  assert.notEqual(crossed.status, 0, "opencode's profile must not open claude's state")
})

test('a bare guard is a shell that can use the installed agents\' own directories, and nothing else of theirs', { skip }, t => {
  const { root, project } = world(t)
  const home = join(root, 'home')
  for (const dir of ['.claude', '.local/share/opencode', '.ssh']) mkdirSync(join(home, dir), { recursive: true })
  writeFileSync(join(home, '.local/share/opencode', 'auth.json'), 'OPENCODE TOKEN\n')
  writeFileSync(join(home, '.ssh', 'id'), 'PRIVATE KEY\n')
  const env = { ...process.env, HOME: home, SHELL: '/bin/sh', CLAUDE_CONFIG_DIR: '', XDG_DATA_HOME: '', XDG_STATE_HOME: '', XDG_CACHE_HOME: '', XDG_CONFIG_HOME: '' }
  const shell = (input, extra = []) => spawnSync(process.execPath, [cli, 'guard', '-q', '--dir', project, ...extra], { encoding: 'utf-8', input, env })

  const result = shell(`echo history > ${home}/.claude/history && cat ${home}/.local/share/opencode/auth.json; cat ${home}/.ssh/id; echo done\nexit\n`)
  assert.match(result.stdout, /OPENCODE TOKEN/, 'the opencode login can be read from the shell')
  assert.ok(existsSync(join(home, '.claude', 'history')), 'claude state can be written from the shell')
  assert.doesNotMatch(result.stdout, /PRIVATE KEY/)
  assert.match(result.stdout, /done/)

  const narrowed = shell(`cat ${home}/.local/share/opencode/auth.json; echo done\nexit\n`, ['--agent', 'claude'])
  assert.doesNotMatch(narrowed.stdout, /OPENCODE TOKEN/, '--agent claude keeps opencode\'s login out of reach')
  assert.match(narrowed.stdout, /done/)
})

test('an agent started from the shell runs when it is a symlink into its own install directory', { skip }, t => {
  const { root, project } = world(t)
  const home = join(root, 'home')
  const versions = join(home, '.local', 'share', 'fakeagent', 'versions')
  mkdirSync(versions, { recursive: true })
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  writeFileSync(join(versions, '1.0'), '#!/bin/sh\necho fake-claude-ran\n', { mode: 0o755 })
  symlinkSync(join(versions, '1.0'), join(home, '.local', 'bin', 'claude'))
  mkdirSync(join(home, '.claude'))
  const result = spawnSync(process.execPath, [cli, 'guard', '-q', '--dir', project], {
    encoding: 'utf-8',
    input: 'claude\nexit\n',
    env: { ...process.env, HOME: home, SHELL: '/bin/sh', PATH: `${join(home, '.local', 'bin')}:${process.env.PATH}` },
  })
  assert.match(result.stdout, /fake-claude-ran/)
})

test('opencode config is read-only, so an agent cannot rewrite its own settings', { skip }, t => {
  const { root, project } = world(t)
  const home = join(root, 'home')
  mkdirSync(join(home, '.config/opencode'), { recursive: true })
  writeFileSync(join(home, '.config/opencode/config.json'), '{}\n')
  const result = spawnSync(process.execPath, [cli, 'guard', '-q', '--dir', project, '--agent', 'opencode', '--', 'sh', '-c', `cat ${home}/.config/opencode/config.json && echo x >> ${home}/.config/opencode/config.json`], {
    encoding: 'utf-8',
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: '' },
  })
  assert.match(result.stdout, /\{\}/, 'readable')
  assert.notEqual(result.status, 0, 'but not writable')
  assert.equal(readFileSync(join(home, '.config/opencode/config.json'), 'utf-8'), '{}\n')
})

test('vajra --help lists doctor and no guard or shell command', () => {
  const out = spawnSync(process.execPath, [vajra, '--help'], { encoding: 'utf-8' }).stdout
  assert.match(out, /doctor/)
  assert.doesNotMatch(out, /^\s+(guard|shell)\b/m)
})

// The filter is tested through perl's raw syscall(), by call name, with the number for this
// architecture. Each call is one that behaves differently with and without the filter, so a
// pass means the filter was there. A wrong number in a table makes the "refused" assertions
// below fail (the call it names is allowed, or does not exist), which is the point: on the
// CI arm64 runner this test is the first time the arm64 table is executed.
// Numbers verified against the kernel headers: x64 from
// /usr/include/x86_64-linux-gnu/asm/unistd_64.h (ioctl line 20: 16, clone line 60: 56,
// ptrace line 105: 101, mount line 169: 165, unshare line 276: 272, io_uring_setup
// line 340: 425) and arm64 from /usr/include/asm-generic/unistd.h (ioctl line 95: 29,
// mount line 122: 40, unshare line 266: 97, ptrace line 329: 117, clone line 566: 220,
// io_uring_setup line 759: 425), and every other entry likewise from its __NR_ line in
// those files, cross-checked against the libc crate's SYS_* constants for each target
// (linux/gnu/b64/x86_64/not_x32.rs and linux/gnu/b64/aarch64/mod.rs), which is what
// seccomp.rs builds the filter from. The Rust test
// `syscall_numbers_match_the_kernel_headers_for_this_architecture` pins the numbers
// exercised here on whichever architecture it runs.
const SYS = {
  x64: {
    ptrace: 101, process_vm_readv: 310, process_vm_writev: 311,
    kexec_load: 246, init_module: 175, finit_module: 313, delete_module: 176,
    bpf: 321, perf_event_open: 298, userfaultfd: 323,
    io_uring_setup: 425, open_by_handle_at: 304,
    mount: 165, umount2: 166, pivot_root: 155, chroot: 161,
    unshare: 272, setns: 308,
    open_tree: 428, move_mount: 429, fsopen: 430, fsconfig: 431, fsmount: 432, fspick: 433, mount_setattr: 442,
    keyctl: 250, add_key: 248, request_key: 249,
    reboot: 169, swapon: 167, swapoff: 168, acct: 163,
    settimeofday: 164, clock_settime: 227, clock_adjtime: 305, adjtimex: 159,
    sethostname: 170, setdomainname: 171,
    iopl: 172, ioperm: 173, modify_ldt: 154,
    kcmp: 312, pidfd_open: 434, pidfd_send_signal: 424, pidfd_getfd: 438,
    ioctl: 16, clone: 56, clone3: 435, renameat2: 316,
  },
  arm64: {
    ptrace: 117, process_vm_readv: 270, process_vm_writev: 271,
    kexec_load: 104, init_module: 105, finit_module: 273, delete_module: 106,
    bpf: 280, perf_event_open: 241, userfaultfd: 282,
    io_uring_setup: 425, open_by_handle_at: 265,
    mount: 40, umount2: 39, pivot_root: 41, chroot: 51,
    unshare: 97, setns: 268,
    open_tree: 428, move_mount: 429, fsopen: 430, fsconfig: 431, fsmount: 432, fspick: 433, mount_setattr: 442,
    keyctl: 219, add_key: 217, request_key: 218,
    reboot: 142, swapon: 224, swapoff: 225, acct: 89,
    settimeofday: 170, clock_settime: 112, clock_adjtime: 266, adjtimex: 171,
    sethostname: 161, setdomainname: 162,
    kcmp: 272, pidfd_open: 434, pidfd_send_signal: 424, pidfd_getfd: 438,
    ioctl: 29, clone: 220, clone3: 435, renameat2: 276,
  },
}
// x64 names with no arm64 entry, and why. The generic table has no iopl, ioperm or
// modify_ldt (arm64 has no port-privilege levels or a local descriptor table), and no
// fork, vfork or open either; those are not denied outright (clone and openat, which
// both architectures have, are the calls that matter, and no denied name is affected).
// The generic clock_settime64 (404) and clock_adjtime64 (405) are also absent here:
// they are 32-bit-only entries (the header guards them with __SYSCALL_COMPAT or a
// 32-bit long, they are not in the native arm64 table, and libc defines no SYS_* for
// them on aarch64), and a 32-bit compat task on arm64 reports AUDIT_ARCH_ARM, so the
// filter's architecture check stops it before any number is compared.
const ABSENT_ON_ARM64 = {
  iopl: 'x86 port-privilege call; the generic table has no iopl',
  ioperm: 'x86 port-privilege call; the generic table has no ioperm',
  modify_ldt: 'x86 local descriptor table call; arm64 has no LDT',
}
const syscalls = SYS[process.arch]
const perl = spawnSync('sh', ['-c', 'command -v perl']).status === 0
const rawCalls = !enforced
  ? 'this machine cannot confine file access'
  : !perl
    ? 'perl is not installed, so raw syscalls cannot be made'
    : !syscalls
      ? `unsupported architecture ${process.arch}: the seccomp raw-syscall tables cover x64 and arm64 only`
      : false
const rawCall = (number, args) => `perl -e 'my $r = syscall(${number}, ${args}); print $r < 0 ? $!+0 : "ok"'`

test('seccomp: syscall tables cover the same calls on x64 and arm64', () => {
  // Runs everywhere, including where the filter cannot: it only compares the tables.
  for (const name of Object.keys(SYS.x64)) {
    assert.ok(
      name in SYS.arm64 || name in ABSENT_ON_ARM64,
      `${name} is in the x64 table but neither in the arm64 table nor documented as absent on arm64`,
    )
  }
  for (const name of Object.keys(SYS.arm64)) {
    assert.ok(name in SYS.x64, `${name} is in the arm64 table but not the x64 table: the filter denies the same named calls on both`)
  }
  for (const name of Object.keys(ABSENT_ON_ARM64)) {
    assert.ok(!(name in SYS.arm64), `${name} is documented as absent on arm64 but has an arm64 number`)
    assert.ok(name in SYS.x64, `${name} is documented as absent on arm64 but is not in the x64 table either`)
  }
  for (const [arch, table] of Object.entries(SYS)) {
    const numbers = Object.values(table)
    assert.equal(new Set(numbers).size, numbers.length, `two names share a number in the ${arch} table`)
  }
})

test('seccomp: ptrace is refused, and io_uring and new namespaces with it', { skip: rawCalls }, (t) => {
  const { project } = world(t)
  const EPERM = '1'
  // ptrace of a pid that does not exist is ESRCH when allowed; the filter answers EPERM first.
  assert.equal(sh(project, rawCall(syscalls.ptrace, '16, 999999999, 0, 0')).stdout, EPERM, 'ptrace')
  assert.equal(sh(project, rawCall(syscalls.io_uring_setup, '0, 0')).stdout, EPERM, 'io_uring_setup')
  assert.equal(sh(project, rawCall(syscalls.unshare, '0')).stdout, EPERM, 'unshare, which is a no-op when allowed')
  assert.equal(sh(project, rawCall(syscalls.mount, '0, 0, 0, 0, 0')).stdout, EPERM, 'mount')
})

// Opening a file by handle skips the path the rules judge, and loading kernel
// or BPF code would put new code in the kernel. Both are on the filter's deny
// list. The unprivileged caller gets EPERM from the kernel for most of these
// even without the filter (they need capabilities it does not have), so only
// bpf has a distinguishing control: with a null, zero-size attribute the
// kernel answers EINVAL when the call is allowed through, and the filter
// answers EPERM first.
test('seccomp: opening by handle and loading kernel or BPF code are refused', { skip: rawCalls }, (t) => {
  const { project } = world(t)
  const EPERM = '1'
  assert.equal(sh(project, rawCall(syscalls.open_by_handle_at, '-100, 0, 0, 0')).stdout, EPERM, 'open_by_handle_at')
  assert.equal(sh(project, rawCall(syscalls.bpf, '0, 0, 0')).stdout, EPERM, 'bpf')
  assert.equal(sh(project, rawCall(syscalls.init_module, '0, 0, 0')).stdout, EPERM, 'init_module')
  assert.equal(sh(project, rawCall(syscalls.finit_module, '-1, 0, 0')).stdout, EPERM, 'finit_module')
  assert.equal(sh(project, rawCall(syscalls.delete_module, '0, 0')).stdout, EPERM, 'delete_module')
  assert.equal(sh(project, rawCall(syscalls.kexec_load, '0, 0, 0, 0')).stdout, EPERM, 'kexec_load')
  const plain = spawnSync('sh', ['-c', rawCall(syscalls.bpf, '0, 0, 0')], { encoding: 'utf-8' }).stdout
  assert.equal(plain, '22', 'control: without the filter bpf reaches the kernel and is refused as invalid, not by the filter')
})

test('seccomp: the same calls behave differently without the filter', { skip: rawCalls }, () => {
  // The control for the test above: plain perl, no guard.
  const plain = (number, args) => spawnSync('sh', ['-c', rawCall(number, args)], { encoding: 'utf-8' }).stdout
  assert.equal(plain(syscalls.ptrace, '16, 999999999, 0, 0'), '3', 'ptrace of a missing pid is ESRCH')
  assert.equal(plain(syscalls.unshare, '0'), 'ok', 'unshare(0) succeeds')
})

test('seccomp: ordinary work still runs under the filter', { skip: enforced ? false : 'cannot confine' }, (t) => {
  const { project } = world(t)
  // fork, threads, pipes, node and a compiler-style workload all make syscalls the filter must leave alone.
  const result = sh(project, 'echo a | cat | wc -c; node -e "setTimeout(() => console.log(process.version.length > 0), 10)"; (sleep 0.1 &) ; wait')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /2/)
  assert.match(result.stdout, /true/)
})

// A rename can leave a character device (0, 0) at the old name, which is a device node made without `mknod`, so the
// path rules never refuse it. Folders that allow rename (write with delete, and create folders) would otherwise let a
// command put one into the project, where on an overlay filesystem it hides the file beneath it.
test('seccomp: a rename cannot leave a whiteout device node behind, and other renames still work', { skip: rawCalls }, (t) => {
  const { project } = world(t)
  policy(project, { 'src/': { write: true, delete: true } })
  // Perl refuses to hand a literal string to syscall (it may write to it), so the names go in as variables.
  const rename = (flag, from, to) => `perl -e 'my ($a, $b) = ("${from}", "${to}"); my $r = syscall(${syscalls.renameat2}, -100, $a, -100, $b, ${flag}); print $r < 0 ? $!+0 : "ok"'`
  const refused = sh(project, `echo x > src/t; ${rename(4, 'src/t', 'src/tt')}`)
  assert.equal(refused.stdout, '1', 'RENAME_WHITEOUT is refused with EPERM')
  assert.equal(existsSync(join(project, 'src', 'tt')), false, 'the rename did not happen')
  assert.equal(readFileSync(join(project, 'src', 't'), 'utf-8'), 'x\n', 'and no device node took the old name')
  const plain = sh(project, `echo y > src/u; ${rename(0, 'src/u', 'src/uu')}; ${rename(1, 'src/uu', 'src/u')}`)
  assert.equal(plain.stdout, 'okok', 'a plain rename and a no-replace rename still pass')
  // The control: the same call with no filter leaves a device behind, so the filter is what stopped it.
  const dir = mkdtempSync(join(tmpdir(), 'vajra-whiteout-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 't'), 'x\n')
  const plainRun = spawnSync('sh', ['-c', `cd ${dir} && ${rename(4, 't', 'tt')}`], { encoding: 'utf-8' })
  if (plainRun.stdout === 'ok') assert.equal(existsSync(join(dir, 'tt')), true, 'control: without the filter the whiteout rename works')
})

test('seccomp: a command cannot type into the terminal it shares with the person', { skip: rawCalls }, (t) => {
  const { project } = world(t)
  // TIOCSTI on stdin, which is a pipe here: ENOTTY (25) when allowed, EPERM (1) from the filter.
  // 0x5412 is TIOCSTI in asm-generic/ioctls.h on both architectures.
  assert.equal(sh(project, rawCall(syscalls.ioctl, '0, 0x5412, 0')).stdout, '1')
  const plain = spawnSync('sh', ['-c', rawCall(syscalls.ioctl, '0, 0x5412, 0')], { encoding: 'utf-8' })
  assert.equal(plain.stdout, '25', 'control: without the filter the call reaches the terminal check')
})

// The rest of seccomp.rs's deny list, exercised on the real kernel. Arguments are null or bad
// descriptors, so a call that slipped past the filter fails harmlessly instead of doing the thing.
// Several of these (fsmount, fspick, settimeofday, swapon, the x86 port calls, userfaultfd on a
// kernel with vm.unprivileged_userfaultfd=0) also answer EPERM to an unprivileged caller without
// the filter; for those the filter's part is the deny list the Rust unit tests pin, exactly as
// the open_by_handle_at row in docs/threat-model.md says. The others answer a different errno
// without the filter (EINVAL, EFAULT, EBADF, ESRCH, or success), so EPERM here is the filter's.
test('seccomp: the rest of the deny list is refused on the real kernel', { skip: rawCalls }, (t) => {
  const { project } = world(t)
  const EPERM = '1'
  // process_vm_* and kcmp name this process: perl reads `$$` in a syscall argument list as a
  // dereference, so the pid goes through a variable (a 0 pid would be ESRCH, not the outcome
  // the kernel gives a real self-call).
  const selfCall = (number, rest) => `perl -e 'my $p = $$; my $r = syscall(${number}, $p, ${rest}); print $r < 0 ? $!+0 : "ok"'`
  const raw = (name, args) => [name, rawCall(syscalls[name], args)]
  const cases = [
    ['process_vm_readv', selfCall(syscalls.process_vm_readv, '0, 0, 0, 0')],
    ['process_vm_writev', selfCall(syscalls.process_vm_writev, '0, 0, 0, 0')],
    raw('perf_event_open', '0, 0, -1, -1, 0'),
    raw('userfaultfd', '0'),
    raw('umount2', '0, 0'),
    raw('pivot_root', '0, 0, 0, 0'),
    raw('chroot', '0'),
    raw('setns', '-1, 0'),
    raw('open_tree', '-1, 0, 0'),
    raw('move_mount', '-1, 0, -1, 0, 0'),
    raw('fsopen', '0, 0'),
    raw('fsconfig', '-1, 0, 0, 0, 0'),
    raw('fsmount', '-1, 0, 0'),
    raw('fspick', '-1, 0, 0, 0'),
    raw('mount_setattr', '-1, 0, 0, 0'),
    raw('keyctl', '1, 0, 0, 0, 0'),
    raw('add_key', '0, 0, 0, 0'),
    raw('request_key', '0, 0, 0, 0'),
    raw('reboot', '0xfee1dead, 672274793, 0, 0'),
    raw('swapon', '0, 0'),
    raw('swapoff', '0'),
    raw('acct', '0'),
    raw('settimeofday', '0, 0'),
    raw('clock_settime', '0, 0'),
    raw('clock_adjtime', '0, 0'),
    raw('adjtimex', '0'),
    raw('sethostname', '0, 1'),
    raw('setdomainname', '0, 1'),
  ]
  if (syscalls.iopl !== undefined) cases.push(raw('iopl', '3'), raw('ioperm', '0, 1, 1'), raw('modify_ldt', '0, 0, 0'))
  for (const [name, script] of cases) {
    assert.equal(sh(project, script).stdout, EPERM, name)
  }
})

// kcmp compares another process's kernel objects and a pidfd can be made to hand back a
// descriptor (pidfd_getfd) or deliver a signal to a process by number (pidfd_send_signal):
// the same reaching-into-other-processes family as ptrace and process_vm_*, so the filter
// refuses all of them. Without the filter: kcmp of a process against itself is 0, pidfd_open
// of a missing pid is ESRCH (3), and pidfd_getfd / pidfd_send_signal on a bad descriptor is EBADF (9).
test('seccomp: kcmp and the pidfd calls are refused', { skip: rawCalls }, (t) => {
  const { project } = world(t)
  const EPERM = '1'
  const kcmpSelf = `perl -e 'my $p = $$; my $r = syscall(${syscalls.kcmp}, $p, $p, 1, 0, 0); print $r < 0 ? $!+0 : "ok"'`
  assert.equal(sh(project, kcmpSelf).stdout, EPERM, 'kcmp')
  assert.equal(sh(project, rawCall(syscalls.pidfd_open, '999999999, 0')).stdout, EPERM, 'pidfd_open')
  assert.equal(sh(project, rawCall(syscalls.pidfd_getfd, '-1, 0, 0')).stdout, EPERM, 'pidfd_getfd')
  assert.equal(sh(project, rawCall(syscalls.pidfd_send_signal, '-1, 0, 0, 0')).stdout, EPERM, 'pidfd_send_signal')
})

// clone3 takes its flags from a struct in memory, which the filter cannot read, so it answers
// ENOSYS and libc falls back to clone, whose namespace flags the filter does check. Without
// the filter a null struct with size 0 is EINVAL (22).
test('seccomp: clone3 is refused with ENOSYS, so the checked clone path is the one used', { skip: rawCalls }, (t) => {
  const { project } = world(t)
  assert.equal(sh(project, rawCall(syscalls.clone3, '0, 0')).stdout, '38', 'clone3')
  const plain = spawnSync('sh', ['-c', rawCall(syscalls.clone3, '0, 0')], { encoding: 'utf-8' })
  assert.equal(plain.stdout, '22', 'control: without the filter clone3 reaches the kernel')
})

// A netlink socket talks to the kernel's own subsystems (routes, uevents, generic netlink)
// and a packet or raw socket bypasses the transport rules: none of them is a TCP connection
// to an allowlisted host, which is the only network act a confined command has. The filter
// refuses socket() for AF_NETLINK and AF_PACKET and for a SOCK_RAW type in any family. Raw
// and packet sockets also need CAP_NET_RAW, which an unprivileged caller lacks, so the kernel
// refuses those two with or without the filter here; netlink needs no capability and is the
// distinguishing case (it succeeds without the filter). Ordinary stream and datagram sockets
// still work. The syscall's domain and type are its first two arguments, which the filter can
// read; the numbers are AF_NETLINK 16, AF_PACKET 17 and SOCK_RAW 3 on both architectures.
const hasPython = spawnSync('python3', ['-c', ''], { encoding: 'utf-8' }).status === 0
test('seccomp: netlink, packet and raw sockets are refused, ordinary ones are not', { skip: rawCalls || !hasPython }, (t) => {
  const { project } = world(t)
  writeFileSync(join(project, 'probe.py'), `
import socket
for label, fam, typ, proto in [
  ('netlink', 16, 3, 0),
  ('packet', 17, 3, 0),
  ('raw4', 2, 3, 1),
  ('raw6', 10, 3, 58),
  ('tcp', 2, 1, 6),
  ('udp', 2, 2, 0),
  ('unix', 1, 1, 0),
]:
    try:
        socket.socket(fam, typ, proto).close()
        print(label, 0)
    except OSError as e:
        print(label, e.errno)
`)
  const result = sh(project, 'python3 probe.py')
  assert.equal(result.status, 0, result.stderr)
  const seen = new Map(result.stdout.trim().split('\n').map(line => line.split(' ')))
  assert.equal(seen.get('netlink'), '1', 'AF_NETLINK is refused with EPERM')
  assert.equal(seen.get('packet'), '1', 'AF_PACKET is refused with EPERM')
  assert.equal(seen.get('raw4'), '1', 'an IPv4 raw socket is refused with EPERM')
  assert.equal(seen.get('raw6'), '1', 'an IPv6 raw socket is refused with EPERM')
  assert.equal(seen.get('tcp'), '0', 'a TCP socket still works')
  assert.equal(seen.get('udp'), '0', 'a UDP socket still works')
  assert.equal(seen.get('unix'), '0', 'a Unix socket still works')
})

test('a symbolic link can be made in a writable place, and it opens nothing the link\'s target does not already allow', (t) => {
  const { project, outside } = world(t)
  const place = join(outside, 'state')
  mkdirSync(place)
  // The place is granted for writing, as an agent's own state directory is. The secret beside it is not.
  const made = sh(project, `ln -s ${join(outside, 'secret.txt')} ${place}/link && echo made-link; cat ${place}/link 2>&1 | head -1; ln -s ${join(project, 'a.txt')} ${place}/inside && cat ${place}/inside`, ['--allow-write', place])
  assert.match(made.stdout, /made-link/, 'the link can be made')
  assert.match(made.stdout, /Permission denied/, 'but following it to the ungranted secret is refused')
  assert.doesNotMatch(made.stdout, /^outside$/m, 'the secret was not read through the link')
  assert.match(made.stdout, /inside/, 'a link to something that is allowed works')
})
