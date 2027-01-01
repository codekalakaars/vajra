# Session policy files

A policy file says what a confined command may read, write and delete inside
one project. Pass it explicitly for one session with `--policy <path>`;
`vajra init` proposes one (`--print` shows it, `--json` prints it as a
policy-file body to save). A checkout `.vajra.json` in the project is **never
read at launch** — a cloned repository cannot configure your session.

**On this page:** [The format](#the-format) · [Rights](#what-each-right-means) ·
[`network`](#the-network-key-enforced-when-restricted) · [`env`](#the-env-key) ·
[`overload`](#the-overload-key) · [`limits`](#the-limits-key) ·
[What is refused, and why](#why-the-policy-is-limited) ·
[What it does not hide](#what-the-policy-does-not-hide)

## The format

```json
{
  "version": 1,
  "git": "commit",
  "default": { "read": true, "write": false, "delete": false },
  "paths": {
    "src/":          { "write": true },
    "migrations/":   { "write": true, "delete": true },
    "secrets/":      { "read": false },
    "README.md":     { "write": true },
    "docs/":         { "create": true },
    "node_modules/": { "write": true, "delete": true }
  }
}
```

| Key | Meaning |
|-----|---------|
| `version` | Must be `1` |
| `default` | Rights for the whole project. Omitted: `read` true, `write` and `delete` false |
| `paths` | Rights for single files and folders |
| `git` | `"read-only"` (default) or `"commit"` |
| `network`, `env`, `overload`, `limits` | See the sections below |
| `commands` | `block` and `allow` lists of [command rules](command-rules.md), added to the built-in list and your configuration |

**Rules for `paths`**

- A key ending in `/` is a folder and everything under it; without it, a file.
- The path must be relative, match what is on disk and exist at start.
- The longest matching key wins.
- A right you leave out comes from the folder above, then `default`. `create` is
  not inherited.
- `node_modules/` and `target/` can have one rule on the folder itself (any
  depth, `read`, `write`, `delete`), nothing inside them.
- Unknown keys, and values other than `true` or `false`, are errors.

**Commit mode** lets Git update the project's `.git`. Because Git later runs
what the agent leaves there outside the sandbox, turn it on only for a policy
you have reviewed: `--git commit` for one run, the dashboard's Git mode, your
own configuration, or a policy file you pass with `--policy`. A checkout
`.vajra.json`'s `"git"` key does nothing because that file is never read.
`.git` must be a real folder in the project or a validated linked worktree. In a
worktree commit mode also makes the shared objects and refs writable, so **any
branch can be moved**. See [git-access.md](git-access.md).

### Precedence and explicit imports

A launch uses the **preset** (`balanced` by default, or `review`; `--preset`
beats your configuration's `preset`) filled in from your
[configuration](user-config.md), unless you pass a policy file with `--policy`.
There is no implicit checkout file and no sticky trust.

- `--policy <path>` applies that policy **as given** for the session: passing
  the flag is your consent, with no trust prompt and no historical record
  consulted. Its stated keys are not floored by your configuration; keys it
  omits fall back to your configuration and the built-in defaults.
- `--policy` cannot be combined with `--preset` (exit 125).
- The path is relative to the host's current directory. It must be a regular
  file, not a symbolic link, of at most 1 MiB. It is read once into a snapshot
  shared by the outer view and inner guard; editing it on disk afterwards
  changes nothing for that session, including on a restart.
- The source, the file's SHA-256 and the snapshot's rules are recorded as an
  append-only permissions revision in `vajra.db`. `vajra session permissions` and
  `vajra why --session` can name and explain them.
- Exact definitions of defaults and configuration floors are in
  [user-config.md](user-config.md#precedence-and-the-floor).

## What each right means

| Right | On a folder | On a file |
|-------|-------------|-----------|
| `read` | List it and open what is in it | Open it |
| `write` | Create files, folders, pipes and sockets; change files there | Change it |
| `delete` | Remove what is directly in it (not the folder) | Not allowed alone |
| `create` | Make new files and folders directly in it, and change or remove **only those** made this session | Not for files |

**What the default policy hides.** Files that look like secrets, and any folder that
cannot be read to look for them, when the agent could still open it. If the project
cannot be searched, the session does not start.

**`create`** is for "add files, but do not touch the existing ones". Use
`"default": { "create": true }` for the project root. `write` already includes
it.

- Existing names are read-only and cannot be removed, renamed or replaced. This holds for
  what was there at the start: if something outside the session replaces one, as
  `git switch` or some editors do, the session can change the new one. Restart the session
  then.
- Each of them takes a mount of its own, and there can be about 2,400. In a project
  whose top folder holds more, the default policy leaves `create` out and says so; a
  policy that asks for it there is refused. So is a hidden name in a folder that full.
- New files can be renamed and removed, so editors can save by writing a
  temporary file and renaming it.
- After a restart, a new file is an existing file, and read-only.
- If the folder holds a symbolic link, or a writable subfolder without `delete`,
  nothing in it can be removed or renamed.

Tested in `packages/vajra/test/write-forms.test.mjs`.

**`write` without `delete`** changes a file only in place. Tools that save by
renaming a new file over the old one (`sed -i`, many editors and agents) fail
there, and leave a new file they cannot remove. Give a folder both rights
(`--allow-edit`) for normal work. A single file with `write` can also only be
changed in place, whatever its folder allows. The session warns about such
folders at the start, and the agent is told how to write there.

**`write`** includes named pipes and unix sockets, which tools such as language
servers and gpg-agent create. Device nodes are always refused, as is a rename
that would leave one behind.

## The `network` key (enforced when `restricted`)

Omit it from a preset and the network is **restricted** to the agent's model
API and your project's package registries (your configuration can adjust the
list). A policy passed with `--policy` that omits `network` takes the same
configuration/default result.

```json
{
  "version": 1,
  "network": {
    "mode": "restricted",
    "presets": ["opencode-go"],
    "allow": ["registry.npmjs.org:443"]
  }
}
```

| Field | Value |
|-------|-------|
| `mode` | `"restricted"` or `"open"`. `open` needs your explicit choice and cannot have `presets` or `allow` |
| `presets` | Named host groups: agents (`anthropic`, `openai`, `chatgpt`, `opencode-go`) and ecosystems (`npm`, `pypi`, `crates`, …) |
| `allow` | Exact `host:443` entries |

The hosts behind each preset are listed in
[network-policy.md](network-policy.md#agent-presets).

**Refused entries:** wildcards, subdomain rules, IP literals, non-ASCII names,
uppercase, URL schemes or paths, other ports, a missing port, a trailing dot,
over-long names and duplicates. Vajra never rewrites an entry: the file shows
exactly what is enforced.

- An empty restricted list is allowed: no hosts at all.
- Tools that ignore the proxy variables get no network.
- **While running**, adding or removing a host in the dashboard applies at once
  and is recorded as a new permissions revision. Switching mode waits for a
  restart.

## The `env` key

Controls which of your environment variables the shell gets.

```json
{
  "version": 1,
  "env": {
    "mode": "filtered",
    "allow": ["MY_PROJECT_TOKEN", "CUSTOM_*"],
    "deny": ["AWS_*", "DROP_ME"]
  }
}
```

| Field | Value |
|-------|-------|
| `mode` | `"filtered"`, or `"passthrough"`. A policy you import with `--policy` that leaves `env` out is filtered; only an explicit `"passthrough"` lets host variables in |
| `allow` | Extra names to keep. Filtered mode only |
| `deny` | Names to remove, in either mode. **Deny wins** |

A name is letters, digits and `_`, case sensitive, optionally ending in one `*`
as a prefix wildcard. A bare `*`, a `*` elsewhere, duplicates and unknown keys
are refused (exit 125).

**Passthrough** gives the shell your environment minus `deny`, with a warning
naming secret-looking variables (never their values). `vajra init` and the
balanced preset use **filtered**. `--preset review` has no `env` key, so it uses
your configuration's `env` when set and otherwise passes your environment
through; set `env.mode` to `filtered` in your configuration to filter review
runs too.

Filtered mode keeps only:

1. A base set: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `COLORTERM`,
   `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `PWD`, `HOSTNAME`, `SHLVL`, `NO_COLOR`,
   `FORCE_COLOR`, `CLICOLOR`, `CLICOLOR_FORCE`, `COLUMNS`, `LINES`, `EDITOR`,
   `VISUAL`, `PAGER`, `CI`.
2. The variables Vajra sets itself (proxy, cache, temporary folder and so on),
   with its values, not yours. `deny` cannot remove these.
3. The granted agents' own variables:

   | Agent | Keeps |
   |-------|-------|
   | claude | `ANTHROPIC_*`, `CLAUDE_*` |
   | codex | `OPENAI_*`, `CODEX_*` |
   | opencode | `OPENCODE_*`, `XDG_*` |

4. Names matching `allow`.

**Warnings** name variables, never values: secret-looking ones that are passed
through, or kept by `allow`. A name is **secret-looking** if, uppercased:

- any part between underscores is `TOKEN(S)`, `SECRET(S)`, `PASSWORD`,
  `PASSWD`, `PASSPHRASE`, `CREDENTIAL(S)`, `COOKIE`, `APIKEY`, `AUTH` or `KEY`;
- or it starts with `AWS_`, `AZURE_`, `GH_`, `GITHUB_` or `GITLAB_`;
- or it is `GPG_AGENT_INFO`, `DOCKER_HOST`, `KUBECONFIG`, `DATABASE_URL`,
  `REDIS_URL` or `MONGODB_URI`.

This only decides what is warned about, never what is kept.

## The `overload` key

This session's limits for [overload protection](overload.md).

```json
{
  "version": 1,
  "overload": { "maxMemory": "4G", "maxCpu": 4, "graceSeconds": 60, "enabled": true }
}
```

| Field | Value |
|-------|-------|
| `maxMemory` | A size such as `4G` |
| `maxCpu` | A positive number of cores |
| `graceSeconds` | 1 to 3600 (default 60) |
| `enabled` | `true` or `false` |

Your configuration overrides the preset's `overload` keys; where it sets none,
the built-in defaults apply. A policy passed with `--policy` states its own
`overload` keys as given (omitted keys come from your configuration and
defaults), but `"enabled": false` is still ignored unless you turned overload
protection off yourself (your configuration or `--no-overload-guard`).

## The `limits` key

Hard caps that stop the session at once
([details](overload.md#limits-of-your-own)).

```json
{
  "version": 1,
  "limits": { "maxDisk": "2G", "maxProcesses": 500 }
}
```

| Field | Value | Default |
|-------|-------|---------|
| `maxDisk` | A size, or `"0"` for no cap | Half the free space at start, at least 1 GiB |
| `maxProcesses` | 1 or more, or `0` for no limit | No polling limit |

Your configuration overrides the preset's `limits`; where it sets none, the
built-in defaults apply. A policy passed with `--policy` states its own `limits`
as given and takes omitted keys from your configuration and defaults. A
command-line flag beats everything for that run.

## Why the policy is limited

Linux Landlock enforces the rules, and its grants **add up**: a right on a
folder applies to everything below, and a deeper rule cannot take it back. So
Vajra refuses to start rather than run looser than your policy says.

| Refused | Why | Do instead |
|---------|-----|------------|
| `write` or `delete` at the project root | The policy file there could not be protected | Grant specific folders; `create` is allowed at the root |
| Taking a right away under a folder that has it (`src/` writable, `src/gen/` not) | Grants add up | Grant only the paths that need it |
| `delete` on a single file | It needs delete on the folder, which reaches every file beside it | Put `delete` on the folder |
| A hidden name inside a writable or create folder | A shared writable folder cannot hide one name | Hide the folder itself, or make the folder read-only and grant its other paths one by one (what `vajra init` proposes) |
| Rules inside `.git`, `node_modules/` or `target/` | These folders are not walked | Use `git`, or a rule on the folder |
| Rules more than eight folders deep | The walker stops there | Move the rule up |

The `create` right at the root also relies on the view, which mounts every
existing name read-only, so a `create` rule refuses to run without the view.
A hidden secret directly in the root (such as `.env` or a root `*.pem`/`*.key`)
is why the balanced default proposal leaves root create off; move it into a
folder hidden as a whole (such as `secrets/`) or remove it to allow new root
names.

**Extra protections**

- Git config files and hook folders inside the project stay read-only, even in a
  writable folder, including ones named by `include.path` or `core.hooksPath`.
  If that cannot be done, the shell refuses to start.
- In commit mode, config, hooks, attributes and `worktrees/` stay read-only.
- Nested repositories found at start are protected too (the scan stops at 10,000
  folders and then refuses). Repositories created later are protected after a
  restart.
- A writable `node_modules/` or `target/` prints a warning, because changes
  there do not show in `git diff` and can run when you build.

The full scan and its limits are in [git-access.md](git-access.md).

## What the policy does not hide

- **Names, without the view.** In `vajra`, `"read": false` removes the name from
  the shell. The test harness that runs the guard without the view hides only
  the content: name and size still show.
- **New files** take their folder's rights and can be rewritten in the same
  session. A hidden path does not stop new files being readable.
- **Symbolic links** cannot have rules. Name the file the link points to.

## Tool caches outside the project

`paths` covers the project only. Package caches go in one folder per project,
`~/.cache/vajra/projects/<name>-<hash>/`, which the shell can write. One project
cannot see another's. `~/.rustup` is read-only and `~/.cargo` is denied apart
from `~/.cargo/bin`.

Cargo's output folder needs both rights:
`"target/": { "write": true, "delete": true }`. See [caches.md](caches.md).

## Reading the rights

- The status lines list the policy source, writable paths, create folders and
  hidden paths, one labelled line each. `--verbose` prints them as separate
  `vajra:` lines.
- Under the balanced default no write or delete is granted anywhere. Only the
  project root can create new names, and a hidden secret at the root stops that
  too. `--preset review` grants no create either.
- `vajra why <path>` explains one path for a fresh launch, and
  `vajra why --session <id>` answers from a running session's recorded rules
  snapshot (older records fall back to an estimate).
- The [dashboard](dashboard.md) shows every file and folder of the selected
  running session, where each right comes from, and lets you change its
  pending policy; the session records each change as a new permissions revision.
  No checkout file is written.

## A checkout policy file the command wrote

A `.vajra.json` in a project is an ordinary file as far as launches are
concerned: Vajra does not read it, move it aside or watch for one, and no
session, dashboard or trust record makes it apply. If the root allows creating
new names, a confined command can create such a file, but it has no effect on
any launch unless a developer reviews it and passes its path with
`--policy <path>`. A link, folder, pipe or oversized file at that path is
ignored by a normal launch and refused by `--policy`.

The legacy `vajra trust` command still records the SHA-256 of an exact
`.vajra.json` for the project under `$XDG_STATE_HOME/vajra/project-trust/`, and
`vajra trust --revoke` removes that record, but the record is file management
only and authorises no launch. `vajra trust --list` shows recorded projects.

## Learning new rights (`--learn`)

```bash
vajra run --learn -- <command>
```

Runs under your current policy, loosening nothing, and then proposes rules for
what was attempted, with evidence. Secrets, hidden paths, `.git`, the policy
file, the root and your home directory are reported but never proposed. Nothing
is written unless you agree or pass `--learn-write`, which writes a
compatibility `.vajra.json` (not read at launch). See [learn.md](learn.md).

## Undoing a compatibility file write

`vajra init` writing over an existing `.vajra.json` and `--learn-write` keep
the previous text, up to 20 copies, where the shell cannot see them. Neither the
dashboard nor a session writes `.vajra.json`, so they create no copies. A hand
edit keeps no copy.

```bash
vajra undo --list    # the copies, and what each would change
vajra undo           # restore the last one
vajra run --policy .vajra.json -- <command>   # use the restored file for one run
```

See [cli.md](cli.md#vajra-undo).

## Changing the design

Record a change to the format here before making it. Related:
[output folder options](output-folders.md) and
[residual risks](threat-model.md#residual-risks). A separate `"hidden"` key is
not needed: `"read": false` already hides the name.
