# Your configuration: `config.json`

A policy file passed with `--policy <path>` (or the in-memory preset) says what
may happen **inside one session's project**. Your own file says how **you**
want each agent treated in every project. Code you clone cannot write your
preferences, and a checkout `.vajra.json` is never read at launch.

```text
~/.config/vajra/config.json          (or under $XDG_CONFIG_HOME when absolute)
```

Only Vajra reads it, and only `vajra config set/unset` and the dashboard write it.
In the default place the confined shell cannot see it (tested). A session does not
start if `XDG_CONFIG_HOME` puts it in a folder the session could change, or if
`XDG_STATE_HOME` puts Vajra's records in one it could even read. No file is fine:
the built-in defaults apply.

**On this page:** [Shape](#the-shape) ·
[Precedence and the floor](#precedence-and-the-floor) ·
[Policy files and legacy trust](#policy-files-and-legacy-trust) ·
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

| Key | Same as in a policy file | Notes |
|-----|--------------------------|-------|
| `preset` | | `balanced` or `review`, used unless a policy is passed with `--policy` (an explicit `--preset` beats it for one run) |
| `network` | [network](project-policy.md#the-network-key-enforced-when-restricted) | `mode`, `presets`, `allow` |
| `env` | [env](project-policy.md#the-env-key) | `mode`, `allow`, `deny` |
| `grants` | | Extra paths [outside the project](#grants-outside-the-project) |
| `git` | | `"commit"` or `"read-only"` ([git-access.md](git-access.md)) |
| `overload` | [overload](project-policy.md#the-overload-key) | |
| `limits` | [limits](project-policy.md#the-limits-key) | |
| `commands` | `block` and `allow` lists of [command rules](command-rules.md) | An agent's section is applied after the default |
| `tracing` | | `"off"`, `"exec"`, `"full"` or `"reads"`: what a session records (a [session setting](settings.md)); `--trace` and the other recording flags beat it for one run |
| `clipboardImages` | | `true` or `false`: whether a session can be handed an image you copy, `false` when not set ([settings.md](settings.md#clipboardimages)); `--clipboard-images` and `--no-clipboard-images` beat it for one run |
| `helpers` | | Only under `agents.claude`, `agents.opencode` and `agents.codex`: whether that agent may hand tasks to helpers, and with which agents, models, files, hosts and limits, chosen in the dashboard's [Helpers window](dashboard.md#helpers). A project can have its own choice. |

For example, the `helpers` value under `agents.claude`:

```json
{
  "enabled": true,
  "helpers": { "opencode": ["opencode-go/subq-savant-1.4-free"] },
  "read": ["./"],
  "write": ["./"],
  "maxMinutes": 20,
  "maxRuns": 10,
  "maxRunsPerDay": 50,
  "maxMinutesPerDay": 240
}
```

`default` applies to every launch; an agent's section overrides it field by field
(lists are combined). A plain shell, `--agent all` or `--agent none` uses only
`default`.

Unknown keys or agents, wrong types, an unreadable file, or a file or folder
writable by others **refuse to start** (exit 125), naming the problem.
`vajra config validate` checks without starting.

This applies however an agent is started: `vajra <agent>`, `vajra run --agent`,
`vajra run -- claude`, and headless runs.

## Precedence, and the floor

Settings are taken from the chosen preset (`balanced` unless your configuration
or `--preset` selects `review`), then your `agents.<name>` section, then your
`default` section, then the built-in defaults. `--preset` on the command line
beats your file's `preset` for that run.

**Your configuration is always what applies for a preset:** there is no checkout
policy file to floor. For `network`, `env`, `overload`, `limits` and `git`, your
configuration overrides the preset (and lists combine as shown below). Where you
set nothing, the built-in default applies.

A policy file passed with `--policy <path>` is the one exception: it is applied
**as given** for that session (naming the flag is your consent), so its stated
keys are not floored by your configuration; keys it omits fall back to your
configuration and the built-in defaults. `--policy` cannot be combined with
`--preset`.

You can still make the preset stricter or looser from this file, for example
`"git": "read-only"` over a preset, or a narrower host list. A command-line
flag beats your configuration and the preset for that run. The status lines show
`config: claude` or `config: default` when your file contributed.

### Policy files and legacy trust

There is no implicit project policy: a checkout `.vajra.json` is never read at
launch, and `vajra trust` records no consent that can make it apply. Passing a
file to `--policy <path>` is the consent for that one session. The file must be
a regular file (not a link) of at most 1 MiB; it is validated, read once as a
snapshot shared by the outer view and inner guard, and its stated keys apply as
given (omitted keys come from your configuration and defaults).

`vajra init` proposes a policy in memory: `--print` shows it, `--json` exports a
policy-file body, and `--yes` writes a compatibility `.vajra.json` that is not
read at launch. `vajra trust` remains as legacy file management: it lists the
keys of a checkout `.vajra.json` that are looser than your configuration and
records the file's SHA-256 under `$XDG_STATE_HOME/vajra/project-trust/`;
`--revoke` and `--list` manage the record. That record authorises nothing.
See [cli.md](cli.md#vajra-trust) and
[project-policy.md](project-policy.md#precedence-and-explicit-imports).

## Grants outside the project

`grants` give an agent extra paths outside the project: `read` to read, `write`
to change. They are bound into the view and granted by Landlock like any other
path.

Each must be absolute, without `..`, already exist, and is resolved through
symlinks. **Refused:**

- `/`, your home, a parent of it, or a system directory;
- anything in or overlapping the project (rights inside it come from the session policy);
- another agent's state folder;
- a write grant over a folder the profile keeps read-only;
- Vajra's configuration, private state (permission records and control sockets are inside the state directory) and caches.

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

**Keys for `set`:** `preset`, `git`, `tracing`, `clipboardImages`, `network.mode`, `network.preset`, `network.allow`,
`env.mode`, `env.allow`, `env.deny`, `grants.read`, `grants.write`,
`overload.maxMemory`, `overload.maxCpu`, `overload.graceSeconds`,
`overload.enabled`, `limits.maxDisk`, `limits.maxProcesses`, `commands.block`, `commands.allow`. List keys add.

- Adding a host or preset implies `restricted`; adding `env.allow` implies
  `filtered`.
- Each write is checked first, then written atomically with mode 0600, never
  through a link. A bad edit leaves the old file untouched.
- `git` can be set to `read-only` and unset, but not set to `commit`: commit mode is hand-written on purpose, and the dashboard and `vajra settings` refuse it as a default too.
- `tracing` (`off`, `exec`, `full`, `reads`) and `clipboardImages` (`true`, `false`) are two of the [session settings](settings.md) that can have a global default; `vajra settings set <setting> <value> --global` writes the same keys.

```bash
vajra config unset claude network.allow registry.npmjs.org:443
```

`vajra doctor` has a **Config** row.

## Why it works this way

Your file is your standing instruction, read only by the trusted process. A
checkout file arrives with a clone and is never read at launch, so it cannot
change what leaves the machine, what secrets enter the shell, how much a session
uses or whether `.git` is writable. A policy file applies only when you pass it
with `--policy` for one session, and a bad file is refused, never silently
weakened.

## The built-in default network

With no setting anywhere, a session reaches the agent's model API and the
project's registries ([network-policy.md](network-policy.md)). To open the network
everywhere: `vajra config set default network.mode open`.

### Your `network.allow` adds to the default

```bash
vajra config set claude network.allow host.example:443   # default hosts plus this one
vajra config set claude network.preset npm               # replace the base: npm plus your hosts
```

- Your `allow` entries **add** to the session preset's agent and ecosystem
  hosts.
- Your own `network.presets` list replaces the base; `network.mode: open` still
  opens.
- A policy passed with `--policy` that states `network` uses that key as given
  (omitting `network` takes your configuration's/default result). The **Allow**
  button in the [dashboard](dashboard.md) adds a host to the selected session's
  pending policy only; `--network open` opens the network for one run.

Check with `vajra why --agent claude host.example:443` or
`vajra config show --agent claude`.
