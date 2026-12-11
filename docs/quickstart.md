# Vajra quick start

Vajra is a Linux command line tool that runs an AI coding agent inside a
sandbox: the agent can work on one project, but it cannot read the rest of
your home directory, write outside the paths the policy allows, or reach the
network except through an allowlist. This page gets you from a checkout to a
first confined session. It needs Linux with kernel 6.2 or later (Landlock
ABI 3); there is no macOS or Windows version, and the command refuses to
start on either rather than run unconfined.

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
configuration checks, starts one throwaway restricted run, and says which agents
are installed. It exits 1 when the machine cannot run Vajra or a row is a problem. On
Ubuntu 24.04 and later, bubblewrap may be blocked from creating user
namespaces by AppArmor; in that case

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
`vajra opencode`, `vajra codex` and `vajra agy` (Antigravity; `vajra
antigravity` is the same command). `vajra` alone opens a confined shell, and
`vajra run -- make test` runs one command confined. The shell grants the
agents installed on this machine (a binary on `PATH`, or an existing state
directory; every agent when none is detected), so only their logins and
model hosts are reachable inside it. Scope it yourself with a list,
`vajra --agent claude,codex` — the startup line names who is granted and who
is not, and `vajra why` prints the same line.

If the project has no `.vajra.json` yet, nothing is written: the balanced
policy that `vajra init` would save applies in memory for this run
(`--preset review` gives a read-only project instead).

A run starts with the control-page address and one status line on stderr,
something like:

```text
vajra: control page: http://127.0.0.1:<port>/#token=…
vajra: /path/to/project: balanced (not saved; run vajra init to save it); writable package.json, src; create in .; 1 hidden (config/secrets); env: filtered; network: restricted to api.anthropic.com:443, platform.claude.com:443, registry.npmjs.org:443
```

(The exact writable list, hidden count and hosts depend on the project.)
Read it as:

- **writable / create** — the project paths the agent may change, and where
  it may create new names. Everything else in the project is read-only. With a
  secret such as `.env` directly in the project root, the root takes no new names.
- **hidden** — how many paths are removed from the agent's view entirely, and
  which (files the policy marks `"read": false`, such as a detected `.env`).
- **env: filtered** — your shell's environment is not passed through except
  for a base set, the chosen agent's own variables, and names the policy
  allows, so exported tokens do not reach the agent by default.
- **network: restricted to …** — the network is restricted by default (see
  below). A shell's status line also carries `agents: …`, the agents whose
  state and hosts it was granted.
- **control page** — a local page for changing rights while Vajra runs. No
  browser is opened for you; add `--open` if you want one, and `--verbose`
  for the detailed startup lines instead of the one status line.

What is hidden overall: the rest of your home directory, including `~/.ssh`,
other projects, and the other agents' state (a direct `vajra claude` grants
only Claude's own directories). What is writable outside the project is only
the agent's own state and a private per-project package cache.

### The network is restricted by default

With no setting anywhere, the agent can reach only its own model API and token
endpoint (for example `api.anthropic.com:443` for Claude) and the package registries of the
ecosystems found in the project (for example `registry.npmjs.org:443` for a
Node project); every direct connection and every other host is refused. When
a host is refused, Vajra names it. To allow it in this project, open the
control page and press **Allow** next to the refused host. It works on the
agent's next attempt with no restart, and the list is saved in `.vajra.json`
for next time. (Rights, git and environment changes still need **Apply and
restart shell**, or `vajra restart` after editing the file by hand; the page
first says what the restart will resume and what will end.)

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

## Save the policy for this project

```bash
vajra init
```

`vajra init` inspects the project (ecosystems, likely writable folders,
secrets to hide), shows the proposed `.vajra.json` with the reason for each
right, and writes it only after you agree. The proposal includes a filtered
environment and the restricted network above. `--print` shows it without
writing; `--yes` writes without asking. In a monorepo it also proposes the source
and output folders of each workspace member.

An agent cannot write its own policy: a `.vajra.json` that appears during a
session that started without one is moved aside, with a message.

## See what happened

Every session is recorded privately, outside the sandbox. After a run:

```bash
vajra activity show last
```

This summarises the files the session changed, the hosts it reached, and
settings worth considering. `vajra status` lists the sessions running now, and
`vajra stop <session>` ends one. Sessions record files changed and (in restricted
or learning mode) hosts reached by default; to also record the commands the
agent ran and the file operations it attempted, start the session with
`--trace`, for example `vajra --trace claude`. See
[activity.md](activity.md).

## Using it with T3 Code

If you run your agents through T3 Code, `vajra wrappers install` generates
wrapper scripts for its Claude and Antigravity providers, and
`vajra opencode-broker` confines OpenCode per thread; Codex gets no wrapper
(T3 runs one shared server for it). The exact steps are in
[t3-integration.md](t3-integration.md).

## Next

- [cli.md](cli.md) — every command, flag and exit code.
- [project-policy.md](project-policy.md) — the `.vajra.json` format.
- [support.md](support.md) — supported kernels and what happens below them.
