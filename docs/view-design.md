# The filesystem view

Bubblewrap builds an **allowlisted root**. There is no `--ro-bind / /` base: a host path exists in the shell only because Vajra bound it there. The view contains:

- the system roots `/usr` and `/etc`, read-only;
- `/bin`, `/sbin`, `/lib` and `/lib64` recreated as symlinks where the host has them as merged-usr links (or bound read-only where they are real directories), so programs keep working through those spellings;
- `/opt` when it exists, read-only;
- the DNS configuration files: whatever `/etc/resolv.conf` resolves to outside `/etc`, and the regular files under `/run/systemd/resolve` when they exist. Only the files are bound: that directory holds systemd-resolved's varlink sockets (`io.systemd.Resolve`), and those must not appear in the shell;
- the project at its real path, and the project's own mount plan (hidden, writable and create folders) from `view/plan.ts`, exactly as before;
- the paths the shell's guard policy grants (the directories on `PATH`, toolchain homes, agent state, git config, the per-project cache) at their real paths: read-only for read grants, read-write for write grants;
- a private `/dev`, a private `/proc`, and a private `/tmp`.
- a private, read-only `HOME`.

## HOME

The shell's `HOME` is a staging directory made for the session, mounted read-only in place of the host home. It holds an empty placeholder for each granted entry (`~/.cache`, `~/.claude.json`, a toolchain home, and the parent directories leading to them) and nothing else. The real entry is then bound over its placeholder. So `ls ~` names only what Vajra granted, `stat ~/.ssh` and the rest of the host home return `ENOENT` (the name does not exist, so its existence and size do not leak), and `touch ~/x` fails with `Read-only file system` before Landlock is even asked. Writable grants such as the per-project cache are bound read-write over their placeholders.

A symlinked spelling that appears on `PATH` or in a profile is recreated as a symlink in the staging tree, pointing at the real granted directory, so `~/.mytool/bin` keeps working without exposing `~/.mytool`'s host contents.

## The invariant

**Everything the view contains outside its own private mounts is also granted by Landlock, and every Landlock grant that exists is mounted (except one that would replace the private HOME or `/tmp`).**

`prepareLaunch` computes the guard policy once, in the outer process, by calling `buildGuardPolicy` through `buildShellGuardPolicy`. It mounts the same existing paths read-only or read-write and then passes that policy, as JSON, to `shell-inner`; the inner guard does not recompute it. That matters because `PATH` inside the view can differ from the host's: a policy computed in two places could give the shell a mount Landlock does not grant.

The profiles in that policy depend on what is started. A plain `vajra` shell gets every agent's profile, because the agent is chosen only after the sandbox is applied. `vajra run` / `vajra <agent>` resolve the profile of the command (or its `--agent` choice) in the outer process, so only that agent's directories are in the policy, in the HOME staging tree and in the Landlock grants. Every other agent's state is absent from the view (`ENOENT`) rather than merely unreadable.

The system roots the native addon grants itself (`/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc`) are mounted for the same reason. `/opt` and the DNS files are part of the policy, not extra view grants. The view may add finer mounts *inside* a grant (a project's hidden/writable view, the Git audit file inside the cache), but it never adds a path outside the policy.

Bubblewrap and Landlock stay separate layers. A read-write mount does not give Landlock write rights, and a Landlock grant cannot make an unmounted path appear.

## Paths that are deliberately not bound

The view refuses to bind a grant that is the private `HOME`, an ancestor of it, or an ancestor of the private temporary directory, because such a bind would put the host home or the host `/tmp` back over the private mount. Landlock keeps its rule; the path is simply absent. It also never binds `/`, `/proc`, `/dev`, `/sys`, `/run`, `/tmp`, `/var`, `/mnt` or `/media` as a whole.

The rest of the host, including `/run/user`, `/run/dbus`, `/var`, `/mnt`, `/media`, other projects and every home directory, does not exist in the view at all. Pathname Unix sockets are files: a socket in a path that is not granted cannot be opened, connected to, or even `stat`-ed. A socket inside a granted directory (the project, `TMPDIR`, or agent state) remains reachable.

## What is still shared

- **The network, unless restricted mode is on.** Open mode shares the host network. `"network": { "mode": "restricted" }` adds `--unshare-net`, binds only the egress proxy socket, and gives the shell namespace-local loopback; host loopback, LAN and the host's abstract Unix sockets are then not reachable. The allowed TLS hosts remain an outbound data channel.
- **Abstract Unix sockets in open mode.** They have no filesystem path, so the view cannot remove them while the network namespace is shared. Restricted mode isolates them with the network namespace.
- **Names and metadata inside granted directories.** The project, toolchains and agent state are deliberately readable, so names, types and sizes below them are visible.
- **Sockets inside granted directories.** Landlock does not mediate connecting to a pathname socket. Keep sockets with authority over the host out of directories granted to the shell.
