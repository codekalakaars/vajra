# Your configuration for each agent: `config.json`

A project's `.vajra.json` decides what a confined command may do **inside that project**. It says nothing about which agent you prefer, how much network that agent gets, or which of your environment variables it may keep — and it should not: a project file travels with the code, and code you cloned did not write your preferences.

So Vajra also reads **one file of your own**, outside every project:

```
$XDG_CONFIG_HOME/vajra/config.json   when XDG_CONFIG_HOME is an absolute path
~/.config/vajra/config.json          otherwise
```

Only the outer `vajra` process reads it. Vajra never writes it except through `vajra config set/unset` (below), and the confined shell cannot see it: it sits under a home directory the view does not contain, no grant may name it, and a test proves it is absent inside.

A missing file is not an error. It means no user configuration, and the built-in defaults apply.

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
- `git` — `"commit"` to opt in, or `"read-only"`. The same refusals as a project file setting it: a real `.git` directory inside the project is required, or a validated linked-worktree pointer file (in a linked worktree the agent can then move any branch of the main repository; see [git-access.md](git-access.md#commit-mode-in-a-linked-worktree)).
- `overload` — `{ "maxMemory": "4G", "maxCpu": 4, "graceSeconds": 60, "enabled": true }`: the session's overload limits, in the same shapes as the `--max-memory`, `--max-cpu`, `--overload-grace` and `--no-overload-guard` flags (see [overload.md](overload.md)). `maxMemory` is a size string, `maxCpu` a positive number of cores, `graceSeconds` a whole number from 1 to 3600 and `enabled` a boolean; any other value is refused naming the file and the key. It is a floor against the project file (below), and a flag on the command line wins over it field by field.
- `limits` — `{ "maxDisk": "2G", "maxProcesses": 500 }`: the session's disk growth cap and process limit, in the same shapes as the `--max-disk` and `--max-processes` flags (see [overload.md](overload.md)). `maxDisk` is a size string, or `"0"` to turn the default-on cap off (half the free space at session start, at least 1 GiB, when nothing sets it); `maxProcesses` is a whole number of at least 1, or `0` to turn the process limit off (the polling limit and the built-in kernel cap alike; the polling process limit itself has no default — see [overload.md](overload.md)). Any other value is refused naming the file and the key. It is a floor against the project file (below), and a flag wins over it field by field (`--max-disk 0` or `--max-processes 0` turns that cap off for that run).

`default` applies to every launch; an agent's own section overrides it field by field (`network.presets` and `allow` lists, `env.allow`/`deny` lists and `grants` are unioned across the two).

Unknown keys, unknown agents, wrong types, an unreadable file, or a file or directory writable by group or other are refused at startup with exit 125 and a message naming the file, the key and the reason — exactly like a bad `.vajra.json`. A file anyone can write could change your protections, which is why its permissions are checked too. `vajra config validate` runs the same checks without starting anything.

This applies to every way an agent is started: `vajra <agent>`, `vajra run --agent <agent>`, a command recognised by its basename (`vajra run -- claude`), and the T3 wrappers (`vajra run --headless --no-notice --agent <agent> -- <binary>`). A plain shell or `--agent all` has no single agent, so only the `default` section applies there; `--agent none` likewise.

## Precedence, and the floor

Per setting, the order is:

1. the project's own `.vajra.json`,
2. `agents.<name>` in your file,
3. `default` in your file,
4. the built-in balanced default.

(An explicit `--preset` on the command line is your choice for that one run, so it sits above the user file — and below a project file, as before.)

Three keys are the exception, and the exception is the point of the file. For **`network`, `env`, `overload` and `limits`, your configuration is a floor**: a project's `.vajra.json` may make them stricter, but may not loosen them below what your configuration sets for that agent. The loosening parts are dropped, and one line on stderr says so:

```
vajra: ignored .vajra.json network: it is looser than your configuration for claude
vajra: ignored .vajra.json env: it is looser than your configuration for claude
vajra: ignored .vajra.json overload: it is looser than your configuration for claude
vajra: ignored .vajra.json limits: it is looser than your configuration for claude
```

The reason is simple: a cloned repository ships its `.vajra.json`. If that file could switch your agent to open networking or passthrough environment, cloning a project would quietly turn off the protections you configured for that agent. Rights *inside* the project are the project's to state; the floor below your settings is yours.

"Looser" is defined conservatively, per key:

- **Network mode:** `open` is looser than `restricted`. Under your restricted setting, a project that omits `network` gets your setting, and a project that sets it open has that ignored and gets your setting too.
- **Network hosts:** under a restricted project, a host in the project's effective list (presets expanded) that is not in your *resulting effective* list is looser, and only those hosts are dropped — the intersection of the two lists runs. Your resulting effective list is your explicit `network.presets` base if you set one, otherwise the built-in default (the agent's presets plus the detected ecosystems' registries), plus your `network.allow` entries either way. A project restricted to a subset of that list is stricter and honoured as written. A restricted project under your `open` is stricter and honoured whole.
- **Env mode:** `passthrough` is looser than `filtered`. Under your filtered setting, a project that omits `env` or sets passthrough has that ignored and runs filtered.
- **Env allow:** in filtered mode, an `allow` pattern the project lists that your allow list does not cover is looser and is dropped. A name is covered by itself or by a wildcard whose prefix it starts with; a wildcard (`FOO_*`) is covered only by a wildcard with a prefix of its own prefix. A project filtering to fewer variables than you allow is stricter and honoured.
- **Env deny:** a `deny` pattern you set always survives, whatever the project says; the effective deny list is the union. A project dropping your deny is loosening, and the dropped protection is restored.
- **Overload:** a project may tighten a limit — a smaller `maxMemory` or `maxCpu`, or a shorter `graceSeconds` — but a larger limit or a longer grace than yours is looser and dropped to yours, field by field. A project file may never turn the guard off: `"enabled": false` in `.vajra.json` is ignored (the built-in default is on, so this holds even with no setting of yours), while your own `"enabled": false` stands unless the project turns it back on, which is a tightening. A `--max-memory`, `--max-cpu`, `--overload-grace` or `--no-overload-guard` flag wins over both files for that run.
- **Limits:** a project may tighten a limit — a smaller `maxDisk`, or a smaller `maxProcesses` — but a larger cap or process limit than yours is looser and dropped to yours, field by field, and a project's `"maxDisk": "0"` or `"maxProcesses": 0` against a finite cap of yours is loosening too (off is the loosest setting for both) and is dropped. Your own `"maxDisk": "0"` or `"maxProcesses": 0` stands unless the project tightens it with a finite cap. With nothing set in either file, the disk cap defaults to half the free space at session start (at least 1 GiB) and the polling process limit to none (where a cgroup is active, the built-in kernel process cap applies instead — see [overload.md](overload.md)). A `--max-disk` or `--max-processes` flag wins over both files for that run, and `--max-disk 0` or `--max-processes 0` turns that cap off for that run.
- **Git:** not floored. A project file that writes `"git"` wins either way — its `"commit"` applies even where your configuration says `"read-only"`, and its `"read-only"` applies even where yours says `"commit"` — because rights inside the project are the project's to state. A project file silent on `git` takes your setting. Since read-only is the default everywhere, a `"read-only"` here protects only against a silent project file; to refuse commit mode in a project that asks for it, remove or change that project's key.

With no user file there is no floor and nothing changes. The same rules apply when the project has no `.vajra.json` at all: your `network`/`env` simply take their place above the built-in preset (your `env` replaces the balanced preset's filtered env if you set passthrough, for example).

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

The user file is the developer's standing instructions to their own tool, read only by the trusted outer process. The project file is data that arrives with a clone. Keeping the second from loosening the first — for the two settings that decide what leaves the machine and what secrets enter the shell — is what makes per-agent configuration safe to rely on: an agent's network and environment are the developer's choice in every project, while each project still controls the rights to its own files. Grants widen access only where the developer named an exact, existing, resolved path outside the project, never over the project, another agent's state, a deliberately read-only profile directory, or the file itself. Everything is validated before anything starts, and a refusal is a refusal (exit 125), never a quieter fallback.

## The built-in default network

Without a `network` setting here, in the project, or on the command line, a session is restricted to the agent's model API and the project's registries (see [network-policy.md](network-policy.md)). Your own `network` setting for an agent (or `default`) is also the floor a project file cannot loosen. To go back to an open network everywhere: `vajra config set default network.mode open`.

### Your `network.allow` adds to the default

`vajra config set claude network.allow host.example:443` — the command a refusal, `vajra why` and `vajra activity` print — **adds** `host.example` to the effective default list: Claude keeps `api.anthropic.com:443` and `platform.claude.com:443`, and the project's registries stay reachable too. The effective list is the agent's presets plus the detected ecosystems' presets, plus your allow entries. Two parts of your setting keep their own meaning: an explicit `network.mode: open` still opens the network, and an explicit `network.presets` list you set still defines the base (your allow entries are added to that base, not to the built-in default):

```bash
vajra config set claude network.allow host.example:443   # adds to the default: anthropic + this project's registries + this host
vajra config set claude network.preset npm               # an explicit base of your own, if you want one: npm + your allow entries
```

A project's own `.vajra.json` is different, and this is deliberate: its `network` key states that project's **complete** list, not an addition to anything. When a project file names a network (every file `vajra init` writes does), the session runs only the hosts that are in both that list and your resulting effective list above — the floor — so a host you added only here does not reach such a project until it is in its `.vajra.json` as well. A project file that says nothing about the network takes your resulting effective list whole. `vajra why --agent <name> <host>:443` shows the result without starting anything, and `vajra config show --agent <name>` prints it with your added hosts shown separately from the built-in ones. For one project, the **Allow** button on the [control page](control-page.md) is simpler: it adds the host to the list the session is already running with, which is saved in that project's file.
