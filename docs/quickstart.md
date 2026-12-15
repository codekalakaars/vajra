# Vajra quick start

Vajra runs an AI coding agent in a sandbox. The agent can work on one project,
but cannot read the rest of your home directory, write outside what the policy
allows, or reach hosts that are not on an allowlist.

You need **Linux** (x86_64 or arm64) with **kernel 6.2 or later**. There is no
Windows version.

## 1. Install

You need Node 22.13 or later.

```bash
npm install -g @codekalakaars/vajra
```

To install from a checkout instead, you also need pnpm and a Rust toolchain:

```bash
pnpm install:global
```

This builds everything and puts a `vajra-local` command at
`~/.local/bin/vajra-local` that runs your checkout, named so it can sit beside
an npm-installed `vajra` (both use the same state and configuration folders);
run it as `vajra-local doctor`, `vajra-local claude` and so on. No root is
needed. It will not replace a `vajra` or `vajra-local` it did not create (it
does remove an older `vajra` launcher it created in the same directory, and an
npm-installed copy is never removed). After changing the code, run
`pnpm build:all`.

## 2. Check your machine

```bash
vajra doctor
```

It exits 1 if Vajra cannot run here, and says why. If Ubuntu 24.04 or later
blocks bubblewrap, run:

```bash
vajra doctor --fix
```

It shows the exact fix and asks before running anything.

## 3. Start an agent

```bash
cd /path/to/project
vajra claude              # or: vajra opencode, vajra codex
```

| Command | What you get |
|---------|--------------|
| `vajra claude` | One agent, confined, with only its own login visible |
| `vajra` | A confined shell |
| `vajra run -- make test` | One command, confined |

The plain shell grants every agent installed on the machine; narrow it with
`vajra --agent claude,codex`. Give a session a name with `--name <label>`.

From a subdirectory, an interactive launch offers the nearest enclosing
`.vajra.json` project and keeps the working directory. Noninteractive runs
use the current directory. Pass `--project <path>` to select an enclosing
project explicitly. A home directory selected as the project needs
`--allow-home-project`.

Vajra prints a short labelled status first (wrapped to your terminal; when stderr is piped, each label is one stable line):

```text
vajra: project: /path/to/project
  policy: balanced (not saved; run vajra init to save it)
  writable: none (read-only)
  create in: .
  hidden: none
  env: filtered
  network: restricted to api.anthropic.com:443, platform.claude.com:443,
                         registry.npmjs.org:443
```

| Part | Meaning |
|------|---------|
| `balanced (…)` or `.vajra.json` | Which policy is in use |
| `writable`, `create in` | What the agent may change and create; the rest of the project is read-only. A `.env` in the project root stops new files there |
| `hidden` | Files the agent cannot see at all, such as `.env` |
| `env: filtered` | Your exported tokens are not passed to the agent |
| `network: restricted to …` | The only hosts it can reach |

With no `.vajra.json`, the **balanced** policy applies and nothing is written:
the agent can read the project and create new files in its root, but cannot
change or delete existing files. Make folders writable in the dashboard, or
choose them at `vajra init`. Installs and builds need their output folders and
lockfiles writable too.
`--preset review` makes the project read-only instead.

A `.vajra.json` that came with a cloned project cannot loosen these defaults on
its own. On a terminal Vajra lists what it asks for and prompts
`Apply these for this project? [y/N]`; `vajra trust` does the same later.

## 4. Watch and control it

At a terminal, the [dashboard](dashboard.md) starts and opens in your browser.
It lists every session. Select one to see what it did, and:

- change its rights (Files tab), network and git access there;
- **Restart session** or **Stop session**.

If the page did not open, run `vajra ui` to get its address.
`--no-browser` stops it opening, and `VAJRA_DASHBOARD=0` stops it starting
automatically; the session still opens its control socket, so run `vajra ui`
yourself when you want to change its rules. A session `--open` asks for the
dashboard explicitly instead: it starts if needed and opens a tab even under
`VAJRA_DASHBOARD=0` (but `--no-browser`, and `--headless`, still win).

Rights and Git changes are staged in the dashboard's Files tab until you
review them and choose **Save changes and restart shell** (or discard them);
rights already saved to disk take **Apply and restart shell**. Allowing a
host works at once.

## 5. When something is blocked

A refused host is named like this:

```text
vajra: network denied example.com:443 (not in the allowlist)
```

To allow it:

| For | Do this |
|-----|---------|
| This project, now | **Allow now** in the dashboard |
| Every project, for one agent | `vajra config set claude network.allow example.com:443` |
| This run only, open the whole network | `vajra --network open claude` |

The `config set` command adds to the defaults. If a project's `.vajra.json`
lists its own network, add the host there too.

To check something without starting a session:

```bash
vajra why .env
vajra why example.com:443
```

See [network-policy.md](network-policy.md) and [user-config.md](user-config.md).

## 6. Save the policy

```bash
vajra init
```

It looks at your project, proposes a `.vajra.json` with a reason for each right,
and writes it only if you agree (`--print` to look, `--yes` to skip the
question). A file it writes is trusted. An agent cannot write its own policy: a
`.vajra.json` that appears during a session without one is moved aside.

## 7. Manage sessions

```bash
vajra status              # what is running, refused hosts, the dashboard
vajra restart [session]   # reread .vajra.json and resume the agent
vajra stop <session|all>  # end sessions
vajra activity show last  # files changed and hosts reached
```

Interactive sessions record commands and file writes (turn off with
`--no-trace`); headless ones only with `--trace-exec`, `--trace` or
`--trace-reads`. See [activity.md](activity.md).

## Remove Vajra

Only the last AppArmor step needs root.

1. **Stop everything:** `vajra stop all`, then `vajra ui --stop`.
2. **Remove the command:** `pnpm uninstall:global` for a checkout (removes the
   `vajra-local` launcher), or `npm uninstall -g @codekalakaars/vajra` for a
   package install (add `--prefix <dir>` if you used one).
3. **Remove shell completion**, if you added it: see
   [Shell completion](cli.md#shell-completion).
4. **Delete state, configuration and caches:**

   ```bash
   rm -rf "${XDG_STATE_HOME:-$HOME/.local/state}/vajra"
   rm -rf "${XDG_CONFIG_HOME:-$HOME/.config}/vajra"
   rm -rf "${XDG_DATA_HOME:-$HOME/.local/share}/vajra"
   rm -rf "$HOME/.cache/vajra"
   ```

   This removes your activity history, undo copies, trust records,
   configuration and the sandbox's private copy of OpenCode's state folder.
   See [State files](support.md#state-files-and-upgrades).
5. **Remove the AppArmor profile**, if `vajra doctor --fix` installed one:

   ```bash
   sudo apparmor_parser -R /etc/apparmor.d/vajra-bwrap
   sudo rm /etc/apparmor.d/vajra-bwrap
   ```
6. **Your `.vajra.json` files stay.** Delete them project by project if you want.

## Next

- [cli.md](cli.md): every command, option and exit code.
- [project-policy.md](project-policy.md): the `.vajra.json` format.
- [support.md](support.md): supported kernels.
