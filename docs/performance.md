# Performance

Vajra is started once per interactive session and, by a host program that
starts one run per agent turn, constantly, so its startup cost is paid constantly. This
page records where that time went, what was changed about it, and how to
measure it again. Numbers are from one Linux x86-64 machine whose CPU may
be in a powersave governor and may be shared with other work, so absolute
milliseconds vary between runs: each measurement below was taken next to
`node -e 0` on the same machine at the same time, and the ratios are the
part to trust. Phase times inside a run (`VAJRA_TIMING=1`, see below) are
self-timed by the process that did the work.

## Measuring

- `packages/vajra/scripts/bench-startup.mjs` builds a small project and a
  large one (20,000 files by default; `--files N` changes the large
  project's size) in a temporary home and runs
  `vajra run --headless --no-notice --agent none -- true` repeatedly,
  reporting the median and p90 wall time, with `--timing` printing the
  last run's phase timings per case.
- `VAJRA_TIMING=1` makes a run print one `vajra-timing:` line per startup
  phase on stderr, from both the outer process and the inner guard
  process, without changing any decision.
- For a plain interactive shell's first prompt, a terminal is needed (a
  pipe gets no prompt): run `vajra` in a terminal, or under a pty. The
  prompt is `vajra(<name>):…$ `.

## Where the time went

Before these changes, on the machine described above:

| Case | Median | Against `node -e 0` (about 28 ms) |
|------|--------|-------------------------------------|
| `node -e 0` | about 28 ms | — |
| `vajra --version` | about 127 ms | about 100 ms of imports over Node |
| `vajra run -- true` (headless, small project) | about 282 ms | outer imports, the lazy session load, and the inner guard process's imports dominate |
| plain `vajra` to its first prompt | about 360–690 ms across runs under load | the control page server module is loaded before the session starts |
| a run in a project with about 150,000 files | about 3,160 ms | activity baseline about 750 ms, activity finish about 670 ms, inner guard apply about 970 ms, project detection about 120 ms and the nested git config scan about 150 ms |

The phase timings behind the last row, from one timed run:
`activity-baseline` 752 ms at the start and `activity-finish` 667 ms at
the end (two whole-tree walks that stamp every file), and
`inner-guard-applied` 972 ms after `inner-guard-start` (the inner guard
walking the tree in the native addon to add one Landlock rule per file).
The resource guards (process and disk polling) were not a measurable part
of any of these numbers.

## What changed

Each change below keeps the behaviour it measures identical (the tests
named with it fail without it) and trades away no safety check.

- **The activity comparison is scoped to what the session could write.**
  The baseline and finish walks no longer stamp the whole tree on a
  session whose policy writes only a few folders; see
  [Session activity](activity.md). On the 150,000-file project the
  baseline fell to about 6 ms and the finish walk to about 2 ms. A walk
  that stops at its budget (see `VAJRA_ACTIVITY_WALK_MS` there) is also
  reported honestly: it cannot invent a deletion or a creation.
- **The inner guard adds fewer Landlock rules.** Adding a rule for every
  file in the project is mostly redundant: a rule on a folder already
  grants, to everything under it, every right the folder's rule carries,
  so a file whose rights are a subset of its folder's needed no rule of
  its own. The native walker now adds a rule only when a path's rights
  reach past what an ancestor rule already grants (and adds each
  delete-parent rule once), which is the same set of rights by
  construction; the guard's kernel tests run the same denials against
  the real kernel.
- **Commands load only what they run.** `vajra --version` and a session
  command's `--help` are answered from the light session tree instead of
  loading every subcommand's module, and a named subcommand (`doctor`,
  `status`, `activity`, …) loads its own module — and the heavy modules
  behind only the subcommand it actually runs — instead of the whole
  tree. Building the whole tree for what is only printed (the root
  `--help`, completion scripts, the man page) is unchanged, because
  those need every command's shape.
- **A validated compile cache for the outer process.** Node 22 and later
  can reuse compiled JavaScript between invocations
  (`module.enableCompileCache()`); paired measurements on this machine
  (alternating runs, median of the difference) put the saving at about
  18 ms for the session module graph and about 29 ms for the whole
  command tree, warm. The cache lives in
  `$XDG_STATE_HOME/vajra/compile-cache` (else
  `~/.local/state/vajra/compile-cache`), a 0700 directory owned by the
  user and never inside the project; when any of that cannot be
  established the cache is simply not used, and `VAJRA_NO_COMPILE_CACHE=1`
  turns it off. Startup only ever *uses* an existing validated directory:
  creating it is left to the first session that gets as far as making its
  activity record, so a command that refuses — a usage error, an
  unenforceable kernel, a symlinked state parent — still creates nothing.
  The first sessions therefore populate the cache over a run or two and
  later runs reuse it from the first import. The inner guard process
  does not use it: the state directory is deliberately outside its view,
  and a per-session cache inside the view would be cold on every run.

## After

Same machine, same methods, after the changes above (the machine was
shared throughout, and `node -e 0` itself ranged from about 28 ms to
about 86 ms between batches, so read the phase times and the ratios
rather than any one wall-clock batch):

| Case | Before | After |
|------|--------|-------|
| `vajra --version` | about 127 ms (batch `node -e 0` about 28 ms) | about 68 ms (batch `node -e 0` about 30 ms) |
| `vajra run -- true`, small project | about 282 ms median in its batch; timed runs' outer imports and lazy session load about 230 ms, inner imports about 130–160 ms under load | timed run 253 ms total, outer imports plus session load about 73 ms warm, inner imports 66 ms (one run; batches under load vary widely) |
| plain `vajra` to its first prompt | about 384 ms median in its batch | about 290 ms median in the next batch; the panel server module is no longer on the way to the prompt at all |
| a run in a project with about 150,000 files (`VAJRA_TIMING=1` phase run) | about 3,302 ms total: `activity-baseline` 752 ms, `activity-finish` 667 ms, inner guard apply 972 ms, `detect-project` 117 ms, nested git config scan 152 ms | about 1,428 ms total: `activity-baseline` 5 ms, `activity-finish` 2 ms, inner guard apply 247 ms; `detect-project` and the nested git config scan still walk the tree, as they must — they look for secrets and repository configs whose absence from the walk would weaken the policy, and together they are about 310 ms of what remains |

What remains on the very large tree, in order: the inner guard's
directory listing (unavoidable: it must visit every folder to know
which rules apply, but it now adds a rule only where one is needed),
project detection's secret-file scan, and the nested git config scan.
Both scans read directory entries with their types and stat nothing
they do not have to; scoping either would change what the policy hides
or scrubs, so they were left exactly as they were.
