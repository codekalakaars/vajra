# The filesystem view

The sandbox starts from **an empty root**, not a copy of yours. A host path exists
in the shell only because Vajra put it there.

**On this page:** [What a session can reach](#what-a-session-can-reach) ·
[HOME](#home) · [The invariant](#the-invariant) ·
[What is not bound](#paths-that-are-deliberately-not-bound) ·
[What is still shared](#what-is-still-shared)

### What a session can reach

| Path | Access |
|------|--------|
| `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc`, `/opt` | Read and run |
| DNS files under `/run/systemd/resolve`, and the target of `/etc/resolv.conf` | Read (the resolver's sockets are **not** mounted) |
| Folders on `PATH`, and the command's install folder | Read and run |
| Tool managers under home whose `bin` or `shims` is on `PATH` (`~/.nvm`, `~/.pyenv`, `~/.rbenv`, `~/.asdf`, `~/.deno`, `~/.dotnet` and similar) | Read and run |
| `~/.rustup` | Read and run |
| `~/.gitconfig`, `~/.config/git` | Read, [scrubbed of credentials](git-access.md#credentials-in-git-config-are-scrubbed) |
| The chosen agent's state ([agents.md](agents.md)) | Read, or read and write |
| The project | As [its policy](project-policy.md) says |
| The project's cache, `~/.cache/vajra/projects/<name>-<hash>/` | Read and write |
| A private temporary folder (`TMPDIR`) | Read and write |
| Your [grants](user-config.md#grants-outside-the-project) | Read, or read and write |
| Terminal devices (`/dev/tty`, `zero`, `full`, `ptmx`, `pts`) | Read and write |

`/dev`, `/proc` and `/tmp` are private. Everything else is **absent**: `/run`,
`/var`, `/mnt`, `/media`, other projects and every home folder.

## HOME

`HOME` in the shell is an empty, read-only stand-in made for the session, with
only the granted entries mounted into it.

- `ls ~` shows only what was granted.
- `~/.ssh` returns "no such file": its name and size do not leak.
- `touch ~/x` fails with `Read-only file system`.

A symlinked path on `PATH` or in a profile is recreated as a link to the granted
folder.

## The invariant

**Everything the view contains, apart from its private mounts, is also granted by
Landlock, and every grant is mounted** (except one that would replace the private
home or `/tmp`).

The outer process computes the policy **once** and passes it to the inner guard,
so a different `PATH` inside cannot produce a mount that Landlock does not grant.

Which agent profiles are in it: a plain shell gets every granted agent's; a
direct command gets only its own, unless `--agent` names others (a list or
`all`). Agents left out are absent, not merely unreadable.

The two layers stay separate: a writable mount does not give Landlock write
rights, and a Landlock grant cannot make an unmounted path appear.

## Paths that are deliberately not bound

A grant that is the private `HOME`, or a parent of it or of the temporary folder,
is not bound, so it cannot put your real home or `/tmp` back. `/`, `/proc`,
`/dev`, `/sys`, `/run`, `/tmp`, `/var`, `/mnt` and `/media` are never bound
whole.

A Unix socket outside the granted paths cannot be opened or even seen. One inside
a granted folder stays reachable.

## What is still shared

- **The network in open mode.** Restricted mode (the default) gives the shell its
  own network with only the proxy, so the LAN, host loopback and abstract sockets
  are unreachable. Allowed hosts remain a way for data to leave.
- **Abstract sockets in open mode**, below Linux 6.12.
- **Names and sizes** inside granted folders.
- **Sockets inside granted folders**, since Landlock does not control connecting.
  Keep sockets with authority over the host out of them.
