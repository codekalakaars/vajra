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

The disk growth cap needs no flag. With nothing set, a session may add at most **half the free space present at its start**, measured from a baseline taken just before the command starts, and never less than **1 GiB** of headroom to work: the invariant is that one session's growth alone can never take more than half the free space that was there when it started. It is checked from the host with `du` over the project and the session's tool cache every 10 seconds by default (processes are still counted every two seconds: forking is fast, filling a disk is not, and `du` walks the whole tree — measured at milliseconds on this repository, tens of milliseconds on a 20,000-file tree, and a few hundred milliseconds on a 150,000-file tree). Two refinements keep that walk from costing a busy session real CPU or letting a fast filler outrun it: after a scan slower than 250 ms the next scan waits fifty times as long as it took (at most two minutes), and between scans a `statfs` check about once a second runs a scan immediately when a writable root's filesystem has lost a thresholded slice of its free space since the last scan (the fall is the tripwire, `du` still makes the attribution). A scan that fails or outlasts 30 seconds measures nothing and is skipped — the baseline and last published growth stand, never a guessed zero. `--max-disk <size>` sets the cap for a run, `--max-disk 0` turns it off for the run, and the same values live in the `limits` key of both files (below).

Across sessions there is a total as well. Every session whose disk cap is on publishes a small record of its growth to the guardrails registry in the state directory (`$XDG_STATE_HOME/vajra/guardrails/<pid>.json`, written by staged rename like the dashboard's record), refreshed on each disk poll (10 seconds by default, longer after a slow scan, and pulled earlier by the tripwire) and removed when the session ends; a record left by a dead session is swept by the next reader and not counted. The live sessions together may not pass an **aggregate disk-growth cap**: the tighter of the smallest effective cap among the live capped sessions and half the smallest free space any of them started with (the same machine-relative rule, with its 1 GiB floor for defaults; a configured cap below the floor lowers the aggregate the same way it lowers that session's own cap). When the total passes it, exactly one session is stopped as a disk breach, exit 124, with a message naming the total growth, the cap and how many live sessions contributed: the session with the largest growth (ties by lowest pid, so every monitor reading one registry snapshot picks the same actor). Every other live capped session records a warning in its activity record and shows it in `vajra status` (the `LOAD` column, the same field overload warnings use), is never printed over an agent's screen, and keeps running. A session with the cap off neither publishes a record nor counts toward the total. The bound is two poll intervals honest, in the worst tick alignment: a session's growth is known to the others only at its last disk poll (up to one interval after it was written), and the actor then acts at its own next poll (up to one interval after that), so the aggregate can overshoot its cap by whatever all live sessions write in that window (20 seconds by default), plus the writes between a session's last poll and its record being swept or removed. It is polling across sessions, not a kernel limit, and the overload guard above does not decide disk: the disk guardrails own disk growth, overload owns processes, memory and load.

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

Your configuration is a **floor** a project file cannot loosen (and with no configuration, the built-in defaults are the floor: a project's longer grace, a larger disk cap or `"maxDisk": "0"` apply only for a file you trusted, see [user-config.md](user-config.md#your-consent-to-one-file)). A `.vajra.json` `overload` may tighten a limit — a smaller `maxMemory` or `maxCpu`, or a shorter `graceSeconds` — but it may never raise a limit above yours, lengthen the grace past yours, or turn the guard off (the last one even for a file you trusted): a cloned repository ships its `.vajra.json`, and that file must not be able to switch off overload protection (the built-in default is on, so a project's `"enabled": false` is loosening even with no user floor, and is ignored). The loosening parts are dropped and one line on stderr says so (`vajra: ignored .vajra.json overload: it is looser than your configuration for claude`). Where your configuration sets no field, the project's field stands.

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

## Kernel limits with cgroup2 (`--cgroup-dir`)

The polling guards above are the default and stay on when cgroups are used. `--cgroup-dir <path>` adds an opt-in kernel layer for one session: the outer process creates one cgroup (`vajra-<pid>-<hex>`) under the delegated parent you name, writes the session's effective limits into it, binds that directory into the view at `/tmp/.vajra-cgroup`, and the inner process joins it before Landlock is applied, so the confined command and everything it forks start inside it. Landlock grants the confined command nothing at that path, so it cannot move itself out, make a sub-cgroup, or write the controller files: measured in a real confined session, `escape-write` and `escape-mkdir` there are both permission denied, and `/proc/self/cgroup` names the session cgroup for the command and its grandchildren. There is deliberately no config-file key for the parent directory: which slice is delegated to you is a property of this machine's session manager, not of a project or an agent profile, so it is a command-line choice for the run, resolved against the same effective limits the polling guards use (a flag wins over both files, field by field).

```bash
vajra claude --max-processes 500 --max-memory 4G --max-cpu 2 --cgroup-dir /sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice
```

| Limit you set | cgroup2 file | Behaviour when crossed |
|---------------|--------------|------------------------|
| `--max-processes` / `limits.maxProcesses` | `pids.max` | A fork fails at once with `EAGAIN` ("Resource temporarily unavailable"); the process that tried carries on, and the session is not stopped. Measured: at `pids.max` 16 the forking process got 15 children and then `EAGAIN`, and exited normally. `pids.max` counts **threads (tasks)**, not only processes — including the inner guard process's own threads — so a session reaches it with fewer processes than the number suggests (at a limit of 40, about 14 grandchildren forked before the refusal). A single-digit limit can break the session's own startup, which fails loudly rather than running uncapped. |
| `--max-cpu` / `overload.maxCpu` | `cpu.max` (quota = cores × 100 ms) | The kernel throttles the cgroup to that many cores. Measured: half a core (`50000 100000`) makes 0.5 s of CPU work take 1.00 s of wall time. Throttling is over 100 ms periods, so short bursts inside a period are not smoothed finer than that. |
| `--max-memory` / `overload.maxMemory` | `memory.max`, with `memory.swap.max` 0 | A hard cap: reclaimable file cache is evicted first, then the kernel OOM-kills a process in the cgroup (measured peak exactly at a 128 MiB cap, one `oom_kill`). `memory.high` was measured and rejected: past the limit it throttled allocation indefinitely (no progress in 25 s, no kill). Swap is turned off because with swap on, both limits were bypassed in measurement — 640 MiB of allocations "succeeded" against a 128 MiB cap by swapping pages out. |

Disk has no cgroup equivalent here. `io.max` is per-device read/write bandwidth, not a growth cap, so `--cgroup-dir` bounds nothing about disk: the polling disk caps (per session, and in total across the live capped sessions) remain the only disk bounds, with or without it. The leaf is per-session and the parent you name stays uncapped, so this layer by itself imposes no cross-session total for processes, memory or CPU: N sessions can each use their own limits in parallel. Use only a parent you are delegated to write (on a systemd user session, a slice such as `…/user@1000.service/app.slice` or a slice under it: writable, with `cpu memory pids` in its `cgroup.subtree_control`). Your own populated cgroup usually cannot be that parent — the kernel refuses to enable the memory controller for the children of a cgroup that has processes — which is why the path is yours to name. `vajra doctor`'s **Cgroups** row reports whether this machine offers delegation at all (`ok` with the parent it found, searching from your own cgroup upward; `info` when it does not, naming why — never a problem, because the polling guards run either way).

If a limit you asked for cannot be applied — the parent is unwritable, does not enable the needed controller, a write or read-back fails, or the inner process cannot join — the session refuses to start with exit 125 and a message naming the cause. It never runs uncapped quietly. The cgroup is removed when the session ends, including when the outer Vajra process is killed with SIGKILL (a detached helper removes it then; measured: no directory remains after either a normal SIGTERM or a SIGKILL of the outer process).

Two honest overlaps with the polling guards remain. They still run with `--cgroup-dir`, and they count differently: the process poller counts host processes in the tree rooted at bubblewrap (which includes bubblewrap itself), while `pids.max` counts tasks inside the leaf — so a session sitting at its kernel process cap can still read as over the polling limit and be stopped after a poll. And the CPU poller can act after its grace period on a session the kernel is already throttling to its quota. Treat the cgroup as the hard, immediate bound and the pollers as the slower backstop they still are, not as a replacement that silenced them.

## What it can and cannot do

- It is a **polling check from the host**, every two seconds, reading `/proc`. A process can outrun the poll for a moment (a fork bomb can spawn a lot in two seconds); the process-count and memory limits catch it at the next sample, and what it started is stopped with the branch. It is not a kernel limit.
- It only ever signals processes in the session's own tree. A process is re-checked against its recorded start time just before it is signalled, so a pid that was reused is never hit.
- The shell cannot turn it off or see it: it runs in the Vajra process on the host.
- Memory is the resident set size summed over the tree; shared pages are counted once per process, so it can over-count a little.
- The disk cap is a per-session `du` check against a baseline taken before the command started: every 10 seconds on an ordinary tree, stretched after slow scans (see above) and pulled earlier by the free-space tripwire when a filesystem is being filled fast, so it can overshoot within one poll interval and a file written and deleted between polls is not counted. Through the registry it also bounds the total growth of the live capped sessions together, subject to the overshoot above; sessions with the cap off are outside the total.
- Kernel cgroup limits exist only when `--cgroup-dir` names a usable parent (previous section): per-session process, memory and CPU bounds with fail-closed startup, but no kernel disk bound.
- Not yet: cross-session totals for CPU, memory and process count beyond the overload guard's machine-wide thresholds (the aggregate cap above is disk only), and disk enforcement in the kernel rather than by polling.

The decision logic is `packages/vajra/src/session/overload.ts`, the `/proc` sampling and signalling `overload-guard.ts`, the shared key parsing and floor `packages/vajra/src/guard/overload-policy.ts` (and `limits-policy.ts` for the `limits` key, re-exported there), the disk/process guardrails `packages/vajra/src/session/guardrails.ts`, the aggregate disk-growth decision `packages/vajra/src/session/disk-aggregate.ts` and its registry in the state directory `packages/vajra/src/session/disk-registry.ts`, the cgroup2 probe, creation and cleanup `packages/vajra/src/session/cgroup.ts`, and the tests `overload.test.mjs`, `overload-guard.test.mjs`, `overload-session.test.mjs` (a real memory hog in a real confined session), `overload-config.test.mjs` (the files, the floor, the flags and the doctor row), `limits.test.mjs` (the `limits` files, floor, flags, doctor row and a real disk breach), `aggregate-disk.test.mjs` (the aggregate rule and actor choice over fake records, the registry publish/read/sweep, and real concurrent sessions stopped and warned by the total), `overload-quiet.test.mjs` (two busy loops and 150 MiB under the defaults must not trip the guard) and `cgroup.test.mjs` (the probe and formatting against a fake cgroup filesystem, and a real confined fork refusal at `pids.max` with no cgroup left behind).
