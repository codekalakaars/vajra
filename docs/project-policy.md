# The project policy: `.vajra.json`

`.vajra.json` in your project root says what the confined command may read,
write and delete there. `vajra init` proposes one for you; `vajra init --print`
shows it without writing.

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

**Rules for `paths`**

- A key ending in `/` is a folder and everything under it; without it, a file.
- The path must be relative, match what is on disk and exist at start.
- The longest matching key wins.
- A right you leave out comes from the folder above, then `default`. `create` is
  not inherited.
- `node_modules/` and `target/` can have one rule on the folder itself (any
  depth, `read`, `write`, `delete`), nothing inside them.
- Unknown keys, and values other than `true` or `false`, are errors.

**Commit mode** lets Git update the project's `.git`. It applies only from a
file you trusted, because Git later runs what the agent leaves there, outside
the sandbox. `.git` must be a real folder in the project or a validated linked
worktree. In a worktree it also makes the shared objects and refs writable, so
**any branch can be moved**. See [git-access.md](git-access.md).

### A project file cannot loosen your protections

A cloned repository ships its own `.vajra.json`, so it must not be able to
switch protections off.

- For `network`, `env`, `overload`, `limits` and `git`, there is a **floor**:
  your [configuration](user-config.md) where you set the key, otherwise the
  built-in balanced default.
- The file may always be **stricter**.
- A **looser** part applies only if you trusted this exact file (`vajra trust`,
  or yes at the prompt). Otherwise it is ignored:
  `vajra: ignored .vajra.json network, env: looser than the built-in defaults; …: vajra trust`
- `paths` and `default` are the project's to decide, and are not floored.
- A file with **no `env` key** passes your environment through, which is looser
  than the default, so it needs your consent too.

For each setting, this file comes first, then your configuration, then the
built-in default, within the floor above. Exact definitions of "looser" are in
[user-config.md](user-config.md#precedence-and-the-floor).

## What each right means

| Right | On a folder | On a file |
|-------|-------------|-----------|
| `read` | List it and open what is in it | Open it |
| `write` | Create files, folders, pipes and sockets; change files there | Change it |
| `delete` | Remove what is directly in it (not the folder) | Not allowed alone |
| `create` | Make new files and folders directly in it, and change or remove **only those** made this session | Not for files |

**`create`** is for "add files, but do not touch the existing ones". Use
`"default": { "create": true }` for the project root. `write` already includes
it.

- Existing names are read-only and cannot be removed, renamed or replaced.
- New files can be renamed and removed, so editors can save by writing a
  temporary file and renaming it.
- After a restart, a new file is an existing file, and read-only.
- If the folder holds a symbolic link, or a writable subfolder without `delete`,
  nothing in it can be removed or renamed.

Tested in `packages/vajra/test/write-forms.test.mjs`.

**`write`** includes named pipes and unix sockets, which tools such as language
servers and gpg-agent create. Device nodes are always refused, as is a rename
that would leave one behind.

## The `network` key (enforced when `restricted`)

Omit it and the network is **restricted** to the agent's model API and your
project's package registries.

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
| `mode` | `"restricted"` or `"open"`. `open` needs your consent, and cannot have `presets` or `allow` |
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
- **While running**, adding a host in the dashboard works at
  once. Removing one, or switching mode, waits for a restart.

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
| `mode` | `"filtered"`, or `"passthrough"` (the default when the key is omitted) |
| `allow` | Extra names to keep. Filtered mode only |
| `deny` | Names to remove, in either mode. **Deny wins** |

A name is letters, digits and `_`, case sensitive, optionally ending in one `*`
as a prefix wildcard. A bare `*`, a `*` elsewhere, duplicates and unknown keys
are refused (exit 125).

**Passthrough** gives the shell your environment minus `deny`, and needs your
consent. `vajra init`, and the default with no file, use **filtered**, which
keeps only:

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

This project's limits for [overload protection](overload.md).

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

The file may tighten your limits. Raising one needs your consent, and
`"enabled": false` is **always ignored**: only you can turn the guard off.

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

The file may tighten these. A larger value, or `0`, needs your consent. A
command-line flag beats both files.

## Why the policy is limited

Linux Landlock enforces the rules, and its grants **add up**: a right on a
folder applies to everything below, and a deeper rule cannot take it back. So
Vajra refuses to start rather than run looser than your file says.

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

- The status lines list writable paths, create folders and hidden paths, one
  labelled line each. `--verbose` prints them as separate `vajra:` lines.
- With no `.vajra.json`, the balanced default also says why: a folder holding
  a hidden secret stays read-only as a whole, with its other existing files
  and subfolders listed individually (so new names still cannot be created
  directly in it; move the hidden name into a folder hidden as a whole, such
  as `secrets/`, or remove it, to allow the folder as a whole), a hidden
  secret at the root stops creating new names at the root, and the top-level
  folders the default leaves read-only are named with how to allow them
  (`vajra init` at a terminal asks which to make writable; the dashboard
  also can). A folder with more than 200 names at one level, or more than
  500 individually listed paths beside secrets in all, is not listed path by
  path and stays read-only as a whole, which the startup line says too.
- `vajra why <path>` explains one path.
- The [dashboard](dashboard.md) shows every file and folder, where each
  right comes from, and lets you change them.

## A policy file the command wrote

With no `.vajra.json`, the command can create files in the root, including a
`.vajra.json`. That must not become your next policy. So a file that appears
during a session, and that Vajra did not write, is moved to
`.vajra.json.untrusted-<time>`, at the end of the session or before the next. If
you wrote it yourself, review it and rename it back.

Trust is separate:

- Consent is stored in Vajra's state folder, which the shell cannot see.
- It covers the exact bytes of the file (SHA-256). Any change asks again.
- A file the agent wrote is never trusted.
- Saving from the dashboard or `vajra undo` trusts the new text only if the
  old text was trusted, asked for nothing looser than the defaults, or did not
  exist.

## Learning new rights (`--learn`)

```bash
vajra run --learn -- <command>
```

Runs under your current policy, loosening nothing, and then proposes rules for
what was attempted, with evidence. Secrets, hidden paths, `.git`, the policy
file, the root and your home directory are reported but never proposed. Nothing
is written unless you agree or pass `--learn-write`. See [learn.md](learn.md).

## Undoing a change

Each save from the dashboard (and `vajra init --force`) keeps the previous
text, up to 20 copies, where the shell cannot see them. A hand edit keeps no
copy.

```bash
vajra undo --list    # the copies, and what each would change
vajra undo           # restore the last one
vajra restart        # apply it to a running session
```

See [cli.md](cli.md#vajra-undo).

## Changing the design

Record a change to the format here before making it. Related:
[output folder options](output-folders.md) and
[residual risks](threat-model.md#residual-risks). A separate `"hidden"` key is
not needed: `"read": false` already hides the name.
