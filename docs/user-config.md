# Your configuration for each agent: `config.json`

A project's `.vajra.json` decides what a confined command may do **inside that project**. It says nothing about which agent you prefer, how much network that agent gets, or which of your environment variables it may keep — and it should not: a project file travels with the code, and code you cloned did not write your preferences.

So Vajra also reads **one file of your own**, outside every project:

```
$XDG_CONFIG_HOME/vajra/config.json   when XDG_CONFIG_HOME is an absolute path
~/.config/vajra/config.json          otherwise
```

Only the outer `vajra` process reads it. Vajra never writes it except through `vajra config set/unset` (below), and the confined shell cannot see it: it sits under a home directory the view does not contain, no grant may name it, and a test proves it is absent inside.

A missing file is not an error. It means no user configuration, and the built-in defaults apply — including as the floor a project's `.vajra.json` cannot loosen without your consent (see [Precedence, and the floor](#precedence-and-the-floor)).

## The shape

```json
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
    },
    "opencode": {
      "network": { "mode": "restricted", "presets": ["opencode-go"], "allow": ["registry.npmjs.org:443"] }
    },
    "codex": {
      "env": { "mode": "filtered", "allow": ["CODEX_CUSTOM_VAR"] },
      "git": "commit"
    }
  }
}
```

Each section (`default`, and one per agent) may contain the same keys a `.vajra.json` has for these settings, with the same shapes and the same refusals:

- `preset` — `"balanced"` or `"review"`. Used only when the project has no `.vajra.json`.
- `network` — the `.vajra.json` `network` key: `mode` (`open`/`restricted`), `presets`, `allow`, validated exactly the same way (see [project-policy.md](project-policy.md#the-network-key-enforced-when-restricted)).
- `env` — the `.vajra.json` `env` key: `mode` (`passthrough`/`filtered`), `allow`, `deny`, validated exactly the same way.
- `grants` — `{ "read": [absolute paths], "write": [absolute paths] }`: extra paths **outside the project** this agent may use. See [Grants](#grants-outside-the-project) below.
- `git` — `"commit"` to opt in, or `"read-only"`. It is also a floor against the project file: a project's `"commit"` is looser than your `"read-only"` (below). The same refusals as a project file setting it: a real `.git` directory inside the project is required, or a validated linked-worktree pointer file (in a linked worktree the agent can then move any branch of the main repository; see [git-access.md](git-access.md#commit-mode-in-a-linked-worktree)).
- `overload` — `{ "maxMemory": "4G", "maxCpu": 4, "graceSeconds": 60, "enabled": true }`: the session's overload limits, in the same shapes as the `--max-memory`, `--max-cpu`, `--overload-grace` and `--no-overload-guard` flags (see [overload.md](overload.md)). `maxMemory` is a size string, `maxCpu` a positive number of cores, `graceSeconds` a whole number from 1 to 3600 and `enabled` a boolean; any other value is refused naming the file and the key. It is a floor against the project file (below), and a flag on the command line wins over it field by field.
- `limits` — `{ "maxDisk": "2G", "maxProcesses": 500 }`: the session's disk growth cap and process limit, in the same shapes as the `--max-disk` and `--max-processes` flags (see [overload.md](overload.md)). `maxDisk` is a size string, or `"0"` to turn the default-on cap off (half the free space at session start, at least 1 GiB, when nothing sets it); `maxProcesses` is a whole number of at least 1, or `0` to turn the process limit off (the polling limit and the built-in kernel cap alike; the polling process limit itself has no default — see [overload.md](overload.md)). Any other value is refused naming the file and the key. It is a floor against the project file (below), and a flag wins over it field by field (`--max-disk 0` or `--max-processes 0` turns that cap off for that run).

`default` applies to every launch; an agent's own section overrides it field by field (`network.presets` and `allow` lists, `env.allow`/`deny` lists and `grants` are unioned across the two).

Unknown keys, unknown agents, wrong types, an unreadable file, or a file or directory writable by group or other are refused at startup with exit 125 and a message naming the file, the key and the reason — exactly like a bad `.vajra.json`. A file anyone can write could change your protections, which is why its permissions are checked too. `vajra config validate` runs the same checks without starting anything.

This applies to every way an agent is started: `vajra <agent>`, `vajra run --agent <agent>`, a command recognised by its basename (`vajra run -- claude`), and a headless run started by another program (`vajra run --headless --no-notice --agent <agent> -- <binary>`). A plain shell or `--agent all` has no single agent, so only the `default` section applies there; `--agent none` likewise.

## Precedence, and the floor

Per setting, the order is:

1. the project's own `.vajra.json`,
2. `agents.<name>` in your file,
3. `default` in your file,
4. the built-in balanced default.

(An explicit `--preset` on the command line is your choice for that one run, so it sits above the user file — and below a project file, as before.)

Some keys are the exception, and the exception is the point of the file. For **`network`, `env`, `overload`, `limits` and `git`, your configuration is a floor**: a project's `.vajra.json` may make them stricter, but may not loosen them below what your configuration sets for that agent, **unless you trust that exact file** (below). Where your configuration sets no value for one of these keys, the floor is the **built-in balanced default**, so the floor exists for everyone, whether or not they ever wrote a configuration file. The loosening parts are dropped, and one line on stderr says so:

```
vajra: ignored .vajra.json network: it is looser than your configuration for claude
vajra: ignored .vajra.json env: it is looser than your configuration for claude
vajra: ignored .vajra.json overload: it is looser than your configuration for claude
vajra: ignored .vajra.json limits: it is looser than your configuration for claude
vajra: ignored .vajra.json network, env: looser than the built-in defaults; to review and apply them for this project run: vajra trust
```

The first four lines name a key that is looser than a setting *you* wrote. The last line is the one everybody can see: it names every dropped key and the command that reviews them. (With a configuration there can be both kinds.) The reason is simple: a cloned repository ships its `.vajra.json`. If that file could switch an agent to open networking, passthrough environment or commit mode just by being there, cloning a project would quietly turn off the protections Vajra starts with, and the ones you configured. Rights *inside* the project (`paths`, `default`) are the project's to state; the floor below your settings is yours.

### Your consent to one file

A file that is no looser than the floor, on every key, is applied as written and never asks anything: a repository with no `.vajra.json`, or with the one `vajra init` writes, starts with no prompt and no new line. A looser key applies only if you trusted *this exact file for this project*:

- **On a terminal**, before the session starts, `vajra` prints each key that is looser than the floor with what it does, one plain line each (`network: open — the agent can reach any host`), and asks `Apply these for this project? [y/N]`. Yes records your consent and applies the keys; no, or Enter, starts the session with the looser keys dropped (stricter keys are still honoured) and prints the line above, which says how to trust later.
- **Anywhere else** (no terminal on stdin or stdout, `--headless`, or inside a wrapper started by another program) nothing is asked: the looser keys are dropped with that one line.
- **`vajra trust`** shows the same keys and asks (`--yes` to answer without asking, which is what a script needs); `vajra trust --revoke` removes the consent and `vajra trust --list` lists the trusted projects. See [cli.md](cli.md#vajra-trust).

Your consent is the SHA-256 of the file's bytes under the project's real path, in Vajra's state directory (`$XDG_STATE_HOME/vajra/project-trust/`, mode `0700`/`0600`, outside the project). Any change to the file, one byte included, makes it a different file, so the consent is gone and the keys are dropped again; restoring the exact text brings it back. The confined shell cannot reach the state directory, so it cannot record a consent, and a `.vajra.json` it writes is never trusted (see [project-policy.md](project-policy.md#a-policy-file-the-command-wrote)). A link, a pipe or a file over 1 MiB has no hash and can never be trusted. A file you write yourself with `vajra init`, or save through the control page or `vajra undo` on top of text you had trusted (or on no file), is recorded as trusted automatically; an edit made on top of a cloned file whose looser keys you never agreed to is not, so those keys cannot be laundered into a trusted file by saving a harmless-looking change.

"Looser" is defined conservatively, per key:

- **Network mode:** `open` is looser than `restricted`. Under a restricted floor, a project that omits `network` gets the floor's network, and a project that sets it open has that ignored and gets the floor's too.
- **Network hosts:** under a restricted project, a host in the project's effective list (presets expanded) that is not in the floor's *resulting effective* list is looser, and only those hosts are dropped — the intersection of the two lists runs. The floor's effective list is your explicit `network.presets` base if you set one, otherwise the built-in default (the agent's presets plus the detected ecosystems' registries), plus your `network.allow` entries either way. A project restricted to a subset of that list is stricter and honoured as written. A restricted project under your `open` is stricter and honoured whole.
- **Env mode:** `passthrough` is looser than `filtered`, and a file that omits `env` is passthrough (the older meaning of an omitted key), so it is looser too and runs filtered until you trust it. Under a filtered floor, a project that sets passthrough has that ignored and runs filtered.
- **Env allow:** in filtered mode, an `allow` pattern the project lists that the floor's allow list does not cover (the built-in floor allows nothing beyond the base set and the agent's own variables) is looser and is dropped. A name is covered by itself or by a wildcard whose prefix it starts with; a wildcard (`FOO_*`) is covered only by a wildcard with a prefix of its own prefix. A project filtering to fewer variables than the floor allows is stricter and honoured.
- **Env deny:** a `deny` pattern you set always survives, whatever the project says; the effective deny list is the union. A project dropping your deny is loosening, and the dropped protection is restored.
- **Overload:** a project may tighten a limit — a smaller `maxMemory` or `maxCpu`, or a shorter `graceSeconds` — but a larger limit or a longer grace than yours is looser and dropped to yours, field by field. With no setting of yours, a memory or CPU limit can only add a stop, so it is never looser, and the grace is judged against the built-in 60 seconds. A project file may never turn the guard off, **trusted or not**: `"enabled": false` in `.vajra.json` is ignored with its own line (`vajra: ignored .vajra.json overload: a project file cannot turn off overload protection`), and it is not a key the consent can apply, because a repository should never decide that the guard that stops a runaway session is off. Your own `"enabled": false` stands unless the project turns it back on, which is a tightening. A `--max-memory`, `--max-cpu`, `--overload-grace` or `--no-overload-guard` flag wins over both files for that run.
- **Limits:** a project may tighten a limit — a smaller `maxDisk`, or a smaller `maxProcesses` — but a larger cap or process limit than yours is looser and dropped to yours, field by field, and a project's `"maxDisk": "0"` or `"maxProcesses": 0` against a finite cap of yours is loosening too (off is the loosest setting) and is dropped. With no setting of yours, the floor for the disk cap is the built-in default (half the free space at session start, at least 1 GiB): a project cap above that, or `"0"`, is looser, and a smaller cap is not; a finite process limit can only add a stop, so it is never looser than none, but `"maxProcesses": 0` turns off the built-in kernel process cap (where a cgroup is active, see [overload.md](overload.md)) and is looser. Your own `"maxDisk": "0"` or `"maxProcesses": 0` stands unless the project tightens it with a finite cap. A `--max-disk` or `--max-processes` flag wins over both files for that run, and `--max-disk 0` or `--max-processes 0` turns that limit off for that run.
- **Git:** `"git": "commit"` is looser than read-only, because commit mode makes the project's own `.git` writable: the agent can write commits, branches, tags and objects (and in a linked worktree move any branch of the main repository), and Git later runs on what it leaves there, outside the sandbox. Hooks, config and the pointer files stay read-only during the session, but a tracked `.gitattributes` the agent can edit can activate a filter you already configured, and state such as a new `commondir` or a rebase `exec` line is only detected afterwards (see [git-access.md](git-access.md)). So a project's `"commit"` applies only for a file you trusted — unless your own configuration already says `"commit"` for that agent, in which case it is no looser. A project's explicit `"read-only"` always wins over your `"commit"` (stricter), and a project file silent on `git` takes your setting.

The same rules apply when the project has no `.vajra.json` at all: there is no file to consent to, so your `network`/`env` simply take their place above the built-in preset (your `env` replaces the balanced preset's filtered env if you set passthrough, for example).

When a user file contributed to a session, the startup status line names it:

```
vajra: /home/you/code/app: balanced (not saved; …); writable none (read-only); create in .; 0 hidden; env: filtered; network: restricted: no hosts allowed; config: claude
```

`config: claude` means Claude's section contributed; `config: default` means only the `default` section did.

## Grants outside the project

`grants` are the only way the user file widens file access beyond the project and the agent profiles. A read grant names a path the agent may read but not change; a write grant names one it may also change. They go through exactly the same machinery as profile paths and `--allow-*` grants — the bubblewrap view binds them and Landlock grants them — so a granted path is visible and usable, and an ungranted neighbour is not.

They are deliberately hard to aim at anything sensitive. Each path must be absolute, contain no `..`, exist already (Vajra creates nothing for a grant), and is stored and enforced after resolving symlinks. Refused, with the reason: `/`, the home directory itself, a parent of the home directory, a system directory (`/usr`, `/etc`, …), a path inside or overlapping the project (rights inside the project are `.vajra.json`'s alone, and a grant there would override it because Landlock adds rights up), a path inside **another** agent's state directory (one agent's session must not reach another's login), a write grant over a directory the agent's profile deliberately keeps read-only (such as OpenCode's config directory), the configuration directory itself, the activity records, and Vajra's per-project caches. The session checks compare grants by device and inode as well as by spelling, so a bind mount of the config directory (or of home, or of a system directory) onto an innocent path does not disguise it — the same test the project guard applies to home. A grant into the agent's *own* state directory is allowed but redundant: the profile already grants it.

## `vajra config`

```
vajra config path                          print the file's path
vajra config show [--agent <name>]         effective settings + where each came from
vajra config validate                      check it the way startup would (exit 0/125)
vajra config set <agent|default> <key> <value>
vajra config unset <agent|default> <key> [value]
```

`show` prints the merged settings for one agent (or the `default` section with no `--agent`), one line per setting with its source — `agents.claude`, `default`, or `built-in`. With no file it prints the built-in defaults. For the network it prints what a session would run: with nothing set, `network.mode: restricted (built-in default)` with the built-in hosts (the agent's presets plus the ecosystems detected in the current project), your added `network.allow` hosts on their own line, and the resulting effective host list. It never prints an environment variable's **value**; it reads no environment at all, only names you wrote in `allow`/`deny`.

`set` accepts a small whitelist: `preset`, `network.mode`, `network.preset` (adds), `network.allow` (adds), `env.mode`, `env.allow` (adds), `env.deny` (adds), `grants.read` (adds), `grants.write` (adds), `overload.maxMemory`, `overload.maxCpu`, `overload.graceSeconds`, `overload.enabled` (`true`/`false`), `limits.maxDisk` (a size, or `0` for off) and `limits.maxProcesses` (a whole number of at least 1). `show` prints the four `overload.*` lines with their sources too, with the built-in defaults (`enabled: true`, no memory or CPU limit, grace 60) when unset, and the two `limits.*` lines: the configured disk cap (or `disabled`, or the built-in default sized from the free space here — half of it, at least 1 GiB — with source `built-in`) and the process limit (or `none`). Adding a network preset or host implies `network.mode: restricted` when no mode is set yet, and adding an `env.allow` implies `env.mode: filtered` when no mode is set yet; adding under an explicit opposite mode is refused by the same validation a session uses. Every write is validated with the startup loader **before** anything is replaced, written atomically (a temp file in the same directory, renamed over the target) with the file at mode `0600` in a `0700` directory Vajra creates, refuses to follow a symbolic link at the config path, and keeps unrelated content. An edit whose result startup would refuse leaves the old file byte-for-byte untouched.

`unset` removes a key, or one entry of a list when a value is given (`vajra config unset claude network.allow registry.npmjs.org:443`). `git` can be unset but not set — commit mode is a hand-written opt-in, on purpose.

`vajra doctor` prints one `Config` row: the path and `valid`, `not present`, or the refusal reason startup would give.

## Security reasoning, in one paragraph

The user file is the developer's standing instructions to their own tool, read only by the trusted outer process. The project file is data that arrives with a clone. Keeping the second from loosening the first (or, with no user file, the built-in defaults) — for the settings that decide what leaves the machine, what secrets enter the shell, how much a session may use and whether `.git` is writable — unless the developer agreed to that exact file, is what makes per-agent configuration, and Vajra's defaults, safe to rely on: an agent's network and environment are the developer's choice in every project, while each project still controls the rights to its own files. Grants widen access only where the developer named an exact, existing, resolved path outside the project, never over the project, another agent's state, a deliberately read-only profile directory, or the file itself. Everything is validated before anything starts, and a refusal is a refusal (exit 125), never a quieter fallback.

## The built-in default network

Without a `network` setting here, in the project, or on the command line, a session is restricted to the agent's model API and the project's registries (see [network-policy.md](network-policy.md)). Your own `network` setting for an agent (or `default`) is also the floor a project file cannot loosen. To go back to an open network everywhere: `vajra config set default network.mode open`.

### Your `network.allow` adds to the default

`vajra config set claude network.allow host.example:443` — the command a refusal, `vajra why` and `vajra activity` print — **adds** `host.example` to the effective default list: Claude keeps `api.anthropic.com:443` and `platform.claude.com:443`, and the project's registries stay reachable too. The effective list is the agent's presets plus the detected ecosystems' presets, plus your allow entries. Two parts of your setting keep their own meaning: an explicit `network.mode: open` still opens the network, and an explicit `network.presets` list you set still defines the base (your allow entries are added to that base, not to the built-in default):

```bash
vajra config set claude network.allow host.example:443   # adds to the default: anthropic + this project's registries + this host
vajra config set claude network.preset npm               # an explicit base of your own, if you want one: npm + your allow entries
```

A project's own `.vajra.json` is different, and this is deliberate: its `network` key states that project's **complete** list, not an addition to anything. When a project file names a network (every file `vajra init` writes does), the session runs only the hosts that are in both that list and your resulting effective list above — the floor — so a host you added only here does not reach such a project until it is in its `.vajra.json` as well. A project file that says nothing about the network takes your resulting effective list whole. `vajra why --agent <name> <host>:443` shows the result without starting anything, and `vajra config show --agent <name>` prints it with your added hosts shown separately from the built-in ones. For one project, the **Allow** button on the [control page](control-page.md) is simpler: it adds the host to the list the session is already running with, which is saved in that project's file.
