# Your configuration: `config.json`

A project's `.vajra.json` says what may happen **inside that project**. Your own
file says how **you** want each agent treated in every project. Code you clone
cannot write your preferences.

```text
~/.config/vajra/config.json          (or under $XDG_CONFIG_HOME when absolute)
```

Only Vajra reads it, and only `vajra config set/unset` writes it. The confined
shell cannot see it (tested). No file is fine: the built-in defaults apply.

**On this page:** [Shape](#the-shape) ·
[Precedence and the floor](#precedence-and-the-floor) ·
[Trusting a project file](#your-consent-to-one-file) ·
[Grants](#grants-outside-the-project) · [`vajra config`](#vajra-config) ·
[Network](#the-built-in-default-network)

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

| Key | Same as in `.vajra.json` | Notes |
|-----|--------------------------|-------|
| `preset` | | `balanced` or `review`, used when a project has no file |
| `network` | [network](project-policy.md#the-network-key-enforced-when-restricted) | `mode`, `presets`, `allow` |
| `env` | [env](project-policy.md#the-env-key) | `mode`, `allow`, `deny` |
| `grants` | | Extra paths [outside the project](#grants-outside-the-project) |
| `git` | | `"commit"` or `"read-only"` ([git-access.md](git-access.md)) |
| `overload` | [overload](project-policy.md#the-overload-key) | |
| `limits` | [limits](project-policy.md#the-limits-key) | |

`default` applies to every launch; an agent's section overrides it field by field
(lists are combined). A plain shell, `--agent all` or `--agent none` uses only
`default`.

Unknown keys or agents, wrong types, an unreadable file, or a file or folder
writable by others **refuse to start** (exit 125), naming the problem.
`vajra config validate` checks without starting.

This applies however an agent is started: `vajra <agent>`, `vajra run --agent`,
`vajra run -- claude`, and headless runs.

## Precedence, and the floor

Settings are taken from, in order: the project's `.vajra.json`, your
`agents.<name>`, your `default`, the built-in balanced default. `--preset` on the
command line beats your file, not the project's.

**The exception:** for `network`, `env`, `overload`, `limits` and `git`, your
setting is a **floor**. A project may be stricter, never looser, unless you
[trust that exact file](#your-consent-to-one-file). Where you set nothing, the
built-in default is the floor, so everyone has one. Otherwise, cloning a project
could silently switch your protections off.

```text
vajra: ignored .vajra.json network: it is looser than your configuration for claude
vajra: ignored .vajra.json network, env: looser than the built-in defaults; to review and apply them for this project run: vajra trust
```

`paths` and `default` (rights inside the project) are not floored.

### What counts as looser

| Setting | Looser than your floor |
|---------|------------------------|
| Network mode | `open` over `restricted` |
| Network hosts | Any host not in your effective list (only those are dropped) |
| Env mode | `passthrough`, including leaving `env` out |
| Env `allow` | A name or pattern your floor does not cover (`FOO_*` only covered by a wider wildcard) |
| Env `deny` | Removing yours: your `deny` always survives |
| Overload | A larger memory or CPU limit, or longer grace (built-in 60 s) |
| Turning overload off | Never allowed from a project, **even if trusted** |
| `maxDisk` | A larger cap or `"0"` (default: half the free space, at least 1 GiB) |
| `maxProcesses` | A larger limit, or `0` (which also removes the kernel cap) |
| Git | `"commit"`, unless your own config already says `"commit"` |

Stricter settings are honoured, for example a project's `"read-only"` over your
`"commit"`, or a narrower host list. A command-line flag beats both files for that
run. With no `.vajra.json`, your settings simply apply.

The status lines show `config: claude` or `config: default` when your file
contributed.

### Your consent to one file

A file no looser than the floor never asks. For a looser one:

- **On a terminal**, Vajra lists each looser key
  (`network: open — the agent can reach any host`) and asks
  `Apply these for this project? [y/N]`. No, or Enter, drops them.
- **Without a terminal** (headless, or inside another program), nothing is asked
  and they are dropped with one line.
- **`vajra trust`** asks the same (`--yes` for scripts); `--revoke` and `--list`
  manage it. See [cli.md](cli.md#vajra-trust).

Consent is the SHA-256 of the file's exact bytes for that project, stored in
`$XDG_STATE_HOME/vajra/project-trust/`, out of the shell's reach. **Any change
asks again.** Files the agent writes are never trusted
([details](project-policy.md#a-policy-file-the-command-wrote)). Links, pipes and
files over 1 MiB cannot be trusted. `vajra init`, a save in the dashboard and
`vajra undo` record their own saves as trusted, but not on top of a file you never
trusted.

## Grants outside the project

`grants` give an agent extra paths outside the project: `read` to read, `write`
to change. They are bound into the view and granted by Landlock like any other
path.

Each must be absolute, without `..`, already exist, and is resolved through
symlinks. **Refused:**

- `/`, your home, a parent of it, or a system directory;
- anything in or overlapping the project (use `.vajra.json`);
- another agent's state folder;
- a write grant over a folder the profile keeps read-only;
- Vajra's configuration, activity records and caches.

Bind mounts do not get around these checks.

## `vajra config`

```text
vajra config path                                    the file's path
vajra config show [--agent <name>]                   effective settings and their source
vajra config validate                                check it (exit 0 or 125)
vajra config set <agent|default> <key> <value>
vajra config unset <agent|default> <key> [value]
```

`show` marks each line `agents.claude`, `default` or `built-in`, lists your added
hosts separately, and never prints a variable's value.

**Keys for `set`:** `preset`, `network.mode`, `network.preset`, `network.allow`,
`env.mode`, `env.allow`, `env.deny`, `grants.read`, `grants.write`,
`overload.maxMemory`, `overload.maxCpu`, `overload.graceSeconds`,
`overload.enabled`, `limits.maxDisk`, `limits.maxProcesses`. List keys add.

- Adding a host or preset implies `restricted`; adding `env.allow` implies
  `filtered`.
- Each write is checked first, then written atomically with mode 0600, never
  through a link. A bad edit leaves the old file untouched.
- `git` can be unset but not set: commit mode is hand-written on purpose.

```bash
vajra config unset claude network.allow registry.npmjs.org:443
```

`vajra doctor` has a **Config** row.

## Why it works this way

Your file is your standing instruction, read only by the trusted process. A
project file arrives with a clone. So it cannot loosen what leaves the machine,
what secrets enter the shell, how much a session uses or whether `.git` is
writable, without your consent to that exact text. Each project still controls its
own files, and a bad file is refused, never silently weakened.

## The built-in default network

With no setting anywhere, a session reaches the agent's model API and the
project's registries ([network-policy.md](network-policy.md)). To open the network
everywhere: `vajra config set default network.mode open`.

### Your `network.allow` adds to the default

```bash
vajra config set claude network.allow host.example:443   # default hosts plus this one
vajra config set claude network.preset npm               # replace the base: npm plus your hosts
```

- Your `allow` entries **add** to the agent's and project's presets.
- Your own `network.presets` list replaces the base; `network.mode: open` still
  opens.
- A **project's** `network` key is that project's complete list. Only hosts in
  both lists work, so add a new host to its `.vajra.json` too. The **Allow**
  button in the [dashboard](dashboard.md) does that for you.

Check with `vajra why --agent claude host.example:443` or
`vajra config show --agent claude`.
