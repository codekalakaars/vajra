# Overload protection

Vajra decides what an agent may touch, not how much it may use. An unattended agent, or several sessions together, can fork without end, fill memory or keep every core busy until the machine is unusable. Overload protection watches each session from the host and does three things, in order:

1. **Warns.** A soft limit is crossed. One warning per episode, which is written to the session's activity record, shown as an `overload: warning` or `overload: critical` badge in `vajra ui`, as a banner on the session's control page (with the reason and, when critical, how long until Vajra acts), and in the `LOAD` column of `vajra status`. On a terminal it is **not** printed (a line written onto a screen an agent is drawing lands in the middle of it); with `--headless`, or with no terminal (a pipe, a log), it is printed to stderr. The line that says the session is being stopped is always printed.
2. **Stops the heaviest branch.** A hard limit has held for the grace period (60 seconds by default) and this session is a main cause. Vajra stops the branch of the session's process tree that holds the most of what is over the limit (SIGTERM, then SIGKILL three seconds later), for example a runaway build or dev server. The agent, the shell and Vajra's own processes are spared as long as anything else can be stopped. Each action waits another grace period, so a branch that was stopped is given time to clear the overload.
3. **Stops the session.** Three actions did not clear it, or nothing is left to stop but the agent. The session is stopped as `--max-processes` stops one: SIGTERM, then SIGKILL, exit code 124, with the reason recorded.

It is on by default, and the defaults are relative to the machine, so a long build that uses every core does not trip them:

| What | Warns at | Acts when held for the grace period at |
|------|----------|----------------------------------------|
| The session's process count | 800 | 3000 |
| The machine's load average | 2 per core | 4 per core, and this session uses at least a quarter of the busy CPU |
| The machine's available memory | under 15% | under 5%, and this session holds at least a quarter of the memory in use |

A session that is **not** a main cause of a machine-wide overload is warned about and never acted on: stopping an innocent session would not help. This is what keeps several busy sessions from all stopping at once.

## Limits of your own

For one run, on the command line:

```bash
vajra claude --max-memory 4G          # the session's memory (resident, whole tree)
vajra claude --max-cpu 4              # cores the session may use, sustained
vajra claude --overload-grace 30      # seconds a hard limit must hold before acting (1 to 3600; default 60)
vajra claude --no-overload-guard      # turn it off
```

`--max-memory` and `--max-cpu` warn at 80% of the limit and act at the limit, after the grace period, with the same stages as above. The older `--max-processes <n>` and `--max-disk <size>` still stop the session at once when crossed, with no warning stage and no grace period — and the disk cap is now on by default (next paragraph), where the process cap remains opt-in.

The disk growth cap needs no flag. With nothing set, a session may add at most **half the free space present at its start**, measured from a baseline taken just before the command starts, and never less than **1 GiB** of headroom to work: the invariant is that one session's growth alone can never take more than half the free space that was there when it started. It is checked from the host with `du` over the project and the session's tool cache every 10 seconds (processes are still counted every two seconds: forking is fast, filling a disk is not, and `du` walks the whole tree — measured at milliseconds on this repository, tens of milliseconds on a 20,000-file tree). `--max-disk <size>` sets the cap for a run, `--max-disk 0` turns it off for the run, and the same values live in the `limits` key of both files (below).

Across sessions there is a total as well. Every session whose disk cap is on publishes a small record of its growth to the guardrails registry in the state directory (`$XDG_STATE_HOME/vajra/guardrails/<pid>.json`, written by staged rename like the dashboard's record), refreshed on each 10-second disk poll and removed when the session ends; a record left by a dead session is swept by the next reader and not counted. The live sessions together may not pass an **aggregate disk-growth cap**: the tighter of the smallest effective cap among the live capped sessions and half the smallest free space any of them started with (the same machine-relative rule, with its 1 GiB floor for defaults; a configured cap below the floor lowers the aggregate the same way it lowers that session's own cap). When the total passes it, exactly one session is stopped as a disk breach, exit 124, with a message naming the total growth, the cap and how many live sessions contributed: the session with the largest growth (ties by lowest pid, so every monitor reading one registry snapshot picks the same actor). Every other live capped session records a warning in its activity record and shows it in `vajra status` (the `LOAD` column, the same field overload warnings use), is never printed over an agent's screen, and keeps running. A session with the cap off neither publishes a record nor counts toward the total. The bound is two poll intervals honest, in the worst tick alignment: a session's growth is known to the others only at its last disk poll (up to one interval after it was written), and the actor then acts at its own next poll (up to one interval after that), so the aggregate can overshoot its cap by whatever all live sessions write in that window (20 seconds by default), plus the writes between a session's last poll and its record being swept or removed. It is polling across sessions, not a kernel limit, and the overload guard above does not decide disk: the disk guardrails own disk growth, overload owns processes, memory and load.

The same four settings, with the same shapes, live in your per-agent user configuration (`~/.config/vajra/config.json`, see [user-config.md](user-config.md)) as an `overload` object, and in a project's `.vajra.json` (see [project-policy.md](project-policy.md#the-overload-key)):

```json
{ "overload": { "maxMemory": "4G", "maxCpu": 4, "graceSeconds": 60, "enabled": true } }
```

```bash
vajra config set claude overload.maxMemory 4G
vajra config set claude overload.maxCpu 4
vajra config set claude overload.graceSeconds 30
vajra config set claude overload.enabled false
vajra config show --agent claude        # prints each overload.* line with its source
vajra config unset claude overload.maxMemory
```

`maxMemory` is a size string (`4G`, `500M`), `maxCpu` a positive number of cores, `graceSeconds` a whole number of seconds from 1 to 3600 and `enabled` a boolean. Any other value — in either file, or in `vajra config set` — refuses to start (exit 125) naming the file and the key, like the other settings. In the user configuration, `default`'s fields are inherited field by field by an agent's section.

### Precedence and the floor

A flag wins over every file, field by field: `--max-memory` replaces the configured memory limit for that run, `--no-overload-guard` turns the guard off for that run, and a limit flag does not turn it back on if your configuration turned it off (only `--no-overload-guard` names `enabled`).

Your configuration is a **floor** a project file cannot loosen. A `.vajra.json` `overload` may tighten a limit — a smaller `maxMemory` or `maxCpu`, or a shorter `graceSeconds` — but it may never raise a limit above yours, lengthen the grace past yours, or turn the guard off: a cloned repository ships its `.vajra.json`, and that file must not be able to switch off overload protection (the built-in default is on, so a project's `"enabled": false` is loosening even with no user floor, and is ignored). The loosening parts are dropped and one line on stderr says so (`vajra: ignored .vajra.json overload: it is looser than your configuration for claude`). Where your configuration sets no field, the project's field stands.

The session `limits` have the same shape in both files and on the flag line (`--max-disk`, `--max-processes`):

```json
{ "limits": { "maxDisk": "2G", "maxProcesses": 500 } }
```

```bash
vajra config set claude limits.maxDisk 2G
vajra config set claude limits.maxProcesses 500
vajra config show --agent claude        # prints each limits.* line with its source
```

`maxDisk` is a size string (`2G`, `500M`), or `"0"` to turn the cap off; `maxProcesses` is a whole number of at least 1, with no default (the machine-wide process thresholds above already cover processes). Precedence is flag over files field by field, then the tighter of the project file and your configuration, then the built-in default (the half-free-space disk cap, no process limit). Your configuration floors the project file exactly as for `overload`: a project may tighten a `limits` value, but a larger cap, a larger process limit, or a `"maxDisk": "0"` against a finite cap of yours is dropped to yours with one stderr line (`vajra: ignored .vajra.json limits: it is looser than your configuration for claude`). Your own `"maxDisk": "0"` stands and turns the cap off, unless a project file tightens it with a finite cap. A flag of `--max-disk 0` turns the cap off for that run over both files. Any other value — in either file, or in `vajra config set` — refuses to start (exit 125) naming the file and the key.

`vajra doctor` has an **Overload guard** row: `ok` with the effective defaults (grace, load, memory and process thresholds, any session memory/CPU limit, the effective disk growth cap computed from the free space now present, and any session process limit) and where they come from (a flag, your configuration, or the built-in defaults; a disk cap set to `0` is named `disabled`), or `info` when your configuration turns the guard off. The row's `data` in `--json` carries the same values structured, including `maxDisk`/`maxDiskBytes`/`maxDiskSource`/`maxDiskDisabled` and `maxProcesses`/`maxProcessesSource`.

## What it can and cannot do

- It is a **polling check from the host**, every two seconds, reading `/proc`. A process can outrun the poll for a moment (a fork bomb can spawn a lot in two seconds); the process-count and memory limits catch it at the next sample, and what it started is stopped with the branch. It is not a kernel limit.
- It only ever signals processes in the session's own tree. A process is re-checked against its recorded start time just before it is signalled, so a pid that was reused is never hit.
- The shell cannot turn it off or see it: it runs in the Vajra process on the host.
- Memory is the resident set size summed over the tree; shared pages are counted once per process, so it can over-count a little.
- The disk cap is a per-session `du` check every 10 seconds against a baseline taken before the command started, so it can overshoot within one poll interval and a file written and deleted between polls is not counted. Through the registry it also bounds the total growth of the live capped sessions together, subject to the overshoot above; sessions with the cap off are outside the total.
- Not yet: kernel cgroup limits, which would enforce in the kernel rather than by polling from the host.

The decision logic is `packages/vajra/src/session/overload.ts`, the `/proc` sampling and signalling `overload-guard.ts`, the shared key parsing and floor `packages/vajra/src/guard/overload-policy.ts` (and `limits-policy.ts` for the `limits` key, re-exported there), the disk/process guardrails `packages/vajra/src/session/guardrails.ts`, the aggregate disk-growth decision `packages/vajra/src/session/disk-aggregate.ts` and its registry in the state directory `packages/vajra/src/session/disk-registry.ts`, and the tests `overload.test.mjs`, `overload-guard.test.mjs`, `overload-session.test.mjs` (a real memory hog in a real confined session), `overload-config.test.mjs` (the files, the floor, the flags and the doctor row), `limits.test.mjs` (the `limits` files, floor, flags, doctor row and a real disk breach), `aggregate-disk.test.mjs` (the aggregate rule and actor choice over fake records, the registry publish/read/sweep, and real concurrent sessions stopped and warned by the total) and `overload-quiet.test.mjs` (two busy loops and 150 MiB under the defaults must not trip the guard).
