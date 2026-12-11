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

`--max-memory` and `--max-cpu` warn at 80% of the limit and act at the limit, after the grace period, with the same stages as above. The older `--max-processes <n>` and `--max-disk <size>` are unchanged: they stop the session at once when crossed, with no warning stage and no grace period.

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

`vajra doctor` has an **Overload guard** row: `ok` with the effective defaults (grace, load, memory and process thresholds, and any session memory/CPU limit) and where they come from (the built-in defaults or your configuration's `default` section), or `info` when your configuration turns the guard off. The row's `data` in `--json` carries the same values structured.

## What it can and cannot do

- It is a **polling check from the host**, every two seconds, reading `/proc`. A process can outrun the poll for a moment (a fork bomb can spawn a lot in two seconds); the process-count and memory limits catch it at the next sample, and what it started is stopped with the branch. It is not a kernel limit.
- It only ever signals processes in the session's own tree. A process is re-checked against its recorded start time just before it is signalled, so a pid that was reused is never hit.
- The shell cannot turn it off or see it: it runs in the Vajra process on the host.
- Memory is the resident set size summed over the tree; shared pages are counted once per process, so it can over-count a little.
- Not yet: a total across sessions, and kernel cgroup limits. They are noted as next steps.

The decision logic is `packages/vajra/src/session/overload.ts`, the `/proc` sampling and signalling `overload-guard.ts`, the shared key parsing and floor `packages/vajra/src/guard/overload-policy.ts`, and the tests `overload.test.mjs`, `overload-guard.test.mjs`, `overload-session.test.mjs` (a real memory hog in a real confined session), `overload-config.test.mjs` (the files, the floor, the flags and the doctor row) and `overload-quiet.test.mjs` (two busy loops and 150 MiB under the defaults must not trip the guard).
