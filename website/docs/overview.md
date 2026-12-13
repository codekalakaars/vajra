<!-- Generated from docs/overview.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Overview and concepts

Vajra is a Linux command-line tool that confines a shell so an AI coding agent running inside it cannot act outside one project folder. It runs a shell, one agent, or one command inside several layers at once — and if a layer cannot be enforced, it refuses to start rather than run a weaker sandbox.

On this page

- [The layers](#layers)
- [Hidden, read-only and writable](#hidden-readonly-writable)
- [The project folder](#project-folder)
- [If a layer cannot be enforced](#no-weaker-fallback)

## The layers

Each layer has a distinct job. Together they decide what the confined command can see, touch, call and reach:

| Layer | What it does |
| --- | --- |
| **Filesystem view** (bubblewrap) | Builds the only filesystem the session can see, from allowlisted paths. Paths the policy hides with `"read": false` are removed entirely, including their names. Host sockets under `/run` are not mounted. |
| **Landlock rules** | Kernel rules built from `.vajra.json`: read, write, delete and create rights inside the project. Landlock grants add up and cannot be narrowed below a granted folder, so a policy that asks for that is refused at startup, never loosened. |
| **Seccomp filter** | Refuses escape system calls — for example `ptrace`, mount/unshare/`setns`, `io_uring` setup, terminal injection (`TIOCSTI`), loading kernel code or BPF, and netlink/packet/raw sockets. |
| **Restricted network** | A private network namespace with no direct route out. Traffic reaches only exact `host:443` entries through a host egress proxy that resolves names itself, rejects loopback/private answers, and pins a checked address. |
| **Resource limits** | Polling overload protection (warn, stop the heaviest branch, stop the session), a disk-growth cap on by default, an optional process limit, and kernel cgroup2 limits automatically where the machine delegates a cgroup2 parent. |
| **Activity record** | A private record outside the sandbox: files changed, hosts reached or refused, and — depending on tracing flags — commands run and file attempts the policy evaluation denied, each with its deciding rule. |

Two supporting pieces sit around the layers: the `vajra ui` dashboard, where a refused host can be allowed live and rights can be edited for the next start, and a **policy floor** so a cloned project’s `.vajra.json` cannot loosen your network, environment, resource or Git protections until you trust that exact file.

## Hidden, read-only and writable

Inside a session, three things are true at once. With the balanced default (the in-memory policy used when a project has no `.vajra.json`):

| Hidden — does not exist in the view | Read-only — visible, cannot be changed | Writable — changeable as granted |
| --- | --- | --- |
| The rest of your home directory, including `~/.ssh` and other projects; the other agents’ state in a direct run; detected `.env` files and other `"read": false` paths; Vajra’s own config, state and activity record. | Project files and folders the policy does not grant write or delete rights to; the policy file itself; system paths such as `/usr`; Git metadata in the default read-only mode (shown through credential-scrubbed config). | Project paths granted `write`/`delete`, and folders granted `create` for new names; the chosen agent’s own state; a private per-project package cache outside the project. |

Outside the project, the only writable places are the agent’s own state and that per-project tool cache (plus a private temporary directory). Your `network.allow` configuration, `grants` outside the project, and loopback forwarding options are the deliberate, named exceptions — see [Configuration](configuration.md) and [Network policy](network.md).

With no `.vajra.json`, startup also says why a folder beside a hidden secret is read-only as a whole (its other existing paths are writable individually, but new names cannot be created directly in it), why a root secret stops creating files at the root, and which top-level folders the default leaves read-only — `vajra init` at a terminal asks which of those to allow.

## The project folder

The project is the current directory, or the folder named with `--project <path>`. A project *inside* your home directory (such as `~/code/app`) is normal and needs no flag. The project itself is refused (exit 125) when it is:

- your home directory, a parent of it, or `/`;
- a system directory — `/usr`, `/etc`, `/var`, `/bin`, `/sbin`, `/lib*`, `/opt`, `/proc`, `/sys`, `/dev`, `/run`, or `/tmp` itself.

Paths are compared after resolving symlinks (and by inode, so a bind mount of home does not disguise it).

`--allow-home-project` is the only way past the home-directory refusal, and it prints a warning; parents of home, `/` and system directories stay refused even with it.

Each session also has a name — derived as `<agent-or-shell>@<project folder>` unless you pass `--name` — shown by `vajra status`, in the activity record and in the plain shell’s prompt.

## If a layer cannot be enforced

Vajra refuses to start (exit 125, before anything is created) and says why: a kernel without the Landlock ABI it needs, no trusted bubblewrap, a policy the kernel cannot express exactly, or a state directory inside the project.

There is no quieter, weaker mode that merely looks like a sandbox.

The one explicit exception is the degraded opt-in for partly-enforcing kernels — see [Troubleshooting](troubleshooting.md#older-kernels).

> **Next:** [Quickstart](quickstart.md) takes you from `vajra doctor` to a first confined run. For what is *not* protected, read [Threat model and limits](threat-model.md) honestly and early.
