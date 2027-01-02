# Command reference

Every command, option and exit code. New to Vajra? Start with the
[quick start](quickstart.md). The policy format is in
[project-policy.md](project-policy.md).

On a terminal, long lines wrap to its width with a hanging indent, and
lists of sessions print as labelled blocks when a table cannot fit.
Piped to a file or another program, output is unwrapped and stable:
one logical line per row, with aligned columns where the command
prints a table. JSON output is unchanged either way.

**Jump to:** [run](#vajra-run) · [init](#vajra-init) · [doctor](#vajra-doctor) ·
[why](#vajra-why) · [config](#vajra-config) · [activity](#vajra-activity) ·
[status and stop](#vajra-status-and-vajra-stop) · [ui](#vajra-ui) ·
[restart](#vajra-restart) · [undo](#vajra-undo) · [trust](#vajra-trust) ·
[bugreport](#vajra-bugreport)

## Commands

| Command | What it does |
|---------|--------------|
| `vajra` | Open a confined shell in this project |
| `vajra claude`, `vajra opencode`, `vajra codex` | Start that agent, confined, with only its own state |
| `vajra run -- <command> [args...]` | Run one command confined |
| `vajra init` | Propose a policy; print (`--print`) or export (`--json`) it, or explicitly write a compatibility `.vajra.json` (`--yes`) |
| `vajra doctor` | Check whether this machine can run Vajra |
| `vajra why [--session <session>] [--project <dir>] [--op <operation>] [--agent <list>] [--network open\|restricted] [--json] <path\|host:port>` | Explain what an agent could do with a path or host, optionally for a running session or one operation |
| `vajra config path\|show\|validate\|set\|unset` | See and change your own [configuration](user-config.md) |
| `vajra settings list\|set\|clear\|history` | See and change the [defaults](settings.md) new sessions start with, for one project or for every project |
| `vajra activity list\|show\|suggest\|tail\|export\|prune` | See what past sessions did ([activity.md](activity.md)) |
| `vajra session permissions [session] [--json]` | Show what one session was allowed to do (see [Session permissions](#session-permissions)) |
| `vajra status [--json]` | List running sessions |
| `vajra stop <session\|all> [--force]` | Stop sessions |
| `vajra ui [--port <n>] [--open] [--new] [--stop] [--foreground]` | Run the [dashboard](dashboard.md) |
| `vajra helper-login [--device\|--status\|--remove]` | Sign in once for all [Codex helpers](#handing-a-task-to-a-helper), see whether there is a sign-in, or remove it |
| `vajra restart [session]` | Restart a session with its pending rules and resume its agent |
| `vajra undo [--list] [--steps <n>] [--yes]` | Restore an earlier compatibility `.vajra.json` from a legacy file write (file management; sessions and the dashboard never write it) |
| `vajra trust` | Manage the legacy trust record for a checkout `.vajra.json` (never read at launch, so never used to authorise one) |
| `vajra bugreport` | Write a support report |
| `vajra completion <bash\|zsh\|fish>` | Print a shell completion script |

`vajra --version` prints the version.

## Shell completion

```bash
vajra completion bash >> ~/.bashrc
vajra completion zsh > "${fpath[1]}/_vajra"   # then restart the shell
vajra completion fish > ~/.config/fish/completions/vajra.fish
```

The script covers subcommands, agent names and flags, and is generated from the
same command tree the CLI parses. A missing or unknown shell exits 125.

The manual page comes from the same tree: `man -l packages/vajra/man/vajra.1`,
or pipe `vajra manpage` to `man -l -`. The npm package installs it.

### Options for running under another program

These are the session options. They work on `vajra`, on `vajra run` (before the
`--`) and before an agent name (`vajra --no-browser claude`). A bad value prints the
reason and usage, exits 125 and starts nothing. An option given both before and
after `run` takes the value after `run`.

**What runs, and where**

| Option | Effect |
|--------|--------|
| `--project <path>` | Project root, instead of the current directory (the default). A checkout `.vajra.json` in either place is not read. |
| `--name <label>` | Session name (1 to 40 printable characters) |
| `--agent <list>` | Which agents' state to grant: names, `all` or `none` |
| `--preset <balanced\|review>` | In-memory policy for this run: `balanced` (the default) or `review` (read-only); cannot be combined with `--policy` |
| `--allow-home-project` | Accept `$HOME` itself as the project |
| `--allow-unscrubbed-git-config` | Show git config with its credentials |
| `--git commit` | This run only: allow writes under `.git` (add, commit, branch); config, hooks and protected pieces stay read-only. The only accepted value |
| `--no-notice` | Do not tell the agent it is sandboxed |

**Output and browser**

| Option | Effect |
|--------|--------|
| `--headless` | No dashboard, browser or restart loop; run once. Also `VAJRA_HEADLESS=1`. Wins over `--open` |
| `--verbose` | Print detailed startup lines |
| `--summary` | Print what changed and what was refused at the end |
| `--open` | Open the dashboard in a browser: start it if needed and open one tab for this command even if a tab is already watching, also under `VAJRA_DASHBOARD=0` or without a terminal. `--no-browser` still wins; `--headless` turns it off |
| `--no-browser` | Open no browser tab at all (the dashboard still starts) |

**Permissions for this session**

| Option | Effect |
|--------|--------|
| `--allow-edit <path>` | Let this session edit in a folder with any tool: change, create, replace and delete files there. A single file can be changed, not deleted (repeatable) |
| `--allow-write <path>` | Let this session write to a path in the project, without deleting or replacing files there (repeatable) |
| `--allow-delete <path>` | Let this session delete in a path in the project (repeatable) |
| `--deny-read <path>` | Hide a path in the project from this session (repeatable). With the default policy, hiding a name at the top of the project also takes away making new files there |
| `--block-command <rule>` | Refuse a command in this session, such as `terraform` or `"npm publish"` (repeatable; [command rules](command-rules.md)) |
| `--allow-command <rule>` | Allow a command a rule blocks, written as the rule is (repeatable) |
| `--permissions-from <session>` | Reuse another session's path grants above, from this project only |
| `--policy <path>` | Apply this policy file for one session only: a regular file (not a link) of at most 1 MiB, read once as a snapshot. Passing the flag is your consent; the file's keys apply as given (no floor, no trust prompt, no historical record), keys it omits fall back to your configuration and the defaults, and the source and SHA-256 are recorded with the session. Cannot be combined with `--preset` |

**Network**

| Option | Effect |
|--------|--------|
| `--network <open\|restricted>` | This run's network; `restricted` is the default |
| `--learn-network` | Let port 443 through and list the hosts used |
| `--allow-loopback <port>` | Let the shell reach a host loopback port |
| `--allow-parent-loopback` | Also allow the ports of the program that started Vajra |
| `--publish <port>` | Let the host reach a server inside the shell |
| `--stop-with-parent` | End the session when the starting program exits |

**Limits**

| Option | Effect |
|--------|--------|
| `--max-processes <n>` | Stop the session past this many processes |
| `--max-disk <size>` | Stop it once a check finds it wrote more than this (on by default) |
| `--max-memory <size>` | Memory limit for the whole session |
| `--max-cpu <cores>` | CPU limit for the whole session |
| `--overload-grace <seconds>` | How long a limit must be exceeded (default 60) |
| `--no-overload-guard` | Turn overload protection off |
| `--cgroup-dir <path>` | Enforce limits in the kernel under this cgroup |
| `--no-cgroup` | Do not use kernel (cgroup) limits |

**Recording**

| Option | Effect |
|--------|--------|
| `--trace` | Record commands and file writes |
| `--trace-exec` | Record commands only |
| `--trace-reads` | Also record file reads (implies `--trace`) |
| `--no-trace` | Record neither |
| `--learn` | Run as usual, then propose file rights |
| `--learn-write` | With `--learn`, write those rights to a compatibility `.vajra.json` (legacy export; not read at launch) |

**Clipboard**

| Option | Effect |
|--------|--------|
| `--delegate <file>` | Experimental: let Claude, OpenCode or Codex hand tasks to confined helpers, within [the limits in this file](#handing-a-task-to-a-helper) |
| `--clipboard-images` | Let this session receive an image you copy ([off by default](#pasting-an-image)) |
| `--no-clipboard-images` | Do not let it, whatever your defaults say |

### Option details

**Clipboard images.** On by default in an interactive session. Copy an image
(a screenshot, or from a browser) and paste in the agent as usual: Claude Code's
Ctrl+V works, because the shell's `xclip` and `wl-paste` ask Vajra instead of a
display. For Codex, OpenCode and other agents, say that you copied an image; the
notice tells the agent to run `vajra-paste`, which prints the path of a copy it
can read. See [Pasting an image](#pasting-an-image).

**Session permissions.** A checkout `.vajra.json` is never read at launch.
`--allow-write`, `--allow-delete` and `--deny-read` give this one session a
right on top of the preset/configuration policy. `--allow-edit` is short for
`--allow-write` and, on a folder, `--allow-delete`, and is recorded as those
two: most editors and agents save by renaming a new file over the old one, which
needs both. A file inside that also has a rule of its own can still only be
changed in place. Paths are relative to the
project; a folder gets a trailing `/`. They go through the same checks as a
policy file, so a right the kernel cannot express exactly (such as deleting one
file and not those beside it) is refused at startup, never loosened. Nothing is written to any
checkout file and the next session starts without them. The result is recorded
(see [Session permissions](#session-permissions)); each start, dashboard restart
and live host addition appends a revision. `--permissions-from` takes
only those three grants from an earlier session of the same project and adds
the ones you type; your configuration and the network are worked out again,
and a session from another project is refused.

**Policy file for one run.** `--policy <path>` applies a named policy file
(for example a reviewed `.vajra.json` you saved out of a checkout, or
`vajra init --json` output) to this session only, and `--policy` cannot be
combined with `--preset` (exit 125). The path is relative to the host's current
directory; it must be a regular file, not a symbolic link, of at most 1 MiB.
It is read once, validated like any session policy, and passed as one snapshot
to both the outer view and the inner guard, so a later edit on disk changes
nothing for this session, including on a restart. Naming it on the command
line is the consent — there is no trust prompt and no historical trust record
is consulted. Its stated keys are applied as given (your configuration does not
floor them); keys it omits fall back to your configuration and the built-in
defaults. The source, the file's SHA-256 and the snapshot's rules are recorded
with the session's permissions, so `vajra session permissions` and
`vajra why --session` can name and explain them. A rule the kernel cannot
express exactly is refused at startup, never loosened.

**Project.** Vajra refuses `$HOME`, a parent of it, `/`, and system directories
(`/usr`, `/etc`, `/var`, `/bin`, `/sbin`, `/lib*`, `/opt`, `/proc`, `/sys`,
`/dev`, `/run`, `/tmp` itself), exit 125, with symlinks and bind mounts
resolved. A folder inside home, such as `~/code/app`, is fine.
`--allow-home-project` accepts only home itself; you must then set
`XDG_STATE_HOME` outside it. The path must be an existing directory; the command
starts in the current directory if it is inside the project.

**Name.** Shown in `vajra status`, activity records and the shell prompt, and
accepted wherever a session id is. Default: `<agent-or-shell>@<folder>`.

**Preset.** `balanced` is the default in-memory policy: the `vajra init`
proposal (filtered environment, restricted network, detected secrets hidden,
no write or delete anywhere, and create at the project root unless a hidden
secret sits directly in that root). `review` is read-only, including no root
create; it has no `env` key, so without an `env` setting in your configuration
it passes your environment through (with the warning naming secret-looking
variables). Nothing is written, and a checkout `.vajra.json` never wins over
it. An explicit `--preset` beats your configuration's `preset` for that run,
and cannot be combined with `--policy`.

**Git config.** By default credentials (URL userinfo, auth headers,
secret-named keys, inline helpers) are removed from the copy the shell sees. A
config file that cannot be parsed refuses the start (125) unless you pass the
flag. See [git-access.md](git-access.md).

**Git commit mode.** `--git commit` turns commit mode on for this run only,
whatever a policy file passed with `--policy` or your configuration says;
nothing is written. It is the developer's own typed choice, like
`--network open`. Config, hooks and the other protected pieces stay read-only,
and the same startup refusals apply as with `"git": "commit"` in a policy file
(for example, no `.git` directory refuses the start). The other ways to allow
commits are a `"git": "commit"` in a file you pass with `--policy <path>` for
one run, and the dashboard's Git mode, which restarts the running session
with it. A checkout `.vajra.json`'s `"git"` key alone does nothing.
See [git-access.md](git-access.md).

**Headless.** Stdout carries only the command's output. SIGINT, SIGTERM and
SIGHUP are forwarded; a signal *n* exits 128+*n*. Confinement is unchanged.
Headless means no dashboard or browser at all, so it wins over `--open`:
`--headless --open` starts no dashboard and opens nothing.

**Open.** `--open` on a session asks for the dashboard in a browser: it
starts if needed (even under `VAJRA_DASHBOARD=0` or with no terminal) and
opens exactly one tab for that command, even if a tab is already watching.
Without `--open`, an automatic start leaves a dashboard that a tab is already
watching alone but says so in one line, `vajra: dashboard already open in a
browser tab (vajra ui --open for another)`, so a reused dashboard does not
look like a failed start. The token address is still never printed at session
start; if the browser cannot be opened, the session says to run `vajra ui` for
the address. `--no-browser` wins over `--open` and prints none of these lines.

**Network.** `restricted` allows only the agent's model API and the registries
of what the project uses. `open` shares the host network and warns. The flag
beats the session policy for that run; otherwise the preset (or your
configuration, or an imported policy's `network` key) decides. See
[network-policy.md](network-policy.md).

- `--learn-network` keeps the other proxy checks: port 443 only, no IP literals,
  no private addresses. It is not a restricted network.
- `--allow-loopback`, `--allow-parent-loopback` and `--publish` apply to a
  restricted network only, and the first two keep the IPv4 or IPv6 family
  exactly (`'[::1]:<port>'` for IPv6). `--publish` listens on loopback only; a
  port in use is a refusal.
- `--stop-with-parent` is checked every 0.5 s (SIGTERM, then SIGKILL after 5 s)
  and is implied by `--allow-parent-loopback`.

**Limits.** A session that trips one is stopped with exit 124. They are
checked by polling (processes every 2 s, disk every 10 s), so a fast burst can
overshoot.

- The disk cap defaults to half the free space at start, at least 1 GiB.
  `--max-disk 0` turns it off. Sessions running together also share a total cap.
- There is no polling process limit unless you set one; `0` turns limits off.
- Where a delegated cgroup2 parent exists, kernel limits apply automatically. The kernel
  then refuses the process past `--max-processes` ("Cannot fork") instead of stopping
  the session, which goes on and ends with its own exit code, not 124.
- A burst of writing that ends, and is cleaned up, between two disk checks is not seen.
  With `--cgroup-dir`, a parent that cannot apply them refuses the start (125).
- A limit flag beats everything for that run. Your configuration overrides
  the preset's limits; where it sets none, the built-in defaults apply. A
  policy file passed with `--policy` supplies the keys it states as given and
  takes omitted keys from your configuration and the defaults; its
  `overload.enabled: false` is still ignored unless you disabled the guard
  yourself.

Details: [overload.md](overload.md) and
[project-policy.md](project-policy.md#the-limits-key).

**Recording.** Interactive sessions record commands by default; headless ones
record nothing without a trace flag. Tracing only observes and cannot allow
anything. If it cannot start, the session runs untraced and says so. Full
tracing costs about 0.2 ms per file write. See
[activity-trace.md](activity-trace.md).

**Learn mode** loosens nothing, and reports secret and outside-project paths
without proposing them. `--learn-write` writes a compatibility `.vajra.json`,
which is not read at launch; pass it with `--policy` for one run. `vajra undo`
reverts what it wrote (legacy file management). See [learn.md](learn.md).

**Notice.** Without `--no-notice`, Vajra's launchers tell Claude, OpenCode and
Codex they are sandboxed; an instruction you pass yourself is left alone.

## `vajra` and the direct agent commands

`vajra` starts `$SHELL` (or `/bin/sh`) inside the sandbox, without your startup
files, with the prompt `vajra(<name>):\w\$ `.

`vajra claude` is short for `vajra run --agent claude -- claude`. Everything
after the agent name goes to the agent unchanged, with one exception:
OpenCode always gets `--standalone` where it accepts it (its own private
server inside the sandbox, never the background server outside), and
`--server`, which would run it on a server outside the sandbox, is refused
with exit 125. See [agents.md](agents.md).

**Startup output.** One line names the project, policy, writable paths, hidden
files, environment mode and network. In a Git repository without commit mode
it also says Git is read-only and commits are blocked, and how the developer
can enable commit mode. After it come only warnings that matter.
`--verbose` prints the details instead. A terminal session may first say the
dashboard opened, was already open in a tab, moved to another port, or did not
start.

**Which agent state is granted**

| You run | Agent state |
|---------|-------------|
| `vajra <agent>`, or `run` of a command named `claude`, `opencode`, `codex` | That agent |
| `--agent <list>` | Exactly those |
| `--agent all` | All, with a warning; nothing is created |
| `--agent none` | None |
| `vajra` (no `--agent`) | Installed agents, or all if none is detected |
| Any other command or shell | None |

Two or more agents in one shell can read each other's logins. The paths each one
gets are in [agents.md](agents.md).

A run that resolves exactly one agent creates its missing state directories
(mode 0700, never a file or through a link). A relative directory override is
ignored with a warning.

## Environment variables at startup

The shell's environment is built from yours, the policy's `env` key and Vajra's
own variables. Values are never printed.

| Mode | What passes |
|------|-------------|
| Filtered (balanced default) | A base set, the granted agents' variables, and what `allow` names |
| Passthrough (a policy that omits `env`, including `--preset review` with no configured `env`) | Everything except `deny`; secret-looking names are warned about |

### The dashboard at a terminal (`VAJRA_DASHBOARD`, `VAJRA_DASHBOARD_PORT`)

- `VAJRA_DASHBOARD=0` stops a terminal session starting the dashboard
  automatically. An explicit session `--open` still starts it and opens a tab.
- When a dashboard left running already has a tab watching it, the session
  does not open another; it says `vajra: dashboard already open in a browser
  tab (vajra ui --open for another)` instead of staying silent. `vajra ui
  --open` opens another tab on the running dashboard, signed in.
- `VAJRA_DASHBOARD_PORT` is the port it tries first (default 7717; an invalid
  value is ignored). `vajra ui --port` wins over it.

See [`vajra ui`](#vajra-ui).

### Which bubblewrap is used (`VAJRA_BWRAP`)

Vajra does not trust the first `bwrap` on `PATH`, which a repository could plant
there. It tries the `VAJRA_BWRAP` pin, then the system locations (such as
`/usr/bin/bwrap`), then `PATH`, and refuses one that is inside the project,
owned by another user, or writable by others.

`VAJRA_BWRAP=<absolute path>` pins one. It is read only from your environment
and is validated the same way; a bad pin refuses the start. See
[support.md](support.md#which-bubblewrap-vajra-runs).

### Startup timings (`VAJRA_TIMING=1`)

Prints one `vajra-timing:` line per startup phase to stderr. To measure whole
runs:

```bash
node packages/vajra/scripts/bench-startup.mjs --timing
```

`VAJRA_NO_COMPILE_CACHE=1` turns off Node's compile cache. See
[performance.md](performance.md).

## Kernel support

| Situation | Result |
|-----------|--------|
| Landlock ABI 3 (Linux 6.2+) | Runs |
| Older ABI | Refused (125), unless `VAJRA_ALLOW_DEGRADED=1`, which warns |
| No Landlock | Always refused |
| Running as root | Refused, unless `VAJRA_ALLOW_ROOT=1` |
| Not Linux, or Node older than 22 | Refused |

`VAJRA_TEST_LANDLOCK_ABI=<n>` lowers the detected ABI, for tests. See
[support.md](support.md).

## `vajra run`

```
vajra run [options] -- <command> [args...]
```

Takes the session options above, including `--agent <list|all|none>`. Stdin,
stdout and stderr are inherited; Vajra's own messages go to stderr.

The exit code is the command's own, except:

| Exit code | Meaning |
|-----------|---------|
| 124 | A limit or overload protection stopped the session |
| 125 | Vajra refused to start, or did not understand the command line |
| 126 | The command was found but could not be executed |
| 127 | The command was not found |
| 128+*n* | Killed by signal *n* |

**Rules for the command line**

- An unknown option before `--` is an error. After `--`, everything belongs to
  the command.
- For `vajra <agent>`, unknown flags pass to the agent; Vajra's own go first.
- Repeating a single-value option keeps the last one; `--allow-loopback` and
  `--publish` add up.
- `--help` before `--` prints help and exits 0.
- A command that changes anything refuses (125) when `HOME` is unset.

## `vajra init`

Inspects the project and prints the detected ecosystems, each proposed right
with its reason, and the risks. The preferred outputs write nothing:
`--print` shows the proposal and `--json` prints it as a policy-file body you
can save and pass for one run with `--policy <path>`. `--print` and `--json`
each cannot be combined with `--yes` or with each other (exit 125). Writing
`.vajra.json` is an explicit compatibility step only (after a yes, or `--yes`
without asking): a checkout `.vajra.json` is not read at launch.

| Option | Effect |
|--------|--------|
| `--print` | Show the proposal, write nothing |
| `--json` | Print the proposal as JSON, write nothing |
| `--yes` | Write `.vajra.json` without asking (required with no terminal) |
| `--force` | Replace an existing `.vajra.json` |
| `--git commit` | Allow commits (the only accepted value) |
| `--create-output-dirs` | Create missing build output folders |

**What it proposes**

- **No write or delete anywhere.** Every existing file and folder is
  read-only, and only the project root can create new names. When a hidden
  secret sits directly in the root (such as `.env` or a root `*.pem`/`*.key`),
  root create is disabled too and startup says so. At a terminal `vajra init`
  lists the top-level folders and asks which to make writable (by number or
  name) before it asks to write. `--yes`, `--print` and `--json` never ask.
- A restricted network with the presets of installed agents and the project's
  registries.
- A filtered environment.
- `.env` files (not the `.example` ones), `secrets/` folders and root
  `*.pem`/`*.key` files hidden. A folder holding a hidden file cannot be made
  writable as a whole, and a hidden file at the root stops new names being
  created at the root while it is there. The proposal names the hidden file
  and says to move it into a folder hidden as a whole (such as `secrets/`)
  or remove it.

Without `--force` an existing file is kept and the differences printed; the
file it writes is a compatibility export, not a launch input. With no
terminal and no `--yes` (and no `--print` or `--json`) it exits 1.

`--create-output-dirs` creates only build folders (such as `dist` or `target`)
and adds write and delete for the ones it creates. With `--print` it lists
what would be created and writes nothing; `--json` prints the proposal alone.
It never creates `node_modules`, `venv`, `vendor` or dot folders, and never
goes through a link.

## `vajra doctor`

Checks the whole setup and prints one row per check.

```
Vajra doctor

  ✔  Kernel         6.8.0-136-generic (linux)
  ✔  Landlock       enforced (ABI 4)
  ✔  Bubblewrap     works (/usr/bin/bwrap)
  ℹ  opencode       not installed (no opencode on PATH)
  …
ok: Vajra can run on this machine.
```

Row text aligns in one column (padded to the longest row name, which is
why the sample's column sits where it does). On a terminal a long row
wraps under that column.

A row is `ok`, `problem` (✘, with the cause and fix) or `info` (ℹ).

| Row | Checks |
|-----|--------|
| Kernel, Landlock, Bubblewrap, Network | The kernel and sandbox basics |
| Sockets | Whether open-network shells can reach desktop sockets |
| Config | Your user configuration is valid |
| Restricted | A real restricted run starts |
| Recording | Commands can be recorded (info only) |
| Overload guard, Cgroups | Which limits apply |
| claude, opencode, codex | Installed, version, state folder |
| Plain shell | Which agents `vajra` would grant |
| Project file | Not reported: a checkout `.vajra.json` here is never read at launch |
| Activity, Dashboard | State folders are private; socket path fits |

It changes nothing, makes no outside network call, and never runs an agent or
`bwrap` found inside the project.

`vajra doctor --fix` shows the commands that would repair kernel and bubblewrap
problems and asks before running them (some use `sudo`). With no terminal it
runs nothing.

| Exit code | Meaning |
|-----------|---------|
| 0 | Vajra can run here |
| 1 | It cannot, or a row is a problem |
| 125 | Bad options (`--json` with `--fix`) |

### `vajra doctor --json`

The same checklist as JSON. Rows keep a fixed order and keys:

```json
{
  "ready": true,
  "enforced": true,
  "kernel": "6.8.0-136-generic",
  "platform": "linux",
  "landlockAbi": 4,
  "rows": [
    { "id": "kernel", "name": "Kernel", "status": "ok", "text": "6.8.0-136-generic (linux)",
      "detail": null, "fix": null, "data": { "kernel": "6.8.0-136-generic", "platform": "linux" } }
  ],
  "problems": []
}
```

`status` is `ok`, `problem` or `info`. `ready` is true when there are no
problems. Each row's `data` holds that check's own values.

## `vajra bugreport`

```
vajra bugreport [--session <session>] [--output <file>] [--json]
```

Writes one Markdown file (mode 0600, never overwriting) to attach to an issue.
It holds system details, the doctor rows, a fresh launch's policy source and
limits, and one session (the last, or `--session`) with its recorded permission
revisions. Paths, user and host names and secrets are replaced, and no file
contents are included. **Read it before sharing it.** It starts no session,
and notes anything it could not gather.

| Exit code | Meaning |
|-----------|---------|
| 0 | Written |
| 1 | Could not write the file |
| 125 | Bad options |

## `vajra why`

```
vajra why [--session <session>] [--project <dir>] [--op <operation>] [--agent <list>] [--network open|restricted] [--json] <path>
vajra why [--session <session>] [--project <dir>] [--op <operation>] [--agent <list>] [--network open|restricted] [--json] <host>:<port>
vajra why [--session <session>] [--project <dir>] [--agent <list>] [--json] --command <command>
```

Answers without starting a session, using the same policy a real start would
(the current directory or `--project`, the preset and your configuration; a
checkout `.vajra.json` is not read).

- **A path:** whether it is visible, readable and writable, and which rule
  decided. Answers for paths outside the project are wrong in two cases: with a
  `bin` folder under home on `PATH` it over-reports, and it calls `~/.rustup`
  not granted although a session can read it.
- **A host:** allowed or refused, what allowed it, and how to add it.
- **`--command <command>`:** whether a [command rule](command-rules.md) refuses
  this command, which rule, and how to allow it. Quote it as one plain command.
- **`--op <operation>`** (the long spelling is accepted too): check one operation instead of plain readability —
  `read`, `write`, `create`, `delete` or `execute` for a path, `connect` for a
  host. The verdict evaluates Vajra's policy. Ordinary filesystem permissions,
  executable file format and other operating-system checks still apply.
  Exit 0 then means that operation is allowed by the policy; a refusal prints the
  deciding rule and a `fix:` line saying what to change, plus the `vajra why`
  command to re-check afterwards. A fresh-launch fix names the session policy
  options (`--allow-write`, `--allow-delete` or `--deny-read`,
  `--permissions-from`, a policy file passed with `--policy`, or a dashboard
  draft restarted into a running session) or a configuration grant outside the
  project. A file operation on a host, or `connect` on a path, is a usage
  error. For a path under `.git` the fix never names a path entry (the loader
  refuses those): it names git commit mode — the dashboard's Git mode,
  `--git commit` for a run, or a policy file with `"git": "commit"` passed
  with `--policy` — except for protected pieces such as config and hooks,
  which stay read-only in both modes.
- **`--project <dir>`:** answer offline for that project instead of the
  current directory, from anywhere. Relative targets are read in that project
  (or in the current subdirectory of it).
- **`--session <session>`:** answer for a named running session (an id, its
  name, or a unique prefix, as in `vajra status`) instead of a fresh launch,
  from any directory. The session's own project is used. For a session with a
  recorded permissions snapshot (current sessions), the answer is computed
  from that validated snapshot and its recorded network allowlist and kernel
  grants, not from current settings or any checkout file; it reports the
  revision it used. An older session recorded without a full policy falls
  back to an estimate from current settings, reports path and restricted
  network verdicts it cannot confirm as unknown (exit 1), and says so. If a
  recorded snapshot no longer validates against the project (a named path was
  removed or changed type), the answer falls back to an estimate with a note.
  The answer also reports whether `.vajra.json` on disk changed since the
  session started when a hash is available, without using it. A learning
  session (`--learn-network`) allows every host on port 443 only. An ended or
  stale session is refused: use `--project` for a fresh-launch answer, or
  `vajra session permissions <session>` for what that session was allowed.
  `--session` cannot be combined with `--agent` or `--network`; `--project`
  with it must name the session's own project.

Without `--op` and `--session` the answer is unchanged: exit 0 means allowed
or visible (for a path, readable), and `--json` gives the same answer with
the same stable keys. With either option, `--json` adds `operation`,
`deletable` and `fix` for a path (`operation` and `fix` for a host), and a
`session` object (id, pid, project, recorded agent and whether it is certain,
recorded network mode and policy label, revision and whether recorded rules
were used, whether the checkout file changed, and notes) plus
`uncertain: true` when a verdict could not be confirmed for the named
session.

| Exit code | Meaning |
|-----------|---------|
| 0 | Allowed or visible (with `--op`, that operation is allowed) |
| 1 | Refused or hidden, an unknown, ended or stale `--session`, or a verdict that cannot be confirmed for the named session |
| 125 | Usage error, or a policy a start would refuse |

A checkout `.vajra.json` is not read, so it changes no answer. The legacy
`vajra trust` record is not consulted either.

## `vajra config`

```
vajra config path
vajra config show [--agent <name>]
vajra config validate
vajra config set <agent|default> <key> <value>
vajra config unset <agent|default> <key> [value]
```

The only command that writes your configuration
(`~/.config/vajra/config.json`, or under `$XDG_CONFIG_HOME`). See
[user-config.md](user-config.md).

| Subcommand | Does |
|------------|------|
| `path` | Print the file's path |
| `show` | Effective settings for an agent, each with its source |
| `validate` | Exit 0 if valid or absent, else 125 with the reason |
| `set`, `unset` | Change one key or list entry |

**Keys:** `preset`, `git`, `tracing`, `clipboardImages`, `network.mode`, `network.preset`, `network.allow`,
`env.mode`, `env.allow`, `env.deny`, `grants.read`, `grants.write`,
`overload.maxMemory`, `overload.maxCpu`, `overload.graceSeconds`,
`overload.enabled`, `limits.maxDisk`, `limits.maxProcesses`.

`git` accepts only `read-only` here (commit mode is never a stored default). `network.allow` adds to the default hosts; see
[how it adds](user-config.md#your-networkallow-adds-to-the-default). Writes are
atomic and validated first. An unknown agent or key, or a bad value, exits 125
and changes nothing.

## `vajra settings`

```
vajra settings [list] [--project <dir>] [--agent <name>] [--json]
vajra settings set <setting> <value> [--project <dir> | --global]
vajra settings clear <setting> [--project <dir> | --global]
vajra settings history [--project <dir>]
```

The defaults a new session starts with, and where each comes from. The
settings are `network`, `git`, `env`, `tracing`, `overloadGuard` and
`clipboardImages`; the order is built-in, global default, project default, then
the flags typed for the run, then a choice made for one session in the dashboard
([settings.md](settings.md)).

| Subcommand | Does |
|------------|------|
| `list` | Each setting's value for new sessions in the project (the current directory's, or `--project`), with the layer that decides it and whether a change applies live or on restart. `--agent` shows the global default for that agent; `--json` prints it for scripts |
| `set` | Store a default for the project, or with `--global` for every project (the same key `vajra config set` writes). A value that loosens prints a warning |
| `clear` | Remove a default, so new sessions fall back to the layer below it |
| `history` | Every change to the project's stored defaults, oldest first |

Project defaults are rows in `vajra.db` in the private state directory, not a
file in the checkout. A bad name or value, a project and `--global` together, or
Git commit mode as a default exits 125 and changes nothing. A running session
keeps what it has until it restarts; it shows the change as pending in the
dashboard's Settings tab.

## `vajra activity`

```
vajra activity [list | show [id|last] [--json] | suggest [id|last] | tail [id|last] | export <id|last> [--format md|json] [--output <file>] [--force] | prune [--keep <n>] [--older-than <days>d] [--max-size <size>] [--dry-run]]
```

What past sessions did. Records are private to you and hidden from the shell.
See [activity.md](activity.md).

| Subcommand | Does |
|------------|------|
| `list` | Sessions, with the record's total size |
| `show`, `tail` | One session's files, hosts and commands |
| `suggest` | Settings worth changing |
| `export` | A Markdown or JSON report |
| `prune` | Remove old records |

A session can be an id, a name, a unique prefix, or `last`.

- `export` redacts command lines. `--output` writes mode 0600 and needs
  `--force` to overwrite.
- `prune` defaults to 200 sessions, 30 days and 500 MiB, which also apply
  automatically at each start. It also removes permission-only sessions that
  have no activity record under the same limits. It never removes a running
  session; `--dry-run` only lists.

## Pasting an image

Vajra does not give the shell your display, so an agent cannot read your
clipboard itself. Pasting an image is off unless you turn it on, for one run or
for every new session:

```bash
vajra --clipboard-images claude
vajra settings set clipboardImages on --global
```

**While it is on, the agent can read any image you copy**, even while you are away
from the keyboard. Leave it off when you copy pictures the agent must not see.
Text is never read.

With it on, the session runs a small private broker:

- A shell command asking for the clipboard's image (`xclip -selection clipboard
  -t image/png -o`, or `wl-paste --type image/png`) is answered by Vajra, which
  reads the clipboard on your side with `xclip` (X11) or `wl-paste` (Wayland).
  Every other use of those tools goes to the real ones.
- `vajra-paste` does the same by name: it saves a copy under `/tmp/vajra-paste/images/`
  (read-only in the shell) and prints its path, for agents that do not run
  `xclip` or `wl-paste`.
- Only a PNG or JPEG is ever read, up to 20 MiB, and only after its type is listed
  first. Text on the clipboard is never requested, so a copied password is not
  touched. The data is checked as an image before it is handed over.
- A request is refused if the terminal has had no input for about ten seconds, or
  there is no terminal. The broker looks at the access time of the terminal the
  session runs in, which the kernel updates when input is read. A real paste
  always passes, because the keystroke itself refreshes it. **This is not proof
  that you are there:** a terminal answers some questions a program asks it, and
  that answer counts as input. It stops an agent that asks by accident, not one
  that means to.
- One real read answers every request made within two seconds.
- The broker and its folder last for the whole run, so a restart keeps the images
  saved before it, and a path the agent was given still works.
- Each image the session is given is noted in `vajra activity show`, and
  `vajra session permissions` shows whether the setting was on.
- The folder is private to the session and removed when the run ends, not at a restart.
- `--no-clipboard-images` keeps it off for a run when your default is on. A
  headless run never has it.

You need `xclip` (X11) or `wl-clipboard` (Wayland) installed on the host; with
neither, the paste says which to install.

## Handing a task to a helper

**Experimental.** Helpers are normally chosen in the
[dashboard](dashboard.md#helpers). `vajra --delegate <file> claude`, and the same
with `opencode` or `codex`, sets the ceiling for one session instead. Each of the
three can have all three as helpers, its own kind among them.
Passing `--delegate <file>` replaces the dashboard's saved
choice whole for that session. The option goes before the agent's name. The
ceiling file lists the helpers and models that can run without your approval.
Codex runs with its own sandbox off, because it cannot start inside Vajra, and
Claude with its permission questions off, because nobody can answer them; Vajra's
sandbox is the one that confines both.

```json
{
  "version": 1,
  "helpers": {
    "opencode": ["opencode-go/subq-savant-1.4-free"],
    "codex": ["your-codex-model"],
    "claude": ["claude-haiku-5-5"]
  },
  "read": ["src/", "test/", "package.json"],
  "write": ["test/"],
  "hide": ["src/keys/"],
  "hosts": [],
  "maxMinutes": 20,
  "maxRuns": 10,
  "maxRunsPerDay": 50,
  "maxMinutesPerDay": 240,
  "maxAtOnce": 3
}
```

Replace `your-codex-model` with a model available to your Codex installation.

- A `--delegate` file must name its folders: it cannot say the whole project.
- `maxRunsPerDay` and `maxMinutesPerDay` are optional; without them the file
  sets no daily limit. The daily count covers every session and project, in UTC
  days. A task counts from before it starts, with all the minutes it asked for,
  also when it fails or ends early.
- `maxAtOnce` is how many helpers may run at the same time, from 1 to 4; without it,
  one. Helpers running together each have their own copy
  and do not see each other's changes, so two patches that change the same lines may
  not both apply. Only one request at a time can wait for your answer.
- The main agent starts a helper with `vajra-delegate start`, then runs
  `vajra-delegate watch <id>` in the background. That command ends when the helper
  does, so Claude Code and OpenCode tell the agent by themselves and it can do other
  work, or nothing, until then.
  Codex does not, so it is told to wait for the command before it ends its turn.
- The session's page in the dashboard shows what each helper is doing, and stops one.
- The file is read once, and is refused inside the project or in a folder the
  agent can write, one you granted in your configuration included.
- A helper runs without the extra folders you granted that agent in your configuration.
- A helper is not started if it could reach the project some other way, such as a
  project inside `~/.cache/opencode`, or a `PATH` folder that holds the project.
  Vajra names the folder.
- A helper works on a private copy of the last commit: files that are
  not committed, usually `node_modules` among them, are not in it.
- A request beyond the ceiling waits for your answer in the dashboard. Its
  session is marked in the list; open it to answer. A headless session refuses
  the request.
- The project is not changed. When the session ends, Vajra prints where each
  patch is and the command that applies it. Read it first. A patch is kept for 30
  days, then removed when a later `--delegate` session starts.
- The main agent is told which hosts a helper was refused, so it can ask for
  them.
- **With a ChatGPT account, all Codex helpers share one Codex.** It has a sign-in of its
  own, which you make once with `vajra helper-login`. That opens OpenAI's sign-in page in
  your browser, and no other page Codex may print. Your own Codex sign-in is not used
  or copied. OpenAI asks that one `auth.json` is not shared by jobs running at once, and
  so it is not: one process uses it, however many helpers run. That Codex runs in a
  Vajra session of its own, without your project, and reaches only the hosts ChatGPT
  needs. Each helper is still a session with its own copy, rights, hosts and limits. It
  only runs what the shared Codex asks for, and holds no login. The shared Codex starts
  with the first helper and ends five minutes after the last.
- Such a helper gets none of your Codex settings, rules, skills or plugins. It reads the
  project's `AGENTS.md`. Codex's own agents, web search, apps and plugins are off.
- This split is a part of Codex that OpenAI calls experimental. So Vajra tries it
  each time the shared Codex starts, without a sign-in, before it uses it for helpers.
  That takes some seconds. A version in which a command could run outside the helper's sandbox is
  refused, never used some other way. Seen to work with Codex 0.180.0.
- **With an API key** (Codex signed in with one, or `CODEX_API_KEY`), each helper runs a
  Codex of its own. It gets a temporary Codex home, where the key, your settings, rules,
  skills and plugins are read-only and your saved conversations are not. What it saves
  there is removed at the end. It is not started if one of those files or folders is a
  symbolic link, or a file has a second name (a hard link).
- A result that contains that key is refused. This finds a plain copy of a
  key of 12 characters or more, not one that was disguised, and not other keys,
  such as one in `config.toml`. Give helpers only work you trust them with.
- The `.env` file of the Codex home is not given to a helper. Vajra does not support
  Bedrock logins for one.
- **A helper of the main agent's own kind gets none of that agent's folders**, because
  the main agent can write them and could change what the helper does after you allowed
  its task. A Codex helper of Codex gets an API key if you use one, and no settings, rules, skills
  or plugins. An OpenCode helper of OpenCode gets your OpenCode settings, which a session can
  only read, and the API key of the one provider its model is from. Vajra asks
  `opencode auth export` for it, in a sandbox. A sign-in that is not an API key is not
  passed on. Its plugins, cache, conversations and other sign-ins are not there.
- A Claude helper gets an empty, temporary Claude folder. Your saved login, settings,
  `CLAUDE.md`, skills, hooks, plugins and saved conversations are not there, because
  the main Claude can write that folder and could use it to change what a helper does.
  Put what a helper needs in its task or in the project.
- A Claude helper can run commands and read, search and edit files. It has no
  agents of its own, no web search, no MCP servers, and none of the connectors of
  your Claude account, such as mail.
- A Claude helper needs a token or key you set yourself where you start Vajra:
  `CLAUDE_CODE_OAUTH_TOKEN`, which `claude setup-token` makes for your plan,
  `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`. Without one it does not start and says
  so. Vajra does not read the login Claude Code saved, because Anthropic asks other
  programs not to store or pass on a claude.ai login. A Claude session started with the
  variable set uses it as well. Other ways to sign in are not supported for a helper,
  such as `apiKeyHelper` or Bedrock. The rule above for a result that contains the login
  applies to Claude too.
- The models in the file are the ones Vajra starts a helper with. A helper can use
  its login, so a command it runs could still ask for another model.
- A Codex or Claude helper needs `bubblewrap` 0.10, or an older one with your distribution's
  2024 security update. With any other, the helper does not start.
- **What a helper reads can come back to the main agent**, including the
  helper's own login and, for OpenCode, its saved conversations.

## Session permissions

```
vajra session permissions [id|name|last] [--json]
```

Shows what one session was allowed to do: the grants typed for it, the rules
snapshot it started with, the policy source, the network, the environment, the
Git mode, what the shell could see, the kernel grants and any ignored entries.
Each revision lists when it was in force (from its timestamp until the next
revision or the session's end), and a session that never started says its
revisions were not in force. A session whose activity recording was off is
still found when it has permissions rows; its header says `activity record:
none`.

The records are append-only rows in the SQLite database `vajra.db` in the
private state directory (mode 0600, not visible in the shell). Every start, each dashboard restart and each host added
to a running session appends a revision for the same session, so the list
shows how the permissions changed (each revision also lists every setting that was not its built-in value, with the layer that decided it); a session from before this was recorded
shows `unknown`. A session whose permissions cannot be recorded does not start.
`vajra activity prune` removes a session's records with the session (and
permission-only rows too), and `vajra activity show` and `export` link to them.

## `vajra status` and `vajra stop`

```
vajra status [--json]
vajra stop <session|all> [--force]
```

`status` lists running sessions (id, name, state, rules, load, pid, age,
started, agent, project, network, headless, command) as an aligned table; on a
terminal too narrow for every column, each session prints as a labelled block
instead. `stale` means its process is gone. Under the table it shows, for each
session:

- its **permissions** revision count, when any were recorded, with the
  `vajra session permissions <id>` hint;
- whether **kernel limits** are active;
- **refused hosts**, with the reason.

It also reports the **dashboard** address without its token, and names
`vajra ui --open` as the way to open it signed in. A checkout
`.vajra.json` is not read, so status does not report its keys as ignored or
awaiting trust.

The `RULES` column says `recorded` for a session with recorded permissions
revisions: its active rules are its latest revision, so a checkout file
changing says nothing about it. A session from before permissions recording
falls back to `changed` or `current` by comparing `.vajra.json` with its start.
`--json` prints `{"sessions": [...], "dashboard": {"running", "port"}}`.

`stop` sends SIGTERM and waits up to 10 s; `--force` then sends SIGKILL. It
signals a process only after checking it is still that same `vajra` session, so
a reused pid is never hit.

| Exit code | Meaning |
|-----------|---------|
| 0 | Stopped |
| 1 | Nothing to stop, unknown, stale, refused, or still running |
| 125 | Usage error |

## `vajra ui`

```
vajra ui [--port <n>] [--open] [--new] [--stop] [--foreground]
```

Runs the [dashboard](dashboard.md), which covers what it shows and does.

| Option | Effect |
|--------|--------|
| `--port <n>` | Try this port first (default 7717); move on, with a warning, if taken |
| `--open` | Open it in a browser, in every path: a background start, one already running, `--foreground`, and `--new` (the address is printed either way) |
| `--new` | Start an extra dashboard beside the running one; it stays in the terminal |
| `--stop` | Stop the running dashboard |
| `--foreground` | Serve from the terminal until Ctrl-C, not in the background |

The dashboard runs in the background: `vajra ui` prints its address and exits,
and `vajra ui --stop` ends it. The page's **Stop dashboard** button does the
same, without touching running sessions. If one is already running, `vajra ui`
prints its address and exits 0. A terminal session also starts one by itself.

| Exit code | Meaning |
|-----------|---------|
| 0 | Started, already running, stopped, or Ctrl-C in the foreground |
| 1 | Did not start, no port, a `--port` that differs from the running one, or nothing to stop |
| 125 | Usage error |

## `vajra restart`

```
vajra restart [session]
```

Asks a running session to restart under its pending rules (the session's own
in-memory policy, including any dashboard edits, not a checkout file) and
resumes the agent, keeping the same session. A policy imported with `--policy`
is not re-read from disk: the snapshot it started with stays in use. Without an
argument it picks the one running session in this project; if there is none, it
chooses the nearest containing active session project from recorded session
metadata (never by looking for a legacy `.vajra.json` file) and uses that
session's pending policy. If several match, it lists their ids and refuses
until you name one. Headless sessions cannot be restarted.

| Exit code | Meaning |
|-----------|---------|
| 0 | Restart requested |
| 1 | Unknown, stale, headless, ambiguous or refused |
| 125 | Usage error |

## `vajra undo`

```
vajra undo [--list] [--steps <n>] [--yes]
```

Legacy file management: restores an earlier compatibility `.vajra.json`. A
previous file text is saved when `vajra init` writes over an existing
`.vajra.json` or `--learn-write` replaces one (newest 20 copies, where the
shell cannot see them). Neither the dashboard nor a session writes
`.vajra.json`, so they create no copies. A hand edit keeps no copy either.

| Option | Effect |
|--------|--------|
| `--list` | Show saved copies and what each would change |
| `--steps <n>` | Restore the copy n back (default 1) |
| `--yes` | Do not ask (required with no terminal) |

The current file is saved first, so an undo can be undone. A copy that could no
longer start is refused. A running session is not changed by an undo; pass the
restored file with `--policy <path>` for one run.

| Exit code | Meaning |
|-----------|---------|
| 0 | Restored, listed or declined |
| 1 | Nothing to restore, or refused |
| 125 | Usage error |

## `vajra trust`

```
vajra trust [--yes] [--agent <list>] [--project <dir>]
vajra trust --revoke [--project <dir>]
vajra trust --list
```

Legacy file-management record for a checkout `.vajra.json`. A checkout
`.vajra.json` is never read at launch, whatever this record says, so trust
authorises no session and changes no running or future launch. Use
`--policy <path>` to apply a policy file for one run (naming it is the consent,
with no prompt and no historical record), or edit a running session in the
dashboard.

- `vajra trust` says that a checkout file is not read, and names `--policy`. Where
  an older record or a policy in use still needs one, it compares the file with your
  configuration and the built-in defaults (for the named `--agent` list, or a plain shell),
  prints any keys that would ask for more — an open network or extra hosts,
  passing the environment through, commit mode, raised limits — and asks
  `Apply these for this project? [y/N]` before recording the file's SHA-256.
- A record covers that exact file; editing the file supersedes it.
- `--yes` records without asking. With no terminal and no `--yes`, nothing is
  recorded and it exits 1.
- `--revoke` removes the record; `--list` shows projects with one.

| Exit code | Meaning |
|-----------|---------|
| 0 | Recorded, revoked, listed, nothing to record, or declined |
| 1 | Refused |
| 125 | Usage error, or a policy a start would refuse |

## Restarting after a policy change

Rules change while Vajra runs only in the [dashboard](dashboard.md), for the
selected session, through its private control socket. **Save changes and
restart shell** starts a new shell under that session's updated pending rules
and resumes the agent; **Apply and restart shell** does the same for a change
already in the pending rules; a live host addition applies at once without a
restart and appends its own permissions revision. Each application is appended
as a revision for that session:

| Agent | Restarted with |
|-------|----------------|
| `claude` | `claude <kept options> --continue` |
| `opencode` | `opencode <kept options> --standalone -s <session it printed as it closed>` |
| `codex` | `codex resume <kept options> --last` |

For OpenCode the session is named exactly, never by `--continue` (which
would reopen the newest conversation in the project, possibly another
terminal's): as OpenCode closes it prints a `Continue opencode -s <id>`
line, and a small launcher relay on its private terminal notes that id for
the restart. The printed id wins even if you switched conversations inside
OpenCode after launching it with a different `-s`. If no id was printed (no
session was open, or OpenCode was started without the launcher, by its
absolute path or with `--no-notice`), the launch's own `-s <id>` is reused
when it named one;
otherwise OpenCode opens without continuing a conversation and Vajra says
so, so you can pick from its session list.

**Kept:** model, permission or sandbox mode, settings and config files, extra
directories, tool, plugin and MCP choices, a system prompt you passed, and
verbosity.

**Dropped and named:** unknown flags, one-shot flags, anything that turns the
agent's checks off (`--dangerously-skip-permissions`,
`--permission-mode bypassPermissions`, `--sandbox danger-full-access`), and
anything that looks like a credential (its value is never shown).

**Dropped silently:** prompts (so they do not run twice), a one-off
resume/session selector, and Vajra's own sandbox notice. (OpenCode's launch
`-s` is the one exception: it is reused as a fallback when no closing id
was noted.)

Another command run with `vajra run` restarts unchanged. Everything else in the
shell is stopped.
