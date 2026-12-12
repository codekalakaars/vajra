import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SHIM_DIR = '/tmp/vajra-shims'

const LIST_LIMIT = 30

export interface NoticeInput {
  writable: readonly string[]
  creatable?: readonly string[]
  hidden: readonly string[]
  gitCommit?: boolean
  gitLinkedWorktree?: boolean
  nestedGitScan?: boolean
  network?: { mode: 'open' | 'restricted'; allow: readonly string[] }
  agents?: readonly string[]
}

function word(path: string): string {
  const shown = path.length > 120 ? `${path.slice(0, 117)}...` : path
  return JSON.stringify(shown)
}

function list(paths: readonly string[]): string {
  const shown = paths.slice(0, LIST_LIMIT).map(word).join(', ')
  return paths.length > LIST_LIMIT ? `${shown}, and ${paths.length - LIST_LIMIT} more` : shown
}

function networkNotice(network: NoticeInput['network']): string[] {
  if (network?.mode !== 'restricted') return []
  return [
    '',
    'Network:',
    network.allow.length === 0
      ? '- The network is restricted. You can reach no hosts.'
      : `- The network is restricted. You can reach only: ${list(network.allow)}.`,
    '- There is no other route out. A connection to any other host fails because of this policy, not because of an outage.',
    '- Do not try to get around it: no tunnelling, no other proxy, and no alternative DNS or network settings.',
    '- A tool that ignores the proxy environment variables has no route and fails closed. `HTTPS_PROXY` is already set for the tools that read it.',
    '- If you need another host, stop. Say the exact host:443 you needed and what you wanted it for, and ask the user to allow it in the dashboard (the user runs `vajra ui`). They can apply it, and this session will be resumed with your conversation.',
  ]
}

export function buildNotice(input: NoticeInput): string {
  const lines = [
    'VAJRA SANDBOX NOTICE',
    '',
    'You are running inside a Vajra sandbox. It limits which files you can see and change.',
    '',
    'In this project:',
    input.writable.length > 0 ? `- You can write: ${list(input.writable)}.` : (input.creatable ?? []).length > 0 ? '- You cannot change any existing file in the project.' : '- You cannot write anything in the project: it is all read-only.',
    ...((input.creatable ?? []).length > 0 ? [`- You can create new files and folders directly in: ${list(input.creatable ?? [])}. Files that were already there stay read-only, and you cannot delete or rename.`] : []),
    ...(input.hidden.length > 0 ? [`- These do not exist for you: ${list(input.hidden)}.`] : []),
    ...(input.gitCommit ? ['- Git commit mode is opt-in. Git configuration changes and worktree or submodule setup commands are blocked by policy; ask the developer to run them outside this shell. Hidden Git state such as a new .git/commondir or exec commands in a rebase todo is detected after this shell ends, not prevented, so do not plant or leave either behind.'] : []),
    ...(input.gitLinkedWorktree && input.gitCommit ? ['- This project is a linked git worktree with git commit mode on. Add, commit, branch, checkout, tag, stash, merge and rebase work in this worktree, and every branch of the main repository can be moved. Git configuration changes, hooks, and branch/tag deletion are blocked by policy; ask the developer to run them outside this shell.'] : input.gitLinkedWorktree ? ['- This project is a linked git worktree. Read-only git commands (status, diff, log, show) work, but anything that writes under .git (add, commit, branch, checkout, tag) is refused by policy; ask the developer to run it outside this shell.'] : []),
    ...(input.nestedGitScan ? ['- Git metadata in repositories found in writable folders was protected at shell startup. Repositories created later need a shell restart to be protected.'] : []),
    '- Everything else is read-only.',
    ...networkNotice(input.network),
    '',
    'If a command fails with "Read-only file system" or "Permission denied" on a path in the project, or a path you expected is missing, that is this policy working. It is not a broken disk, mount or permission. `mount` showing a read-only drive is part of the same policy.',
    '',
    'Do not try to get around it. Do not use sudo, remount or mount, unshare, chmod or chown, ptrace, or any other trick. Do not copy the project somewhere else, such as /tmp, to edit it there, and do not search for another writable place. None of it will work, and it is not what the user wants.',
    '',
    'If you need to change something you cannot, stop. Say which path you needed and what you wanted to do with it, and ask the user to allow it in the dashboard (the user runs `vajra ui`). They can apply the change, and this session will be resumed with your conversation.',
    '',
  ]
  return lines.join('\n')
}

function finder(program: string): string {
  return `here=$(cd "$(dirname "$0")" && pwd)
real=
old_ifs=$IFS
IFS=:
for dir in $PATH; do
  [ -z "$dir" ] && continue
  [ "$dir" = "$here" ] && continue
  if [ -x "$dir/${program}" ] && [ ! -d "$dir/${program}" ]; then real="$dir/${program}"; break; fi
done
IFS=$old_ifs
[ -n "$real" ] || { echo "vajra: ${program} was not found on PATH" >&2; exit 127; }
`
}

const HEADER = '#!/bin/sh\n# Written by vajra for this session. It starts the real program with a notice about the sandbox.\n'

const LAUNCHERS: Record<string, string> = {
  claude: `${HEADER}${finder('claude')}for a in "$@"; do
  case "$a" in
    --append-system-prompt|--append-system-prompt=*) exec "$real" "$@" ;;
  esac
done
exec "$real" --append-system-prompt "$(cat "$here/notice.md")" "$@"\n`,
  opencode: `${HEADER}${finder('opencode')}if [ -z "\${OPENCODE_CONFIG_CONTENT:-}" ]; then
  OPENCODE_CONFIG_CONTENT="{\\"instructions\\":[\\"$here/notice.md\\"]}"
  export OPENCODE_CONFIG_CONTENT
fi
exec "$real" "$@"\n`,
}

LAUNCHERS.codex = `${HEADER}${finder('codex')}prev=
for a in "$@"; do
  if [ "$prev" = "-c" ]; then
    case "$a" in
      developer_instructions=*) exec "$real" "$@" ;;
    esac
  fi
  prev="$a"
done
exec "$real" -c "developer_instructions=$(cat "$here/codex-instructions")" "$@"\n`

export const LAUNCHED_AGENTS = Object.keys(LAUNCHERS)

/** The notice as a TOML basic string, which is what Codex's `-c` takes. JSON's escapes are TOML's, except that TOML also wants DEL escaped. */
export function tomlString(text: string): string {
  return JSON.stringify(text).replace(/\x7f/g, '\\u007f')
}

export const BLOCKED_COMMANDS = ['sudo', 'doas', 'su', 'mount', 'umount', 'fusermount', 'fusermount3', 'unshare', 'nsenter', 'chroot']

const MOUNT_LISTS = '[ "$#" -eq 0 ] || { [ "$#" -eq 1 ] && { [ "$1" = "-l" ] || [ "$1" = "--help" ] || [ "$1" = "-V" ]; }; }'

function blocker(command: string): string {
  const refuse = `cat "$(dirname "$0")/blocked.txt" >&2\necho "(you ran: ${command} $*)" >&2\nexit 1\n`
  if (command !== 'mount') return `${HEADER}${refuse}`
  return `${HEADER}if ${MOUNT_LISTS}; then\n${finder('mount').replace(/\n$/, '')}\nexec "$real" "$@"\nfi\n${refuse}`
}

const BLOCKED_MESSAGE = [
  'vajra: that command is not available in this sandbox.',
  'This is a Vajra sandbox. A refusal such as "Read-only file system" or "Permission denied" is its policy working, not a fault, and it cannot be worked around.',
  'Do not try sudo, remount, copying the project elsewhere, or another writable path.',
  'Stop, tell the user which path you needed and what you wanted to do, and ask them to allow it in the dashboard (the user runs `vajra ui`). They can apply it and this session will resume.',
  '',
].join('\n')

// The files are read-only, so each is staged and renamed over the old one: a launcher reading it at that moment sees the old text or the new one, never half.
export function refreshNotice(dir: string, input: NoticeInput): void {
  const notice = buildNotice(input)
  for (const [name, text] of [['notice.md', notice], ['codex-instructions', tomlString(notice)]] as const) {
    const staging = join(dir, `.${name}.${process.pid}.tmp`)
    rmSync(staging, { force: true })
    writeFileSync(staging, text, { mode: 0o444, flag: 'wx' })
    renameSync(staging, join(dir, name))
  }
}

export function writeNotice(dir: string, input: NoticeInput): void {
  const notice = buildNotice(input)
  writeFileSync(join(dir, 'notice.md'), notice, { mode: 0o444 })
  writeFileSync(join(dir, 'codex-instructions'), tomlString(notice), { mode: 0o444 })
  writeFileSync(join(dir, 'blocked.txt'), BLOCKED_MESSAGE, { mode: 0o444 })
  const launchers = input.agents === undefined ? LAUNCHERS : Object.fromEntries(Object.entries(LAUNCHERS).filter(([name]) => input.agents!.includes(name)))
  const scripts = { ...launchers, ...Object.fromEntries(BLOCKED_COMMANDS.map(command => [command, blocker(command)])) }
  for (const [name, script] of Object.entries(scripts)) {
    const file = join(dir, name)
    writeFileSync(file, script)
    chmodSync(file, 0o555)
  }
}
