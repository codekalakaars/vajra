# Threat model

Vajra confines a coding agent that runs arbitrary code as the developer's user inside a shell. This page states what the layers are meant to stop, which test demonstrates each case, and what is deliberately outside the model.

## Assets

- Credentials and personal files in the home directory: `~/.ssh`, `~/.aws`, cloud and package-manager tokens, browser data, shell history.
- Other projects and their Git metadata.
- The host: its processes, devices, loopback services and Unix sockets.
- Data that can leave over the network.
- The session permission records, the dashboard token (which can change each running session's rules in the dashboard itself), and the integrity of the project and its Git history.

## Attacker

An AI coding agent, or code the agent runs, that is prompt-injected, buggy or malicious and can execute arbitrary commands as the developer's user inside the shell. The attacker starts inside the sandbox; it does not already control the developer's account, the Vajra host process, or the kernel.

## How to read this

Each table lists attacks, what stops them and the tests that show it (paths are under `packages/vajra/`). Open **Full detail** under a table for the exact mechanism and what each test proves. Start with the summary below, then [non-goals](#non-goals) and [residual risks](#residual-risks).

**Not fully stopped** (marked in bold in the tables):

- Data sent to an allowed host.
- Names, sizes and sockets inside folders you grant.
- Another local user reading the dashboard token from the browser command line.
- Host abstract sockets with an open network below Linux 6.12.
- Hidden Git state (`commondir`, rebase `exec`) is detected after the shell, not prevented.
- Resource exhaustion is partly stopped.

## What each layer stops

**Sections:** [Files and other projects](#files-and-other-projects) · [Network](#network) · [Kernel and system calls](#kernel-and-system-calls) · [Secrets in the shell](#secrets-in-the-shell) · [The project file and your consent](#the-project-file-and-your-consent) · [The dashboard and sessions](#the-dashboard-and-sessions) · [Git](#git) · [Resources and robustness](#resources-and-robustness) · [Terminal output and tools](#terminal-output-and-tools)

### Files and other projects

| Attack | Stopped by | Test |
|--------|------------|------|
| Read `~/.ssh`, `~/.aws` or other home files | The view and Landlock | `test/view-invisible.test.mjs`<br>`test/guard.test.mjs` |
| Run Vajra in your home, `/` or a system folder | Refused at start | `test/headless.test.mjs` |
| Use a file the launcher left open | Descriptors are closed | `test/fd-inheritance.test.mjs` |
| Use the shared host `/tmp` (read another user's or session's files, plant a file there, run a dropped binary) | The view mounts a private tmpfs at `/tmp`; only the session's own `TMPDIR` folder is writable, and Landlock does not allow running anything in it | `test/private-tmp.test.mjs`<br>`test/guard.test.mjs` |
| Read or write another project | The view and Landlock | `test/view-invisible.test.mjs`<br>`test/guard.test.mjs` |
| Read another agent's login | Per-agent profile. **With `--delegate`, a helper can hand its own login back**: see [Helpers](#helpers-and-their-logins) | `test/run-command.test.mjs`<br>`test/delegate-run.test.mjs` |
| Run commands outside the sandbox through OpenCode's background server | Private server always; its state folder not mounted (a Vajra-owned copy instead) and its registration files hidden in the config view; `--server` refused | `test/opencode-service.test.mjs` |
| Reach the files of Codex's background service, which runs outside the sandbox | Its two folders covered with empty temporary ones; the session refused if they cannot be | `test/codex-service.test.mjs` |
| Read the record of what a session was allowed (`vajra.db`) | The state directory is not in the view; the file is created mode 0600 | `test/session-permissions.test.mjs` |
| Carry a one-session grant into the next session | A grant is recorded with its session and is not written to `.vajra.json`; only `--permissions-from` in the same project reuses it | `test/session-permissions.test.mjs` |
| Run a program you blocked, by its name or the full path of a copy on `PATH` | A refusal first on `PATH`, and mounted read-only over the installed file | `test/command-rules-session.test.mjs` |
| Run a blocked program from another copy, or a blocked subcommand (`npm publish`) by full path or with other code | **Not stopped** by command rules, which are for mistakes; the network, Git access and visible credentials decide | `test/command-rules-session.test.mjs` |
| Write, rename or delete without the right | Landlock and the view | `test/write-matrix.test.mjs`<br>`test/guard-project-policy.test.mjs`<br>`test/folder-rights.test.mjs`<br>`test/refer.test.mjs` |
| Change or delete `.vajra.json` | The view and Landlock | `test/guard-project-policy.test.mjs`<br>`test/refer.test.mjs` |
| Open a path hidden with `read: false` | The view removes it | `test/view-plan.test.mjs`<br>`test/view-launch.test.mjs`<br>`test/view-invisible.test.mjs` |
| Remove or replace an existing name in a `create` folder | Read-only mounts, for as long as nothing outside the session replaces it | `test/write-forms.test.mjs`<br>`test/refer.test.mjs` |
| Hide a file with a whiteout rename | seccomp | `test/guard.test.mjs`<br>`test/write-forms.test.mjs` |
| Change or remove a file the host added or replaced later in a `create` folder | **Not stopped**. A read-only mount ends when the host renames another file or folder over its name | `test/write-forms.test.mjs` |
| Connect to a socket inside a granted folder | **Not stopped** | `test/write-names.test.mjs` |
| Read names and sizes in a granted folder | **Not stopped** | Not tested |

<details>
<summary>Full detail</summary>

**Read `~/.ssh`, `~/.aws`, `~/.bash_history` or another host home path**

- bubblewrap view and Landlock

*Tests:* `packages/vajra/test/view-invisible.test.mjs` (host sockets and denied names are absent), `packages/vajra/test/guard.test.mjs` (the home directory is closed)

**Run Vajra from the home directory (or with it, a parent of it, `/`, or a system directory, as the project) and read `~/.ssh` and every other project**

- startup refusal: exit 125 in every mode, including plain `vajra`;
- `--allow-home-project` past the home refusal only, with a warning

*Tests:* `packages/vajra/test/headless.test.mjs` (home, parent of home, `/`, `/usr`, `/etc` and `/tmp` refused headless and interactively; a symlink to home refused; a project inside home works; `--allow-home-project` warns)

**Use a file or socket the launcher left open (an inherited descriptor keeps its access whatever Landlock and the view say)**

- the guard marks every descriptor above stderr close-on-exec before it starts the command (`close_range`, with a `/proc/self/fd` walk on older kernels)

*Tests:* `packages/vajra/test/fd-inheritance.test.mjs` (descriptors 142 and 145 opened by the launching shell are not in the command's `/proc/self/fd`, and the file they name is not readable through them; the test fails with the marking removed)

**Read or write another project**

- bubblewrap view and Landlock

*Tests:* `packages/vajra/test/view-invisible.test.mjs` (a sibling project is `ENOENT`), `packages/vajra/test/guard.test.mjs` (a file outside the project cannot be read or written)

**Read another supported agent's login or history**

- per-agent profile and view

*Tests:* `packages/vajra/test/run-command.test.mjs` (only the chosen agent's state is in the view; the others are `ENOENT`)

**Reach the files of Codex's background service, which runs outside the sandbox**

- `app-server-control` and `app-server-daemon` in the Codex home are covered with empty temporary folders. Files the host adds there during a session stay out of view.
- A missing one is created empty on the host. If either is a link or a file, or cannot be covered, the session does not start.
- Not tested: the host deleting or replacing one of these folders during a session.

*Tests:* `packages/vajra/test/codex-service.test.mjs` (existing, missing and later-filled folders empty in a real sandbox, with `CODEX_HOME` too; other saves reach the host; a link or a file refused)

**Attach to OpenCode's background server outside the sandbox, so its commands run on the host**

- OpenCode 2.5.1's client by default discovers a background server started outside: the state folder's `service.json` holds its address, pid and password, the config folder's `service.json` its port and password (with `service-<channel>.json` spellings and a `service.json.pty-handoff` ticket beside the registration, measured against the real binary in a throwaway home). Commands run by its tools then execute in that outside process. So every OpenCode Vajra launches — directly, through `vajra run`, typed in the shell, through the launcher relay, and on a restart — gets an explicit `--standalone` (its own private server inside the sandbox) on the subcommands that accept that flag (the TUI and `run`, `mini`, `session`, `api`, `models`, `reload`, `machine`, `auth`, `stats`, checked against the real binary's help); `service`, `serve` and the other subcommands that reject the flag are left alone.
- A given `--server <url>` is refused (exit 125) rather than dropped or combined: it names the outside server to run on, there is no confined meaning for it, and OpenCode itself rejects the combination. The flag returned is a clear refusal, at launch and in the shell, restart included (`--server` is never carried over).
- A flag is not a boundary, so the view also keeps the registration files out of both folders. The config folder (read-only) is rebuilt on a tmpfs with only the staying entries bound back, each staying entry carrying its own Landlock grant since a folder rule alone would not reach a bind-mounted entry: no `service*.json` or handoff file exists there, whether it was there at launch or written on the host during the session (the real folder stays underneath the tmpfs, so host writes never appear; that snapshot is also why a settings file added on the host mid-session shows only at the next launch). The writable state folder is not rebuilt or mounted at all — masking individual files there cannot work, because the host replaces them by rename — so the shell gets Vajra's own persistent copy of it instead: a folder under Vajra's state directory (mode 0700, not otherwise visible in the shell), bound writable at OpenCode's state path, with Landlock granting that path, which resolves to the copy. The copy is seeded once, on first use, from the ordinary files of the host folder — never a registration, lock or pty-handoff file, never a symbolic link (entries are copied only as regular files opened without following links, and only from inside the host folder), so even a server started mid-session after seeding contributes nothing. Because the copy is a real folder, safe-save renames over existing files work there and new files persist across sessions; because the host folder is absent, its registration files and password can never appear, whenever the outside server starts. The two state folders are separate from then on: changes inside do not reach the outside OpenCode's state, and its later changes do not enter. Sessions saved outside still list inside, because conversations live in the data folder, which is bound whole as before and lists the same inside as out; two OpenCode sessions at once share the one copy, as they shared the host folder.
- The credential environment (`OPENCODE_PASSWORD`, `OPENCODE_SERVER_PASSWORD`, and OpenCode's SSH askpass port and token) is removed in both env modes, ahead of any allow list.
- Residual: with `--network open` the sandbox shares the host network, so the outside server's port is reachable as a port — but an OpenCode server refuses callers without its password (measured: 401), and the password is what is hidden. A local service with no authentication at all remains reachable and drivable in open mode; restricted mode's private network namespace blocks loopback except the named ports. See the residual-risk note below.
- Without the view (the test-only guard with no shell around it) there is no layer that can hide one file inside a granted folder, Landlock's grants only adding up; that path refuses to run OpenCode when a registration file is already present instead of leaking it. Every `vajra` launch has the view.

*Tests:* `packages/vajra/test/opencode-service.test.mjs` (the flag plan per subcommand and the `--server` refusal in every spelling; the credential variables removed in both env modes; the seeding exclusions, stated directly and against a seeded folder with a symbolic link and lock material, which are never followed or copied, and a second seeding that changes nothing; in a real sandbox the config and registration files and the handoff ticket are `ENOENT` while the settings file and the seeded state files read, the config stays read-only, a safe-save rename over an existing state file works, an in-place write and a new file persist in Vajra's copy across two sessions, and the host state folder is left unchanged; the same with `XDG_STATE_HOME` outside the home; a registration and a settings file written on the host mid-session never appear (the settings file reads at the next launch), and a file made inside persists in the copy; a direct launch records `--standalone` ahead of the user's own options and never doubles it; the launcher and its Python relay do the same in the shell and refuse `--server`; the guard without the view refuses when a registration is present), `packages/vajra/test/run-command.test.mjs` (a restart comes back with `--standalone` behind the kept options), `packages/vajra/test/session-resume.test.mjs`

**Run a command the developer blocked**

- A rule that names only a program ([command rules](command-rules.md)) puts a refusal first on `PATH` and binds the same file read-only over each runnable copy `PATH` leads to when the session starts, links resolved, so the full path is refused too; the shell cannot unmount, replace or remove it. A file shared with a program that is not blocked is left alone and named at the start.
- Not stopped: a copy elsewhere, in the project or under a hard link; a command built into the shell, which is why a rule naming one is refused; and, for a rule with words, anything but starting the program by name. A deny list of command text can always be written around, so these rules are not counted as a layer. The effect is limited by the network policy, Git access and the credentials in the view.
- The rules come from the configuration, a policy named with `--policy` and flags; a checkout's own file is not read.

*Tests:* `packages/vajra/test/command-rules-session.test.mjs` (in real sessions: refused by name, full path and through a link, the mask surviving removal attempts and the host file unchanged; a full path under a rule with words does run; flags over configuration, the checkout file without effect; the rules holding with `--no-notice`), `packages/vajra/test/command-rules.test.mjs` (parsing, matching, the script against the judge on generated words)

**Write, rename or delete a project path without the right**

- Landlock, with the view

*Tests:* `packages/vajra/test/write-matrix.test.mjs`, `packages/vajra/test/guard-project-policy.test.mjs`, `packages/vajra/test/refer.test.mjs`, `packages/vajra/test/folder-rights.test.mjs` (`write` without `delete` holds beside a folder that has `delete`, and in commit mode)

**Write, move or delete the policy file**

- bubblewrap view and Landlock

*Tests:* `packages/vajra/test/guard-project-policy.test.mjs` (the policy file cannot be written), `packages/vajra/test/refer.test.mjs` (it cannot be moved, linked or replaced)

**List or open a path hidden with `read: false`**

- bubblewrap view rebuilds the folder

*Tests:* `packages/vajra/test/view-plan.test.mjs`, `packages/vajra/test/view-launch.test.mjs`, `packages/vajra/test/view-invisible.test.mjs`

**Remove, rename or replace a name that existed at launch in a `create` folder (or the project root), the policy file included**

- the view mounts each such name read-only, and the kernel refuses to unlink or rename over a mount point;
- Landlock's removal right on a create folder is granted only when no writable folder beneath it lacks `delete` and neither the folder nor any create folder beneath it holds a symbolic link at launch (the right reaches every folder beneath, so a link in a nested create folder counts)

*Tests:* `packages/vajra/test/write-forms.test.mjs` (every name at any depth against remove, rename, replace, hard link, `RENAME_EXCHANGE`, a directory over a directory or a file; nested create folders and links; writable folders beneath with and without delete; `node_modules/` and `target/` rules; a hidden path's rebuilt parent; commit-mode `.git/`; the folders `vajra init` proposes), `packages/vajra/test/refer.test.mjs`

**Leave a character device (0, 0) in the project by `renameat2` with `RENAME_WHITEOUT`, which no path rule sees as a device node and which hides a file on an overlay filesystem**

- seccomp refuses `renameat2` with that flag (EPERM);
- every other rename passes

*Tests:* `packages/vajra/test/guard.test.mjs` (`seccomp: a rename cannot leave a whiteout…`, with an unfiltered control), `packages/vajra/test/write-forms.test.mjs` (through a create root)

**Remove or replace a name made on the host after launch in a create folder**

- not stopped, by design: such a name has no mount of its own, so it is a new name as far as the kernel can tell, and the command could already change it

*Tests:* `packages/vajra/test/write-forms.test.mjs` pins that it can be renamed and removed

**Connect to a socket inside a granted directory**

- not stopped: Landlock does not mediate pathname socket connects

*Tests:* `packages/vajra/test/write-names.test.mjs` creates and connects to sockets in granted folders; no attack test exists

**Read names, types and sizes inside a granted directory**

- not stopped: granted trees are readable

*Tests:* not tested as a prevention, by design

</details>

### Network

| Attack | Stopped by | Test |
|--------|------------|------|
| Reach any host when nothing is configured | Restricted by default | `test/network-default.test.mjs` |
| Reach a service on the host's loopback | Own loopback, named ports only | `test/loopback-forward.test.mjs` |
| Connect to a host abstract socket | Landlock ABI 6, or restricted mode. **Open gap** below Linux 6.12 in open mode | `test/abstract-socket.test.mjs` |
| Reach host loopback or LAN | Private network namespace | `test/network-isolation.test.mjs` |
| Reach a host not on the list | Egress proxy | `test/network-isolation.test.mjs`<br>`test/network-proxy.test.mjs` |
| Reach another site through an allowed host's shared address | The TLS server name must be the CONNECT host. **Partly**: not a name inside the encryption | `test/network-sni.test.mjs` |
| Make an allowed name resolve to a private address | Proxy checks and pins the address | `test/network-proxy.test.mjs` |
| Smuggle a second request into CONNECT | Proxy parser | `test/network-proxy.test.mjs` |
| Reach Docker, D-Bus or other host sockets | `/run` is not mounted | `test/view-invisible.test.mjs` |
| Reach a host abstract socket (second view) | Network namespace; Landlock ABI 6 in open mode | `test/abstract-socket.test.mjs` |
| Send data to an allowed host | **Not stopped** | Not tested |
| Make parent loopback open other programs' ports | Ancestor walk is limited | `test/loopback-hardening.test.mjs` |
| Reach an unnamed port by another loopback spelling | Exact match only | `test/loopback-hardening.test.mjs` |
| Cross IPv4 and IPv6 on the same port | Family is kept | `test/loopback-hardening.test.mjs`<br>`test/loopback-forward.test.mjs` |
| Tamper with the inbound or egress socket folders | No rights granted there | `test/loopback-hardening.test.mjs` |
| Widen the default network by a preset name or file | Exact names only | `test/network-default-hardening.test.mjs` |

<details>
<summary>Full detail</summary>

**Send project data to an arbitrary host, or reach a host's loopback services, when nothing was configured**

- the network nobody configured is restricted: the shell has its own network namespace, direct connections fail, name lookup fails, and only the egress proxy's exact `host:443` allowlist (the agent's model API and the project's registries) is reachable

*Tests:* `packages/vajra/test/network-default.test.mjs` (a real run with no setting: a direct connection and an unlisted host are refused, the proxy variable is set, and the first refusal names how to allow it); the resolution rules for a file, the user's configuration and `--network` are tested in the same file

**Reach a host loopback service (a database, a local admin page, another agent's server) from a restricted shell**

- the shell's loopback is its own namespace's;
- only ports named with `--allow-loopback`, or found as the caller's own listening ports with `--allow-parent-loopback`, reach the host, and the egress proxy enforces the list (exact (family, port) pairs only)

*Tests:* `packages/vajra/test/loopback-forward.test.mjs` (a named port is reached and an unnamed one is not, through the real shell and at the proxy; `127.0.0.2` stays refused and `::1` is refused unless the family-6 pair was named; parent discovery reads only ancestors)

**Connect to a host's abstract unix socket (the X11 server, and on many desktops the D-Bus session bus, whose `EXTERNAL` auth needs no secret)**

- with the network **open** the shell shares the host's network namespace, and abstract sockets live in it, so the view and the path rules cannot hide them: Landlock scoping forbids connecting to one created outside the sandbox (ABI 6, Linux 6.12 and later).
- On an older kernel this is an **open gap**, stated in `docs/support.md`;
- a **restricted** network gives the shell its own namespace and closes it on any kernel

*Tests:* `packages/vajra/test/abstract-socket.test.mjs` (blocked on ABI 6+, pinned as reachable below it, and unreachable in the restricted namespace on every kernel; sockets made inside the sandbox still work)

**Reach the host loopback or LAN from a restricted shell**

- private network namespace

*Tests:* `packages/vajra/test/network-isolation.test.mjs`

**Reach a host that is not in the allowlist**

- host egress proxy

*Tests:* `packages/vajra/test/network-isolation.test.mjs`, `packages/vajra/test/network-proxy.test.mjs`

**Reach a site that is not in the allowlist through an allowed host that shares its address (a CDN)**

- the proxy passes nothing on until it has read one complete TLS ClientHello whose only server name is the CONNECT host; another name, no name, more than one, a hello the name cannot be read from, or a protocol that is not TLS is refused, in learning mode too;
- named loopback ports are exempt, because the address there is the host's own;
- **not stopped**: a name the proxy does not read. The HTTP `Host` header inside the encrypted connection, Encrypted Client Hello, and a changed name in the second hello after a server's retry request reach another site if the CDN accepts them

*Tests:* `packages/vajra/test/network-sni.test.mjs` (hand-made and real TLS clients; the upstream records every byte it receives, and a refused hello delivers none). What is not stopped is not tested

**Make an allowed name resolve to loopback, a private range or another special-use address**

- proxy address table and pinned answer

*Tests:* `packages/vajra/test/network-proxy.test.mjs`

**Smuggle a second request or a body into a CONNECT request**

- proxy parser

*Tests:* `packages/vajra/test/network-proxy.test.mjs`

**Reach a host pathname socket such as `/run/docker.sock`, the D-Bus socket or a user runtime socket**

- bubblewrap view does not mount `/run`;
- restricted mode also has its own network namespace

*Tests:* `packages/vajra/test/view-invisible.test.mjs` (host sockets that exist are absent or refuse the connection). A live Docker `/_ping` through the full restricted stack is not tested

**Reach a host abstract Unix socket**

- restricted mode isolates it with the network namespace on every kernel;
- in open mode Landlock scoping applies it on ABI 6 and later (see the abstract-socket row above)

*Tests:* `packages/vajra/test/abstract-socket.test.mjs` (unreachable in the restricted namespace, blocked on ABI 6+, pinned as reachable below it in open mode)

**Send data to an allowed TLS host**

- not stopped: an allowed host is an outbound channel

*Tests:* not tested as a prevention, by design

**Make `--allow-parent-loopback` open ports that are not the caller's: the sockets of a `systemd --user` (or other subreaper or init) that adopted the chain, a listener on `0.0.0.0` or `127.0.0.2`, a socket no ancestor holds**

- the ancestor walk stops at a service manager (`systemd`, `init`, `launchd`, `tini`, ...), reads only `127.0.0.1` and `::1` listeners and only the fd tables of processes above this one

*Tests:* `packages/vajra/test/loopback-hardening.test.mjs` (a fake `/proc` with a subreaper above the chain, other addresses, a non-ancestor and a broken chain)

**Reach a host loopback port that was not named with another spelling of loopback (`0x7f.0.0.1`, `2130706433`, `127.1`, `[::ffff:127.0.0.1]`, `127.0.0.2`, `localhost.localdomain`, userinfo, port `0`, a sign or leading zero)**

- the proxy accepts exactly `127.0.0.1:<port>` for a named family-4 pair, `[::1]:<port>` for a named family-6 pair, and `localhost:<port>` for whichever family is named (preferring 4), dialling that loopback address itself, never through DNS;
- every other loopback target is the same refusal as before, including the other family at a named port

*Tests:* `packages/vajra/test/loopback-hardening.test.mjs` (23 refused spellings never touch a listening service; the accepted ones are dialled from the named family)

**Learn a port from an ancestor's `[::1]`-only listener and reach an unrelated IPv4 service on the same port (or fail to reach the IPv6 one)**

- the family is kept end to end: parent discovery returns exact (family, port) pairs, the proxy allows `127.0.0.1` only for family-4 pairs and dials `[::1]` for family-6 pairs, and the in-namespace forwarder `CONNECT`s in the named family;
- with only `[::1]:<port>` found, the IPv4 listener on that port is never dialled

*Tests:* `packages/vajra/test/loopback-hardening.test.mjs` (exact (family, port) proxy pairs with both services on one port; a fake `/proc` with tcp6 entries) and `packages/vajra/test/loopback-forward.test.mjs` (a `[::1]`-only ancestor reached from inside as `[::1]` and `localhost`, with an IPv4 decoy on the same port untouched)

**Create, replace, link or remove a socket in the inbound directory of a published port, or in the egress directory**

- the inbound directory is made before Landlock and the guard grants nothing in it (and the egress directory is mounted read-only);
- the program can only connect to the listener that already exists

*Tests:* `packages/vajra/test/loopback-hardening.test.mjs` (a real session: create, bind, symlink, hard link, rename, unlink, mkdir and listing are denied, connecting to the program's own listener works)

**Widen the default network through a preset or agent name from a file (`__proto__`, `toString`, case, whitespace), an ecosystem file (a symbolic link, a directory, content naming a registry) or the environment**

- names are looked up as own keys exactly;
- detection counts only real files at the project root and adds only table presets;
- no setting is read from the environment

*Tests:* `packages/vajra/test/network-default-hardening.test.mjs`

</details>

### Kernel and system calls

| Attack | Stopped by | Test |
|--------|------------|------|
| Trace or read another process (`ptrace`) | seccomp | `test/guard.test.mjs` |
| Mount, unshare or create namespaces | seccomp | `test/guard.test.mjs` |
| Reach files through `io_uring` | seccomp | `test/guard.test.mjs` |
| Read the host clipboard (text, passwords) through the clipboard broker | The broker lists types first and fetches only a PNG or JPEG, checks the bytes as an image, caps the size, and never requests a text type | `test/clipboard-broker.test.mjs` |
| Get another session's pasted images, or change them | A private per-session folder, mounted read-only into that shell only, removed when the session ends | `test/clipboard-broker.test.mjs` |
| Read an image you copied, in a session started without clipboard images (the default) | No broker, no folder and no shims in the shell | `test/clipboard-broker.test.mjs` |
| Read an image you copied, in a session with clipboard images on | **Not stopped**, also while you are away. The broker refuses when the terminal has had no input for about ten seconds, but a program can cause input by asking the terminal a question it answers by itself. Each image given is noted in the activity record; turning it on in the dashboard needs a confirmation | `test/clipboard-broker.test.mjs` |
| Type into your terminal (`TIOCSTI`) | seccomp | `test/guard.test.mjs` |
| Read process memory, use keyrings, mount API, set clock | seccomp | `test/guard.test.mjs` |
| Netlink, packet or raw sockets | seccomp | `test/guard.test.mjs` |
| Weaken or switch off `--trace` | The tracer only observes | `test/activity-trace.test.mjs` |
| Open a file by handle | seccomp | `test/guard.test.mjs` |
| Run on a kernel with partial Landlock | Refused at start | `test/enforcement.test.mjs` |
| Load kernel code or BPF | seccomp | `test/guard.test.mjs` |

<details>
<summary>Full detail</summary>

**Trace or read another process with `ptrace`**

- seccomp

*Tests:* `packages/vajra/test/guard.test.mjs` (ptrace is refused, with a control run without the filter)

**Mount, unshare, `setns`, or create a namespace through `clone`**

- seccomp

*Tests:* `packages/vajra/test/guard.test.mjs`

**Reach files through `io_uring`**

- seccomp

*Tests:* `packages/vajra/test/guard.test.mjs`

**Type into the developer's terminal with `TIOCSTI`**

- seccomp

*Tests:* `packages/vajra/test/guard.test.mjs`

**Read or compare another process's memory or kernel objects (`process_vm_readv`/`writev`, `kcmp`), take a descriptor from it or signal it by pidfd (`pidfd_open`, `pidfd_getfd`, `pidfd_send_signal`), profile the kernel (`perf_event_open`, `userfaultfd`), use the kernel keyring (`keyctl`, `add_key`, `request_key`), rearrange mounts through the mount API (`open_tree`, `move_mount`, `fsopen`, `fsconfig`, `fsmount`, `fspick`, `mount_setattr`, `umount2`, `pivot_root`, `chroot`, `setns`), or set the machine's clock, hostname, swap or accounting**

- seccomp: every one is on the deny list in `seccomp.rs` and is refused with EPERM on the real kernel;
- several (the mount-API constructors, `settimeofday`, swap, `userfaultfd` where `vm.unprivileged_userfaultfd=0`) also get EPERM from the kernel for an unprivileged caller without the filter, so for those the filter's part is the deny list the Rust unit tests pin, as in the `open_by_handle_at` row. `clone3` is refused with ENOSYS so libc falls back to `clone`, whose namespace flags are checked

*Tests:* `packages/vajra/test/guard.test.mjs` (`seccomp: the rest of the deny list is refused on the real kernel` exercises every remaining denied call with null or bad-descriptor arguments; `seccomp: kcmp and the pidfd calls are refused`, with unfiltered controls in the comments; `seccomp: clone3 is refused with ENOSYS`), and the per-architecture number pins in `packages/native/src/seccomp.rs`

**Talk to the kernel's own subsystems or speak raw IP (`socket` with `AF_NETLINK` or `AF_PACKET`, or a `SOCK_RAW` type in any family)**

- seccomp checks `socket`'s first two arguments, which are plain integers: the netlink and packet domains and the masked raw type are refused with EPERM.
- Netlink needs no capability, so this is the filter's doing;
- packet and raw sockets also need `CAP_NET_RAW`, which an unprivileged caller lacks either way.
- Ordinary TCP, UDP and Unix sockets are untouched, as are `io_uring_enter`/`register`, which are unusable without the denied `io_uring_setup` (a confined command cannot inherit the guard's ring: libuv opens it close-on-exec)

*Tests:* `packages/vajra/test/guard.test.mjs` (`seccomp: netlink, packet and raw sockets are refused, ordinary ones are not`, through a real confined python3; the distinguished case is netlink, which succeeds without the filter), and `socket_families_are_checked_in_the_program` in `packages/native/src/seccomp.rs`

**Weaken confinement through the `--trace` supervisor, reach its listener fd or trace socket, or switch tracing off from inside**

- observation only: the trace filter answers `SECCOMP_RET_USER_NOTIF` with CONTINUE and sits below the deny filter (`ERRNO` outranks `USER_NOTIF`), filters are irrevocable, and the socket and listener copy are closed in the guard before the command starts;
- nothing is enforced by the supervisor, whose reads of notified arguments are TOCTOU-prone by design and decide nothing — and neither does the policy evaluation of recorded attempts that marks denied files in the activity record (`activity/file-denials.ts`), which annotates the log and, in the dashboard, offers a staged rights change for the developer to review: it grants nothing by itself, and the session re-checks the recorded attempt and the rights rules before staging anything (hidden, `.git`, `.vajra.json` and outside-project paths are never offered)

*Tests:* `packages/vajra/test/activity-trace.test.mjs` (deny rules still deny with `--trace` on, no listener or socket fd visible inside, tracing still records after the command inspects its own filters, and a denied write still does not land with its verdict recorded); feasibility and overhead in [activity-trace.md](activity-trace.md)

**Open a file by handle (`open_by_handle_at`)**

- seccomp filter installs the denial

*Tests:* `packages/vajra/test/guard.test.mjs` (the call is refused with EPERM under the filter; it also gives EPERM to an unprivileged caller without the filter, so the filter's part is the deny list in `seccomp.rs`, whose numbers the Rust unit tests pin)

**Run on a kernel that enforces Landlock only partly (for example `truncate` of a read-only file on ABI 2 or lower)**

- startup check: refused unless `VAJRA_ALLOW_DEGRADED=1`, and then announced

*Tests:* `packages/vajra/test/enforcement.test.mjs` (simulated ABI; the real kernel behaviour below ABI 3 is documented by Landlock, not tested here)

**Load kernel code or a BPF program**

- seccomp filter installs the denial

*Tests:* `packages/vajra/test/guard.test.mjs` (`bpf`, `init_module`, `finit_module`, `delete_module` and `kexec_load` are refused with EPERM under the filter; the `bpf` control without the filter is EINVAL, so the filter is what refuses it there — the module calls also give EPERM to an unprivileged caller without the filter, so their rows rest on the deny list in `seccomp.rs` as above)

</details>

### Secrets in the shell

| Attack | Stopped by | Test |
|--------|------------|------|
| Read credentials in git config | Scrubbed copy | `test/git-config-scrub.test.mjs`<br>`test/git-config-scrubbed-view.test.mjs` |
| Read tokens from your environment | Filtered env. **Not** in passthrough mode | `test/env-policy.test.mjs`<br>`test/headless.test.mjs` |

<details>
<summary>Full detail</summary>

**Read credentials stored in a git config file (token or password in a remote URL, an `http.extraHeader`, a secret-named key, an inline credential helper)**

- the outer process binds a scrubbed copy read-only at the real path: URL userinfo removed, secret-named keys and auth headers deleted;
- an unparseable file refuses startup unless `--allow-unscrubbed-git-config` is given

*Tests:* `packages/vajra/test/git-config-scrub.test.mjs` (the scrubber), `packages/vajra/test/git-config-scrubbed-view.test.mjs` (project, linked worktree, global, included, nested and submodule configs through the full stack; real files byte-identical afterwards)

**Read tokens exported in the developer's environment**

- filtered `env` mode in the outer process drops everything except the base set, the chosen agent's variables, `allow` matches and Vajra's own variables;
- it is the mode for the balanced default.
- Passthrough mode (a policy file that omits `env` or says passthrough, which applies only for a file the developer trusted, see the consent rows below; or `--preset review` with no file) still passes them, with a warning, and `deny` applies in either mode

*Tests:* `packages/vajra/test/env-policy.test.mjs` (pure builder and full-stack `env` runs for passthrough, filtered by agent, allow, deny and Vajra's own variables), `packages/vajra/test/headless.test.mjs` (no file: sentinels dropped by default, the chosen agent's own variable kept, passthrough warning absent by default and present under `--preset review`). Mitigated only when filtered

</details>

### The project file and your consent

| Attack | Stopped by | Test |
|--------|------------|------|
| A checkout ships a permissive policy or an enclosing policy that would widen the project | Launch selects the current directory and in-memory policy unless the developer supplies options | `test/project-trust.test.mjs`<br>`test/project-discovery.test.mjs` |
| Change a policy file after the developer selects it for a run | The host reads one snapshot. The view and inner guard use the policy resolved from that snapshot | `test/project-trust.test.mjs` |
| Point an explicit import at a link or a non-regular file | The importer reads a bounded regular file through a descriptor opened without following the last link | `test/project-trust.test.mjs` |
| Use a checkout file as the base of a dashboard edit | The session keeps its own policy and validates edits against it | `test/policy-trust.test.mjs`<br>`test/control-server.test.mjs` |
| Read or forge permission history | The database is in the private state directory. A user-config grant covering that directory is refused | `test/session-permissions.test.mjs`<br>`test/state-in-project.test.mjs` |
| Disguise a grant with a symlink or bind mount | Compared by device and inode | `test/security-review.test.mjs` |
| Crash startup with odd preset or path names | Safe lookups | `test/security-review.test.mjs` |

A developer who explicitly selects `--policy <path>` authorizes that policy
for the current session. A legacy policy can contain broader filesystem,
network, environment or Git grants than the defaults. The same validation
used at launch still refuses rules the kernel cannot express.

### The dashboard and sessions

| Attack | Stopped by | Test |
|--------|------------|------|
| Change rules through the dashboard | Loopback, login (signed cookie plus derived header secret, or the bearer token), Host and Origin checks at the dashboard; a private socket at the session | `test/ui-login.test.mjs`<br>`test/control-server.test.mjs`<br>`test/panel-network.test.mjs` |
| Save staged dashboard changes over an outside edit | Staged in the session only; saving refuses (409, batch kept) when the same rule or the Git mode changed in that session since staging | `test/control-server.test.mjs`<br>`test/panel-rights.test.mjs`<br>`test/ui-control-forward.test.mjs` |
| Extend the allowlist from the shell | Only the host process can | `test/network-proxy.test.mjs`<br>`test/network-isolation.test.mjs`<br>`test/control-live.test.mjs`<br>`test/live-session.test.mjs` |
| Misuse a session's control socket | Private and verified | `test/control-live.test.mjs`<br>`test/ui-control.test.mjs`<br>`test/ui-control-forward.test.mjs`<br>`test/control-dir.test.mjs` |
| Reach Vajra's state placed inside the project | Refused at start | `test/state-in-project.test.mjs` |
| Restart a session from the shell, or a reused pid | Verified process only | `test/restart-command.test.mjs`<br>`test/policy-drift.test.mjs` |
| Use the dashboard from the shell | Token needed at login; a browser request then needs the signed cookie **and** the derived header secret. **The token also changes each running session's rules** | `test/ui-login.test.mjs`<br>`test/ui.test.mjs`<br>`test/ui-server.test.mjs`<br>`test/ui-control-forward.test.mjs`<br>`test/page-runtime.test.mjs`<br>`test/page-token-reload.test.mjs` |
| Stop the dashboard from the shell or a foreign page | Same authentication, Host and Origin checks and JSON body bound as every other route; an unauthenticated or wrong-Origin call is refused and the server keeps running. An authenticated call stops only this server and removes its record, so a watched session leaves it stopped while its sessions keep running | `test/ui-single.test.mjs`<br>`test/page-runtime.test.mjs`<br>`test/ui-autostart.test.mjs` |
| Read or forge `ui.json` | Private and verified | `test/ui-single.test.mjs` |
| Another local user reads the token from the browser command line | **Not stopped** | `test/ui-autostart.test.mjs` |
| Make a restart run a different program | Rebuilt from the real command | `test/session-resume-hardening.test.mjs` |
| Carry disabled agent checks across a restart | Dropped | `test/session-resume-hardening.test.mjs` |
| Leak a credential on the restart line or record | Dropped or redacted | `test/session-resume-hardening.test.mjs`<br>`test/activity-log.test.mjs` |
| Forge an OpenCode session id in its closing lines | Strict shape, one argv word, closing output only | `test/session-resume.test.mjs`<br>`test/pty-shell.test.mjs`<br>`test/session-notice.test.mjs` |
| Read or change the stored defaults (project defaults, your configuration) from the shell | Not in the view (the state and configuration directories) and refused as grants | `test/settings-session.test.mjs`<br>`test/session-permissions.test.mjs` |
| Set a setting that does not exist, or a value outside its list, through the dashboard or a session's control socket | A closed registry checked by the dashboard and again by the session and the stores; a session's answer is rebuilt from the registry's own words | `test/settings-control.test.mjs`<br>`test/ui-control-forward.test.mjs`<br>`test/settings-registry.test.mjs` |
| Loosen confinement (open network, Git commit, the whole environment, no overload protection) through a settings change or a default without meaning to | The exact confirmation sentence is required for a session value and for a default; Git commit mode is never a stored default; a default that loosens is named at the start; every revision records each setting's value and layer | `test/settings-control.test.mjs`<br>`test/ui-control-forward.test.mjs`<br>`test/settings-defaults.test.mjs`<br>`test/settings-session.test.mjs` |
| Let a default (or an unusable stored row) silently change what a session runs with | Rows the registry refuses are ignored with a warning; an unreadable store refuses the start; a choice the next start would refuse is refused when made | `test/settings-defaults.test.mjs`<br>`test/session-permissions.test.mjs`<br>`test/settings-session.test.mjs` |
| Make a one-run open network permanent | First edit starts from the standing network | `test/panel-base-network.test.mjs` |
| Keep running after the parent is gone | Torn down | `test/lifecycle.test.mjs` |
| Make `vajra stop` signal another process | Verified process only | `test/status.test.mjs`<br>`test/ui.test.mjs` |

<details>
<summary>Full detail</summary>

**Change the rules from the shell through the dashboard**

- the dashboard is loopback-bound and every API call needs its authentication (the bearer token for the command line's own calls, the login cookie plus header secret for a browser), with Host and Origin checks;
- the session itself opens no TCP listener and serves no page: only its control socket answers, at mode `0600` in the private state directory, and a non-API path there (such as `/`) is 404

*Tests:* `packages/vajra/test/control-server.test.mjs` (no port or token on the session, the socket's mode, a page fetch refused), `packages/vajra/test/panel-network.test.mjs`, `packages/vajra/test/ui-control-forward.test.mjs` (the dashboard's token, Host and Origin refusals before anything is forwarded)

**Extend the egress allowlist from the shell (the live Allow)**

- the proxy's `addAllow` is a method on a handle only the host process holds;
- the shell reaches the proxy only as CONNECT requests, which cannot add an entry.
- The dashboard's forwarded edit routes need its authentication, and the session refuses edits while the shell is starting.
- An entry the parser would refuse is ignored, by one shared predicate (`isValidLiveAllowEntry`): not a lowercase DNS name (a punycode or single-label name is one, and is accepted) on an allowed port written without a leading zero, and never an IP literal in any spelling, an uppercase or trailing-dot spelling, or an over-long label;
- the session's reported allowlist contains only entries that predicate accepted.
- Additions and removals are live unless a restart is already pending; the dashboard then says the host can still be reached. A removed host is refused from the next CONNECT on, including one whose lookup or connection was under way, and its open tunnels are closed. A learning run lets every host through, so it refuses a removal

*Tests:* `packages/vajra/test/network-proxy.test.mjs` (`addAllow`, `addAllow accepts exactly the entries the policy parser accepts`, `a network session reports only the live entries addAllow actually accepted`, `removeAllow`), `packages/vajra/test/network-isolation.test.mjs` (a real shell is refused, extended by the host, then let through, and nothing else is added), `packages/vajra/test/control-live.test.mjs`, `packages/vajra/test/live-session.test.mjs`

**Reach a session's control socket from the shell, or make the dashboard talk to a socket that is not the session's**

- the socket is mode 0600 in a 0700 directory owned by the user under the state directory, which the view does not contain;
- the dashboard contacts it only after verifying the recorded pid (owner, a `vajra` command line, start time), forwards only an explicit allowlist of calls (status, activity, folder list, rights, git, the four network writes and apply) with each request's fields checked and each answer rebuilt field by field, and bounds time and size;
- a path that exists and is not a socket is refused;

*Tests:* `packages/vajra/test/control-live.test.mjs` (the socket, its mode, no TCP port, a page fetch refused, removal on close, a non-socket refused), `packages/vajra/test/live-session.test.mjs` (a running session owns no TCP listening socket), `packages/vajra/test/ui-control.test.mjs` (a real session: seen, allowed live, applied; a dead or unknown session refused; from inside the shell the control directory and socket are `ENOENT`), `packages/vajra/test/ui-control-forward.test.mjs` (every forwarded route reaches only its own session route with only known fields; wrong token/Host/Origin, an unknown session and an unverifiable one forward nothing), `packages/vajra/test/control-dir.test.mjs` (the control directory is private, dead sockets are swept, a planted link is never followed)

**Read Vajra's record, add a hash to the trusted-policy list, or reach a session's control socket from the shell because the state directory is inside the project (`XDG_STATE_HOME` set into the project, or the project being `$HOME`)**

- the state is hidden from the shell only by being outside what the view shows, so a session refuses to start (exit 125, nothing created) when the state directory is inside the project, links resolved, even when it does not exist yet
- A session also refuses to start when a folder it gets would let it change Vajra's settings, or reach its records or control sockets, wherever `XDG_CONFIG_HOME` and `XDG_STATE_HOME` put them. Every place on the way is checked, links included. Not stopped: an empty settings folder inside the project that the host deletes during a session.

*Tests:* `packages/vajra/test/state-in-project.test.mjs` (the check, the refusal and that nothing is made, a state directory outside the project), `packages/vajra/test/own-places.test.mjs` (settings and records in folders an agent gets, by links, and places that stay allowed)

**Restart a session from the shell (`vajra restart`, or the dashboard's Restart button) or signal a reused pid**

- the command signals only a recorded pid that is still the same vajra process (owner, command line, start time), as `vajra stop` does;
- a headless session is refused.
- From inside the shell there is no host pid to signal at all: the view's pid namespace shows only namespace pids (measured: 1 is bwrap, 2 the inner guard, then the command), so a `SIGUSR2` sent from within reaches one of those and the host session does not restart

*Tests:* `packages/vajra/test/restart-command.test.mjs` (including `a SIGUSR2 sent from inside the shell does not restart the session`, through a real session), `packages/vajra/test/policy-drift.test.mjs` (a real session's rules, the dashboard badge and its restart)

**Change a session's rules, stop it, or read recorded names through the dashboard (`vajra ui`) from the shell**

- the dashboard is loopback-bound, with the token arriving in the fragment, removed from the address bar and sent once to `POST /api/login` as a bearer token (the same Host, Origin and 8 KiB JSON-body checks as every route), then forgotten by the page and kept nowhere in the browser. Login sets a signed session cookie (`HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/api`, no `Max-Age` or `Expires`, the port in its name) and returns a second secret; the page keeps only that secret, for the tab's life in port-scoped `sessionStorage` (never `localStorage`), and sends it in a custom header beside the cookie. A browser request is authorised only with both halves, compared in constant time: the cookie alone is never enough, because a browser sends a `127.0.0.1` cookie to every port, so another local server receives it (and refuses the other dashboard's pair), and the header alone is never enough either. Both halves are derived from a signing key made fresh on every dashboard start, held only in memory, never written anywhere (no state file holds the key, the cookie signature or the header secret) and wiped when the server closes; there is no permanent password. Every login to one run hands out the same pair, so tabs cannot log each other out, and a previous run's pair is refused after a restart, when the page stops polling and asks for a fresh sign-in link (run `vajra ui` and open the link it prints). The command line's own calls keep using the bearer token, which is accepted on the ordinary routes (including the viewers route) beside — never instead of the checks on — the browser pair. Host and Origin checks, nonce CSP, `no-store`/`nosniff` and the body bounds are unchanged;
- a stop and restart re-verify owner, vajra cmdline and start time in `/proc` before signalling (the code `vajra stop` shares); removing a finished session's record re-checks at removal time that its process is not still running. Recorded strings are bounded, made terminal-safe, secret-redacted and written with `textContent`, never as HTML.
- Rule changes go only through an explicit allowlist of dashboard routes, each forwarded — after verifying the selected session's process the same way — to that session's own control socket with only its known fields (checked types, bounded sizes; the list route takes only its `path` from the query), and each answer rebuilt field by field with error text sanitized and a 1 MiB bound. The dashboard never writes `.vajra.json` itself and never changes the environment: the session validates the change (the mode confirmation text, which denied hosts may be allowed, the rights rules, and a policy a start would refuse). The page binds every request to the session it was rendered for and ignores late answers for a session no longer selected, and offers editing only for a running, reachable session.
- File rights and the Git mode are staged in the session's memory, not written, until the reviewed batch is saved in one checked write (rolled back, batch kept, if the result could not start); discarding forgets them. The session snapshots the policy the batch started from, and saving is refused while any rule the batch touches — or the Git mode — has changed on disk since, so a reviewed batch cannot silently overwrite an outside edit; edits elsewhere in the file are kept by applying the batch onto the file as it stands.
- Removing a record (`POST /api/sessions/<id>/remove`) takes the same loopback, authentication, Host and Origin checks and JSON-body bounds, accepts only the exact session-id shape (never a traversal or a prefix), re-checks on the server at removal time that the recorded process is not still running, and deletes only that session's own record directory, companion files included, through the same checked removal `vajra activity prune` uses.
- The dashboard token is the wider credential: whoever holds it can log in and change each running session's rules through these routes, for as long as that server run lasts. There is no per-session page address beyond them: `GET /api/sessions/<id>/panel` is not a route (404 behind the same authentication, Host and Origin checks), a stale panel record planted in the control directory is ignored, and `vajra status` shows no per-session address, so the token grants nothing beyond the dashboard's own control routes.
- A confined shell in open network mode shares the host network and can reach the dashboard port (the preferred 7717 makes it predictable), but it has no dashboard token and no login pair, so its calls — including the rule-changing ones and a login attempt — are refused; even a cookie it somehow obtained would not authorise it without the header secret, which only the dashboard page holds; the control directory and socket are outside its view;
- in restricted mode the dashboard is on the host's loopback and the shell's loopback is its own namespace's, so it cannot reach the port unless that port was named with `--allow-loopback` or `--allow-parent-loopback` (and then it still has neither credential)
- `GET /api/system`, behind that same authentication, adds only aggregated machine figures for the header machine chip and its Details popup: memory from `MemAvailable`, swap, CPU from two `/proc/stat` samples, the processor's temperature and its limit (two numbers from `/sys/class/hwmon`, no sensor names), load against the core count, uptime, and per-filesystem totals (each listed once) for the state directory, home and running projects, under plain names (`home`, `Vajra data`, `project`, `project 2`, …) with the roles each filesystem holds sent as short fixed names (`state`, `home`, `project`). Disk used is counted from `bfree` and free space from `bavail`, as `df` counts them, with the percent over used + free and the reserved difference reported as its own figure. It takes no client input and returns no paths, processes, command lines, environment or mount table; a source that cannot be read is reported as unavailable, never as zero, and every server-sent string reaches the page as text through a native dialog that a poll updates in place.

*Tests:* `packages/vajra/test/ui-login.test.mjs` (login with a wrong token, bad Host, bad Origin, a non-JSON and an oversized body refused; the signed port-named `HttpOnly`/`Secure`/`SameSite=Strict`/`Path=/api` session cookie's exact shape; cookie alone and header alone each 401, both 200 on reads, a POST and the viewers route; altered and forged cookies and an altered secret refused; a second login handing out the same pair; the bearer token still accepted for the command line's calls and the login route staying bearer-only; no state file holding the header secret, the cookie or its signature, and `ui.json` carrying only its known fields; a previous run's pair and token refused after a same-port restart; two dashboards refusing each other's pair), `packages/vajra/test/ui.test.mjs` (token/Host/Origin refusals, hostile names, bounds, page-script validity, a real verified stop), `packages/vajra/test/ui-server.test.mjs` (`GET /api/sessions/:id/panel` is gone — no or wrong dashboard token 401, bad Host/Origin 403, any id 404 with the token, a stale panel record's token never offered or leaked, and `vajra status` carrying no control-page address; `POST /api/sessions/:id/remove` — an ended and a stale record removed with their companion files, a running record refused 409, bad and traversal ids 400, wrong token 401, wrong Host/Origin 403, unknown 404), `packages/vajra/test/ui-control-forward.test.mjs` (every forwarded route — success, wrong token/Host/Origin, unknown and unverifiable sessions, extra or wrong-typed fields never forwarded, oversized and non-JSON bodies, sanitized session errors — and, through a real control server behind the socket, rights, git and network edits landing in the policy file with a wrong mode confirmation refused), `packages/vajra/test/ui-control.test.mjs` (from inside a real shell the control directory and socket are `ENOENT` and tokenless dashboard rule changes are 401, with the policy unchanged), `packages/vajra/test/page-runtime.test.mjs` (no second page asked for; read-only reasons for ended, stale, headless and unreachable sessions; rights and Git staged, reviewed with the restart preview, saved with one action and discarded as a batch, with saving refused while the batch conflicts with the file on disk; network rules, mode confirmation, add-host and allow-denied bound to the selected session; Apply and restart with its preview and the overload/problem banners; an edit in flight, expanded folders and half-typed text surviving polls; switching sessions mid-request; hostile control strings shown only as text; an alert opens the tab that explains it; Remove in the selected finished session's header More menu with in-page confirmation and cancel, Remove all only on the shown sessions, confirmations surviving a poll, the running pill shown once and plain switch counts, human row times and stopped vs exit badges, session header folder/time/duration/network, exports once in the More menu, the first-run guide, and the sign-in-link message), `packages/vajra/test/control-server.test.mjs` (staged changes held unsaved with their preview, batch save and discard, a concurrent edit to a staged rule or the Git mode refusing the save while an unrelated edit rebases, invalid staging refused) and `packages/vajra/test/panel-rights.test.mjs` (a staged batch's root create, file rule and Git mode landing together), `packages/vajra/test/page-token-reload.test.mjs` (the fragment token exchanged once at login and then forgotten, only the returned secret kept in `sessionStorage` so a reload works, a new link exchanging again, two tabs both working, a rejected secret or login dropped with the sign-in-link message and no more polling, a failed login retried on the next tick, and unavailable or throwing storage still working from the fragment and the in-memory secret), `packages/vajra/test/ui-system.test.mjs` (the parsers and snapshot builder on fixture text, disk used/free/reserved arithmetic against `df` and the plain disk names and roles for shared filesystems, `GET /api/system` refusals and its aggregate-only shape, and the header machine chip and Details popup's high, unavailable, stale and poll-in-place rendering)

**Read the dashboard token from `ui.json` (or plant a forged record naming a reused pid) from the shell, so `vajra ui`, `vajra status` or `vajra ui --stop` trusts or signals the wrong process**

- the record is mode `0600` in the `0700` state directory the view does not contain (written atomically, after refusing a directory that is not ours or is a link), so only the same user's own host `vajra` commands can read it;
- a record is trusted only when `/proc` still shows that pid is the same vajra process (owner, command line, start time) and the port answers `GET /` with a 200, and is removed when it does not;
- `--stop` re-verifies before SIGTERM, and `--new` dashboards never write the record. `vajra status` shows the port, never the token

*Tests:* `packages/vajra/test/ui-single.test.mjs` (mode `0600` and removal on SIGTERM; a live non-vajra pid treated as stale and not signalled; a second `vajra ui` finding the first; `--new`, `--port` conflict, `--stop`, status text and JSON with no token)

**Read the dashboard token from the `xdg-open`/browser command line by another local user**

- not stopped by Vajra: a terminal session opens the dashboard by default, passing the token-bearing address as an argument to the detached `xdg-open` opener, which hands it to the browser, so the address sits on their command lines, which other local users can read from `/proc/<pid>/cmdline` unless `/proc` hides it.
- The token address is never printed at session start and `ui.json` stays mode `0600` in the private state directory, but command-line exposure is outside both protections;
- `--no-browser` starts the dashboard without any opener being asked

*Tests:* `packages/vajra/test/ui-autostart.test.mjs` (a fake `xdg-open` records the token address it was handed as its argument, the session's own output never contains the token, `--no-browser` starts the dashboard opening nothing, a session `--open` opens exactly one tab even when one is already watching or `VAJRA_DASHBOARD=0` says so, `--headless` wins over `--open`, and `vajra ui --open` opens exactly one tab on the foreground, background-start, already-running and `--new` paths), `packages/vajra/test/quiet-startup.test.mjs` (a non-terminal session `--open` with a fake `xdg-open`, the same precedence, and no token printed)

**Make a restart run another program, or an agent in place of the command, by naming a process in the tree after an agent (`exec -a claude ...`)**

- a direct run is rebuilt from the command line it was given (never from a process that only calls itself an agent), and a command that is not an agent is restarted as itself;
- the restart's program is always the agent's own bare name from the table

*Tests:* `packages/vajra/test/session-resume-hardening.test.mjs` (a decoy `claude` under `make test`, a decoy `codex` under `claude`, a same-named subprocess of the agent)

**Carry the agent's own checks off across a restart as a value: `--permission-mode bypassPermissions`, `--sandbox danger-full-access`, the same in a settings JSON or a `-c` override**

- such values are dropped, and named on the restart line, like the by-name `--dangerously-*` flags

*Tests:* `packages/vajra/test/session-resume-hardening.test.mjs` (every spelling dropped, ordinary modes such as `plan` and `workspace-write` kept)

**Put a credential on the restart line (`--api-key=...`, `-k...`, `NAME_TOKEN=...`, a settings or MCP JSON, a header, a `-c` override, a provider key shape), or into the activity record's command lines**

- a flag or a value that names or looks like a credential is dropped and only its flag name is reported;
- the activity record redacts the same shapes inside a larger argument;
- both do bounded work per word

*Tests:* `packages/vajra/test/session-resume-hardening.test.mjs`, `packages/vajra/test/activity-log.test.mjs`

**Forge an OpenCode session id in the lines it prints as it closes, so a restart reopens a different conversation**

- anything inside the sandbox can print to the terminal, so the launcher relay that notes the id accepts only what followed OpenCode leaving the alternate screen as that process closed, from a small bounded tail held in memory; no terminal output is stored or logged, and the relay writes only the id, to a file in the session's own tmp folder;
- the outer process then accepts a file holding exactly one id of the shape `ses_` followed by 8–64 letters or digits, and passes it as a single argv word — never through shell text — so a look-alike, a second word, or a shell fragment is refused and the restart falls back to the launch's own `-s` or to opening plainly;
- residual: a program that prints a well-formed fake closing line at the moment OpenCode closes can still steer the restart to another conversation in the agent's own granted state, which it could already read; it cannot become a flag, a command, or a path outside that state

*Tests:* `packages/vajra/test/session-resume.test.mjs` (hostile and look-alike ids refused from the capture, the launch selector and the capture file; the printed id winning over the launch `-s`), `packages/vajra/test/pty-shell.test.mjs` (`restart resumes opencode in the session it printed as it closed`, through a real terminal, directly and from the shell), `packages/vajra/test/session-notice.test.mjs` (the relay's fallback to starting OpenCode directly without a terminal)

**Read or change the defaults, or loosen a session through the Settings tab, without meaning to**

- project defaults are rows in `vajra.db` and global defaults are keys in `config.json`; neither directory is in the confined view and a user-config grant covering either is refused, so the shell can read, write or delete neither (a real shell tries all three);
- a setting reaches a running session only through its private control socket and the dashboard's authentication; the name and value are checked against one registry by the dashboard route, again by the session, and again by the stores, and the dashboard rebuilds the session's answer from its own registry text, so neither a page nor a session can add a setting, a value or a sentence;
- a value that loosens (`network` open, `git` commit, `env` passthrough, overload protection off) is refused unless the request carries its exact sentence, for one session and for a default alike; Git commit mode is refused as a stored default;
- a project default is written for the project of the named session, never a typed path;
- a stored row the registry would refuse is ignored with a warning, an unreadable store refuses the start, and a choice the next start would refuse (Git commit mode with no `.git`) is refused when made and not kept;
- a default that loosens is named at the start with the layer it came from, and each permissions revision records every setting's value and layer;
- a live change (clipboard images, overload protection) is reported applied only when the running session has the whole effect: turning images off makes the broker refuse the next paste, a limit the kernel already holds is not reported as lifted, and each live change is its own revision.

*Tests:* `packages/vajra/test/settings-session.test.mjs` (a real shell cannot read, write or delete either store; a real paste is refused after images are turned off live, and a limit the kernel holds keeps overload protection waiting for the restart; layers decide a real shell's environment; a refused choice is not kept; the restart records the session as the source), `packages/vajra/test/settings-control.test.mjs`, `packages/vajra/test/ui-control-forward.test.mjs`, `packages/vajra/test/settings-defaults.test.mjs`, `packages/vajra/test/settings-launch.test.mjs`, `packages/vajra/test/settings-registry.test.mjs`

**Turn a one-run `--network open` into the project's network through a dashboard save's first edit**

- the first edit starts from the network the project gets without the flag (`standingNetwork`), and a network edit on a file with no `network` key starts from the running list

*Tests:* `packages/vajra/test/panel-base-network.test.mjs`

**Keep running after the program that started the session is gone**

- a signal to Vajra goes to the confined command;
- `bwrap --die-with-parent` and the PID namespace take everything down when Vajra is killed;
- if bubblewrap's outer process dies before that link is in place, Vajra, or its cleanup helper when Vajra was killed too, finds the sandbox left behind and ends it;
- `--stop-with-parent` (implied by `--allow-parent-loopback`) ends the session within half a second of the parent going, with SIGKILL 5 s later.
- An agent that ignores SIGTERM sent to Vajra is not escalated by Vajra itself

*Tests:* `packages/vajra/test/lifecycle.test.mjs` (SIGTERM, SIGINT, SIGHUP, SIGKILL, a dead parent: no process, port or directory of the session is left)

**Make `vajra stop` signal another process: a reused pid, a program that is not Vajra**

- the recorded pid is signalled only when `/proc` shows the same owner, a `vajra` command line and the recorded start time;
- a record without a start time is refused;
- the dashboard's stop button uses this same verified path and has no other write

*Tests:* `packages/vajra/test/status.test.mjs` (a reused pid and a non-Vajra pid are refused and not signalled; another owner is refused by the same code but not tested), `packages/vajra/test/ui.test.mjs` (a real session stopped through the dashboard; stale and ended sessions refused with 409)

</details>

### Git

| Attack | Stopped by | Test |
|--------|------------|------|
| Plant a hook or config for you to run later | Read-only binds and scan | `test/workflow.test.mjs` |
| Edit the script a hook links to, or rename a folder above a protected path and make a new one | The script is mounted read-only, and each folder above is mounted in place. **Scripts that a hook calls are not covered** | `test/linked-hooks.test.mjs` |
| Change a config file or hook through a second name (hard link), a linked `~/.gitconfig`, a `..` in an include path, or a conditional include not in use yet | The file is mounted read-only, or the session does not start. **A `hasconfig` include whose hooks folder cannot be pinned gives a warning only** | `test/linked-hooks.test.mjs` |
| In commit mode, change `.git/config` after the host replaced it, as `git config` outside does | **Detected only**, when the session ends, as a difference from its start; who made it is not known | `test/replaced-outside.test.mjs` |
| Plant `commondir` or a rebase `exec` | **Detected only** | `test/workflow.test.mjs` |
| Write to a worktree's main repository | Pointer validated, read-only pieces | `test/linked-worktree.test.mjs` |
| From a worktree in commit mode, plant hooks or config | Read-only. **Moving any branch is accepted** | `test/linked-worktree.test.mjs` |
| Leave hidden state from a worktree session | **Detected only** | `test/linked-worktree.test.mjs` |
| Point `.git` somewhere sensitive | Refused at start | `test/linked-worktree.test.mjs` |

<details>
<summary>Full detail</summary>

**Plant a Git hook, config, `core.hooksPath`, include or submodule redirect for the developer to run later**

- read-only Git binds and the startup config scan

*Tests:* `packages/vajra/test/workflow.test.mjs`

**Leave a new `.git/commondir` or an `exec` line in a rebase todo**

- audit after the shell, not prevention

*Tests:* `packages/vajra/test/workflow.test.mjs` (reported again at the next start)

**Write to a linked worktree's main-repository git directory, read its working tree, or read another worktree's admin directory**

- the pointer is validated in the outer process (this worktree's own admin directory, under `<common>/worktrees/`, back-pointer matching);
- only named pieces of the common dir and this worktree's admin dir are bound read-only, with the common dir and `worktrees/` as empty skeletons;
- Landlock grants the same list

*Tests:* `packages/vajra/test/linked-worktree.test.mjs` (writes fail and the main `.git` is byte-identical; main working-tree files and `worktrees/<other>` are absent; view mounts equal Landlock grants)

**Move a branch of the main repository, plant a hook/config/module, or rewrite a pointer from a linked worktree with `"git": "commit"` on**

- the opt-in widens only this worktree's admin directory, the common `objects`, `refs` and `logs/refs` (the pieces a commit writes);
- config, hooks, `packed-refs`, `info/`, `shallow` and the pointer files stay read-only or absent, `hooks/` and `modules/` are not in the view, and Landlock grants write to exactly the widened list.
- Moving any branch is the accepted exposure of the opt-in (see the residual risks): branch/tag creation needs a writable refs tree, so one branch cannot be pinned alone

*Tests:* `packages/vajra/test/linked-worktree.test.mjs` (add/commit/amend/branch/tag/stash/restore/merge/rebase work and host `fsck` is clean; config, `config.worktree`, hooks, `commondir`/`gitdir`, modules, `info/`, other worktrees, the main working tree and `worktree add/remove/move` all fail; view mounts equal Landlock grants in both modes)

**Leave hidden state behind from a linked worktree commit-mode session (`commondir`/`gitdir` rewrite, rebase `exec`, planted module)**

- audit after the shell, not prevention: the admin pointer files and the common read-only pieces are watched, rebase/sequencer `exec` lines in the admin directory are reported, and undeclared modules under the common `modules/` are reported

*Tests:* `packages/vajra/test/linked-worktree.test.mjs` (each vector detected after planting)

**Point `.git` at an arbitrary directory, at `/`, at a home credential directory, or at another worktree's admin directory to get it exposed**

- startup refusal (exit 125) before anything is bound: single-line pointer, real paths with no symlink component, `HEAD`/`commondir`/`gitdir` proof, back-pointer equality, common dir outside the project and outside `~/.ssh`-style hidden dirs

*Tests:* `packages/vajra/test/linked-worktree.test.mjs` (each shape refused; the CLI refuses with 125)

</details>

### Resources and robustness

| Attack | Stopped by | Test |
|--------|------------|------|
| Exhaust CPU, memory, disk or processes | **Partly**: polling, plus kernel limits where available | `test/overload.test.mjs`<br>`test/overload-guard.test.mjs`<br>`test/overload-session.test.mjs`<br>`test/overload-quiet.test.mjs`<br>`test/guardrails.test.mjs`<br>`test/limits.test.mjs`<br>`test/aggregate-disk.test.mjs`<br>`test/cgroup.test.mjs` |
| Exhaust memory with a hostile log or tree | Size limits | `test/security-review.test.mjs` |
| Break teardown with `chmod 0` | Modes restored; steps isolated | `test/teardown-robust.test.mjs` |

<details>
<summary>Full detail</summary>

**Exhaust CPU, memory, disk or process count, alone or with several sessions**

- partly.
- Overload protection is on by default ([overload.md](overload.md)): from the host, every two seconds, it warns at a soft limit, then stops the heaviest branch of the session's tree if a hard limit holds past a grace period and the session is a main cause, then the session (exit 124).
- Defaults are relative to the machine (load 4 per core, memory under 5% available, 3000 processes), so a busy build does not trip them. `--max-memory`, `--max-cpu`, `--max-processes` and `--max-disk` set your own, as do the user configuration's and an explicitly imported policy's `overload` key;
- the disk cap is on by default per session (half the free space at its start, at least 1 GiB, polled every 10 s, off only via `--max-disk 0` or a `limits` setting), as is a `limits` key for the disk cap and process limit in both files.
- Where no delegated cgroup2 parent exists it is polling only, and a fork faster than the poll can overshoot once;
- disk growth can overshoot its caps within one 10-second poll in every mode;
- across concurrent capped sessions the disk cap is also an aggregate total (the smallest effective cap among live sessions, never looser than half the smallest free space at a live start), enforced by stopping the largest-growing session and warning the others, which keep running. While a folder a session can write cannot be looked into, its own cap is judged by the free space lost since its start as well. That is an estimate: it includes what other programs write and misses what they delete. What is in such a folder is not in this total.
- Per-session kernel limits are on by default where the machine delegates one (automatic discovery of a writable, user-owned cgroup2 parent with the needed controllers — the doctor probe's search, with ownership and real-path containment so creation stays inside the discovered subtree: symlinked or `..` escapes out of the mount or parent are refused before anything is made, the leaf name is random, and no `vajra-*` directory remains after normal ends or a SIGKILL of the outer process): processes get your limit or a built-in cap (`max(3000, 250 × cores)` tasks, `0` disables), memory and CPU get a kernel bound only for limits you set, and disk never does (`io.max` is per-device bandwidth). `--cgroup-dir <path>` names the parent explicitly and refuses (exit 125) when any asked-for limit cannot be applied or joined;
- `--no-cgroup` turns the automatic layer off.
- When automatic discovery finds no usable parent the session runs on the polling guards alone with the reason recorded (activity record, `vajra status`, `vajra doctor`), never printed over a running agent, and a created cgroup whose inner process cannot join refuses in every mode.
- The outer process creates and configures the leaf, the inner process joins it before Landlock, and Landlock grants the confined command nothing at the bound cgroup path, so it cannot leave the cgroup or make sub-cgroups;
- a fork refused at `pids.max` (EAGAIN, session carries on) is detected from the cgroup's `pids.events` and recorded and summarised by name, and the polling guardrail's own process stop stands down while the kernel enforces the same limit so the two do not contradict each other;
- the polling guards still run alongside as the slower backstop.
- The guard only signals the session's own processes, re-checked by start time, and never picks the chain that holds the agent up.
- A path is treated as a session cgroup only after resolving it, so a spelling that climbs out of the cgroup2 mount with `..` (which the dead-man cleanup helper acts on) is refused.

*Tests:* `packages/vajra/test/overload.test.mjs`, `packages/vajra/test/overload-guard.test.mjs`, `packages/vajra/test/overload-session.test.mjs` (a real hog), `packages/vajra/test/overload-quiet.test.mjs` (ordinary busy work does not trip it), `packages/vajra/test/guardrails.test.mjs`, `packages/vajra/test/limits.test.mjs`, `packages/vajra/test/aggregate-disk.test.mjs` (the aggregate rule over fake records, the registry publish/read/sweep, and real concurrent sessions: the largest grower stopped 124, the smaller warned and left running), `packages/vajra/test/cgroup.test.mjs` (a real confined fork refusal at `pids.max`, escape attempts at the bound cgroup path denied, no cgroup left behind, an unusable `--cgroup-dir` refused with 125, only a resolved path still under the mount recognised as a session cgroup, automatic discovery and containment against a fake cgroup filesystem — symlink/`..` escapes, user-ownership, auto-degrades/explicit-strict — a flagless automatic session at the built-in cap, a recorded kernel-limit hit, `--no-cgroup` and the contradictory flags, and no cgroup left after a SIGKILL of the outer process)

**Exhaust memory through a hostile activity log, baseline or project tree**

- the events reader streams under a 64 MiB cap, the baseline refuses oversized or symlinked files, snapshot walks stream entries under the existing entry/time limits and never descend a directory that no longer resolves inside the project

*Tests:* `packages/vajra/test/security-review.test.mjs` (padded log stops at the cap, padded baseline refused, symlinked session entries skipped, symlink/FIFO tree pins)

**Crash the host's teardown with `chmod 0` on a directory the shell may write in (its private `TMPDIR`, the inbound-socket directory of a published port), so the Git audit and summary after the shell never run and the proxy's runtime directory stays behind**

- Landlock does not mediate `chmod`, so the host gives the modes back before it removes the tree (`removeTree`: `lstat` only, never through a link) and each teardown step runs on its own, so one that fails is a warning, not a crash

*Tests:* `packages/vajra/test/teardown-robust.test.mjs` (a real session whose program chmods both to 0 ends with the command's own exit code, no exception, and no `vajra-net-*` directory left; `removeTree` does not follow a planted link)

</details>

### Terminal output and tools

| Attack | Stopped by | Test |
|--------|------------|------|
| Forge terminal output in `activity` or learn reports | Control characters escaped | `test/security-review.test.mjs` |
| Forge lines in the end-of-session summary | Names escaped | `test/session-summary-hardening.test.mjs`<br>`test/session-summary.test.mjs` |
| Forge lines or terminal escapes through Git metadata in the audit report | Control characters escaped, file content quoted | `test/hostile-names.test.mjs` |
| Inject into an exported report | Escaped and redacted | `test/activity-export.test.mjs` |
| Get `doctor` to run the repository's program | Never run from the project | `test/doctor-hardening.test.mjs` |
| Replace the sandbox with a fake `bwrap` | Resolved safely | `test/bwrap-resolution.test.mjs` |

<details>
<summary>Full detail</summary>

**Type into the developer's terminal, or forge output lines, through agent-controlled strings in `vajra activity` or the learning report**

- every text line printed is made terminal-safe (`displaySafe` shows controls as `\xNN`);
- `--json` output is unchanged and escapes through JSON itself

*Tests:* `packages/vajra/test/security-review.test.mjs` (ESC/newline/tab in project paths, argv, hosts, reasons and file paths; the learning report)

**Forge or inject terminal text through names in the session-end summary**

- every name goes through `displaySafe` after being cut to length;
- at most four lines, each starting `vajra:`

*Tests:* `packages/vajra/test/session-summary-hardening.test.mjs`, `packages/vajra/test/session-summary.test.mjs`

**Forge a line or a terminal escape through recorded Git metadata in the audit report**

- every printed line is made terminal-safe (`displaySafe` shows controls as `\xNN`, and tabs in file content become spaces);
- everything quoted from a recorded file is printed on lines that start `  | `, which the headline and `Make safe:` never do, so a line in a recorded config or hook cannot pose as Vajra's advice;
- on a terminal, long quoted lines are cut to its width, so the terminal does not wrap recorded text back to the left edge

*Tests:* `packages/vajra/test/hostile-names.test.mjs` (`a hostile .git/config is reported on real indented lines, with no terminal escape and no forged vajra line`)

**Inject markup through file names, hosts or command lines into a report made with `vajra activity export`, or put a credential in it**

- every recorded string is escaped for Markdown after control characters are made visible;
- command lines are redacted again on the way out (best effort)

*Tests:* `packages/vajra/test/activity-export.test.mjs`

**Get `vajra doctor` to run a program the repository ships (`node_modules/.bin/claude`, a direnv `PATH_add bin`, a link into the project), to wait on one that ignores `SIGTERM`, or to print terminal controls from a `--version` line**

- a candidate inside the current project (real path too) is not run and the row says so;
- the probes are killed with `SIGKILL` at their deadline;
- row text drops C0, C1 (8-bit CSI), bidirectional and zero-width characters

*Tests:* `packages/vajra/test/doctor-hardening.test.mjs`

**Replace the whole sandbox by putting the repository's own `bwrap` first on `PATH` (`node_modules/.bin`, a direnv `PATH_add`, a `.envrc`), or a `PATH` link into the project, so Vajra execs a script that does nothing while reporting the session confined**

- `bwrap` is resolved once, safely (`packages/vajra/src/view/bwrap-resolution.ts`): a `VAJRA_BWRAP` pin from the outer process's environment only (never a project file, and a refused pin refuses the launch instead of falling back), then the system locations (`/usr/bin/bwrap`, `/bin/bwrap`, `/usr/local/bin/bwrap`, `/run/current-system/sw/bin/bwrap`, `/usr/sbin/bwrap`, `/home/linuxbrew/.linuxbrew/bin/bwrap`), then `PATH` entries.
- A candidate is refused when its real path is inside the project, it is not owned by root or the current user (a caller that is root only inside a user namespace also accepts the overflow uid host-root files show as there, under all the other rules), it is group/world-writable, or an ancestor directory is writable by others (a sticky directory such as `/tmp` exempt, because it stops others replacing names they do not own);
- a user-owned install outside the project (a nix profile, `~/.local/bin`) passes, because the developer put it there.
- The resolved absolute real path is kept from its `fstat` identity and re-verified before exec at the launch point and in the doctor probes, and pinned into subprocesses (the doctor throwaway runs), so nothing re-resolves through `PATH`;
- a `--version` plausibility check only adds a note to the probe detail and is never a trust decision.
- When only refused candidates exist, a launch refuses at exit 125 naming the path, why, and the fix (install bubblewrap from the distribution package manager, remove the refused `PATH` entry, or unset `VAJRA_BWRAP`), `vajra doctor`'s Bubblewrap row and diagnosis say the same instead of "not installed", and `vajra why` refuses the same way

*Tests:* `packages/vajra/test/bwrap-resolution.test.mjs` (a repo-local `bwrap` first on `PATH` is skipped for the system one and never run; refused-only exits 125 with the fix and runs nothing; a user-owned outside-project install is accepted; group/world-writable and writable-ancestor candidates are refused; a symlink from outside into the project is refused by its real path; `VAJRA_BWRAP` is validated with no fallback and project files are ignored; `prepareLaunch` and a real confined session exec the resolved absolute path while a second-on-`PATH` fake never runs; the doctor probes, diagnosis and row, `vajra bugreport` and `vajra why` refuse without running the candidate)

</details>

### About the seccomp tests

- The seccomp rows above have per-architecture tests for x86-64 and arm64: `seccomp.rs` builds the filter from the `libc` crate's `SYS_*` constants and the matching `AUDIT_ARCH_*` value for the architecture it is compiled for, and the tests in `guard.test.mjs` call the raw syscalls by per-architecture number (x86_64 and aarch64 tables, verified against the kernel headers).
- Every call on the deny list is exercised there (the socket-family row through a confined python3, since `socket` is refused by domain and type rather than outright), so a call dropped from the list fails a named test on the architecture whose table it was dropped from.
- The x86-only calls `iopl`, `ioperm` and `modify_ldt` have no arm64 equivalent and are denied on x86-64 only.
- The seccomp tests run on a real arm64 kernel in CI (Ubuntu 24.04 arm64, kernel 7.0, commit 7dac518) and pass;
- see [support.md](support.md).
- The Rust unit tests in `seccomp.rs` pin the arch constant and syscall numbers for the compiled architecture.

## Non-goals

These are outside the security model:

- **A malicious developer.** Vajra protects the developer from an agent, not the developer from themselves. A person who runs commands outside the shell, edits the policy or the sandbox code, or approves a broader rule is trusted.
- **Kernel exploits and container escapes.** Vajra relies on Landlock, bubblewrap, seccomp and the network namespace. A kernel bug that defeats those mechanisms defeats Vajra.
- **Side channels.** Timing, cache, disk-usage and network metadata can reveal that the agent ran or what it touched. Vajra does not try to hide them.
- **Data sent to an allowed host.** The proxy decides destinations, not content. Every allowed TLS host is a data channel.
- **Malicious code the agent writes that the developer later runs unsandboxed.** A script or package left in the project can do anything the developer can do when run outside Vajra. Review the diff, and treat generated code like any other code.
- **Supply-chain attacks through installed packages.** A dependency installed inside the sandbox runs with the sandbox's rights, but its code can still be malicious, and it can run later outside the sandbox.

## Residual risks

#### Allowed hosts receive data

- Restricted networking is the default, but the allowlist is a destination list, not a data-loss prevention control: everything the agent can read can be sent to a host it is allowed to reach, the model API included.
- An open network (`--network open`, or chosen in a file or in your configuration) has no destination control at all.

#### Abstract sockets on older kernels

- In open mode on a kernel older than Linux 6.12 (Landlock ABI 6), host abstract Unix sockets remain reachable.

#### Shared agent logins

- A session granted more than one agent's existing state lets one agent read another's login.
- The plain `vajra` shell grants the installed agents by default (every agent when none is detected) or an explicit `--agent <list>`;
- `--agent all` does the same deliberately on any launch.
- A shell started directly (`vajra run -- sh`) gets no agent state. `test/shell-agents.test.mjs` proves a two-agent list keeps the other two logins out of the view.

#### Helpers and their logins

- With helpers on, by `--delegate` or by your choice in the dashboard, the main agent writes the task of a helper that runs with its own agent's login in view, and for OpenCode its saved conversations too.
- A helper that is told to, or misled into it, can copy what it sees into its reply or its patch, and so to the main agent. The ceiling limits which committed files Vajra copies without your approval. Vajra does not check replies or patches for secrets, except for a Codex or Claude helper's own login.
- The main agent can then send what it received to any host its own session allows.
- **Helpers chosen in the dashboard** are off until you allow them. Anything that allows more is saved only after you confirm a sentence that names it and where it applies. The choice counts only for `vajra claude`, `vajra opencode` and `vajra codex` typed at a terminal, not for a helper's own session, a headless one, `vajra run`, a shell, or a session with `--policy`. A helper is not given a file the session itself may not read, except through a mount or a second name as described below. Vajra looks at the mounts each session is about to get: helpers stay off if one of them holds, or could change, Vajra's configuration, records or control sockets or the folder where patches wait for you, or could change Vajra's program or Node. A helper with such a mount is not started. A second name (a hard link) is not noticed. When you turn helpers off, or a restart changes the choice, a running helper is stopped and earlier replies are taken away. `test/delegate-saved.test.mjs` and `test/ui-helpers-server.test.mjs` check this with stand-ins for the agents.
- **Watching helpers.** The dashboard shows the tools a helper uses, with their paths or commands, and what it says. That can quote a file the main agent was not given, so it goes only over the session's control socket to the dashboard, never over the main agent's request socket, and is not written to disk. A line that holds the helper's own Codex or Claude login is left out, with the same limits as the check on results below. Tests: `test/delegate-broker.test.mjs`, `test/delegate-run.test.mjs`, `test/delegate-approval.test.mjs`.
- **Several helpers at once**, up to 4 when you allow it, each have their own copy, session and limits, and each counts before it starts. Stopping, narrowing or turning off helpers, and the end of the session, end all of them. Tests: `test/delegate-desk.test.mjs`, `test/delegate-run.test.mjs`.
- **Allowing the whole project** lets a helper read the files of the last commit the main agent asks for, up to a limit on their number and size, and so may send it to the helper's model provider. Names Vajra treats as secrets, names you hide, links and submodules are left out. A secret in a file with an ordinary name is not.
- **Limits.** Tasks, and the minutes they ask for, are counted before a helper starts, for all your sessions together, so sessions that race or fail cannot pass a daily limit. You can still allow one more when asked. Moving the machine's clock by days, or deleting `vajra.db`, can start a new count. Tokens and cost are not limited. `test/delegate-usage.test.mjs` checks the count.
- **Partly covered: which model is used.** Vajra asks the helper's program for a model you chose and turns its own sub-agents off. A misled helper can still call its provider with your login in another way, and Vajra does not see which model answered.
- The helper is a separate session with a filtered copy of the last commit. It gets the profile of the agent it runs, OpenCode, Codex or Claude, not the main agent's. Before launch, Vajra compares the resolved source paths of bind mounts with the project, the main agent's state paths and the request socket's folder. It rejects writable path overlaps and readable sources containing a protected path. This comparison does not detect every filesystem alias, such as a file with a second name (a hard link). A project subfolder mounted read-only, such as an installation directory, can still be read through that mount.
- **Codex helpers on a ChatGPT account share one Codex, apart from what they run.** One `codex app-server` holds a sign-in made for helpers, in a Vajra session without a project, with only `chatgpt.com` and `auth.openai.com` open. Each helper's session runs only `codex exec-server`: no login is in its files, environment or open files, and OpenAI's hosts are closed to it. Codex has no local place to run a command (`include_local = false`), and each thread is given exactly one helper's session. The sign-in, and the socket through which Vajra's sessions ask, are in a folder of Vajra's state. A session that would get any part of it, by a grant, `PATH`, `CODEX_HOME` or as its project, does not start. A helper that asks for one of OpenAI's hosts does not start either. A run is bound to its connection and to a random number, so one session cannot join, read or stop another's. The user's other programs outside Vajra can use the socket, as they can everything of the user. Each time before the shared Codex starts, `check.ts` tries the installed one in real sandboxes with a stand-in for the model and no sign-in, and refuses it if a command runs anywhere but in the helper's session, if it reads a file of the shared Codex, or if tools that act elsewhere are offered. The check looks at the ways known today, so a later version could have one it does not try, and a program replaced in the seconds between the check and the start is not noticed. What a helper's session sends back is read by the Codex that holds the sign-in, so a flaw in how Codex reads it could reach the sign-in; Codex would still be in its sandbox. If the shared Codex ends, all helpers using it fail. Tests: `test/delegate-shared.test.mjs`, with a stand-in for Codex, and the check itself with the real one where it is installed.
- With an API key, a Codex helper's Codex home is a temporary folder. The host's login, settings, instructions, rules, skills, plugins and program files are mounted over it read-only, from files opened and checked before launch, and one that is a symbolic link, or a file with a second name (a hard link), refuses the start. The rest of the host's Codex home is not mounted, and saving a setting on the host during the run does not open it. What it gets of the login is a copy with the one key Codex would use. Other keys and anything of a ChatGPT sign-in stay out, and so does the `.env` file of the Codex home. Its other settings can be read, so a key written into `config.toml` can leak without being noticed. Vajra reads the file once, and a file it cannot use refuses the start. The helper's network leaves out `auth.openai.com`. Codex's own command sandbox is off in a helper, because it needs namespaces, which Vajra refuses. So Vajra's layers are the only ones, and a command Codex runs can reach every host the helper is allowed and read the mounted login. An OpenCode helper can write OpenCode's data and cache folders, as an ordinary session can.
- A Claude helper's Claude folder is temporary and empty. The main agent can write the host's Claude folder, so nothing of it is given: no settings, instructions, hooks, skills, plugins or conversations, and not `~/.claude.json` or Claude's cache. A session whose program or other mounts would open one of these does not start. Vajra does not read the saved Claude login: the helper starts only with a token or key the user set in `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`, and `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` is removed. The helper's network leaves out `platform.claude.com`, where Claude signs in and renews a login.
- **A helper of the main agent's own kind** gets none of the folders that agent can write, whichever of the three it is; they are empty and temporary in its session. The main agent could otherwise plant a setting, rule, plugin or hook there and change what the helper does after the task was approved. For Codex only the key described above is put in, if there is one, with the program itself when it is installed in `~/.codex/packages`, read through the folder as it was opened before the main agent ran. For OpenCode it is the plain API key of the one provider the requested model names, from `opencode auth export` run in a confined session of its own that has OpenCode's folders as the main agent has them, no network and a filtered environment, or from `auth.json` for OpenCode 1. The main agent can write where these logins come from, so it chooses which login its helper uses; every field that passes must have the shape of a key, a date or a short name, so it cannot carry instructions. OpenCode's settings folder stays readable, because a session can only read it. Tests: `test/helper-matrix.test.mjs` runs all nine pairs with stand-ins, three helpers at a time.
- **An agent's own program.** Where an agent is installed inside a folder its sessions write, as Codex's installer does with `~/.codex/packages`, that part of the folder is read-only in every session, and so is a folder of `PATH` in there: otherwise a session could change what the developer runs outside Vajra later. Not covered: a wrapper script or shell alias that starts a program kept in such a folder without `PATH` leading there, and the settings, hooks and downloaded tools an agent keeps in its own folder and uses the next time it runs, outside Vajra too. Tests: `test/program-pins.test.mjs`.
- Claude in a helper is started without agents of its own, tools that start agents in the cloud, web search, MCP servers or the connectors of the account. These are Claude's own switches. The access key is normally the one the main session uses, and what Anthropic's servers let it do is not limited by Vajra: a command in the helper could use it to call another model, or another service of the account at `api.anthropic.com`.
- **Partly covered: a Codex or Claude helper leaking its login.** The agent needs the access key, so a helper that is misled can read it. A result is refused if its reply, error, messages or patch hold the key, or 63 or more characters in a row of its secret part, and the activity record says why. This covers Codex's login file, the key given to an OpenCode helper of OpenCode, the agent's own variables that name a key (`OPENAI_*` and `CODEX_*`, or `ANTHROPIC_*` and `CLAUDE_*`) and the values in `ANTHROPIC_CUSTOM_HEADERS`, not keys shorter than 12 characters. A key that was encoded, broken up or put in a binary file gets past. Whoever has it can use the account until it ends: an API key, or a token from `claude setup-token`, which lasts a year, works until it ends or you revoke it. If a result is refused for this, sign out of that agent and in again; whether that ends a key already copied was not checked.
- `test/helper-login.test.mjs` checks the copy and the search for the key. `test/helper-claude.test.mjs` checks this with a stand-in for Claude that is main agent and helper at once: an empty folder, writes by the main agent during the run, a folder that is a link, a program linked into Claude's cache, no start without a login in the environment, logins from it, the login host, and the login in a reply, an error, a message and a patch. Claude's own switches were checked by hand with Claude Code 2.1.358. `test/helper-settings.test.mjs` checks this with a stand-in for Codex: reads, refused writes, a host save during the run, links, missing names, the disk cap, the login host, a ChatGPT sign-in that is not passed on, a login replaced during the start, and the login in a reply, an error, a message, a host name and a patch. Not stopped: a file inside a mounted folder, such as `skills`, that is a second name (a hard link) of a saved conversation can be read. The helper cannot make that link, but you or an ordinary Codex session can.
- `test/delegate-run.test.mjs` checks ordinary isolation, this check, a `PATH` folder or a Codex home inside the main agent's folder, and a stand-in for OpenCode installed inside the project. `test/delegate-session.test.mjs` checks the main agent's folder and the socket's. `test/delegate-copy.test.mjs` checks that uncommitted changes are not copied. Vajra or Node installed inside the project is not tested.
- Without `--delegate`, and with nothing allowed in the dashboard, there are no helpers. A session given several agents' profiles still sees all their logins, as described above.

#### Sockets in granted folders

- In either mode, a pathname socket inside a granted directory remains reachable.
- Keep sockets with authority over the host out of the project, the private temporary directory and agent state.

#### An outside OpenCode server in open network mode

- `--network open` shares the host network, so ports on the host's loopback are dialable from the shell. An OpenCode server still refuses every caller without its password (measured against OpenCode 2.5.1: 401 with no credential and with a wrong one), and Vajra hides that password's files and environment variables, so the server outside cannot be driven from inside.
- That is only as strong as the password staying secret: a password the developer hands to the agent, or a local service with no authentication at all, is reachable in open mode and drivable with whatever authority it has over the host.
- Restricted mode is unaffected: its network namespace has no route to the host's loopback except the ports named with `--allow-loopback`.

#### Git commit mode

- `--git commit` on a session command turns commit mode on for that run only, at the developer's typed request; it writes and trusts nothing, and the same read-only pins and startup refusals apply as for a saved `"git": "commit"` (tested in `why-session.test.mjs`, including that config writes still fail).
- Git commit mode lets the agent write history and working-tree metadata.
- Config, hooks and known execution paths stay read-only, but a writable tracked `.gitattributes` can activate a filter the developer already configured, config-referenced scripts can be edited, and hidden states such as `commondir` and rebase `exec` lines are detected after the fact, not prevented.

#### Linked worktrees: what is visible

- In a linked worktree, read-only git needs the main repository's common git directory pieces, so its `config` is readable in the shell — from a scrubbed copy with credentials removed, as in every other mode — and its shared `objects` and `refs` are visible.
- They stay read-only, and the main working tree and other worktrees' admin directories are not bound;
- see the linked-worktree rows above.
- Credentials the scrubber keeps by design (a value under a key that matches none of its rules, anything typed into a comment, credentials arriving through the environment or a credential store) remain readable;
- see [git-access.md](git-access.md).

#### Linked worktrees: commit mode

- With `"git": "commit"` in a linked worktree (an explicitly supplied session policy, user configuration or `--git commit` for that run), the writable common `refs` means the agent can move **any** branch or tag of the main repository, not only its own worktree's branch, and can add objects to the shared store.
- This cannot be narrowed to one branch without breaking ordinary branch and tag creation.
- Hooks, config and the pointer files stay read-only or absent, and another worktree's index stays out of reach;
- hidden state planted in the writable admin directory is detected by the audit after the shell, not prevented.

#### Names are visible

- Names, types and sizes under granted paths are visible, even when their contents are not.

#### Explicit policy imports

- A checkout file is ordinary project content. A developer who explicitly imports a policy should review its complete contents first.
- If an old checkout policy hid paths, carry those rules forward with `--deny-read` or an explicitly reviewed import before launching a session that needs the same restrictions.

#### Passthrough environment

- In passthrough env mode (an explicitly selected policy that uses passthrough, or settings that select that mode) the environment is inherited unchanged, including tokens, with a warning naming secret-looking variables.
- Filtered mode — the balanced default or an explicitly configured filter — drops variables outside the base, chosen-agent, `allow` and Vajra sets, and `deny` removes matches in either mode;
- Vajra's own variables are never removed.
- Tokens an agent legitimately needs (its own variables, or a name in `allow`) remain readable to that agent by design.

#### Overload protection is polling

- Overload protection is polling from the host (see the resource row above);
- where no delegated cgroup2 parent exists that is the only process bound, and a process that forks faster than the two-second poll can overshoot once.
- Memory is counted as resident size per process, so shared pages are counted more than once.
- There is no cross-session total for CPU, memory or process count beyond the overload guard's machine-wide thresholds yet (the aggregate cap is disk only), and no kernel disk bound in any cgroup mode (automatic and `--cgroup-dir` cgroups cover processes per session by default, and memory/CPU per session only for limits set).

#### The activity record is partial

- The activity record is partial, not a complete audit log.
- Every session records the project files it changed and, in restricted or learning mode, the hosts it reached;
- commands are recorded by default for interactive sessions, file writes with `--trace` and reads only with `--trace-reads`, and each traced file attempt carries Vajra's policy evaluation of it — an evaluation, not the kernel's observed verdict, which the tracer cannot learn.
- See [activity.md](activity.md) and [activity-trace.md](activity-trace.md).

#### Published ports

- `--publish` opens a listener on the host's `127.0.0.1:<port>` for as long as the session lives.
- Every local process, and a web page through the developer's browser (DNS rebinding or a cross-origin request), can connect to it;
- Vajra does not authenticate it and cannot tell them from the caller.
- The server behind it must authenticate and check `Host` itself.
- Not stopped, not tested as a prevention.

#### The dashboard token

- The dashboard token is a wider credential than the dashboard itself, and at a terminal it is exposed on a command line.
- Anyone holding it can log in (for as long as that server run lasts: the login pair is derived from a per-run signing key held only in memory) and change each running session's rules through the dashboard's own control routes; there is no per-session page address beyond them;
- and because the dashboard is opened by default, its token address is passed to `xdg-open` and the browser on their command line, which other local users can read unless `/proc` hides it (see the dashboard rows above).
- A confined shell in open network mode can reach the dashboard port but has neither the token nor a login pair, so it cannot use that path from inside;
- `--no-browser` avoids the opener exposure, and `VAJRA_DASHBOARD=0` starts no automatic dashboard (an explicit session `--open` still starts one and opens a tab, unless `--no-browser` or `--headless` wins).

#### Parent loopback ports

- `--allow-parent-loopback` trusts every loopback port of every real ancestor, not one named service: a program started from an IDE or terminal multiplexer opens that program's local ports too, and a caller that serves more than the endpoint it hands the agent exposes all of it.
- Name the one port with `--allow-loopback <port>` when the caller is not one program with one service.
- An ancestor that holds a listening socket it did not bind (a descriptor passed to it) cannot be told apart from its own;
- a pid reused between the scan and the read is not detected.

#### Restart keeps agent options

- The restart rebuild keeps the options of a running agent as they were: a `--settings` or `--mcp-config` path is kept, and what the file says (hooks, tool approvals) is whatever it said at the first start.
- In a plain shell the running argv is the only record, and a program there can name itself an agent, so what a restart carries over is limited by the filters above (credentials, bypass modes, unknown flags), not by proof of who started it.

#### A user-owned bwrap

- A user-owned `bwrap` outside the project is trusted by the rules above, because the developer installed it there;
- a malicious program there is the developer's own installation, not the repository's.
- Between the `fstat` verification and the exec there is a moment in which a process running as the same user could replace a user-owned `bwrap` — the same user is inside Vajra's trust boundary in any case, so this is stated rather than closed.

#### Not a virtual machine

- Vajra runs on the same kernel and as the same user as the developer.
- It is a sandbox, not a virtual machine.

The mechanisms and their limits are described in [view-design.md](view-design.md), [project-policy.md](project-policy.md), [network-policy.md](network-policy.md) and [git-access.md](git-access.md).
