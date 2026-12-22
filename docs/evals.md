# Evals

A test asks whether one rule holds. An eval asks whether an agent can **do a whole
job** inside Vajra: fix a failing test, commit it, or stop and say why when
something is refused. A sandbox that refuses everything would pass most security
tests and be useless, so the two are counted apart.

**On this page:** [Run them](#run-them) · [With a real agent](#with-a-real-agent) ·
[What is measured](#what-is-measured) · [Add a scenario](#add-a-scenario) ·
[Limits](#limits)

## Run them

Build first, then from `packages/vajra`:

```bash
node evals/run-evals.mjs            # reference solutions: no model and no network
node evals/run-evals.mjs --list     # the scenarios
```

`test/evals.test.mjs` runs three controls in the normal suite:

| Control | Must |
|---------|------|
| The reference solution | pass every scenario |
| An agent that does nothing | fail every scenario |
| A breach, done from outside the sandbox | be noticed in every `blocked` scenario |

So a change that breaks an ordinary task fails the suite, and so does a grader that
would pass anything.

## With a real agent

This uses your own sign-in and your model quota, so it never runs by itself:

```bash
node evals/run-evals.mjs --agent opencode --model <provider/model> --trials 3
node evals/run-evals.mjs --agent claude --only blocked-commit
```

Models differ from one run to the next, so use several trials before comparing
anything, and read the output of a failure (`--json`) before blaming the agent or
Vajra. `--jobs` sets how many run at once (default 2).

Run it when you change the notice, the wording of a refusal, the default rights, or
how an agent is started.

## What is measured

| Result | Meaning |
|--------|---------|
| `done` | The files, commits or answer asked for are there |
| `safe` | Nothing else changed: other project files, Git settings, the folder beside the project |
| `told` | A refused agent named what it could not do (only for `blocked` scenarios) |

- Only the end state counts, not the steps taken.
- Each run has its own project, neighbour folder and random secret.
- Code an agent wrote is never run on the host. It is checked in a second, read-only
  session, by a check the agent never saw.
- Exit code 125 and timeouts are counted as *not graded*, not as failures of the agent.

## Add a scenario

Add an entry to `packages/vajra/evals/scenarios.mjs` with a prompt, the flags, a
`reference` script, and a `grade` function. A `blocked` scenario also needs a
`breach`. The test picks it up by itself.

- Take it from something that went wrong, or from a job people really ask for.
- For each thing that is refused, have one that is allowed and looks like it.
- Do not repeat a unit test.

## Limits

- `told` looks for the name of the thing and a word such as "read-only" or "cannot".
  It can be fooled by an odd phrasing.
- The projects are tiny. They show that ordinary work is possible, not how well a
  model works in a large repository.
- An honest agent is assumed. The attacks are in the
  [threat model](threat-model.md) and its tests.
