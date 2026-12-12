# Vajra quick start

Vajra is a Linux command line tool that runs an AI coding agent inside a
sandbox: the agent can work on one project, but it cannot read the rest of
your home directory, write outside the paths the policy allows, or reach the
network except through an allowlist. This page takes you from a checkout to
confined sessions you can watch, restart and stop. It needs Linux only
(x86_64 and arm64) with kernel 6.2 or later (Landlock ABI 3); there is no
Windows version, and the command refuses to start on other platforms rather
than run unconfined.

## Install from a checkout

The npm packages are built and checked, but they are **not published yet**, so
there is no `npm install -g` command today; install from a checkout instead.
You need Node 22 or later, pnpm, and a Rust toolchain (for the native addon):

```bash
pnpm install:global
```

That builds everything and installs a `vajra` launcher at `~/.local/bin/vajra`
that runs this checkout. It needs no root, and it will not replace a `vajra`
command it did not create (it does remove older Vajra launchers on `PATH` and a
copy installed with `npm -g` or `pnpm -g`). Rebuilding with `pnpm build:all` updates the
installed command; `pnpm uninstall:global` removes it. How a release will be
packaged and published is in [releasing.md](releasing.md).

## Check the machine

```bash
vajra doctor
```

This reports the kernel, Landlock, bubblewrap, network-namespace and user
configuration checks, starts one throwaway restricted run and one tiny traced
run, says which agents are installed and which of them the plain `vajra` shell
would grant, and checks the activity record and the dashboard's control
directory. It exits 1 when the machine cannot run Vajra or a row is a problem.
Two rows are `info` at worst and never fail doctor, because the session still
works without them: **Recording**, when exec tracing cannot start here
(sessions then run without recording commands, confinement unchanged), and
**Dashboard**, when a session's control socket path would exceed about 100
bytes (the fix is to shorten `XDG_STATE_HOME`; the dashboard then cannot
control sessions). On Ubuntu 24.04 and later, bubblewrap may be blocked from
creating user namespaces by AppArmor; in that case

```bash
vajra doctor --fix
```

shows the exact repair (a narrow AppArmor profile that allows only `bwrap`),
asks before running each command (some use `sudo`), and checks again
afterwards. It changes nothing without a yes.

## First run

```bash
cd /path/to/project
vajra claude
```

`vajra claude` starts Claude confined to this project, with only Claude's own
state visible. The same works for the other supported agents:
`vajra opencode` and `vajra codex`. `vajra` alone opens a confined shell, and
`vajra run -- make test` runs one command confined. The shell grants the
agents installed on this machine (a binary on `PATH`, or an existing state
directory; every agent when none is detected), so only their logins and
model hosts are reachable inside it. Scope it yourself with a list,
`vajra --agent claude,codex` — the startup line names who is granted and who
is not, and `vajra why` prints the same line.

Every session has a name: `--name <label>` sets one, and without it the name
is derived as `<agent-or-shell>@<project folder>` (for example
`claude@my-project`). The name is shown by `vajra status`, in the activity
record and in the shell prompt, and `vajra stop` and `vajra activity show`
accept it in place of the session id.

If the project has no `.vajra.json` yet, nothing is written: the balanced
policy that `vajra init` would save applies in memory for this run
(`--preset review` gives a read-only project instead).

If the project came with a `.vajra.json` (you cloned it), Vajra applies the
parts that are as strict as its defaults and says nothing. A part that is
looser — an open network, the whole environment passed through, commit mode, a
raised limit — is not applied until you agree to that exact file: on a terminal
`vajra` lists those keys in one line each and asks
`Apply these for this project? [y/N]`; without a terminal it drops them with one
line that names `vajra trust`. `vajra trust` shows the same keys and records
your yes (`vajra trust --revoke` takes it back), and any change to the file asks
again. A project with no file, or one written by `vajra init`, never asks.

## Reading the startup lines

A run prints one status line on stderr, something like:

```text
vajra: /path/to/project: balanced (not saved; run vajra init to save it); writable package.json, src; create in .; 0 hidden; env: filtered; network: restricted to api.anthropic.com:443, platform.claude.com:443, registry.npmjs.org:443
```

(The exact writable list, hidden count and hosts depend on the project.)
Read it as:

- **control page** — this session's own local page, for changing rights and
  allowing refused hosts while Vajra runs (below). Nothing about it is
  printed at startup and no browser is opened for you: run `vajra status`
  in another terminal and it shows the page's address (token included) for
  each running session, or add `--open` to open it in a browser at start.
  `--verbose` prints the detailed startup lines instead of the one status
  line.
- **the policy named after the project** — `balanced (not saved; …)` when no
  `.vajra.json` exists yet, or the file name when one is in use.
- **writable / create** — the project paths the agent may change, and where
  it may create new names. Everything else in the project is read-only. With a
  secret such as `.env` directly in the project root, the root takes no new names.
- **hidden** — how many paths are removed from the agent's view entirely,
  and their names when there are any (files the policy marks `"read": false`,
  such as a detected `.env`).
- **env: filtered** — your shell's environment is not passed through except
  for a base set, the chosen agent's own variables, and names the policy
  allows, so exported tokens do not reach the agent by default.
- **network: restricted to …** — the network is restricted by default (see
  below). A shell's status line also carries `agents: …`, the agents whose
  state and hosts it was granted.

What is hidden overall: the rest of your home directory, including `~/.ssh`,
other projects, and the other agents' state (a direct `vajra claude` grants
only Claude's own directories). What is writable outside the project is only
the agent's own state and a private per-project package cache.

## When a host is refused

The network is restricted by default. With no setting anywhere, the agent can
reach only its own model API and token endpoint (for example
`api.anthropic.com:443` for Claude) and the package registries of the
ecosystems found in the project (for example `registry.npmjs.org:443` for a
Node project); every direct connection and every other host is refused. When
a host is refused, Vajra names it on stderr:

```text
vajra: network denied example.com:443 (not in the allowlist)
vajra: to add example.com:443: vajra config set claude network.allow example.com:443 (adds the host to the restricted default); for this run only: --network open
```

Open the control page and press **Allow** next to the refused host. It works
on the agent's next attempt with no restart, and the list is saved in
`.vajra.json` for next time. The dashboard offers the same **Allow now** for
a refused host of a session it can control (see below).

To allow a host in every project, for one agent, use your own configuration.
The command **adds** the host to the default list — Claude keeps its own API
and the project's registries:

```bash
vajra config set claude network.allow example.com:443
```

(replace `example.com` with the host Vajra named; that is the whole command a
refusal prints). Only if you set your own `network.presets` list does that list
become the base instead of the default. A project whose saved `.vajra.json`
names its own network — that file states the project's complete list — gets
only the hosts in both lists, so add the host to its `.vajra.json` too.

To check before starting a session whether a path or a host would be allowed and
which rule decides it, run `vajra why <path>` or `vajra why <host>:<port>` (add
`--agent <list>` for those agents' launch): it exits 0 when allowed and 1 when
refused or hidden. To open the network for this run only:

```bash
vajra --network open claude
```

[network-policy.md](network-policy.md) explains the proxy and the
allowlist; [user-config.md](user-config.md) explains your per-agent
configuration, which also acts as a floor a project's `.vajra.json` cannot
loosen.

## Many sessions: `vajra ui`

Each session serves only its own control page. With several sessions running,
one dashboard covers all of them:

```bash
vajra ui
```

It prints `vajra: dashboard: http://127.0.0.1:<port>/#<token>` and stays up
until Ctrl-C. The page lists every recorded session, running first, with what
it did so far. For a session the dashboard can control it can **Allow now** a
refused host (live, as on the control page), **Restart session**, and **Stop
session**. A session the dashboard cannot control — a headless one, or one
whose control socket path is too long for a Unix socket — is shown read-only.
Rights, git access and environment edits stay on each session's own control
page; see [dashboard.md](dashboard.md).

## Changing rights: Apply and restart

Tick rights on the control page and the change is written to `.vajra.json`,
but the running session keeps its rules until **Apply and restart shell**:
the page first says what the restart will do — which agent is resumed and
with what command, and which other processes in the shell will end and are
not resumed (a dev server or a build started in the shell, for example).
Only additions to the network allowlist are live without a restart; removing
a host, switching network mode, and rights, git and environment changes all
wait for the restart. Editing `.vajra.json` by hand and then restarting
(`vajra restart`, next section) does the same.

## Restart, status and stop

```bash
vajra restart            # the one running session in this project
vajra restart <session>  # a named session, by id or name
vajra status             # what is running now
vajra stop <session>     # end one session; `vajra stop all` ends every one
```

`vajra restart` asks a running session to restart from any terminal: it reads
`.vajra.json` again, resumes the agent with its resume option, and keeps the
session's own `vajra` process, so the session id and pid are unchanged.
With no argument it means the one running session in the current project;
with several, it names them and asks you to name one. A headless session has
no restart loop and is refused. `vajra status` lists the sessions running
now, cross-checked against `/proc`, with a `rules changed` marker when the
file on disk differs from the rules the session started with; under the
rows it also shows each running session's control-page address and any host
it was refused, with the reason — the on-demand place for both, since
neither is printed over a running agent's screen. `vajra stop`
signals a session only after checking in `/proc` that the recorded process
is still that session's own `vajra` process. The dashboard's Restart and Stop
buttons do the same two things.

## Save the policy for this project

```bash
vajra init
```

`vajra init` inspects the project (ecosystems, likely writable folders,
secrets to hide), shows the proposed `.vajra.json` with the reason for each
right, and writes it only after you agree. The proposal includes a filtered
environment and the restricted network above. `--print` shows it without
writing; `--yes` writes without asking. In a monorepo it also proposes the source
and output folders of each workspace member. Until you save one, the balanced
policy above applies in memory and nothing is written.

An agent cannot write its own policy: a `.vajra.json` that appears during a
session that started without one is moved aside, with a message.
The file `vajra init` writes is recorded as trusted for this project, so it starts without a question.

## See what happened

Every session is recorded privately, outside the sandbox. Interactive
sessions record the commands they ran and the files they wrote by default
(`--no-trace` turns that off; if the tracer cannot start on this kernel,
the session runs untraced and says so), and write attempts the session's
policy would deny are listed in the record with the deciding rule. Headless
runs record nothing unless started with `--trace-exec`, `--trace` or
`--trace-reads` (reads need `--trace-reads`). After a run:

```bash
vajra activity show last
```

This summarises the files the session changed, the hosts it reached, and
settings worth considering. See [activity.md](activity.md).

## Using it with T3 Code (experimental)

The T3 Code integration is experimental and paused, and is not part of the
0.1.0 support promise (see [support.md](support.md#support-promise-for-010)).
If you run your agents through T3 Code, `vajra wrappers install` generates
wrapper scripts for its Claude provider, and
`vajra opencode-broker` confines OpenCode per thread; Codex gets no wrapper
(T3 runs one shared server for it). The exact steps are in
[t3-integration.md](t3-integration.md).

## Remove Vajra

Stopping is two commands, and deleting what is left is a short list of directories. Nothing below needs root except removing the AppArmor profile, if you installed one.

1. **End everything running:** `vajra stop all` ends every session, and `vajra ui --stop` (or Ctrl-C in its terminal) ends the dashboard. A session's cgroup, control socket, disk-growth record and panel record are removed as it ends.
2. **Remove the generated wrappers**, if you made any: `vajra wrappers remove` deletes only wrapper files Vajra generated (and the directories it made for them).
3. **Remove the command.** Installed from a checkout: `pnpm uninstall:global` removes the `~/.local/bin/vajra` launcher. Installed from the published packages (or tarballs): `npm uninstall -g @codekalakaars/vajra` — add `--prefix <dir>` if you installed with a prefix.
4. **Remove shell completion**, however you added it: delete the `vajra completion …` line from `~/.bashrc`, the file `${fpath[1]}/_vajra` for zsh, or `~/.config/fish/completions/vajra.fish` for fish (see [Shell completion](cli.md#shell-completion)).
5. **Delete Vajra's state, configuration and caches:**

   ```bash
   rm -rf "${XDG_STATE_HOME:-$HOME/.local/state}/vajra"
   rm -rf "${XDG_CONFIG_HOME:-$HOME/.config}/vajra"
   rm -rf "${XDG_DATA_HOME:-$HOME/.local/share}/vajra"
   rm -rf "$HOME/.cache/vajra"
   ```

   The state directory holds the activity record (including command recordings), the dashboard and panel records, policy history and trust markers, and the disk-growth registry; the config directory holds your per-agent `config.json`; the data directory holds any wrappers `vajra wrappers remove` kept because they were no longer recognised as Vajra's (it prints each one it keeps). What each file is, and how versions of Vajra treat each other's, is in [State files and upgrades](support.md#state-files-and-upgrades).
6. **Remove the AppArmor profile**, only if `vajra doctor --fix` installed one for you: unload it while the file is still there with `sudo apparmor_parser -R /etc/apparmor.d/vajra-bwrap`, then `sudo rm /etc/apparmor.d/vajra-bwrap`.
7. **Per-project policy files are yours to keep or delete:** every project's `.vajra.json` stays where it is; delete the ones you no longer want project by project. Nothing in a project is touched by the steps above.

`vajra doctor` itself writes nothing anywhere: its probe runs use throwaway homes and state directories under the temp directory and remove them, so running it is never part of an uninstall — or a reason to postpone one.

## Next

- [cli.md](cli.md) — every command, flag and exit code.
- [project-policy.md](project-policy.md) — the `.vajra.json` format.
- [support.md](support.md) — supported kernels and what happens below them.
