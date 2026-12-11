# The project policy: `.vajra.json`

`vajra` reads `.vajra.json` from the project root and uses it to decide what the confined command may read, write and delete inside the project. This page is the reference, and records why the format is what it is. The short version is in the [README](../README.md).

`vajra init` can propose a starter `.vajra.json` after inspecting the current project. It prints each proposed right and its risks before asking to write; review it with `vajra init --print`. The proposal is a starting point, and absent output folders need to exist before they can have rules (`--create-output-dirs` creates common output folders for detected ecosystems). Git commit mode is included only when explicitly requested with `--git commit`.

**Precedence with your user configuration, and the floor.** The developer's own per-agent settings live in `$XDG_CONFIG_HOME/vajra/config.json` (see [user-config.md](user-config.md)), outside the project. For each setting the order is: this file first, then `agents.<name>`, then `default`, then the built-in balanced default — with one exception. For the `network`, `env`, `overload`, `limits` and `git` keys below, there is a **floor**: the developer's own configuration where it sets the key, and the built-in balanced default where it does not (network restricted to the agent's model API and the registries of the detected ecosystems, environment filtered, overload on with its built-in grace, the default disk cap, `git` read-only). This file may make these stricter (restricted instead of open, filtered instead of passthrough, a narrower allowlist, an extra `deny`, a smaller overload limit, a smaller disk cap or process limit, read-only instead of commit), and a file that is no looser than the floor on every key is applied as written and never asks anything. A looser part is applied **only if the developer trusted this exact file for this project** (`vajra trust`, or a yes at the terminal prompt before the session starts); otherwise it is ignored with one stderr line naming the keys and the command that reviews them (`vajra: ignored .vajra.json network, env: looser than the built-in defaults; to review and apply them for this project run: vajra trust`), and where the floor is a setting of the developer's own, with the older per-key line too (`vajra: ignored .vajra.json network: it is looser than your configuration for claude`). A cloned repository ships its `.vajra.json`; it must not be able to switch off the network, environment, resource or git protections by shipping a permissive file, with or without a user configuration. The exact definition of "looser" for each key, the consent record and what invalidates it are in [user-config.md](user-config.md#precedence-and-the-floor). The rights inside the project (`paths`, `default`) are not floored: they are the project's to state, and the kernel enforces them.

A file that omits `env` is passthrough (see [The `env` key](#the-env-key)), which is looser than the default, so such a file needs the developer's consent too. `vajra init` writes `"env": {"mode": "filtered"}` and a restricted network, so what it proposes is no looser than the floor and starts without a question.

## The format

```json
{
  "version": 1,
  "git": "commit",
  "default": { "read": true, "write": false, "delete": false },
  "paths": {
    "src/":        { "write": true },
    "migrations/": { "write": true, "delete": true },
    "secrets/":    { "read": false },
    "README.md":   { "write": true },
    "docs/":       { "create": true },
    "node_modules/": { "write": true, "delete": true }
  }
}
```

- `version` must be `1`.
- `git` may be omitted or set to `"read-only"` for today's default, or set to `"commit"` to let Git update the project's own `.git` directory. Commit mode is a looser key: it applies only for a file the developer trusted (see above), because it makes `.git` writable and Git later runs on what the agent leaves there, outside the sandbox (see [git-access.md](git-access.md)). Other values are refused. Commit mode requires `.git` to be a real directory inside the project, or a validated linked-worktree pointer file (this worktree's own admin directory under the common git dir's `worktrees/`, with matching back-pointer); symlinks and any other pointer file are refused. In a linked worktree, commit mode makes this worktree's admin directory and the common `objects`, `refs` and `logs/refs` writable — which means any branch of the main repository can be moved — while config, hooks and the pointer files stay read-only or absent. See [git-access.md](git-access.md#commit-mode-in-a-linked-worktree).
- `default` sets the rights for the whole project. Omitted fields are `read: true`, `write: false`, `delete: false`. Without a file there is no `default` block to apply: an in-memory policy (balanced, the `vajra init` proposal, or read-only with `--preset review`) applies instead and nothing is written.
- `paths` maps project-relative paths to rights. A key ending in `/` is a folder and covers everything beneath it. A key with no trailing slash is a file. The key must match what is on disk, and must exist when the command starts.
- `node_modules/` and `target/` folders can each have one rule on the folder itself, at any depth, with the trailing `/`. That rule applies uniformly to the whole folder and can set `read`, `write` and `delete`; `create` is not supported there. A path inside either folder, or a file named `node_modules` or `target`, cannot have a rule.
- Each entry can set `read`, `write`, `delete` and `create`. `create` is for folders, and `default` can have it too, for the project root. For `read`, `write` and `delete`, a field it leaves out takes the value from the folder around it, or from `default`. `create` is not inherited.
- The longest matching key wins: a file rule beats the folder around it, and a deeper folder beats a shallower one.
- Unknown keys are an error. So is any value that is not `true` or `false`.

## The `network` key (enforced when `restricted`)

`network` is optional. When it is omitted the policy took no position, and the default applies: **restricted**, to the agent's model API and the registries of the ecosystems found in the project (see [network-policy.md](network-policy.md)). A file that wants the host network says `"network": { "mode": "open" }`, which applies only for a file the developer trusted (`vajra trust`); otherwise the shell gets the default restricted network and one stderr line says so. `vajra init` writes the restricted network it proposes.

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

- `mode` is `"open"` or `"restricted"`. `"open"` may not be combined with `presets` or `allow`: that would look restrictive while changing nothing.
- `presets` is an array of names from a local, versioned table in `packages/vajra/src/guard/network-policy.ts`. `opencode-go` expands to `models.opencode.ai:443` and `opencode.ai:443`, `anthropic` to `api.anthropic.com:443` and `platform.claude.com:443`, `openai` to `api.openai.com:443`, `chatgpt` to `chatgpt.com:443` and `auth.openai.com:443`. These are the hosts measured for each agent plus, for Claude and ChatGPT, the token endpoint named in the agent's own binary (see [agent-hosts.md](agent-hosts.md)). Ecosystem presets — `npm`, `pypi`, `go`, `crates`, `maven`, `gradle`, `nuget`, `packagist`, `rubygems`, `jsr`, `pub`, `hex`, `hackage` — expand to their registries' hosts (listed in [network-policy.md](network-policy.md) and [ecosystems.md](ecosystems.md)). Other login, telemetry and product-service hosts are not included because their exact use has not been verified; list one explicitly if you need it. Presets are never fetched or updated while a shell runs, and a repeated preset is de-duplicated.
- `allow` is an array of exact `host:port` entries, lowercase ASCII, with port `443` only in this version. Wildcards, subdomain rules such as `.example.com`, IP literals in any spelling, non-ASCII/IDN names, underscores, spaces, paths, URL schemes, ports other than `443`, missing ports, trailing dots, names longer than 253 characters, labels longer than 63 characters and duplicate entries are refused. Vajra does not normalize an entry: the file must show exactly what is enforced.
- A `"restricted"` policy with an empty effective list is accepted and runs a shell with `vajra: network: restricted: no hosts allowed`.
- The loader exposes the expanded, sorted, de-duplicated list as `network.effective`. The shell starts the proxy from that list and prints it in the restricted banner.
- A restricted shell's `HTTPS_PROXY`, `https_proxy`, `HTTP_PROXY`, `http_proxy`, `ALL_PROXY` and `all_proxy` name the in-namespace relay; `NO_PROXY`/`no_proxy` are `127.0.0.1,localhost,::1`. Tools that ignore these variables have no route and fail closed.
- The control page keeps the `network` key and its position when it saves a rights, Git or network change. Its Network section shows the mode, the preset names, the explicit `allow` entries and the effective list, both for the running shell and for the file on disk. Recent denials from the running proxy are listed with their count and last-seen time; a denial that is a valid DNS name on port 443 gets one **Allow** that adds exactly that `host:443`. A typed entry goes through this same parser. An entry the parser refuses (an IP literal, a non-443 port, a wildcard, uppercase, a duplicate, a name with no port) is refused with its reason and the file is left untouched. Switching between `open` and `restricted` is possible from the page only with the exact confirmation text it shows; switching to `open` clears `presets` and `allow`, because the parser refuses open mode with either. Every edit uses the same atomic validate-before-keep path as a rights change, so a file that could not start is never left behind.
- Changing the allowlist does not change the running shell. A restart after an edit tears down the old proxy, socket and shell and starts new ones from the freshly validated list. The page says this next to the list, and the startup summary prints `vajra: denied hosts can be allowed on the control page`.
- The control page still listens on host loopback only, with its token and Host/Origin checks. A restricted shell cannot reach it, because host loopback is not its loopback.

## The `env` key

`env` is optional. When it is omitted from a policy file, the policy is `passthrough` — which is looser than the built-in filtered default, so a file that omits `env`, or sets passthrough, applies it only after the developer trusted the file (`vajra trust`); until then the shell runs filtered and one stderr line says so. Passthrough means: the confined shell inherits the developer's environment exactly as before this key existed, except that variables matching `deny` are removed and Vajra prints a warning (below) naming any secret-looking variables still passed through. A variable's value is never printed by Vajra: warnings name variables only. Two cases set `"mode": "filtered"` for you: the proposal `vajra init --yes` writes, and the balanced in-memory policy used by every launch when a project has no `.vajra.json` at all (pass `--preset review` there for the read-only, passthrough behaviour).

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

- `mode` is `"passthrough"` (the default) or `"filtered"`. Any other value or type is refused.
- `allow` and `deny` are arrays of variable names. A name is `[A-Za-z_][A-Za-z0-9_]*` optionally ending in a single `*`, which is a prefix wildcard (`AWS_*` matches every name starting `AWS_`). Matching is case sensitive, and lowercase names are allowed because environment variable names are case sensitive.
- `deny` is allowed in either mode and removes every matching developer variable. In filtered mode it removes matches from the base set, the chosen agent's variables and `allow` matches, so **deny wins** over all three; the same exact name may appear in both `allow` and `deny` for that reason.
- `allow` with `"mode": "passthrough"` (including the default mode when `mode` is omitted) is refused: it would look restrictive while changing nothing. Remove `allow` or set `"mode": "filtered"`.
- Every refusal is a `PolicyFileError` whose message contains `env` and the offending entry, and startup refuses (for `vajra run`, exit 125). Refused: `env` not an object; an unknown key inside `env` (only `mode`, `allow` and `deny` are known); a wrong `mode` value or type; `allow` or `deny` not an array; a non-string entry; an empty name; a bare `*`; a `*` anywhere except as the single last character; a name not matching the pattern above; and the same exact name twice within one list. Vajra does not normalize a name: the file must say exactly what is matched.

In `passthrough` mode the environment is the developer's, minus `deny`, with Vajra's own values applied on top. In `filtered` mode the confined environment contains only:

1. The **base set**: `PATH HOME USER LOGNAME SHELL TERM COLORTERM LANG LANGUAGE TZ PWD HOSTNAME SHLVL NO_COLOR FORCE_COLOR CLICOLOR CLICOLOR_FORCE COLUMNS LINES EDITOR VISUAL PAGER CI`, and every `LC_*`.
2. **Vajra's own variables**, with exactly the values Vajra computes for the session, never the developer's: `VAJRA` and every `VAJRA_*` Vajra sets, `PS1`, `TMPDIR`, `TMP` and `TEMP`, the proxy variables (`HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy NO_PROXY no_proxy NODE_USE_ENV_PROXY`) when Vajra sets them for a restricted session, the per-project cache variables (the table in [caches.md](caches.md)), `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` when Vajra set them, `GIT_OPTIONAL_LOCKS` in a linked worktree. A developer-supplied value for one of these names that Vajra did not compute is dropped in filtered mode, not passed through under Vajra's name. **`deny` never removes Vajra's own variables**: deny cannot break the private `HOME`, the shim `PATH`, the notice file, the relay proxy variables, the cache variables or the private temporary directory, in either mode.
3. The **chosen agent's own variables**, declared in its profile in `packages/vajra/src/guard/agents.ts`: claude `ANTHROPIC_*`, `CLAUDE_*`; codex `OPENAI_*`, `CODEX_*`; opencode `OPENCODE_*`, `XDG_*`. So `vajra claude` keeps `ANTHROPIC_API_KEY` but not `OPENAI_API_KEY`; `--agent none` keeps none of them; `--agent all` keeps the union; a list keeps its agents' union; and the plain `vajra` shell keeps the union of its granted agents (its `--agent` list, or the agents installed on this machine). For `vajra run`, the inferred or chosen agents decide this set.
4. Names matching **`allow`**.

Warnings go to stderr only, one line each, with the other `vajra:` startup lines. Values are never shown. In passthrough mode, if any variable still passed to the shell looks secret, Vajra prints `vajra: env: passing through N secret-looking variables: A, B, C (values are not shown); see docs/project-policy.md to filter them`, with names sorted; it prints nothing when none do. In filtered mode it prints `vajra: env: filtered; kept K of M variables` (`M` is the developer's original variable count, `K` how many of those are kept), and if `allow` kept anything secret-looking, a second line `vajra: env: secret-looking variables kept by allow: ...` naming them.

**Secret-looking** is exactly this rule, applied to the uppercased name: split on `_` and secret if any whole part is one of `TOKEN TOKENS SECRET SECRETS PASSWORD PASSWD PASSPHRASE CREDENTIAL CREDENTIALS COOKIE APIKEY AUTH KEY`; or the name starts with `AWS_`, `AZURE_`, `GH_`, `GITHUB_` or `GITLAB_`; or it is exactly `GPG_AGENT_INFO`, `DOCKER_HOST`, `KUBECONFIG`, `DATABASE_URL`, `REDIS_URL` or `MONGODB_URI`. So `MONKEY` and `KEYBOARD` are not secret-looking (no whole part matches), while `API_KEY`, `SSH_AUTH_SOCK`, `GITHUB_ACTIONS` and lowercase `npm_token` are. Vajra's own variables and the chosen agent's own variables are never reported. This rule only decides what a warning names; it never decides what is kept.

The control page keeps the `env` key and its position when it saves a rights, Git or network change, and a restart applies the new key like any other edit.

## The `overload` key

`overload` is optional, and has the same shape in your user configuration (see [user-config.md](user-config.md)). It states this project's session limits for [overload protection](overload.md) — when Vajra warns, stops the heaviest branch, and finally the session:

```json
{
  "version": 1,
  "overload": { "maxMemory": "4G", "maxCpu": 4, "graceSeconds": 60, "enabled": true }
}
```

- `maxMemory` is a size string (`4G`, `500M`) for the session tree's resident memory; `maxCpu` is a positive number of cores; `graceSeconds` is a whole number from 1 to 3600 (default 60); `enabled` is a boolean (default `true`). Any other key, value or type is refused naming `.vajra.json` and the key, and startup exits 125.
- Omitted fields take the user's setting, then the defaults (the machine-relative thresholds in [overload.md](overload.md)).
- **This file is floored** by the user configuration, or by the built-in defaults where the user sets none. It may tighten a limit — a smaller `maxMemory`/`maxCpu`, a shorter `graceSeconds` — but it may not raise a limit or lengthen the grace above the floor's (the built-in grace is 60 seconds) unless the developer trusted the file. It may **never turn the guard off**, trusted or not: `"enabled": false` here is ignored with one stderr line, `vajra: ignored .vajra.json overload: …`. The developer turns the guard off with `--no-overload-guard` or their own configuration, never from a repository's file. A command-line flag wins over both files for that run.
- The control page keeps the `overload` key and its position when it saves a rights, Git or network change, and a restart applies a changed key like any other edit.

## The `limits` key

`limits` is optional, and has the same shape in your user configuration (see [user-config.md](user-config.md)). It states this project's session limits for the [disk growth cap and process limit](overload.md#limits-of-your-own) — when Vajra stops the session at once:

```json
{
  "version": 1,
  "limits": { "maxDisk": "2G", "maxProcesses": 500 }
}
```

- `maxDisk` is a size string (`2G`, `500M`) for the bytes a session may add under the project and its tool cache, or `"0"` to turn the cap off; `maxProcesses` is a whole number of at least 1, or `0` to turn the process limit off. Any other key, value or type is refused naming `.vajra.json` and the key, and startup exits 125.
- Omitted fields take the user's setting, then the defaults: for `maxDisk`, the built-in cap of half the free space at session start, at least 1 GiB (see [overload.md](overload.md)); for `maxProcesses`, no polling limit (where a cgroup is active, the built-in kernel process cap applies instead).
- **This file is floored** by the user configuration, or by the built-in defaults where the user sets none. It may tighten a limit — a smaller `maxDisk` or `maxProcesses` — but a larger limit than the floor's is dropped to it (the built-in floor for the disk cap is the default cap: half the free space at the session's start, at least 1 GiB), and a `"maxDisk": "0"` or `"maxProcesses": 0` is loosening too (off is the loosest setting) and is dropped, each with one stderr line (`vajra: ignored .vajra.json limits: …` where the floor is the user's own, else the consent line above) unless the developer trusted the file. The user's own `"maxDisk": "0"` stands unless this file tightens it with a finite cap. A command-line flag (`--max-disk`, `--max-processes`) wins over both files for that run, and `--max-disk 0` turns the cap off for that run.
- The control page keeps the `limits` key and its position when it saves a rights, Git or network change, and a restart applies a changed key like any other edit.

## What each right means

| Right | On a folder | On a file |
|-------|-------------|-----------|
| `read` | List the folder, and open what is in it | Open the file |
| `write` | Create files, folders, named pipes (FIFOs) and unix sockets in it, change the files already there, and rewrite the files it creates during this session. Device nodes are still refused, and so is a rename that would leave one behind (`RENAME_WHITEOUT`) | Change the file |
| `delete` | Remove what is directly in it. The folder itself is not removed | Not allowed on its own (see below) |
| `create` | Make new files and folders directly in it, and change, rename and remove the ones made during this session. What is already there stays read-only, and cannot be removed, renamed or replaced. Not inherited by the folders inside. Write already includes it | Not for files |

`create` is what to give a folder (or the project root, with `"default": { "create": true }`) when the agent should add files and not touch the ones that exist. A new file can be changed and rewritten for as long as the shell runs; after a restart it is an existing file and read-only, unless a `write` rule covers it.

Renaming and removing new files is what lets an editor or agent save a new file the usual way, by writing a temporary file and renaming it over the name (Claude Code's Write tool does this). It is safe because every name that existed when the shell started is its own read-only mount in the view: the kernel refuses to remove a mount point or rename over one, and the files inside an existing folder are on a read-only mount. Two cases keep the older rule, where nothing in the folder can be removed or renamed, because the mounts could not protect them: a writable folder rule beneath the create folder that has no `delete` (Landlock rights add up, so the removal right would reach its files), and a symbolic link in the create folder, or in a create folder beneath it, when the shell starts (a link cannot be mounted over, and the removal right reaches every folder beneath). The tests are in `packages/vajra/test/write-forms.test.mjs`.

`write` also lets the shell make named pipes and unix sockets. That is no more power than making a regular file in a folder it may already write: the name lives in the same folder and grants nothing outside it. Language servers, watchers, test runners, gpg-agent and ssh put such names in the project or in the private `TMPDIR`, which is why the right is there. Device nodes are different: `mknod` of a character or block device is still refused, because it reaches the hardware rather than just adding a name.

## Why the policy is limited

The kernel enforces this with Landlock. Landlock grants add up: a right granted on a folder applies to everything beneath it, and a rule further down cannot take it back. The native layer walks the project when the command starts and gives each path its rights. That gives four limits, and the guard refuses to start rather than run looser than the file says.

1. **No `write` or `delete` at the root, but `create` is allowed.** The policy file must stay read-only and undeletable, and the only way to protect a file inside a folder that allows writes is to take the right away from that file, which the kernel cannot do. So the root cannot allow them. Give write to the folders and files that need it. `create` at the root is possible because the shell's view (`view/plan.ts`) mounts every name already in the root read-only, the policy file included, and `vajra` checks that the policy file is read-only before it applies Landlock. This is the one right that Landlock does not enforce alone: its grant covers everything beneath, and the mounts are what limit it to the new names. A `create` rule makes the guard refuse to run outside the shell's view.
2. **No taking a right away below a folder that has it.** `src/` writable with `src/gen/` not is refused. Give write to the paths that need it instead.
3. **No `delete` on a single file.** Removing a file needs delete on its folder, and that would also remove every file beside it. Put `delete` on the folder.
4. **No `"hidden": true`, and no hidden name inside a writable or create folder.** In `vajra`, `"read": false` removes the path from the shell's view, so the name is not listed either. A mount cannot hide one name in a folder that is shared with the real project and writable, so that policy is refused: hide the folder itself, or make it read-only.

Two more are checked for the same reason:

- **Inside `.git`, `node_modules` and `target`.** The native walker does not look inside these folders. User path rules for `.git` and anything under it are refused; use the top-level `git` setting. In read-only mode, `.git` stays read-only. Commit mode adds a loader-generated `.git/` grant to Landlock and a writable view mount, then overlays read-only binds on Git config, hooks, attributes, alternates and `worktrees/`. It also grants Landlock REFER only on that `.git/` rule for Git's temporary-object moves. Nested repositories inside writable folders are discovered at startup with a no-follow walk capped at 10,000 directories; a cap hit refuses startup. Git control paths in discovered repositories, including `.git` pointer files, are mounted read-only. Repositories created after startup are not protected until a restart rescans. For `node_modules/` and `target/`, a rule on the folder itself is allowed because it gives one uniform set of rights to everything beneath it; rules inside and file rules for those names are refused. Without an exact folder rule, the walker gives the folder read and run. Writable `node_modules/` or `target/` folders trigger a startup warning because changes there do not show in `git diff` and can run when you build or test.
- **More than eight folders deep.** The walker stops descending at that depth, except that it follows the ancestor path to an explicit `node_modules/` or `target/` folder rule. Other rules below the limit would be ignored, so they are refused.

Git has one additional fixed policy: even if a broad folder is writable, config files and hook directories referenced by the effective Git configuration are pinned read-only when they resolve inside the project. This includes `include.path`, `includeIf.*.path`, and `core.hooksPath` from the repository, nested repositories, submodules, and the developer's global/system config. If a missing reference's nearest existing parent is also needed writable, or an exact policy rule marks the target writable, the shell refuses to start. The full scan, its warnings, and its limits are recorded in [git-access.md](git-access.md).

## What the policy does not hide

- **Names, only through the view.** `read: false` hides the name in `vajra` because the view rebuilds the folder without it. The shell relies on the view to enforce these paths; Landlock does not narrow read for a path already hidden there. If the guard runs without the view, Landlock keeps the file content unreadable but the name and its size still show.
- **New files.** In the `vajra` shell, a new file takes the rights of the folder it is created in, because the folder's grant covers it. With `write`, that includes emptying and rewriting it: a file made with `echo a > src/n.txt` can be written again with `> src/n.txt` or `>> src/n.txt` in the same session. (`write` carries the internal `edit` right; without it, a folder could create a file but never truncate it again.) In a `create` folder a new file can be rewritten the same way, while the names that existed when the shell started stay pinned read-only in the view. A hidden path does not narrow Landlock read in the shell, so new files remain readable. A guard run without the view still narrows read when any `read: false` rule applies; because Landlock withholds `READ_FILE` from directory grants to protect existing files, files created after it starts may be unreadable. This is a limitation of the guard-only test harness, not the `vajra` shell. A file that exists when the command starts gets exactly the rule written for it.
- **Symbolic links.** A rule must name a path that is not a symbolic link. Name the file it points to, inside the project.

## Tool caches outside the project

The policy file decides rights inside the project only. Package managers keep caches, and the home directory is denied, so `vajra` gives each project one directory at `<home>/.cache/vajra/projects/<project name>-<hash>/`. It is made on the host before the shell starts, mounted read-write on its own, and granted to the shell as a path outside the project. It is not a `.vajra.json` rule: a rule cannot point outside the project, and this directory does not need one. Only that project's directory is granted. The private `HOME` contains only the directory names leading to it; another project's cache does not exist in the view, so one project cannot read or write another's cache. Cargo's `CARGO_HOME` points to this same per-project directory's `cargo/` subdirectory. The separate `~/.rustup` toolchain home is read-only, and `~/.cargo` remains denied apart from a PATH directory such as `~/.cargo/bin`. Cargo output folders need both `write` and `delete`: Cargo and rustc rename and remove generated artifacts, so a common rule is `"target/": { "write": true, "delete": true }`. The environment variables and the Cargo details are in [caches.md](caches.md).

## Reading the rights

When `vajra` starts a shell, the quiet status line names the writable paths, the folders that take new names, and the hidden paths with their count; with `--verbose` it prints the parts of the policy that differ from the plain read-only default as separate lines: the paths hidden with `read: false`, the paths it bound read-write, and the folders where new files are allowed. A path that is only read gets no line, and neither does one that is left read-only. If there is no `.vajra.json`, the status line names the balanced default in use and that nothing was saved (or, with `--preset review`, the read-only review policy); with `--verbose` the shell says the balanced default policy applies in memory and nothing was written.

The control page has the full picture. It shows one row per file and folder, with a Read, Write, Delete and Create box, and a Source column that says whether the rights come from a rule, from the folder above, or from `default`, or `hidden` for a path with `read: false`. The Git access selector switches between read-only and commit mode. The `node_modules/` and `target/` folder rows can be edited for Read, Write and Delete; Create is disabled there. Rows inside them stay locked because the folder's rights apply uniformly. `.git` and everything inside it stay locked as path rules. Other locked rows are dimmed, and their tooltip gives the reason: the policy file, a symbolic link, or a path deeper than eight folders. Ancestors of a deep allowed dependency-folder rule stay locked but can be expanded to reach that folder. A box that does not apply, such as Delete or Create on a file, is disabled. A change saves to `.vajra.json`, and the page offers to restart the shell so the new rules apply.

## A policy file the command wrote

With no `.vajra.json`, the balanced default lets the command create new names in the project root, and `.vajra.json` is one of them. A policy file the command wrote must not become the next session's policy, so Vajra checks outside the sandbox: a `.vajra.json` that appears while a session runs without one, and whose text Vajra did not write itself (the control page and `vajra init` record what they write), is moved to `.vajra.json.untrusted-<time>` with a message, at the end of the session or before the next one starts. If you wrote it yourself during such a session, review it and rename it back. The control page judges the file the same way before it builds an edit on it, and a file that cannot be moved aside (the command made the project folder read-only) stops the next start instead of being loaded.

That check and the developer's consent (above and in [user-config.md](user-config.md#your-consent-to-one-file)) are separate and both run. The planted-file check decides whether a `.vajra.json` that appeared during a session may be loaded at all; the consent decides whether the looser keys of a file that is loaded apply. A file the confined command wrote is never recorded as trusted by anything: the consent record is in Vajra's state directory (`$XDG_STATE_HOME/vajra/project-trust/`), which the shell's view does not contain and no grant can name, only the outer `vajra` process writes it (after a yes at the terminal, `vajra trust`, `vajra init`, or the developer's own control-page or `vajra undo` save), and it is keyed by the SHA-256 of the file's bytes, so renaming a moved-aside file back, or any later change, still leaves its looser keys dropped until the developer says yes to that exact text. A save on the control page or by `vajra undo` records the new text only if the text it replaced was trusted (or there was no file): an edit on a cloned, untrusted file does not launder that file's looser keys into a trusted one, and the next start asks again.

## Learning new rights (`--learn`)

When a strict policy is new to a project, `vajra run --learn -- <cmd>` (or `vajra --learn <agent> …`) runs the command under the policy exactly as it stands — nothing is loosened — records the file paths it tried outside its current rights, and ends by printing proposed `paths` rules (or a `default.create` for new root names) with the evidence for each, validated by this same parser. Ecosystem output folders collapse to the folder the [ecosystem table](ecosystems.md) names; secret-looking paths, hidden paths, `.git`, this file, the project root and the home directory are reported as touched, never proposed. Nothing is written unless `--learn-write` is given or the developer answers yes at the terminal prompt, and a write goes through the same history-keeping path as the control page, so `vajra undo` reverts it. The flag is command-line only: a `"learn"` key in this file is an unknown key and refuses startup. The full account — attempts versus outcomes, why there is deliberately no permissive learning pass, and the collapsing and secret rules — is in [learn.md](learn.md).

## Undoing a change

Saving `.vajra.json` through the control page (and `vajra init --force`) first saves the text being replaced as a copy under `$XDG_STATE_HOME/vajra/policy-history/<project>/` (else `~/.local/state/vajra/policy-history/<project>/`), mode `0600` in a `0700` directory the confined shell cannot see — the same state directory as the planted-policy marker, keyed the same way by the project's real path. Only the newest 20 copies are kept; saving a text equal to the newest copy is skipped, and saving is best effort (one warning, the edit still applies). A hand edit of the file makes no copy.

`vajra undo --list` shows the copies newest first with a one-line summary of what each would change from the file now, and `vajra undo [--steps <n>] [--yes]` restores one (`--steps` default 1). The restore writes the saved text back through the same validate-before-keep path as an edit, records it as trusted, and puts the current text back if the saved copy can no longer start; it saves the current text first, so an undo is itself undoable. A running session keeps its rules until restarted (`vajra restart`). See [cli.md](cli.md#vajra-undo).

## Changing the design

The options for output folders, and what each would cost, are in [output-folders.md](output-folders.md); the residual risks are in [threat-model.md](threat-model.md#residual-risks). In `vajra`, `"read": false` already hides the name, through the bubblewrap view. A separate `"hidden"` key is not needed, and the view cannot hide a name inside a writable folder. Record a change to the format here before making it.
