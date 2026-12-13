<!-- Generated from docs/quickstart.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Quickstart

From checking your machine to a first confined agent run in a few commands. Vajra is Linux only (x86_64 and arm64), kernel 6.2 or later (Landlock ABI 3), with bubblewrap and Node 22 or later — see [Requirements](troubleshooting.md#requirements).

On this page

- [Install from a checkout](#install)
- [Check the machine](#doctor-first)
- [First run](#first-run)
- [Reading the startup lines](#startup-lines)
- [When a host is refused](#refused-host)
- [Save the policy, see what happened](#save-policy)

## Install from a checkout

To use Vajra, install the release with `npm install -g @codekalakaars/vajra` (see the [Download](../download.html) page). To run your own build from a checkout instead:

```
pnpm install:global
```

That builds everything and installs a `vajra-local` launcher at `~/.local/bin/vajra-local` that runs the checkout, so it can sit beside an npm-installed `vajra` (both use the same state and configuration folders); run it as `vajra-local doctor`, `vajra-local claude` and so on. No root is needed, and rebuilding updates the installed command. You need Node 22 or later, pnpm and a Rust toolchain (for the native addon).

## Check the machine

```
vajra doctor
```

This reports the kernel, Landlock, bubblewrap, network-namespace and configuration checks, starts one throwaway restricted run and one tiny traced run, says which agents are installed and which the plain shell would grant, and checks the activity record and dashboard directory.

A problem row names the cause and the exact fix beneath it — never a stack trace.

It exits 1 when the machine cannot run Vajra or a row is a problem.

On Ubuntu 24.04 and later, bubblewrap may be blocked from creating user namespaces by AppArmor. Then:

```
vajra doctor --fix
```

shows the exact repair (a narrow AppArmor profile allowing only `bwrap`), asks before running each command (some use `sudo`), and checks again afterwards. It changes nothing without a yes, and with no terminal it asks nothing and runs nothing.

## First run

```
cd /path/to/project
vajra claude
```

`vajra claude` starts Claude Code confined to this project, with only Claude’s own state visible. `vajra opencode` and `vajra codex` work the same way. Two other starts:

```
vajra                    # a confined shell in this project
vajra run -- make test   # one command, confined
```

The plain shell grants the agents installed on this machine (every agent when none is detected), so only their logins and model hosts are reachable inside it — which also means one agent inside it can read another’s login.

Scope it explicitly when that matters, for example `vajra --agent claude,codex`; the startup line names who is granted and who is not.

A direct run (`vajra claude`) grants only that one agent and creates its missing state directories.

If the project has no `.vajra.json`, nothing is written: the balanced policy that `vajra init` would save applies in memory for this run (filtered environment and restricted network included).

`--preset review` gives a read-only project instead.

If a cloned project came with a `.vajra.json` that loosens those protections, it is not applied until you review and trust that exact file — see [Configuration: the floor and `vajra trust`](configuration.md#floor-and-trust).

## Reading the startup lines

A run prints labelled status lines on stderr, something like (wrapped to the terminal when there is one):

```
vajra: project: /path/to/project
  policy: balanced (not saved; run vajra init to save it)
  writable: package.json, src
  create in: .
  hidden: none
  env: filtered
  network: restricted to api.anthropic.com:443, platform.claude.com:443, registry.npmjs.org:443
```

(The writable list, hidden paths and hosts depend on the project.) Read it as:

- **The policy line** — `balanced (not saved; …)` when no `.vajra.json` exists yet, or the file name when one is in use.
- **Writable / create** — the project paths the agent may change, and where it may create new names. Everything else in the project is read-only.
- **Hidden** — the paths removed from the view entirely (such as a detected `.env`), or `none`.
- **`env: filtered`** — your shell’s environment is not passed through except for a base set, the chosen agent’s own variables, and names the policy allows.
- **`network: restricted to …`** — only the listed `host:443` destinations are reachable.

### Watch and control it

At a terminal, the [dashboard](dashboard.md) starts and opens in your browser. Select a session to see what it did, then:

- change its rights, network and Git access in its Files and Network tabs;
- **Restart session** or **Stop session**.

If it did not open, run `vajra ui` for the address, or start a session with `--open` to ask for it explicitly (even under `VAJRA_DASHBOARD=0`). `--no-browser` stops it opening, and `--headless` wins over `--open`. `--verbose` prints detailed startup lines.

## When a host is refused

The network is restricted by default: the agent’s own model API and token endpoint, plus the registries of the ecosystems found in the project. Every other host is refused and named:

```
vajra: network denied example.com:443 (not in the allowlist)
vajra: to add example.com:443: vajra config set claude network.allow example.com:443 (adds the host to the restricted default); for this run only: --network open
```

Press **Allow now** in the dashboard: it works on the agent’s next attempt with no restart, and is saved in `.vajra.json`. To allow a host in every project, for one agent, the printed command adds it to the restricted default:

```
vajra config set claude network.allow example.com:443
```

To check before starting whether a path or host would be allowed, and which rule decides it, use `vajra why <path>` or `vajra why <host>:443`. To open the network for one run only: `vajra --network open claude` (flag before the agent name).

## Save the policy, see what happened

```
vajra init
vajra activity show last
```

`vajra init` inspects the project (ecosystems, likely writable folders, secrets to hide), shows the proposed `.vajra.json` with the reason for each right, and writes it only after you agree.

Until you save one, the balanced policy applies in memory.

After a session, `vajra activity show last` summarises the files it changed, the hosts it reached or was refused, and settings worth considering.

> **Remove Vajra, later:** `vajra stop all` ends every session and `vajra ui --stop` ends the dashboard; then remove the command (`pnpm uninstall:global` from a checkout, or `npm uninstall -g @codekalakaars/vajra` for the npm install), delete any completion line you added, and delete Vajra’s state, configuration and cache directories. Per-project `.vajra.json` files are yours to keep or delete.
