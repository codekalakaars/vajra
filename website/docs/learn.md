<!-- Generated from docs/learn.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Learn mode

A strict policy is the point of Vajra, but a first run under one often fails in a boring way: the build cannot write its output folder. The two learning flags remove the guessing — one learns file rights from traced attempts, the other learns which hosts a program uses — and neither loosens anything while it runs.

## File learning: `--learn` and `--learn-write`

```
vajra run --learn -- make test
vajra --learn claude -p "fix the tests"
vajra run --learn --learn-write --agent claude -- claude -p "fix the tests"
```

On `vajra run` the flags go before the `--`; on an agent shorthand they go before the agent name, like `--learn-network`. After the agent name or the `--` they belong to the enclosed command.

A learning run is confined **exactly as usual** — same view, same Landlock rules, same private home — and says so in a warning at the start and a headed report at the end.

- Every operation the normal policy denies stays denied during learning: the output folder the build tried to write is not written.
- In place of outcomes, Vajra forces full file tracing on (reads included, even headless and even beside `--no-trace`) and records the paths the command *tried* to use outside its current rights.
- Attempts are noisier evidence than outcomes — a tool may probe several config locations and need only one — so the proposal is printed with its evidence (path, operation, count) for you to trim, and each proposed rule is checked by the real policy parser and view planner before it is printed.

- **Proposed rights** — in the real `.vajra.json` grammar, after the run, on stderr (stdout still carries only the command’s output).

  - Attempts under an ecosystem output folder collapse to that folder; otherwise to the smallest enclosing existing folder.
  - Never proposed: the project root’s write or delete (only `default.create` for new root names), the home directory, or `/`.
- **Touched, not proposed** — secret-looking paths (such as `~/.ssh`, `~/.aws`, browser profiles, other agents’ state, `.env` files and key files) and paths the policy hides are reported as touched, never turned into rights. Hidden stays hidden.
- **Outside the project, reported separately** — `.vajra.json` cannot grant those at all. If a path there is genuinely needed, add a grant yourself (see [Configuration](configuration.md#grants)); learning never writes one.

Nothing is written by printing.

- `--learn-write` writes the proposed rights to `.vajra.json` at the end, through the same validate-before-keep path as `vajra init`, with the previous file kept in policy history so `vajra undo` reverts it.
- Without it, an interactive terminal is asked first and a non-terminal run never prompts.
- On its own (without `--learn`), `--learn-write` writes nothing.
- The flags come from the command line only: a `learn` key in `.vajra.json` is refused as unknown (125).
- A path the run did not exercise — an update check, a login flow — is not listed.
- And learning never changes the enclosed command’s exit code.

## Network learning: `--learn-network`

```
vajra run --learn-network --agent claude -- claude -p "…"
```

Runs behind the egress proxy in learning mode: every host on port 443 is let through and recorded, and at the end Vajra lists the hosts the program used with a ready-to-paste `network` key for a restricted run.

- It is a way to build an allowlist for an agent — and it is **not** a restricted network, so the status line says `network: learning` and a warning is printed.
- It widens what the proxy allows, not what the shell can reach: there is still no direct route out, and the other proxy checks still apply (only port 443, no IP literals, no name resolving to a loopback, private or special-use address).
- It comes from the command line only, never a project file, and replaces the policy’s own network mode for that run. Review the list, then run restricted with it.

> **Rule of thumb:** learn on a throwaway or example task first, read the evidence, and only then write. The proposal is a starting point for your review, not a verdict that every attempted path should be granted.
