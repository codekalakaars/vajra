# Confining T3 Code as a whole, so every agent it starts is inside one sandbox

Can the whole T3 Code server run inside one Vajra sandbox, so that Claude,
Codex (`app-server`), OpenCode (`serve`) and Antigravity — including the two
shared-server providers a per-thread wrapper cannot confine
([t3-integration.md](t3-integration.md) section 5) — all run inside it? This
document answers that from the T3 Code source at `v0.1.15`, and from running the
standalone T3 server on this machine, unconfined and under Vajra, with
throwaway state only. It is a research note: nothing here changes either
program.

*Update (2026-12-11): nothing in section 7 is built: there is no
`--grant-read`/`--grant-write` flag and no `vajra serve-t3`. Four things this note
calls missing exist now. Your user configuration can grant paths outside the
project (`vajra config set <agent> grants.write <path>`). Loopback ports can be
forwarded into and out of a restricted shell (`--allow-loopback`, `--publish`).
Commit mode works in a linked worktree. And the network is restricted by default,
so the runs below that rely on open mode need `--network open`. OpenCode is
confined per thread by `vajra opencode-broker`
([t3-integration.md](t3-integration.md)), which leaves Codex as the one provider
this design would still be needed for. The text below is the record at `0e29a52`.*

**Verdict, up front: the server half works today, with one honest caveat about
shape.** The standalone server (`t3 serve`, the published SEA binary) boots
under Vajra, migrates its database, binds loopback and answers
`/.well-known/t3/environment` and the web UI — measured below, both in open
network mode (reachable from the host) and in restricted mode (reachable only
from inside the sandbox). Its startup provider probes for Claude and Codex
succeed under the same grants, and `agy --version`, `opencode --version` and an
`opencode serve` startup line all pass through the identical view/policy.
What does **not** work today is the *shape* a real user needs: Vajra confines
one project root, and a real whole-server setup needs several roots at once —
the T3 state directory (`~/.t3`), each project, and T3's worktrees — while the
public CLI exposes no `--grant-read`/`--grant-write` at all. The boot below was
achieved with the parent-as-project hack (make the common parent of the state
dir and the project the single Vajra project, and grant the children in its
`.vajra.json`). That proves the kernel/view mechanics; it is not a product
shape, and on a real machine the common parent is usually `$HOME`, which Vajra
refuses as a project. Per-thread `vajra wrappers` cannot also be used inside
the whole-server sandbox: nesting `bwrap`/`unshare` is seccomp-denied
(section 4). The Electron desktop app as a whole is a much worse fit than the
server alone (section 5) and is not needed: the web UI is the client for an
external server, and the desktop app can pair to it as a linked environment
(section 1).

## Sources and method

- T3 Code is open source at `github.com/pingdotgg/t3code` (MIT). Every T3
  file:line below is from the public repository at tag `v0.1.15` (commit
  `4a68c84103da3859d8b363a009216590b1b795ed`), cloned shallowly into a scratch
  directory. Paths are relative to the repository root.
- Vajra citations are to this repository at `0e29a52`, built in a scratch
  worktree (`pnpm install --frozen-lockfile`, `pnpm -r build`, native addon
  copied from the main checkout as instructed by the task).
- **Measured** on this machine, all with throwaway `HOME`, `--base-dir` and
  ports 38373–38378:
  - the published `t3@0.1.15` npm launcher, which downloads the release SEA
    tarball `t3-0.1.15-linux-x64.tar.gz` from the GitHub release (SHA-256
    `ea80913c…`, matching the release `SHA256SUMS` — measured). The extracted
    163 MB `t3` ELF plus its sibling `client/` tree is the same server the
    launcher execs, run directly below as `<t3>`.
  - `<t3> serve --host 127.0.0.1 --port <p> --base-dir <throwaway>` unconfined:
    `GET /.well-known/t3/environment` → HTTP 200 with a descriptor naming
    `"serverVersion":"0.1.15"`, `"orchestrationProtocolVersion":2`;
    `GET /` → HTTP 200 `text/html` (the bundled web client).
  - the same server under `strace -f -e openat,mkdir,mkdirat,rename,unlink,
    execve` (path *names* only): writes only under the throwaway base dir and
    the fake `HOME` agent directories its probes create; reads the runtime
    `client/` tree beside the binary, `/etc/*` and the system CA bundle.
  - the confined attempts in section 2 (task form first, then the
    parent-as-project form that boots), the provider probes and git tests in
    section 3, the nesting tests in section 4, and the extracted-AppImage
    Electron tests in section 5.
- Claims are tagged **measured**, **read from source**, or **unknown** where
  the distinction matters.
- Safety: the user's running T3 Code was not signalled, restarted or probed.
  No file under `~/.t3/userdata` or `~/.config/t3code-v2` was read, printed or
  copied (file *names* in this note come from source and from the throwaway
  runs). No prompt was sent to any model API; the only egress was one
  unauthenticated `GET https://api.anthropic.com/v1/models` from inside a
  restricted sandbox, answered 401 by the proxy-allowed host. Every test
  server was stopped by this note's author; the test ports were verified free
  afterwards.
- One disclosure: a plain (non-run-as-node) startup probe of the *extracted*
  AppImage binary was attempted with the session's `DISPLAY` still set. It
  reached window creation under the real `HOME` before its timeout killed it;
  its backend child (bound to a scanned free port, 3774, because 3773 was the
  real server's) was then stopped, and the real server on 3773 was verified
  still answering afterwards. No prompt was sent. Nothing in section 5 relies
  on that probe; all Electron evidence cited there is from confined,
  display-less, fake-`HOME` runs.

## 1. Can the server run on its own, without the Electron UI?

Yes — that is a first-class mode, not a hack. **Read from source:**

- The server package publishes a CLI: `apps/server/package.json` names the
  package `t3` with `"bin": { "t3": "./dist/bin.mjs" }`. The npm `t3` package's
  launcher (`bin/t3.mjs` in the published tarball) verifies and downloads the
  per-platform SEA release binary and execs it with the caller's argv — that
  binary *is* `dist/bin.mjs` embedded as a Node SEA (`apps/server/src/bin.ts:10-44`
  loads the CLI graph from SEA assets), the same entry the desktop app spawns.
- The CLI's default command and the `serve` subcommand both run the server
  (`apps/server/src/cli/server.ts:53-97`; `binCli.ts:72-88`). `serve` is the
  headless form: "Run T3 Code in this terminal without opening a browser, and
  print pairing details", `startupPresentation: "headless"`, no project
  auto-bootstrap from cwd (lines 80-97).
- Flags and env (`apps/server/src/cli/config.ts:34-178,230-249`): `--port` /
  `T3CODE_PORT`, `--host` / `T3CODE_HOST`, `--base-dir` / `T3CODE_HOME`
  (state under `<baseDir>/userdata`, `apps/server/src/config.ts:153-184`),
  `--no-browser` / `T3CODE_NO_BROWSER`, `--mode web|desktop`, `--lan`,
  `--dev-url`, and `--bootstrap-fd <n>` / `T3CODE_BOOTSTRAP_FD`. A positional
  `cwd` argument sets the provider-session working directory.
- **Bootstrap fd is desktop-only.** With `--bootstrap-fd`, the server reads one
  JSON line of one-time secrets from that fd (`apps/server/src/bootstrap.ts`,
  `readBootstrapEnvelope`): mode, port, host, `t3Home`, `noBrowser`, the
  desktop bootstrap token/secret, telemetry/browser fds
  (`apps/desktop/src/backend/DesktopBackendConfiguration.ts:545-573` builds
  exactly that envelope and spawns `<electron-as-node> …/bin.mjs
  --bootstrap-fd 3`). Standalone, no fd is needed: flag > env > bootstrap >
  default (`config.ts:310-486`), and the default mode is `web`.
- **Auth is pairing, not a desktop token.** In web mode the server mints a
  one-time pairing credential at startup and `serve` prints the pairing URL
  (and a QR) to its own terminal (`apps/server/src/startupAccess.ts:222,257,290`;
  `serverRuntimeStartup.ts:343-377`). `t3 pair --base-dir <dir>` mints another
  for an already-running server: it reads `<baseDir>/userdata/server-runtime.json`,
  probes `GET /.well-known/t3/environment` on the recorded origin, checks the
  orchestration protocol version, and prints `http://<host>:<port>/pair#token=…`
  (`apps/server/src/cli/pair.ts:53,153-269`, handler at the end of the file).
  That well-known endpoint is also the health/version probe — there is no
  separate `/health` route in the files read.
- **One server per base dir.** `serve` refuses to start over a live server
  recorded for the same base dir and names the `t3 pair` command instead
  (`config.ts:348-371`). The desktop app enforces the same ownership from its
  side: if another server holds its T3 home's lock, it shows a message naming
  that server's pid/port and suggests stopping it *or* "set a separate
  `T3CODE_HOME` and pair with the running server"
  (`apps/desktop/src/backend/DesktopHomeOwner.ts:99-122`, read from source).

**Measured exact command that works on this machine** (throwaway state):

```bash
env HOME=/tmp/opencode/t3-whole/home1 T3CODE_HOME=/tmp/opencode/t3-whole/base1 \
  <t3> serve --host 127.0.0.1 --port 38373 \
  --base-dir /tmp/opencode/t3-whole/base1 /tmp/opencode/t3-whole/proj1
# GET / .well-known/t3/environment  → 200, descriptor (serverVersion 0.1.15)
# GET /                             → 200 text/html (web client)
```

`serve` prints its pairing URL on stdout — treat that log line as a secret; it
is the credential for the web UI (this note's logs stayed in scratch and the
token is not reproduced here).

### How a user connects the desktop app (or browser) to that server

- **Browser (simplest, measured):** open the pairing URL the server prints, or
  `http://127.0.0.1:<port>/pair#token=<token>`; the web client then talks to
  the server directly. No Electron involved.
- **Desktop app as a client of the external server (read from source):** the
  desktop app always starts *its own* backend for its own base dir
  (`DesktopBackendConfiguration.ts:545-573`), so on the same base dir it will
  refuse while the confined server owns the home (above). The supported route
  is the one its own error message names: run the desktop app with a
  *separate* `T3CODE_HOME` (its backend then owns that home), and add the
  confined server as a second, linked environment — via the pairing URL's app
  link `t3code://pair?pairingUrl=<encoded>` (`packages/shared/src/remote.ts:193-197`
  builds/reads it; `apps/desktop/src/app/DesktopClerk.ts` routes `t3code://pair`
  links from argv/`open-url`/second-instance into the web-links handler), or
  manually under Settings → Connections → Add environment, pasting the pairing
  URL/token. **Unknown:** whether the Add-environment dialog accepts a plain
  loopback `http://127.0.0.1:<port>/pair#token=…` URL without a Tailscale/HTTPS
  shaping step — `pair.ts` itself warns a loopback URL "is only reachable from
  this machine", and the connection code distinguishes direct-backend pairing
  URLs for HTTP endpoints (`apps/web/src/components/settings/pairingUrls.ts`,
  read from source) — but the dialog was not driven here (no GUI), so the exact
  clicks are **unknown**, not measured.
- The practical consequence either way: pointing the desktop UI at the confined
  server means the desktop app is a *client* (or unused). Reusing the real
  `~/.t3` as the confined server's base dir while the desktop app also runs
  with the default home does not work — one of them must move homes.

## 2. The standalone server under Vajra: denials and the smallest grants that boot it

Server path needs, from source plus the unconfined `strace` run (**measured**
names): it creates and writes under its base dir — `userdata/` (SQLite
`statev2.sqlite` + WAL/`-shm`, `server-owner.sqlite`,
`server-runtime.json`, `settings.json` when saved, `keybindings.json`,
`environment-id`, `anonymous-id`, `secrets/` key files, `logs/`,
`attachments/`, `themes/`, `provider-processes/`),
`caches/` (per-provider status JSON) and `worktrees/` at the base root
(`config.ts:153-184,186-227` creates exactly these at startup). It reads its
bundled web client beside the binary (`config.ts:285-303`) and `/etc` + CA
certs for outbound TLS. Its startup probes exec provider binaries found on
`PATH` (measured `execve` of `claude`, `codex` from the real `PATH` homes, with
the fake `HOME` as their state home) and write their state there.

What the public Vajra CLI offers today (**measured** from `vajra run --help`
and `docs/cli.md`): `--project`, `--preset balanced|review`, `--agent`,
`--headless`, `--no-browser`, `--no-notice`, `--allow-home-project`,
`--allow-unscrubbed-git-config`. **There is no public
`--grant-read`/`--grant-write`/`--allow-read`/`--allow-write`.** Those names
exist only in the test-only `guard` command tree
(`packages/vajra/src/guard/command.ts:6,13-14` — "Only the tests use it"),
feeding `PolicyInput.allowRead/allowWrite`
(`packages/vajra/src/guard/policy.ts:33-35,188-189`). The public shell path
threads only internal grants through the same machinery:
`buildShellGuardPolicy(..., runtimeDirs, ...)` maps `runtimeDirs` →
`allowRead` and the per-project cache → `allowWrite`
(`packages/vajra/src/guard/shell-policy.ts:53-54`), where `runtimeDirs` is
Vajra's own launcher packages (`cli/session-launch.ts:226`). A project is a
single resolved root (`cli/project-root.ts:86`); `.vajra.json` rights are
project-relative only, and a grant inside the project is *dropped* in favour
of the policy file (`guard/policy.ts` inside-project drop). So granting
several roots at once today requires the roots to share one project parent.

### Attempt A — the task form: refuses at the state directory (measured)

```bash
vajra run --no-browser --headless --agent none \
  --project /tmp/opencode/t3-whole/proj1 -- \
  <t3> serve --host 127.0.0.1 --port 38375 --base-dir /tmp/opencode/t3-whole/base3
# vajra: headless: writable none (read-only); create in .; 0 hidden; network: open
# ERROR PlatformError: PermissionDenied: FileSystem.makeDirectory (<base3>/userdata)
#   cause: EACCES: permission denied, mkdir '<base3>'
```

The balanced default gives an empty scratch project no writable root, and the
base dir is outside the project and ungranted: `ensureServerDirectories`
fails on its first `mkdir` (`config.ts:190`). This is the correct fail-closed
behaviour; it is also the whole-server blocker in one line.

### Attempt B — parent-as-project: boots (measured)

Layout: a scratch parent `rootB/` containing `projA/` (the project) and
`base/` (the throwaway `--base-dir`), a fake `HOME` *outside* the project with
the four agents' state dirs pre-created empty, and this `.vajra.json` at the
parent:

```json
{"version":1,
 "env":{"mode":"filtered","allow":["T3CODE_*"]},
 "paths":{"base/":{"write":true,"delete":true},"projA/":{"write":true,"delete":true}}}
```

```bash
vajra run --no-browser --headless --agent all --project <rootB> -- \
  <t3> serve --host 127.0.0.1 --port 38376 --base-dir <rootB>/base <rootB>/projA
# vajra: headless: writable base, projA; 0 hidden; network: open
# vajra: warning: this command grants every agent's state, so one agent can
#   read another agent's login; start one agent directly with: vajra claude
# … migrations run … GET /.well-known/t3/environment from the HOST → 200
# GET / from the host → 200
```

Smallest grant set that booted, on top of what Vajra always grants (`/usr`,
`/etc`, `PATH` dirs read+run, command dir, private `HOME`/`TMPDIR`):
(a) write+delete on the base dir itself (one rule covers `userdata/`,
`caches/`, `worktrees/`, sqlite WAL sidecars and `t3-write-*` temp files —
all are rewritten/renamed in place, so read-only or create-only rights fail);
(b) write+delete on the project root; (c) `--agent all` so each provider's own
state dirs exist in the view (pre-created under the fake `HOME` — with
`--agent all` Vajra creates nothing itself, `docs/cli.md` "Agent state
selection"); (d) `T3CODE_*` in the filtered-env allow list (harmless here, the
base dir was also passed as a flag). Open network mode is what lets the *host*
reach the server's loopback port (section 2, restricted test below).

### Restricted network (measured)

Same shape with `"network":{"mode":"restricted","presets":["anthropic","openai"]}`:
the server booted, answered `GET /.well-known/t3/environment` with **200 from
inside** its own private network namespace, and the host's curl to the same
port got `000` (unreachable) for the whole run. Egress through the proxy
worked (`api.anthropic.com` answered 401 to an unauthenticated request), and
Vajra logged one startup denial — `network denied raw.githubusercontent.com:443`
(a catalog/update fetch; the server booted anyway). **Read from source** this
is expected: restricted mode gives the shell namespace-local loopback only
(`docs/view-design.md`:61, `docs/project-policy.md` network key). Consequence:
in restricted mode the desktop/browser on the host **cannot reach the server
at all** today — there is no host→sandbox loopback forward. (The reverse
direction, agents reaching T3's own MCP loopback endpoint, is fine in
whole-server mode precisely because server and agents share the namespace;
see section 6.)

### Precisely what is missing for several roots at once

1. A public, repeatable grant flag on `vajra run` (and the agent commands):
   `--grant-read <path>` / `--grant-write <path>`, threaded into
   `PolicyInput.allowRead/allowWrite` the way `guard/command.ts` already does
   for tests. The kernel/policy machinery needs no new capability — it is
   CLI plumbing plus validation (existing dir, not `/`, not a system dir, not
   `$HOME` itself or a parent of it, with the home-project refusal rules of
   `cli/project-root.ts` applied per root).
2. Multi-root project semantics, or an explicit decision that grants are
   append-only roots with fixed rights (no per-root `.vajra.json`): today
   rights inside the one project come only from its `.vajra.json`
   (`guard/project-policy.ts`), and grants overlapping the project are dropped
   (`guard/policy.ts`). Several roots need a stated rule for overlap (kernel
   adds rights up; a write grant on a parent silently covers a read-only root
   beneath it — refuse or take the max **and say so on the status line**).
3. Nothing else is missing for boot: with (1) a user could run
   `vajra run --headless --agent all --grant-write ~/.t3 --grant-write <project>
   --grant-write <worktrees> -- <t3> serve …` — note `<worktrees>` is under
   `~/.t3` in the real layout, so in practice `--grant-write ~/.t3` plus one
   grant per project root is the real-world form, which is exactly the union
   analysed in section 6.

## 3. Providers inside the one sandbox

With the server confined as in Attempt B, its own startup probes ran inside
the sandbox (**measured** from the confined server's throwaway cache files):
Claude reported `installed: true, version: 2.1.341`; Codex `installed: true`;
OpenCode's default instance is disabled-by-default upstream
(`packages/provider-opencode/src/settings.ts:15-18` in
[t3-integration.md](t3-integration.md) section 1), so it was not probed.
`--agent all` is the interaction that makes this work: the server is not an
agent command, so without an explicit `--agent all` it would get *no* agent
state and every probe would run with state dirs absent from the view. With
`all`, every profile's existing state dirs are granted (and Vajra prints the
cross-agent warning — in whole-server mode that warning is simply the design,
section 6). Env follows the same choice: `all` keeps the union of the four
agents' variables in filtered mode (`docs/cli.md`).

The same view/policy exercised directly (separate `vajra run` invocations,
**measured**; these are probes as children would run them, not a live thread):

| Probe | Result | Note |
|---|---|---|
| `claude --version` | `2.1.341 (Claude Code)`, exit 0 | stdout pure |
| `agy --version` | `1.5.28`, exit 0 | |
| `opencode --version` | `opencode v2.5.1`, exit 0 | |
| `opencode serve --hostname=127.0.0.1 --port=<p>` | startup line `server listening on http://127.0.0.1:<p>` on stdout; curl from inside → 200 | the exact line T3 parses (t3-integration.md §2) |
| `codex --version` via `~/.local/bin/codex` | **fails (127) under a fake `HOME`** | symlink → `$HOME/.codex/packages/standalone/current/bin/codex` dangles when `HOME` is fake — the known symlink fragility (t3-integration.md §6.9). With the real `HOME`, `~/.codex` is the granted write dir and the symlink resolves in-view (**reasoned** from the same measurement inverted; not run against the real `~/.codex`) |
| resolved `/home/<user>/.codex/packages/standalone/releases/<v>/bin/codex --version` | `codex-cli 0.175.0`, exit 0 | |
| resolved `codex app-server` + one `initialize` JSON-RPC line | replies `{"id":1,"result":{…"codexHome":"<fakeHOME>/.codex"…}}`, exit 0 on stdin EOF | no session, no model call |

Antigravity's T3 profile directory is the one extra grant to think about:
T3 sets `GEMINI_HOME=<baseDir>/userdata/providers/antigravity/<hash>` per
spawn and passes `--gemini-dir` with it ([t3-antigravity.md](t3-antigravity.md)
§4). In Attempt B that path is *inside* the granted `base/` tree, so an `agy`
child would find it — but in the real layout (`--base-dir ~/.t3`, projects
elsewhere) it is covered only if the `~/.t3` write grant exists, which
section 7's form provides. Vajra's antigravity profile honours an absolute
`GEMINI_HOME` from the *outer* environment at startup
(`guard/agents.ts`, antigravity profile), but T3 sets that variable itself, per
spawn, inside the sandbox — so the profile grant is a belt for the standalone
case, not the mechanism that covers T3's profile. ACP `session/new` inside a
whole-server sandbox was **not** run (needs a real sign-in; see
[t3-antigravity.md](t3-antigravity.md) §6.1 for the wrapper-route measurement
of the same requirement).

Thread worktrees (**measured**): a host-created linked worktree of the scratch
project, placed under the granted base tree, inside the Attempt-B sandbox:
`git status` exit 0, appending to a worktree file works, but `git add` and
`git commit` fail with
`Unable to create '<main>/.git/worktrees/wt1/index.lock': Read-only file system`
(exit 128). Commit mode refuses this shape outright, exit 125, in both
placements tried: as the project itself ("git commit mode does not support
.git as a symlink or pointer file (linked worktree)…") and at a parent project
("git commit mode needs the project's .git to be a real directory") —
`guard/project-policy.ts:137-144` (**read from source** + measured message).
So a whole-server sandbox today gives agents read-only git in T3 thread
worktrees, same as the wrapper route; commit-mode linked worktrees are the
missing Vajra feature in both shapes (t3-integration.md §6.1). T3's own
host-side git (diffs, commits it makes itself) is outside the sandbox and
unaffected in either shape.

**Reasoned, not run:** Codex applies its own sandbox to its tool shells
(profile note in `guard/agents.ts`: "it also applies a sandbox of its own,
which stacks inside this one"). If that inner sandbox creates user/mount
namespaces the way bubblewrap does, section 4's denial applies to it too.
Whether Codex tool execution works inside Vajra was not exercised — it needs a
real thread. **Unknown** likewise: a live Claude/Codex/OpenCode/Antigravity
thread end-to-end (boot, tool call, T3 MCP call, thread stop) inside the
whole-server sandbox; the decisive test is listed in section 7.

## 4. Nesting: per-thread wrappers cannot run inside the whole-server sandbox

**Measured** inside an Attempt-B sandbox on this machine:

```
$ bwrap --ro-bind /usr /usr --symlink usr/bin /bin /bin/true
bwrap: No permissions to create new namespace, likely because the kernel does
not allow non-privileged user namespaces. …
$ unshare -U true
unshare: unshare failed: Operation not permitted
```

The cause is exactly Vajra's seccomp filter
(`packages/native/src/seccomp.rs`, **read from source**):

- `denied()` returns `EPERM` for `SYS_unshare`, `SYS_setns`, `SYS_mount`,
  `SYS_umount2`, `SYS_pivot_root`, `SYS_open_tree`, `SYS_move_mount`,
  `SYS_fsopen`, `SYS_fsconfig`, `SYS_fsmount`, `SYS_fspick`,
  `SYS_mount_setattr` (lines 103-115) — bubblewrap needs `unshare`+`mount`
  before anything else.
- `clone` is refused when its flags intersect `CLONE_NEW_MASK`
  (`NEWNS|NEWCGROUP|NEWUTS|NEWIPC|NEWUSER|NEWPID|NEWNET`, lines 43-50,177-180),
  and `clone3` is answered `ENOSYS` to force the checked `clone` path
  (lines 168-171). Plain fork/thread `clone` passes.
- The policy is recorded in `docs/threat-model.md`:29 ("Mount, unshare, setns,
  or create a namespace through clone | seccomp"). A nested `vajra run` also
  failed in this session's probe for a mundane reason first (its own
  `node_modules` are not in the outer view beyond the granted runtime
  packages) — but the seccomp denial is the load-bearing one: even with
  perfect grants, `bwrap` cannot create its namespaces.

**What optional nesting would take and cost (not recommended by default):**
a filter variant (e.g. `--allow-nesting` on the *outer* run) that omits the
namespace/mount denials above while keeping `ptrace`, `bpf`, `io_uring_setup`,
`open_by_handle_at`, module loading, `TIOCSTI` and friends. Cost, honestly:
the agent could then create mount/user namespaces of its own. Landlock rules
are inode-based and cannot be lifted by mounting, and the outer view's mounts
are copied into a new namespace, not expanded — so host paths absent from the
view stay absent. What *is* lost is the guarantee that the view the agent
sees is the view Vajra built: inside its own namespace, fake-root capabilities
over its own mounts let it remount, overlay or pivot over granted paths,
hide audit-relevant state from outer tooling, and run a nested sandbox whose
policy the outer status line never printed. That is a real downgrade of the
"one policy, printed once" property, bought only to stack `vajra wrappers`
inside `vajra serve-t3` — a combination section 7 says not to build (use real
binary paths inside the whole-server sandbox instead). If ever offered:
default off, loud warning, and a `guard.test.mjs`-style test proving the
denials that remain (`docs/threat-model.md` rule for new seccomp behaviour).

## 5. Could the whole desktop app (Electron included) run inside Vajra?

Short answer: the server part inside it is the same as section 2 (the desktop
spawns it as a node child), but the Electron shell itself fights the view at
every layer. The AppImage was extracted read-only to scratch
(`--appimage-extract`, no FUSE needed, no window opened during the confined
tests) (**measured**): Electron **44.1.0** / Node **24.19.0**; as a direct
`vajra run` command (which grants its directory read-only) with
`ELECTRON_RUN_AS_NODE=1` it prints `v24.19.0` and exits 0 — the binary runs.
Invoked from a script inside the view it is simply absent (ENOENT): only
granted roots exist, so an extracted tree must be inside the project or be the
command itself.

Plain startup, confined, no `DISPLAY`/`WAYLAND_DISPLAY` in the filtered env,
fake `HOME` (**measured**):

```
[ERROR:sandbox/linux/suid/client/setuid_sandbox_host.cc] The SUID sandbox
helper binary was found, but is not configured correctly. … chrome-sandbox
is owned by root and has mode 4755.   → abort, exit 133
```

Chromium's sandbox needs either its setuid helper (the view has no setuid
root file and seccomp/`no_new_privs` forbids gaining it —
`seccomp.rs:191-194` sets `PR_SET_NO_NEW_PRIVS`) or user namespaces (denied,
section 4). The usual escape is `--no-sandbox`, which got one layer further
(**measured**): D-Bus errors (`/run/dbus/system_bus_socket` absent — the view
mounts no `/run`, `docs/view-design.md`:33,55), repeated fontconfig "No
writable cache directories" (`$HOME/.cache/fontconfig` is on the read-only
staging home; `/var` is absent), then abort (exit 133) with no display. Also
measured in-view: `ls /dev` → Permission denied (Landlock grants named
devices, not the directory), `/run/user` absent, `/tmp/.X11-unix` absent.
**Read from source / reasoned:** a usable Electron needs a display socket
(X11 in `/tmp/.X11-unix` or Wayland in `$XDG_RUNTIME_DIR` — both deliberately
unmounted; granting them hands the confined app the host session), a writable
`HOME/.cache` for fontconfig and Chromium caches, `/dev/shm` and GPU device
nodes (`/dev/dri` — the private `/dev` carries only tty/zero/full/ptmx/pts),
D-Bus for notifications/password-store (`DesktopPreReadyPlatform.ts:184-201`
configures exactly these), and either the AppImage's FUSE mount (needs
`/dev/fuse` + `fusermount`, both absent/denied in-view) or an extracted tree
inside a granted root. Fonts themselves are fine (`/usr` + `/etc` are granted
read-only).

**Protection lost with `--no-sandbox`:** Chromium's renderer sandbox is the
only thing between the web content T3 renders (the in-app preview browser
loads arbitrary pages) and the main process's rights. Inside Vajra those
rights are still the outer sandbox's — a renderer escape does not escape
Vajra — but it escapes *into the union grant*: every project root, `~/.t3`
state, all four agents' logins. For an app whose job includes rendering
untrusted web previews, that is a bad trade to avoid the simpler split:
confine the server (section 2), use the web UI or the desktop app *outside* as
its client (section 1). Confining the whole desktop app is therefore neither
recommended nor needed for the goal in section 6.

## 6. What the whole-server sandbox protects, and what it does not

| | Whole-server (this note) | Per-thread wrappers (t3-integration.md) |
|---|---|---|
| Processes confined | server + **every** agent it spawns, incl. shared Codex `app-server` and OpenCode `serve`, auxiliary probes, plugin/MCP children | Claude, Antigravity sessions only; Codex/OpenCode shared servers unconfined (wrong-project problem) |
| Rights set | **One union** for all agents and all threads: every granted project root, `~/.t3` state, every agent's state (`--agent all`). One agent can read another's login, another thread's worktree, and T3's credentials | Per-thread: the thread's worktree + one agent's state env/profile. Cross-agent reads denied by the view |
| T3 state dir | Must be granted write (server owns it) — so **agents, as server children, can read/write it**, including its `secrets/` keys and SQLite DB. There is no smaller in-process boundary: the server's children inherit the server's view | Not granted (except attachments gap); agents cannot reach T3 state at all |
| Worktrees | All threads' worktrees under the base dir are visible to every agent (they are inside the granted base tree) | Only the own thread's worktree is the project |
| MCP loopback (T3 `t3-code` tools) | Works in **both** network modes: server and agents share one namespace (measured restricted inside-curl 200) | Open mode only; restricted mode breaks it (t3-integration.md §6.3) |
| Host reaching the server | Open mode: yes (measured). Restricted: **no** — no host→sandbox forward exists (measured); web/desktop clients outside cannot connect | n/a (host server untouched) |
| Egress | Restricted: only allowlisted model hosts (+ measured denial of a `raw.githubusercontent.com` startup fetch — the allowlist must also cover T3's own catalog/update hosts, to be enumerated). Open: unrestricted, as today | Open mode required in practice (same loopback reason) |
| Git in worktrees | Read-only (measured); commit mode refused for linked worktrees | Same today |
| Nesting | Wrappers inside are impossible (section 4) — use real binary paths | The wrapper *is* the mechanism |
| Failure blast radius | Server compromise = sandbox compromise: the server holds credentials other agents can now read; a bad policy grants everything to everyone | A bad wrapper policy affects one thread |

Honest summary: whole-server confinement trades *breadth* (every provider,
including the two shared servers, plus restricted-mode loopback coherence)
for *depth* (per-thread isolation is gone; the union is the policy). It is
strictly better than leaving Codex/OpenCode unconfined, and strictly weaker
than per-thread wrappers for the providers wrappers can reach. Network
restricted mode additionally forces a product decision: today it makes the
server unreachable from its own UI on the host, so until a loopback forward
exists, whole-server + restricted is a server for in-sandbox clients only.

## 7. Proposed design (spec only, no code)

**Command.** Generic first, T3-specific sugar second:

```bash
# the generic form the feature actually needs (section 2, missing items 1-2)
vajra run --headless --no-notice --agent all \
  --grant-write ~/.t3 \
  --grant-write ~/code/project-a --grant-write ~/code/project-b \
  -- <t3-binary> serve --host 127.0.0.1 --port <free> --base-dir ~/.t3

# optional sugar, exactly equivalent to the above with sane defaults:
vajra serve-t3 [--project <dir>]... [--port <n>] [--host 127.0.0.1]
```

Defaults: `127.0.0.1`, a free port chosen the way T3 chooses (bind 0, then
hand the number to `serve`), `--headless`, `--no-notice`, `--agent all`,
open network. `serve-t3` locates the `t3` SEA binary (PATH, then the npm
launcher's runtime dir) and refuses to guess beyond that.

**Must refuse:** a root that is `$HOME`, a parent of `$HOME`, `/` or a system
directory (per root, same rules as `--project`); `--preset review` (the server
cannot boot read-only — measured Attempt A); overlapping roots with different
rights unless the merged (max) rights are printed; restricted network mode
until a host→sandbox loopback forward ships, unless an explicit
`--allow-unreachable-from-host` acknowledgement is given (the measured
behaviour is fail-*silent* for the UI, which must never look like success);
and any invocation while T3's configured binary paths point at Vajra wrappers
— Vajra never reads T3 settings, so this is a printed warning + docs
requirement, not a check.

**T3 settings the user flips:** none for providers — inside the whole-server
sandbox the binary paths must be the *real* `claude`/`codex`/`opencode`/`agy`
(wrappers would nest and fail, section 4); unset any external OpenCode
`serverUrl` so T3 spawns its server inside. For the UI: open the `serve`
pairing URL in a browser, or run the desktop app with a separate
`T3CODE_HOME` and add the confined server as a linked environment via its
pairing/app link (section 1; exact desktop clicks **unknown**, see §1).

**Would need a Vajra feature first:** (1) public repeatable
`--grant-read/--grant-write` (plumbing exists test-side); (2) a stated
multi-root overlap rule; (3) a loopback forward for restricted mode
(host→sandbox, port-scoped, token-checked like the control page — dynamic
ports mean the forward must be created by `serve-t3` knowing the port, not by
a fixed allowlist); (4) commit-mode git for linked worktrees (shared with the
wrapper route). A writable-but-agent-hideable T3 state dir is **not**
achievable as designed: agents are the server's children in one namespace
with one view; hiding `secrets/` from them while the server writes it would
need per-child views (i.e. back to wrappers) or a T3-side split of the state
dir. Name it as a known non-goal of whole-server mode.

**Tests that would prove it** (in the style of `guard.test.mjs` /
`headless.test.mjs`, throwaway state, own ports): boot + well-known 200 from
host (open) and from inside only (restricted, host curl fails); pairing URL
printed once, stdout otherwise pure project output; each provider probe
(`--version` ×4, Codex `initialize`, OpenCode serve line + loopback curl)
inside; one thread per provider boot/tool-call/MCP-call/stop **with fake
credentials against a local stub endpoint, never a model API** — or, if that
is impossible, the boot probes above plus a recorded manual run; git status
ok / add-commit refused in a linked worktree; a second project root added
mid-run is *not* visible until restart (restart-required semantics);
grant validation refusals (§2 item 1) each exit 125.

**Blocked on T3:** nothing for server confinement itself. Optional upstream
niceties: a loopback-friendly "add environment by URL" path in the desktop
dialog for plain `http://127.0.0.1` pairing URLs (§1 unknown), and telling
the user when an agent binary path is a wrapper that will fail inside a
confined server. Codex's inner sandbox behaviour (§3 unknown) is a measure-
first item before anyone promises Codex tool execution in whole-server mode.

## Unknowns

- **Live thread, end to end, in whole-server mode.** Not run: it needs real
  provider sign-ins. Decisive test per provider: throwaway base dir, fake
  `HOME`, real agent binaries on `PATH`, one scratch repo, observe boot, a
  tool call, an MCP `t3-code` call, `git status`, thread stop — inside the
  confined server, no wrapper.
- **Codex's own sandbox inside Vajra** (§3): whether its tool shells run, and
  which denials they hit.
- **OpenCode/Antigravity sessions** inside: startup lines/versions measured;
  session creation, pty daemon (`~/.local/state/opencode/pty`), ACP
  `session/new` with the T3-owned `GEMINI_HOME` (§3) not exercised.
- **Desktop Add-environment with a loopback pairing URL** (§1): dialog clicks
  not driven; only the source paths (app link, pairing URL builders, home-owner
  refusal message) were read.
- **T3's own restricted-egress needs:** one denial measured
  (`raw.githubusercontent.com:443`); a full enumeration (catalog, update,
  telemetry, Connect/relay) needs a restricted run with the server's network
  log reviewed — and a decision on each host before any preset claims to cover
  "T3 mode".
- **Electron beyond the abort points measured** (§5): with `--no-sandbox`, a
  granted display socket, writable cache and `/dev/shm` it might run — none of
  that was granted here, deliberately. The whole-app shape is not recommended
  either way; the measurement says what breaks first, not that it is one grant
  from working.
- **Concurrent threads on shared agent state** (`~/.claude.json`, one
  `CODEX_HOME`, one Antigravity profile) — pre-existing open question from
  t3-integration.md, unchanged by whole-server mode; if anything it is more
  exposed, because all threads are now in one view by design.
