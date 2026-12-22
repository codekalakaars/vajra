# Documentation

New here? Read the [quick start](quickstart.md).

## Using Vajra

| Page | Read it to |
|------|------------|
| [Quick start](quickstart.md) | Install, run your first agent, fix a blocked host |
| [Dashboard](dashboard.md) | See and control all your sessions in the browser |
| [Command reference](cli.md) | Look up a command, option or exit code |
| [Agents](agents.md) | Know what Claude Code, OpenCode and Codex are granted |
| [Activity](activity.md) | See what a session changed and where it connected |

## Changing the rules

| Page | Read it to |
|------|------------|
| [Session policy](project-policy.md) | Read or write a policy file for `--policy` |
| [Your configuration](user-config.md) | Set per-agent defaults for every project |
| [Session settings](settings.md) | Defaults for new sessions (global and per project), and one session's own choices |
| [Learn mode](learn.md) | Build file rights from what a run tried to do |
| [Network policy](network-policy.md) | Understand the allowlist and the proxy |
| [Command rules](command-rules.md) | Block or allow commands such as `npm publish` |
| [Git access](git-access.md) | Understand read-only and commit mode |
| [Ecosystems](ecosystems.md) | See what each language toolchain gets |
| [Caches](caches.md) | Package manager caches and build output |
| [Resource limits](overload.md) | Disk, process and memory limits |

## Security and support

| Page | Read it to |
|------|------------|
| [Threat model](threat-model.md) | See what is stopped, what is not, and the test for each |
| [Support](support.md) | Check kernels and tested environments |

## Working on Vajra

| Page | Read it to |
|------|------------|
| [Development setup](development.md) | Set up a checkout from a clean machine |
| [Testing](testing.md) | Run the tests |
| [Evals](evals.md) | Check that an agent can do real work inside Vajra |
| [Releasing](releasing.md) | Package and publish |
| [View design](view-design.md) | What exists inside the sandbox, and why |
| [Activity tracing](activity-trace.md) | How `--trace` works |
| [Agent hosts](agent-hosts.md) | Measured hostnames per agent |
| [Performance](performance.md) | Startup cost and how to measure it |
| [Output folders](output-folders.md) | Experiments with `dist/` and friends |
| [Rights matrix](rights-matrix.md) | Generated table of allowed file operations |
| [Test audit](test-audit.md) | Test-suite timings |

Record a decision here when it shapes how the guard behaves and would not be
obvious from the code: what was chosen, what was ruled out, and why. Rules for
contributors and agents are in [../AGENTS.md](../AGENTS.md).
