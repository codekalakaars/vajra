<!-- Generated from docs/configuration.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Configuration

Two files decide a session, and they belong to different owners: your own per-agent configuration outside every project, and the project’s `.vajra.json` inside it. A floor made of your settings — or the built-in defaults where you set none — stops the project file from loosening the protections that decide what leaves the machine.

On this page

- [The project policy: .vajra.json](#project-policy)
- [Your configuration: config.json](#user-config)
- [Precedence, the floor, and vajra trust](#floor-and-trust)
- [Grants outside the project](#grants)
- [Environment scrubbing](#env-scrubbing)
- [Git mode](#git-mode)
- [Ecosystems, caches and output folders](#ecosystems-caches)

## The project policy: `.vajra.json`

```
{
  "version": 1,
  "git": "commit",
  "default": { "read": true, "write": false, "delete": false },
  "paths": {
    "src/":        { "write": true },
    "migrations/": { "write": true, "delete": true },
    "secrets/":    { "read": false },
    "README.md":   { "write": true },
    "docs/":       { "create": true }
  }
}
```

- `version` must be `1`. Unknown keys and non-boolean rights are refusals; startup exits 125 naming the file and key.
- `default` sets rights for the whole project (omitted fields: `read: true`, `write: false`, `delete: false`). `paths` maps project-relative paths to rights: a key ending in `/` is a folder covering everything beneath it; without the slash it is a file. The longest matching key wins.
- A named path must exist when the command starts, match what is on disk, and not be a symbolic link. `node_modules/` and `target/` take one uniform folder rule (read/write/delete, never create) at any depth; rules inside them are refused.
- Without a file, nothing is written: an in-memory policy applies instead (`balanced` by default, `--preset review` for read-only).

### What each right means

| Right | On a folder | On a file |
| --- | --- | --- |
| `read` | List the folder and open what is in it | Open the file |
| `write` | Create and change files and folders in it, and rewrite files already there | Change the file |
| `delete` | Remove entries inside it, including nested ones (not the folder itself) | Not allowed on its own — put `delete` on the folder |
| `create` | Make new files and folders directly in it and change the ones made this session; existing names stay read-only. Not inherited. | Not for files |

The limits come from Landlock: grants add up, so the guard refuses a policy that asks to write or delete at the root, to take a right away below a folder that has it, to delete a single file, or to hide a name (`"read": false`) inside a writable or create folder.

`create` at the root is the one exception the view can enforce with read-only mounts of existing names.

Rules deeper than eight folders are refused rather than ignored.

## Your configuration: `config.json`

One file of your own, outside every project — `$XDG_CONFIG_HOME/vajra/config.json` when that variable is an absolute path, else `~/.config/vajra/config.json`.

- Only the outer `vajra` process reads it; the confined shell cannot see it, and no grant may name it.
- A missing file is not an error: the built-in defaults apply, including as the floor below.
- An invalid file, a link, or a file writable by group or other is refused at startup (125) — `vajra config validate` runs the same checks without starting anything.

```
{
  "version": 1,
  "default": { "preset": "review" },
  "agents": {
    "claude": {
      "preset": "review",
      "network": { "mode": "restricted", "presets": ["anthropic"] },
      "env": { "mode": "filtered", "allow": ["MY_PROJECT_TOKEN"] },
      "overload": { "maxMemory": "4G", "maxCpu": 4, "graceSeconds": 60, "enabled": true },
      "limits": { "maxDisk": "2G", "maxProcesses": 500 }
    }
  }
}
```

Each section (`default`, plus one per agent: `claude`, `opencode`, `codex`) may set: `preset` (`balanced`/`review`, used only with no project file), `network`, `env`, `grants`, `git`, `overload` and `limits` — in the same shapes as the project file.

- Where you set no value, the built-in balanced default applies.
- Manage the file with `vajra config path|show|validate|set|unset`; writes are atomic, validated before replacing, and keep unrelated content.
- `git` can be unset but not set — commit mode is a hand-written opt-in.

## Precedence, the floor, and `vajra trust`

Per setting, the order is: the project’s `.vajra.json`, then your `agents.<name>` section, then your `default` section, then the built-in balanced default. (For the preset choice only, an explicit `--preset` sits above your file and below a project file, for that run only.)

Five keys are the exception, and the exception is the point.

For **`network`, `env`, `overload`, `limits` and `git`**, your configuration — or the built-in default where you set none — is a **floor**: a project file may make them stricter, but a looser part is dropped with one stderr line naming the key, unless you trusted that exact file for this project.

Rights *inside* the project (`paths`, `default`) are not floored; they are the project’s to state.

| Key | Looser than the floor means |
| --- | --- |
| `network` | `open` instead of restricted, or any effective host outside the floor’s resulting list. Only the extra hosts are dropped; a narrower list is honoured. |
| `env` | `passthrough` instead of filtered — including a file that omits `env` — an `allow` pattern the floor does not cover, or a dropped `deny` (your deny always survives). |
| `overload` | A larger memory/CPU limit or a longer grace than yours (built-in grace 60s where you set none). `"enabled": false` in a project file is never applied, trusted or not. |
| `limits` | A larger disk cap or process limit than yours, or switching either off (`"maxDisk": "0"`, `"maxProcesses": 0`) against a finite floor. |
| `git` | `"git": "commit"` where the floor is read-only. |

On a terminal, `vajra` lists each looser key in one plain line and asks `Apply these for this project? [y/N]` before starting; a yes records trust.

- Without a terminal, with `--headless`, or inside a wrapper, nothing is asked: the looser keys are dropped with one line naming `vajra trust`.
- `vajra trust` shows the same keys and records your yes (`--revoke` takes it back, `--list` lists trusted projects).
- Consent is the SHA-256 of the file’s exact bytes stored under the project’s real path outside the project — any one-byte change revokes it, and a file the confined command wrote is never trusted. Files `vajra init` writes ask for nothing.

> **When your configuration contributed** to a session, the startup line ends with `config: <agent>` (or `config: default`).

## Grants outside the project

`grants` in your configuration (`{ "read": [...], "write": [...] }`, named with `vajra config set <agent> grants.read|grants.write <path>`) are the only way to widen access beyond the project and the agent profiles.

- Each path must be absolute, contain no `..`, already exist, and is enforced after resolving symlinks.
- Refused, with the reason: `/`, the home directory or a parent of it, a system directory, a path inside or overlapping the project, a path inside *another* agent’s state, a write grant over a directory a profile deliberately keeps read-only, the configuration directory, the activity records, and the per-project caches.
- Checks compare device and inode as well as spelling, so a bind mount cannot disguise a refused path.

## Environment scrubbing

The `env` key is `{ "mode": "passthrough"|"filtered", "allow": [...], "deny": [...] }`. The balanced default and every `vajra init` proposal use `filtered`, so a fresh project filters by default. In filtered mode the confined environment holds only:

- the **base set** (such as `PATH`, `HOME`, `TERM`, `LANG`, `EDITOR`, and every `LC_*`);
- **Vajra’s own variables** with the values Vajra computed (proxy variables, cache variables, private `TMPDIR`), which a developer-supplied value cannot impersonate and `deny` can never remove;
- the **chosen agent’s own variables** — Claude `ANTHROPIC_*`/`CLAUDE_*`, Codex `OPENAI_*`/`CODEX_*`, OpenCode `OPENCODE_*`/`XDG_*` (a list keeps the union, `--agent none` keeps none); and
- names matching `allow` (exact names, or a prefix wildcard such as `AWS_*`).

`deny` wins over all three sources in either mode.

Passthrough mode passes your environment through minus `deny` — and because a project file that omits `env` means passthrough, such a file needs your trust before it applies (see the floor above).

Vajra never prints a variable’s value: warnings name variables only, such as `vajra: env: passing through 2 secret-looking variables: MY_TOKEN, NPM_TOKEN (values are not shown); see docs/project-policy.md to filter them`, or `vajra: env: filtered; kept K of M variables`.

## Git mode

By default Git is **read-only**: the agent can inspect the repository while `.git` stays read-only, and the Git config it sees is a scrubbed copy with credentials removed (URL userinfo, auth headers, secret-named keys, inline credential helpers) — otherwise a token in `.git/config` or `~/.gitconfig` would simply be readable.

A config file the scrubber cannot parse refuses startup (125) naming the file; `--allow-unscrubbed-git-config` is the explicit way past that refusal, and it prints a warning because those credentials then become readable inside.

`"git": "commit"` is an explicit opt-in, applied only for a trusted file (or your own configuration): the agent may write commits and move branches — in a linked worktree, any branch of the main repository — while config, hooks and pointer files stay read-only or absent. `--git commit` on a session command (`vajra run --git commit -- …`, `vajra --git commit`, `vajra --git commit claude`) turns it on for that run only, writing and trusting nothing. When Git is read-only, the startup status block and the agent’s notice say commits are blocked, and `vajra why --op write .git` names these ways instead of a path entry, which the loader refuses for `.git`.

Some hidden Git state (a new `commondir`, a rebase `exec` line) is detected after the fact rather than prevented, and reported at the next start.

`vajra init --git commit` adds the key and records the file as trusted, because you asked for it.

What that means in practice:

- Hooks, Git config (including `core.hooksPath` and files config includes), and related metadata stay read-only or absent in both modes, so the agent cannot plant a hook or config that runs when you later run Git outside the sandbox. The same protection covers submodule metadata and, for a linked worktree, only the validated pieces belonging to that worktree are bound — read-write in commit mode only for the pieces Git needs to commit.
- In commit mode the agent may write commits and move branches — in a linked worktree, any branch of the main repository — while that read-only core stays read-only.

  - Some hidden Git state (a new `commondir`, a rebase `exec` line) is still detected after the fact rather than prevented, and reported at the next start;
  - Git you run later operates on what commit mode leaves behind, outside the sandbox.
- Configuring a remote or its tracking branch, and registering a submodule, write Git config and so fail in the sandbox in both modes; ordinary commits and branch creation do not.

> **Policy files the agent writes:** a `.vajra.json` that appears during a session that started without one is moved aside to `.vajra.json.untrusted-<time>` with a message, whether the session ends first or the next start finds it. Review it yourself before renaming it back.

## Ecosystems, caches and output folders

One ecosystem table drives detection, the `vajra init` proposal, tool caches, output folders, registry presets and read-only toolchain homes (such as `.nvm`, `.pyenv` or `.rustup`, granted only when a `bin` or `shims` directory inside one is on `PATH`).

A project is recognised by its detection files at the root — real files only, never a symbolic link — and a monorepo root can declare several ecosystems at once. Registry presets are covered in [Network policy](network.md#ecosystem-presets).

### Output folders

Existing output folders of a detected ecosystem (for example `dist/` or `target/`) get `write` and `delete` in the `vajra init` proposal.

`vajra init --create-output-dirs` also creates missing literal output folders; nothing is ever created from a pattern — the one glob output, `cmake-build-*/`, is expanded only against folders already at the root.

A folder rule lets a tool remove entries inside the folder, including nested entries, but not the folder itself: a tool that removes and recreates its output folder needs `delete` on a disposable parent, or should clear the folder’s contents in place.

### Per-project tool caches

Package managers cannot write their usual caches under your home directory inside a session, so each project gets its own private cache at `~/.cache/vajra/projects/<project>-<hash>/` (mode `0700`, created before the shell starts), and Vajra points the tools at it inside the shell — for example npm, pip, Cargo and Go build and module caches through their usual environment variables.

- The first install in a project is cold; later installs in the same project reuse the directory.
- Stop the shell and delete that one directory to free the space; Vajra remakes it on demand.
- Caches are deliberately never shared between projects, the rest of `~/.cache` stays denied, and `HOME` and `XDG_CACHE_HOME` never move, so an agent’s own state does not move either.
- One special case: when `~/.rustup` exists it is granted read-only so the rustup proxy can run, while `~/.cargo` is not granted (its credentials stay outside) and Cargo’s writable home is the per-project cache.
