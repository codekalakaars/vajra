# Resource limits and overload protection

A confined agent can still fork without end, fill the disk or keep every core
busy. These limits stop that. **They are on by default** and scale with your
machine, so an ordinary long build does not trip them.

**On this page:** [What happens](#what-happens) · [Defaults](#default-limits) ·
[Your own limits](#limits-of-your-own) · [Disk](#disk-cap) ·
[Who wins](#precedence-and-the-floor) ·
[Kernel limits](#kernel-limits-with-cgroup2-automatic-or---cgroup-dir) ·
[What it cannot do](#what-it-can-and-cannot-do)

## What happens

| Stage | When | What Vajra does |
|-------|------|-----------------|
| 1. Warn | A soft limit is crossed | Records it and shows it (see below) |
| 2. Stop the heaviest branch | A hard limit holds for 60 s and this session is a main cause | Stops the biggest part of its process tree, such as a runaway build. The agent and shell are spared if possible |
| 3. Stop the session | Three actions did not help, or only the agent is left | SIGTERM, then SIGKILL; exit code 124 |

Warnings appear as a banner in the dashboard, and
the `LOAD` column of `vajra status`. They are not printed over an agent's
screen; headless and piped runs get them on stderr. The line saying a session is
being stopped is always printed.

## Default limits

| What | Warns at | Acts when held for the grace period at |
|------|----------|----------------------------------------|
| The session's process count | 800 | 3000 |
| The machine's load average | 2 per core | 4 per core, and this session uses a quarter of the busy CPU |
| The machine's free memory | under 15% | under 5%, and this session holds a quarter of memory in use |
| The session's disk growth | | Half the free space at start, at least 1 GiB ([details](#disk-cap)) |

A session that is **not** a main cause is warned, never stopped. That keeps
several busy sessions from all stopping at once.

## Limits of your own

For one run:

```bash
vajra claude --max-memory 4G          # memory of the whole session
vajra claude --max-cpu 4              # cores, sustained
vajra claude --overload-grace 30      # seconds before acting (1 to 3600)
vajra claude --no-overload-guard      # turn overload protection off
vajra claude --max-disk 2G            # disk growth (0 = no cap)
vajra claude --max-processes 500      # process count (0 = no limit)
```

- `--max-memory` and `--max-cpu` warn at 80% and act at the limit, after the
  grace period.
- `--max-processes` and `--max-disk` stop the session when a check finds them crossed
  (every 2 s and every 10 s), with no warning or grace. With
  kernel limits, a process past `--max-processes` is refused and the session goes on.

To make them permanent, use your configuration (or a policy file you pass with `--policy` for a session):

```bash
vajra config set claude overload.maxMemory 4G
vajra config set claude limits.maxDisk 2G
vajra config show --agent claude       # every value and where it came from
vajra config unset claude overload.maxMemory
```

```json
{
  "overload": { "maxMemory": "4G", "maxCpu": 4, "graceSeconds": 60, "enabled": true },
  "limits": { "maxDisk": "2G", "maxProcesses": 500 }
}
```

| Key | Value |
|-----|-------|
| `overload.maxMemory` | A size: `4G`, `500M` |
| `overload.maxCpu` | A positive number of cores |
| `overload.graceSeconds` | Whole seconds, 1 to 3600 |
| `overload.enabled` | `true` or `false` |
| `limits.maxDisk` | A size, or `"0"` for no cap |
| `limits.maxProcesses` | 1 or more, or `0` for no limit |

Any other value refuses to start (exit 125), naming the file and key. See
[user-config.md](user-config.md) and
[project-policy.md](project-policy.md#the-overload-key).

### Precedence and the floor

For each field separately:

1. A command-line flag wins for that run.
2. A policy file passed with `--policy <path>` supplies the keys it states as
   given (its omitted keys fall back to your configuration and defaults).
3. Otherwise your configuration (`overload.*`, `limits.*`) overrides the
   preset.
4. Otherwise the built-in default applies.

A checkout `.vajra.json` is never read at launch, so it cannot change a limit.
A policy file with `"enabled": false` still does not turn overload protection
off: only `--no-overload-guard` or your own configuration can. `0` counts as the
loosest value.

## Disk cap

With nothing set, a session may add at most **half the free space present at its
start** (never less than 1 GiB), measured from just before the command starts.

- It is checked with `du` over the project and the tool cache every 10 s.
- After a slow scan (over 250 ms) the next waits 50 times as long, at most 2
  minutes. A quick free-space check each second triggers a scan early when a
  disk is filling fast.
- A scan that fails or takes over 30 s is skipped.

**Across sessions** there is also a total: the smallest cap among running capped
sessions, and no more than half the smallest free space any of them started
with. When it is passed, the session that grew most is stopped (exit 124) and
the others are warned. Sessions share their figures through
`$XDG_STATE_HOME/vajra/guardrails/`, so the total can overshoot by up to two
check intervals (about 20 s of writes).

`vajra doctor` shows the effective values in its **Overload guard** row.

## Kernel limits with cgroup2 (automatic, or `--cgroup-dir`)

Polling can be outrun for a moment. Where your machine allows it, the kernel
enforces limits too, **with no setup**: Vajra looks for a cgroup2 folder that is
delegated to your user (on systemd, your user slice), creates one cgroup per
session under it, and puts the confined command inside it. The command cannot
leave or change it.

| Situation | Result |
|-----------|--------|
| A suitable cgroup exists | Kernel limits apply |
| None exists, or creating it fails | Polling only; the reason is in the activity record, `vajra status` and `vajra doctor` |
| Created, but the session cannot join it | Refuses to start |
| `--cgroup-dir <path>` and it cannot be used | Refuses to start (125) |
| `--no-cgroup` | Kernel limits off for this run |

```bash
vajra claude --max-processes 500 --max-memory 4G --max-cpu 2 \
  --cgroup-dir /sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice
```

There is no configuration key for the folder, since it depends on the machine.
Your own current cgroup usually cannot be it: the kernel will not enable memory
limits under a cgroup that has processes.

### Defaults when a cgroup is active

| Limit | Kernel file | Default | When crossed |
|-------|-------------|---------|--------------|
| Processes | `pids.max` | 3000, or 250 per core if higher | New processes fail with `EAGAIN`; the session continues and the hit is recorded |
| Memory | `memory.max` (swap off) | None | The kernel kills a process in the session |
| CPU | `cpu.max` | None | The session is slowed to that many cores |

- `pids.max` counts **threads** too, including Vajra's own, so you reach it with
  fewer processes than the number suggests. A single-digit limit can stop the
  session starting.
- Memory has no default because a real build may need many GiB. Swap is off
  because with it on, the limit was bypassed in testing.
- **There is no kernel disk limit.** The polling cap is the only one.
- Each session gets its own limits; there is no total across sessions.

When the kernel holds the process limit, the polling process stop stands down.
Raising the limit also raises the guard's thresholds. The CPU guard can still
act on a session the kernel is already slowing.

The cgroup is removed when the session ends, even if Vajra is killed with
SIGKILL. Paths that resolve outside the chosen folder are refused.

### Why there is no default polling process cap

Real builds use few processes (measured on a 12-core machine):

| Workload | Peak processes | Peak threads |
|----------|---------------:|-------------:|
| `make -j12`, 120 C files | 25 | 25 |
| `xargs -P12` gcc compiles | 30 | 30 |
| `cargo check` of the native crate | 25 | 103 |
| `node --test --test-concurrency=16`, 48 files | 33 | 134 |
| `go test` | 13 | 107 |
| `tsc` build | 3 | 19 |

The overload guard's warn (800) and act (3000) thresholds already bound a
runaway with a warning and a grace period. An immediate cap would either repeat
that, badly, or be low enough to break real builds. So `--max-processes` stays
opt-in.

## What it can and cannot do

- It polls every 2 s (disk every 10 s), so a fast burst can overshoot before it
  is caught.
- It signals only the session's own processes, checking each is still the same
  process first.
- The shell cannot see it or turn it off.
- Memory is summed over the tree, so shared memory is counted more than once.
- A file written and deleted between disk checks is not counted. Sessions with
  the cap off are outside the total.
- Not yet: totals across sessions for CPU, memory and processes, and kernel disk
  limits.

## Source and tests

Code, in `packages/vajra/src/`: `session/overload.ts`,
`session/overload-guard.ts`, `session/guardrails.ts`,
`session/disk-aggregate.ts`, `session/disk-registry.ts`, `session/cgroup.ts`,
`guard/overload-policy.ts`, `guard/limits-policy.ts`.

Tests, in `packages/vajra/test/`: `overload`, `overload-guard`,
`overload-session`, `overload-config`, `overload-quiet`, `limits`,
`aggregate-disk` and `cgroup` (`.test.mjs`).
