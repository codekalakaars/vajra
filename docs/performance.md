# Performance

Vajra starts often, so startup time matters. Numbers are from one shared Linux
x86-64 machine: trust the ratios, not the milliseconds.

**On this page:** [Measuring](#measuring) · [Results](#results) ·
[What changed](#what-changed) · [What remains](#what-remains)

## Measuring

```bash
node packages/vajra/scripts/bench-startup.mjs --timing     # --files N for the large project
VAJRA_TIMING=1 vajra run -- true                           # one line per startup phase
```

For time to the first prompt, run `vajra` in a real terminal (a pipe gets no
prompt).

## Results

| Case | Before | After |
|------|--------|-------|
| `vajra --version` | ~127 ms | ~68 ms |
| `vajra run -- true`, small project | ~282 ms | ~253 ms (imports ~73 ms warm) |
| Plain `vajra` to first prompt | ~384 ms | ~290 ms |
| A run in a ~150,000-file project | ~3,300 ms | ~1,430 ms |

For scale, `node -e 0` took about 28 ms.

The large project, by phase:

| Phase | Before | After |
|-------|--------|-------|
| Activity baseline and finish | 752 and 667 ms | 5 and 2 ms |
| Inner guard apply | 972 ms | 247 ms |
| Project detection, nested Git scan | ~270 ms | ~310 ms (unchanged work) |

Resource polling was not a measurable cost.

## What changed

None removes a safety check; each is covered by tests.

| Change | Effect |
|--------|--------|
| **Compare only what the session could write** | The big walks dropped to milliseconds. A walk that hits its budget is reported and never invents changes. See [activity.md](activity.md) |
| **Fewer Landlock rules** | A rule only where a file's rights exceed its folder's. Same rights, checked by kernel tests |
| **Load only the commands used** | Faster `--version`, `--help` and single commands |
| **Node compile cache** | About 18 to 29 ms saved |

The compile cache is in `~/.local/state/vajra/compile-cache` (mode 0700, never in
the project). It is created only after a session records activity, so a refused
command creates nothing. The inner guard does not use it, because that folder is
outside its view. `VAJRA_NO_COMPILE_CACHE=1` turns it off.

## What remains

On a very large tree, the cost is listing every folder for the guard, scanning for
secrets, and scanning for nested Git configs. Narrowing the two scans would change
what is hidden or scrubbed, so they stay.
