# Learning file rights: `--learn`

A strict `.vajra.json` is the point of Vajra, but the first run under one often fails in a boring way: the build cannot write its output folder, a cache cannot create its files, and the fix is a round of guessing rights and restarting. `--learn` removes the guessing. It runs the command once, records the file paths the command tried to use outside the rights it already has, and ends by printing the `.vajra.json` rights that would have let those attempts succeed — each with its evidence — for the developer to review and, only on request, write.

```bash
vajra run --learn -- make test
vajra --learn claude -p "fix the tests"   # Vajra's flag goes before the agent name
vajra run --learn --learn-write --agent claude -- claude -p "fix the tests"
```

On `vajra run` the flags go before the `--`; on an agent shorthand they go before the agent name, like `--learn-network`. After the agent name or the `--` they belong to the enclosed command.

## Learning never loosens the run

A learning run is confined exactly as the same run without `--learn` would be: same bubblewrap view, same Landlock rules, same private home. The enclosed command sees nothing it could not already see, and every operation the normal policy denies stays denied during learning — the build output it tried to write is not written. Two lines say so, one at the start (`vajra: warning: LEARNING RUN (--learn): …`) and the report is headed and footed the same way at the end.

That is a deliberate choice, and it has a cost that is worth stating plainly. The alternative design — a *permissive learning pass* that lets the touched paths through for one run so the outcomes are real — was rejected for two reasons. First, it would show the command things it is not allowed to see: a tool that probes `~/.ssh`, a widened folder, or a path it merely guesses at would get real access during the very run meant to decide whether it should. Second, the set to widen cannot be known in advance; anything outside it still fails, so the pass would need a pre-declared allow-to-learn set anyway.

So learning is built on **attempts, not verdicts**. The trace supervisor (see [activity-trace.md](activity-trace.md)) intercepts file syscalls and answers every one with CONTINUE, so it records the path and operation the command *tried*, whether Landlock then allowed it or not; it never sees the verdict. Attempts are noisier evidence than outcomes — a tool may probe several config locations and need only one — so the proposal rules below are conservative, the evidence is printed for review, and nothing is written without being asked for.

What `--learn` forces on is full tracing, reads included, even headless and even beside `--no-trace` (learning with no trace would learn nothing while claiming to). Reads are the expensive half of tracing (see [activity-trace.md](activity-trace.md)); the collector stops at 200,000 events and the report says so when the cap is hit, in which case the proposal may be incomplete. A path the run did not exercise — an update check, a login flow, a code path the command did not reach — is not listed, exactly as with `--learn-network`. The exit code is always the enclosed command's own; learning never changes it, and a refused write of the proposals is a loud warning, not a silent success.

## What the report contains

At the end, on stderr (stdout still carries only the command's output):

- **Proposed rights** — a `"paths"` section in the real `.vajra.json` grammar, plus a `"default": { "create": true }` line when the attempts amount to new names in the project root. Each rule carries its evidence: the paths tried, the operations, and how many times. Every proposal is checked by the real policy parser and view planner before it is printed; a proposal they refuse (for example, a writable folder around a hidden secret file) is moved to the not-proposed list with the parser's reason, never printed as ready to paste and never written.
- **Touched, not proposed** — secret-looking paths and other agents' state the command went near, with the operations tried. These are reported so a developer notices the behaviour; they are never turned into rights (see below).
- **Outside the current rights, not proposed as `.vajra.json` rules** — attempts outside the project. `.vajra.json` cannot grant those at all (see [project-policy.md](project-policy.md)); the mechanism there is a user-config grant, which learning never writes. If a path there is genuinely needed, add it yourself, for example `vajra config set default grants.write /abs/path` (see [user-config.md](user-config.md#grants-outside-the-project)). System paths and the comment-only scratch under `/tmp` are not reported at all: they are already granted or already writable in the view.

Nothing is written by printing. `--learn-write` writes the proposed rights directly; without it, an interactive terminal is asked (`Write these rights to .vajra.json? [y/N]`, on stderr), and a non-terminal run never prompts. A write goes through the same validate-before-keep path as `vajra init` and the control page (`savePolicy` in `panel/rights.ts`): the previous `.vajra.json` text is copied to policy history first, so `vajra undo` reverts a learned write like any other edit. With no `.vajra.json` at all, the merge starts from the in-memory policy that ran (the balanced default), so saving the proposals cannot silently drop the rights the run relied on. The learning run itself is also noted in the session's activity record.

## How attempts become rules

- **Inside the project, a right it already has is not proposed.** Writes into a writable folder, reads from readable paths and executions of readable files are already granted and produce no proposal. What is missing decides the rule: writing a new name needs `write` (or `create`) on its folder, changing an existing file needs `write` on that file or its folder, removing needs `delete` on the folder, and a rename needs both sides.
- **Ecosystem outputs collapse to the folder.** Hundreds of cache files become one rule. When an attempted path sits under an output folder named by a detected ecosystem's row in `packages/vajra/src/ecosystems/index.ts` (for example `dist/`, `build/`, `.cache/`, `node_modules/` for Node), the proposal is that folder — `node_modules/` and `target/` can only ever have the folder rule anyway. Otherwise the smallest enclosing existing folder is proposed; a single existing file changed repeatedly keeps a file rule, while two or more changed files in one folder become the folder rule.
- **Never broad, never root, never home.** The project root itself can only gain `create` through `default` (new names; existing root files stay read-only — the policy file included). Delete at the root is not proposed: the policy file must stay undeletable, and a root-level file that must be removable needs its own folder rule. The home directory itself, `/`, `.git/` paths (the top-level `git` setting is theirs) and `.vajra.json` itself are never proposed.
- **Hidden stays hidden.** A path the policy hides with `read: false` that the command tried to read is reported as touched-not-proposed; learning never proposes unhiding it. Un-hiding is a deliberate hand edit, because the path was hidden on purpose.
- **Only real, existing targets.** A rule must name a path that exists when the next command starts and is not a symbolic link, exactly as the parser demands. An attempt to write into a folder that does not exist yet collapses to the nearest existing ancestor — and may need a second `--learn` run once the folder exists and the ancestor is granted, to refine the rule to the folder itself.

## Secrets are touched, never proposed

However often a command tries, learning never proposes rights over a secret-looking path, inside or outside the project. Outside the project that means the home-relative credential stores (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.password-store`, `~/.gnupg`), browser profiles (`~/.config/google-chrome`, `~/.config/chromium`, `~/.config/BraveSoftware`, `~/.config/microsoft-edge`, `~/.config/vivaldi`), cloud credentials (`~/.config/gcloud`), keyrings, and any other agent's state directories (a Claude session is never proposed Codex's login, or the reverse). Key files by shape (`id_rsa` and friends, `*.pem`, `*.key`, `.netrc`) count wherever they sit under home. Inside the project, the same shapes `vajra init` hides count: `.env` files (except the `.example`/`.sample`/`.template` forms), `secrets/` folders and `*.pem`/`*.key` files. Because the view never contained the real home secrets during the run, reporting a touch is all that happens: the command in a learning run can no more read the real `~/.ssh/id_rsa` than in any other run — in the view that path does not exist.

## The flag is the only switch

`--learn` and `--learn-write` come from the command line only: no environment variable and no configuration file enables them. A project file that tries — `"learn": true` in `.vajra.json` — is not quietly ignored; the policy parser refuses the unknown key and the run does not start (exit 125), exactly like any other unknown key. A cloned repository therefore cannot make a developer's next run a learning run, and cannot smuggle learned rights in either, since only the developer at the terminal can ask for the write.

## Limitations

- Attempts are not outcomes (above): probing behaviour — config search paths, editor backup files, a tool trying three cache locations and needing one — can produce proposals a human should trim. The evidence counts are there for that review; when in doubt, grant the folder the evidence actually concentrates in.
- Executions are learned from the traced `execve` argv (a resolved path, or a relative one against the recorded working directory); a bare command name found through `PATH` shows the path the shell resolved, which is normally a system path and needs no rule.
- Symlinked targets and ancestors are reported, not proposed: rules must name the real path inside the project (see [project-policy.md](project-policy.md#what-the-policy-does-not-hide)).
- Workspace members and nested ecosystem outputs are handled by the smallest-enclosing-folder rule rather than by name; only root-level ecosystem outputs collapse by name.
