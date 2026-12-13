<!-- Generated from docs/troubleshooting.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Troubleshooting and FAQ

Start every diagnosis with `vajra doctor`: it exits 1 when this machine cannot run Vajra, names the cause and the exact fix under each problem row, and never prints a stack trace. `vajra doctor --json` gives scripts the same rows as structured data (`--json` with `--fix` is a usage error, 125).

On this page

- [Requirements](#requirements)
- [Kernel too old, or no Landlock](#older-kernels)
- [User namespaces disabled (AppArmor)](#user-namespaces)
- [“No trusted bubblewrap” and refused candidates](#bwrap)
- [Common findings](#common)
- [FAQ](#faq)
- [Changelog](#changelog)

## Requirements

| Requirement | Needed | Checked by |
| --- | --- | --- |
| Linux kernel | 6.2 or later, with `landlock` in the active LSMs (`cat /sys/kernel/security/lsm`) — Landlock ABI 3. | Every confined start; `vajra doctor` reports it and exits 1 below the floor. |
| bubblewrap | Installed and able to build the view here. No version floor is enforced; only 0.9.0 has been measured. | `vajra doctor` probes the safely resolved `bwrap` (see below). |
| User namespaces | Allowed for `bwrap`. On Ubuntu 24.04+ with `kernel.apparmor_restrict_unprivileged_userns=1`, `bwrap` needs an AppArmor profile. | `vajra doctor --fix` offers the narrow profile for that cause. |
| Node | 22 or later to run the installed CLI. Building from a checkout additionally needs pnpm and a Rust toolchain. | Before anything else loads; an older Node is refused at 125 naming the version found. |
| User | A normal (non-root) account. A confined start as root (uid 0) is refused at 125. | Every confined start; `vajra doctor`’s User row reports it. |
| Architecture | Linux with glibc on x86_64 (primary tested platform) or arm64. No Windows, musl or other-architecture build. | On an unsupported platform the CLI refuses to start (125) before loading the native addon. |

Distributions move their default kernels, and some ship kernels without Landlock in the active modules — always check with `vajra doctor` rather than trusting a table.

## Kernel too old, or no Landlock

Vajra **refuses** below Landlock ABI 3, before creating a proxy, cache or agent state folder, and exits 125 — because before ABI 3 a process that may read a file can still empty it with `truncate(2)`, so a “read-only” project would not truly be read-only.

- A kernel with no Landlock at all is refused with no way around it.
- For a partly-enforcing kernel (ABI 1–2) only, `VAJRA_ALLOW_DEGRADED=1` in the environment of the `vajra` command opts in to running with a loud `DEGRADED SANDBOX` warning naming what is not enforced (on ABI 2 and below, truncating files; on ABI 1 also moving files between directories).
- It is deliberately not a `.vajra.json` key: accepting a weaker sandbox is the starter’s decision, never the project’s.
- Above the floor, `vajra doctor`’s Sockets row lists each newer Landlock feature and whether Vajra uses it — of the above-floor features, only ABI 6 abstract-unix-socket scoping (Linux 6.12+) is turned on.

## User namespaces disabled (AppArmor)

On Ubuntu 24.04 and later, AppArmor can block bubblewrap from creating user namespaces. Run:

```
vajra doctor --fix
```

It shows the exact repair — a narrow AppArmor profile that allows only `bwrap` — asks before running each command (some use `sudo`), and checks again afterwards.

- It changes nothing without a yes; with no terminal it asks nothing and runs nothing.
- Only the kernel/bubblewrap problems have repairs `--fix` runs for you: setup rows are reported with their exact fixes, and if only setup rows are problems, `--fix` says there is nothing it can run and still exits 1.
- Two rows never fail `doctor`: Recording, when exec tracing cannot start here (sessions then run without recording commands, confinement unchanged), and Dashboard, when a session’s control socket path would exceed about 100 bytes (shorten `XDG_STATE_HOME`; the dashboard then cannot control sessions — they still run).

## “No trusted bubblewrap” and refused candidates

`bwrap` builds the whole view, so Vajra never trusts the first `bwrap` on `PATH` — a repository’s `node_modules/.bin` or a direnv `PATH_add` could otherwise put the project’s own program first.

- Resolution order: the `VAJRA_BWRAP` pin (absolute path in the outer environment only, never from a project file; a refused pin refuses the launch instead of falling back), then system locations, then `PATH` entries.
- A candidate is refused when its real path is inside the project, it is not owned by root or by you, it is group- or world-writable, or an ancestor directory is writable by other users (a sticky directory such as `/tmp` is exempt).
- When only refused candidates exist, a launch refuses at 125 naming the refused path, why, and the fix — install bubblewrap from your distribution’s package manager, remove the refused `PATH` entry, or unset `VAJRA_BWRAP`.
- `vajra doctor`’s Bubblewrap row says the same instead of “not installed”, and `--fix` runs nothing for it.
- User-owned installs outside the project (such as `~/.local/bin` or a nix profile) pass, because you put them there.

## Common findings

- **Project refused (125):** the project is the home directory, a parent of it, `/`, or a system directory. Move into a project folder inside home, or — for home itself only — pass `--allow-home-project` (with a warning; then make sure the state directory is outside the project, for example by setting `XDG_STATE_HOME`).
- **Root start refused (125):** a confined start as uid 0 is refused so state is never created root-owned. `VAJRA_ALLOW_ROOT=1` opts in for a disposable root container only.
- **Host refused:** check with `vajra why <host>:443`, allow it live in the dashboard, or add it everywhere with `vajra config set <agent> network.allow <host>:443`. A tool that ignores proxy variables fails closed by design — it has no route out at all.
- **Path refused:** `vajra why <path>` names the deciding rule and the fix (a `.vajra.json` right, or a user-config `grants` entry outside the project). Rules Landlock cannot express exactly — a right taken away below a granted folder, `delete` on one file, a hidden name inside a writable folder — are refused at startup, never loosened: restructure the grant instead.
- **Session shows `stale` in `vajra status`:** its outer process is gone (crashed, or killed so no end mark was written). It is history, not running; `vajra stop` reports and skips it without signalling anything.
- **`changed` rules marker:** the `.vajra.json` on disk differs from the rules the session started with. Run `vajra restart` (or Apply in the dashboard) to apply them; the agent is resumed.
- **Kernel limits not active:** automatic cgroup2 limits need a delegated, writable, user-owned parent.

  - `vajra doctor`’s Cgroups row says `auto: unavailable (<reason>; fix)` — info-only; sessions run on the polling guards either way.
  - Name a parent with `--cgroup-dir` only if every limit must be kernel-enforced (it then refuses, 125, when one cannot be applied).
- **Tracer could not start:** the session runs untraced with one stderr line and the record says so (`sources.exec`/`sources.files` false). Confinement is unchanged; only recording is missing.

## FAQ

### Is Vajra a virtual machine or a container?

Neither. It runs on the same kernel and user account, using a bubblewrap filesystem view, Landlock file rules, a seccomp filter and a private network namespace. That is enough to enforce the boundary it promises, and it is also why kernel exploits and a malicious developer are outside its scope — see [Threat model and limits](threat-model.md).

### Can the agent still send my code somewhere?

To hosts on the allowlist, yes — that is what an allowed host is. The restricted default is deliberately small (the agent’s model API and your project’s registries), every other destination is refused and named, and the activity record shows hosts reached and refused. Open mode removes that boundary entirely.

### Can it install packages?

Yes, for the registries of the ecosystems found in the project: the restricted default already includes them, and tools that honour the proxy variables Vajra sets can use them. A registry that is not in the default is refused by name until you allow it or learn it with `--learn-network`.

### What about commands that are not agents?

`vajra run -- <command>` confines any command, and the plain shell confines everything you start inside it. With no agent granted, such a command gets no agent state and no agent hosts — only the project registries in the default network.

### Why can one agent in the plain shell read another’s login?

Because the plain shell grants every installed agent by default, so it works with no tweaking. Scope it with `--agent <list>`, or use the direct form (`vajra claude`) which grants only that one agent’s state.

### Can rights change without restarting the session?

Only network additions: Allow takes effect on the next attempt with no restart. Removals and mode switches are written to `.vajra.json` but apply at **Apply and restart shell** (or `vajra restart`); rights and Git edits are staged in the dashboard and apply when the reviewed batch is saved and the shell restarts, which resumes the agent with its continue option.

## Changelog

Vajra’s first release is not published yet, so there is no changelog to link to. When one exists, fill `changelogUrl` in `assets/site-config.js` and this link follows it:

[Changelog placeholder](#)
