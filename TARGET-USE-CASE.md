# Vajra target use case

## Purpose

Vajra is for a person who wants to let a coding agent work on a project on their Linux machine while limiting what the agent can access and change. It puts an enforceable boundary around the agent's shell: the agent can work with the project and explicitly allowed paths, while unrelated files on the machine stay outside its view and permissions.

The initial product is for **one person, one machine, and one project per Vajra session**. The person using the machine chooses the project, reviews its access rules, starts the agent, and remains responsible for deciding whether to grant more access. Company-wide administration, shared sessions, and remote access are outside this target use case.

## Target user and situation

The target user is a developer running Claude Code, OpenCode, Codex, or another supported coding agent locally. They want the agent to be useful on a real project without giving it unrestricted access to their home directory, credentials, or other projects.

Typical situations include:

- let an agent read a project, but only edit selected source or documentation paths;
- keep credentials, personal files, and neighbouring repositories outside the agent's filesystem view;
- run an agent for an extended task and keep the same boundary while it works;
- when the agent hits a denied path, understand why and deliberately adjust the project policy;
- rely on the network being restricted by default to an exact list of model API and registry hosts, and allow one more host deliberately when the agent needs it.

## User promise

Before work starts, the user can understand what the shell can read, create, change, and delete. While it runs, the operating system enforces those limits for the agent and its child processes. When a needed permission changes, the user can review the proposed rights and restart the agent under the updated policy.

Vajra must refuse to start if it cannot enforce a requested boundary. It must not silently provide a weaker sandbox.

## What Vajra has today

The current CLI implements the core local confinement workflow:

- **Commands.** `vajra` opens a shell confined to the current project; `vajra run -- <command>` runs one command; `vajra claude|opencode|codex` starts one supported agent directly with only its own state; `vajra init` proposes a policy; `vajra doctor` checks the machine, and `--fix` offers the repairs; `vajra why` says what an agent may do with one path or host; `vajra config` manages the user-level per-agent configuration; `vajra status` and `vajra stop` list and end running sessions; `vajra activity` shows, exports and prunes what sessions did; and `vajra wrappers` / `vajra opencode-broker` confine the agents T3 Code starts. See [docs/cli.md](docs/cli.md).
- **Policy.** A project's `.vajra.json` defines project read, write, create and delete rights. Without a policy file, the balanced policy `vajra init` would write applies in memory (nothing is written; `--preset review` gives a read-only project instead). Rules that the kernel cannot express exactly, or that would hide a name inside a writable folder, are refused at startup with a reason. See [docs/project-policy.md](docs/project-policy.md).
- **Layers.** A bubblewrap filesystem view, Landlock file restrictions, and a seccomp syscall filter provide separate layers of enforcement. Startup fails when a required layer cannot be set up.
- **Home directory.** Home-directory paths are denied by default, apart from read-only Git config, read-only toolchain directories such as `~/.rustup`, the agent state directories that let supported agents launch and keep their sessions, and a private per-project cache.
- **Agent state.** A direct agent run grants only that agent's directories and makes its missing state directories on a fresh home. The plain shell grants the installed agents' existing state by default, or exactly the `--agent <list>` given, because the agent is chosen after the sandbox is applied; it says so and points at the direct form.
- **Control page.** A local page shows effective path rights and their source. It saves policy changes, a Git access mode, and restricted-network settings through a validate-before-keep writer, and offers **Apply and restart shell**. It can resume a supported agent with its own continue option, or restart an unknown command with the same arguments. See [docs/control-page.md](docs/control-page.md).
- **Network.** The network is restricted by default: a private network namespace with an in-namespace relay and a host `CONNECT` proxy permit only the agent's model API and the registries of the ecosystems found in the project, as exact `host:443` entries. Open mode is the explicit exception (`--network open` for one run, or a `network` setting in a file or in the user configuration). The page lists denials and can add a valid denied host. Setup fails closed. See [docs/network-policy.md](docs/network-policy.md).
- **Git.** Git metadata is read-only by default. Opt-in `"git": "commit"` allows ordinary commits and history writes — including in a linked worktree, where any branch of the main repository can then be moved — while config, hooks, attributes, alternates and worktree metadata stay read-only. Known hidden states such as a new `commondir` or rebase `exec` lines are audited after the shell, not prevented. See [docs/git-access.md](docs/git-access.md).
- **Builds and caches.** Each project gets its own package manager cache with the matching environment variables. `node_modules/` and `target/` can be given folder rules for write and delete; a tool that removes and recreates an output folder still needs a disposable parent or a changed cleanup step. See [docs/caches.md](docs/caches.md) and [docs/output-folders.md](docs/output-folders.md).
- **Notice.** A notice explains the active boundary to the agent and asks it to report denied access instead of trying to work around it. This notice is guidance; the kernel enforcement is the security boundary.
- **Safety on Ubuntu.** `vajra doctor --fix` offers the narrow AppArmor profile that lets `bwrap` create user namespaces on Ubuntu 24.04 and later.

The security layers overlap deliberately: the view hides denied paths, Landlock enforces file access, and seccomp blocks selected escape-related system calls. The tests and the claim each one supports are listed in [docs/threat-model.md](docs/threat-model.md).

## What the target use case still needs

These are product needs for the single-system use case. They are not all implemented today.

### Must have

- **Environment-variable controls.** Inspect and filter inherited environment variables, so shell-exported credentials are not passed through without the user's awareness. The balanced default with no `.vajra.json`, the `vajra init` proposal, and your user configuration all filter by default; a project file that omits `env` still passes the environment through, with a warning naming secret-looking variables. Keep the warning and the default prominent.
- **A truthful activity log.** Show what each session did, from evidence. Every session now records the project files it changed and, in restricted or learning mode, the hosts it reached; `--trace` adds the commands run and the file operations attempted. Do not present this as a complete audit: reads need `--trace-reads`, open-mode hosts are not observed, and the record is partial by design.
- **Install without a Rust toolchain.** Ship a prebuilt native addon and a package that a developer can install without compiling Rust. The packages are built and verified but not published yet, so installation today is from a checkout with pnpm and a Rust toolchain.
- **Per-agent network presets verified against the agents.** The shipped presets name the hosts each agent was measured (without credentials) attempting: the model APIs, OpenCode's catalog host, plus the token endpoints named in the agents' binaries. One signed-in run each of Claude, Codex and OpenCode is recorded, and telemetry and product-service hosts are deliberately absent. Verify a preset before presenting it as sufficient for a signed-in agent.
- **A desktop-app integration.** The control page is a local browser page. There is no desktop application, tray, or native session view.

### Should have

- **Network beyond TCP 443.** Restricted mode covers exact `host:443` CONNECT targets. Exact loopback ports can be forwarded in either direction with command-line flags. UDP, QUIC/DNS and general destination policy are not offered.
- **Resource limits.** Overload protection is on by default and the per-session disk-growth cap is on by default (with an aggregate cap across capped sessions); `--max-processes` stays opt-in or configured. These polling checks can overshoot between polls. `--cgroup-dir` adds opt-in kernel limits for processes, memory and CPU (not disk) under a delegated cgroup2 parent. See [docs/overload.md](docs/overload.md).
- **External-path grants.** The policy format and the control page handle paths inside the project. Paths elsewhere on the machine can be granted only from your own user configuration (`vajra config` grants, outside the project and never over another agent's state or the configuration itself), not for one session from the project file; the toolchain, Git config and agent state special cases are built in.
- **A printed preview before launch.** `vajra init` previews a proposed policy, and the control page shows the effective rights after a session starts. There is no separate pre-launch summary of the final effective policy for every session.
- **A fuller session status.** `vajra status` and `vajra stop` list and end the running sessions, with the agent, project, network mode and command. They do not name the policy version or the reason for the last restart.
- **Output-folder replacement.** A build tool that removes and recreates its output directory is not supported by the current folder rights.
- **A verified support matrix.** [docs/support.md](docs/support.md) states the kernel floor (Landlock ABI 3, Linux 6.2) and Vajra refuses below it. Development and most testing are on Ubuntu 24.04, x86-64; CI also records arm64 and other runners there. Agent versions are not pinned, and it is not promised that every provider, login method or extension works under restricted networking.

## Out of scope for this phase

- Company accounts, central policy administration, identity-provider provisioning, team or role management, and organization-wide reporting.
- Remote access, pairing, mobile clients, shared agent sessions, and hosted execution.
- A multi-user service or a shared daemon spanning projects. The boundary is per local shell/process tree and project.
- Guaranteeing that an agent's changes are correct, reversible, or safe to merge. The developer remains responsible for reviewing code and using source control.
- Preventing data disclosure to hosts the developer allows. Network restriction limits destinations, not content.

## How success should be judged

For this target user, Vajra is successful when they can start a supported agent in a project, see and understand its effective access, and rely on the kernel to deny access beyond that boundary. They can grant a specific needed right through the policy workflow, restart the session, and confirm the agent resumed under the new boundary. If the machine cannot enforce the policy, Vajra stops with a useful explanation.

The user should not need to understand Landlock, seccomp, or bubblewrap to configure ordinary project rights. Security claims should remain limited to tested behavior. A complete activity audit (commands and reads are recorded only with `--trace`/`--trace-reads`), CPU/memory caps (only opt-in process and disk guardrails exist), and a per-agent network preset verified for a signed-in agent must not be implied.

## Product principle

Vajra should make the agent's effective access narrow, visible, and enforced on the user's own machine. Convenience features may help the user change that access, but must never turn an unenforceable policy into a permissive fallback.
