<!-- Generated from docs/limits.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Resource limits and overload protection

Vajra decides what an agent may touch, not how much it may use — so it also watches how much a session uses. Overload protection is on by default, the disk-growth cap is on by default, and kernel cgroup2 limits apply automatically where the machine delegates a cgroup2 parent. All of it runs in the host `vajra` process: the shell cannot switch it off or see it.

On this page

- [Warn, stop the heaviest branch, stop the session](#overload-stages)
- [Limits of your own](#your-limits)
- [Kernel limits with cgroup2](#cgroups)
- [Precedence](#precedence-limits)

## Warn, stop the heaviest branch, stop the session

Protection acts in three stages, in order:

1. **Warns.** A soft limit is crossed. One warning per episode goes to the session’s activity record and the dashboard; on a terminal it is not printed over an agent’s screen, but headless and piped runs see it on stderr.
2. **Stops the heaviest branch.** A hard limit has held past the grace period (60 seconds by default) and this session is a main cause. Vajra stops the branch of the session’s process tree holding the most of what is over the limit (SIGTERM, then SIGKILL three seconds later) — the agent, the shell and Vajra’s own processes are spared while anything else can be stopped. Each action waits another grace period.
3. **Stops the session.** Three actions did not clear it, or nothing else is left to stop: SIGTERM, then SIGKILL, exit code **124**, with the reason recorded.

Defaults are relative to the machine, so a build that uses every core does not trip them, and a session that is not a main cause of a machine-wide overload is warned about and never acted on:

| What | Warns at | Acts when held for the grace period at |
| --- | --- | --- |
| Session process count | 800 | 3000 |
| Machine load average | 2 per core | 4 per core, and this session uses at least a quarter of the busy CPU |
| Machine available memory | Under 15% | Under 5%, and this session holds at least a quarter of the memory in use |

These are polling checks from the host (processes counted about every 2 seconds), not kernel limits: a fork faster than the poll can overshoot once before it is stopped. The guard only ever signals processes in the session’s own tree, re-checked by start time just before signalling.

## Limits of your own

```
vajra --max-memory 4G claude
vajra --max-cpu 4 claude
vajra --max-processes 500 --max-disk 2G run -- make test
vajra --no-overload-guard run -- true
```

| Flag | Effect |
| --- | --- |
| `--max-memory <size>` | Your session-tree resident-memory limit (for example `4G`): warns at 80%, acts at the limit after the grace period. |
| `--max-cpu <cores>` | Your sustained cores limit: warns at 80%, acts at the limit after the grace period. |
| `--overload-grace <seconds>` | How long a hard limit must hold before acting (1 to 3600; default 60). |
| `--no-overload-guard` | Turn overload protection off for this run. |
| `--max-processes <n>` | Stop the session at once when its tree grows past *n* processes. No polling default — the overload thresholds above are the default polling bound. `0` turns the process limit off entirely, polling and kernel alike. |
| `--max-disk <size>` | Stop the session at once when it has written more than this much (bytes, or a number with `K`, `M`, `G` or `T`, such as `2G`) under the project and its tool cache since it started. |

The disk cap needs no flag: with nothing set, a session may grow by at most **half the free space present at its start, and at least 1 GiB**, from a baseline taken before the command starts (checked about every 10 seconds, so it can overshoot within one poll). `--max-disk 0` turns it off for the run.

Across concurrent sessions whose cap is on, their growth together is held to the smallest effective cap among them (never looser than half the smallest free space at any live start): when the total is crossed, the largest-growing session is stopped (124) and the others keep running with a warning in their activity record and `vajra status`.

A “stop” here is SIGTERM, then SIGKILL after 3 seconds, exit 124, recorded in the activity record.

## Kernel limits with cgroup2

Where the machine delegates a writable, user-owned cgroup2 parent to this user, a session runs under one too — automatically, with no flag.

The outer process creates a session cgroup, writes the effective limits into it, and the inner process joins it before Landlock, so the confined command cannot leave it.

`vajra doctor`’s Cgroups row reports the automatic state (`auto: active (<parent>)` or `auto: unavailable (<reason>; fix)`); unavailable is info-only and the session runs on the polling guards alone, with the reason recorded — never printed over a running agent.

| Limit | Kernel file | Behaviour when crossed |
| --- | --- | --- |
| Processes: yours, else built-in `max(3000, 250 × cores)`; `0` disables | `pids.max` (counts threads/tasks) | A fork fails at once with `Resource temporarily unavailable`; the forking process carries on and the hit is recorded and summarised. |
| Memory: only when you set one | `memory.max`, swap off | A hard cap; reclaimable cache is evicted first, then the kernel OOM-kills a process in the cgroup. |
| CPU: only when you set one | `cpu.max` | The kernel throttles the session to that many cores. |

`--cgroup-dir <path>` names the delegated parent explicitly and is fail-closed: a parent that is unwritable, lacks a needed controller, or cannot apply a limit refuses the start (125) naming the cause — a session that asked for kernel limits by name never runs without them quietly.

- `--no-cgroup` turns the automatic layer off for one run; the two flags together refuse (125). There is no config-file key for the parent.
- Disk has no cgroup equivalent here (`io.max` is per-device bandwidth, not a cap), and there is no cross-session total for processes, memory or CPU: *N* sessions can each use their own limits in parallel.
- The polling guards still run alongside as the slower backstop.

## Precedence

A flag wins over both files field by field, for that run.

Your configuration (`$XDG_CONFIG_HOME/vajra/config.json`, else `~/.config/vajra/config.json`; `overload.*`, `limits.*`) floors the project file’s `overload` and `limits` keys: a project may tighten a limit, never loosen it — and a project file may never turn overload protection off, trusted or not (`"enabled": false` there is ignored with one stderr line). See [Configuration](configuration.md#floor-and-trust).

`vajra doctor`’s Overload guard row shows the effective values and where each came from.
