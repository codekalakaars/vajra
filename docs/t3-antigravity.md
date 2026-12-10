# Putting Vajra in front of T3 Code's Antigravity provider

Can a Vajra wrapper confine the `agy` process that T3 Code's Antigravity
provider (`driverKind: antigravity`, display name "Antigravity") starts, the
way a wrapper can confine Claude? This document answers that from the T3
Code source code, and from running the installed `agy` (1.5.28) through
Vajra in a scratch project on this machine. It follows the method of
[t3-integration.md](t3-integration.md), which covers Claude, Codex and
OpenCode; this note only adds Antigravity. It is a research note: nothing
here changes either program.

*Update (2026-12-11): the missing piece this note names is built. Vajra has an
`antigravity` agent profile, with the `GEMINI_HOME` grant and the environment
names from section 6.1, and `vajra wrappers install` writes the `agy` wrapper.
Restricted networking is the default and reaches T3's MCP endpoint through
`--allow-parent-loopback`, which the wrapper passes; `grants.read` in your user
configuration can grant the attachments directory. Git commit mode works in
linked worktrees. Still not run: a signed-in Antigravity session through T3,
whose model API host is not in the `antigravity` network preset. The text below
is the record as measured at `aee10af`; for the setup see
[t3-integration.md](t3-integration.md#one-command-setup).*

**Verdict, up front: not today as a drop-in, but the shape is right.**
Antigravity is much closer to Claude than to Codex/OpenCode: T3 spawns one
`agy acp` process per session, with its working directory in the thread's
worktree, speaking ACP (JSON-RPC) over stdio. A wrapper script set as the
provider's `binaryPath` is accepted and exec'd exactly where the real `agy`
would be, the `--version`/`acp --help` probes and the ACP `initialize`
handshake all pass through Vajra with stdout untouched (measured below),
and a wrapper named `agy` passes T3's executable check. Two things block a
real session today, both on the Vajra side and both measured: there is no
Antigravity agent profile in Vajra, so (a) the profile directory T3 passes
as `GEMINI_HOME` — outside every project, holding the login, settings and
session state `agy` writes at startup — does not exist inside the view,
and (b) the balanced default's filtered environment drops `GEMINI_HOME`,
`AGY_*`, `BROWSER` and friends before `agy` ever sees them. `session/new`
then fails inside the sandbox with `language server failed to start: mkdir
…/profile: permission denied`, where the same request outside the sandbox
reaches the expected `Authentication required`. The fix is a Vajra
`antigravity` profile modelled on the Claude one (section 6); no T3 change
is needed for the wrapper route, though one small upstream wart is worth
an issue (section 6). A degraded route exists today (redirect the profile
into the project and grant it there) and is measured below, but it breaks
T3's host-side reading of the profile and copies a credential into the
worktree, so it is not recommended.

## Sources and method

- T3 Code is open source at `github.com/pingdotgg/t3code` (MIT). Every T3
  file:line below is from the public repository at tag `v0.1.15`
  (commit `4a68c84103da3859d8b363a009216590b1b795ed`), cloned shallowly
  into a scratch directory; paths are relative to the repository root.
- The newest tag at the time of writing is the nightly
  `v0.1.16-nightly.20261210.6017` (commit
  `ec48caeb715617e5f79e158d4563c27921c6e798`), also cloned shallowly. The
  Antigravity files were diffed against `v0.1.15`: `AntigravitySettings`
  and the spawn/probe code are unchanged in substance; the nightly adds an
  optional `--log-file <path under the profile>/antigravity-acp/log/…`
  argument when the profile's own MCP config names servers
  (`apps/server/src/provider/antigravityAuthSupport.ts:585,596` in the
  nightly, `logFile` threaded from
  `apps/server/src/provider/Drivers/AntigravityDriver.ts:664-682`), and
  leaves the `agy usage` home handling to the real `HOME` on some
  platforms. A pass-through wrapper is unaffected by either; the log file
  is one more reason the profile directory must be writable inside the
  sandbox.
- The installed desktop AppImage on this machine bundles version 0.1.15
  (the `"version": "0.1.15"` string in its `app.asar`); only file names
  and versions were looked at. No settings file (`~/.t3/userdata`,
  `~/.config/t3code-v2`) was opened, and no credential was read, copied
  or printed. Token *file names* below come from source.
- Vajra citations are to this repository at `aee10af`. The installed
  `~/.local/bin/vajra` launcher on this machine points at a checkout whose
  `dist/` is absent, so measurements used the build of this same commit in
  the main checkout (`node …/packages/vajra/dist/cli/index.js`).
- Measured, in a scratch project under `/tmp` with a throwaway fake
  profile (a `settings.json` naming `oauth-personal`, no token):
  `agy --version` and `agy acp --help` direct and through
  `vajra run --headless --no-notice --agent none`; an ACP `initialize`
  handshake and a `session/new` (no prompt, no model API call) direct and
  through Vajra, with the profile outside the project, inside the project
  without a write grant, and inside the project with one; and which
  environment variables survive Vajra's filtered and passthrough modes.
  `agy` on this machine reports version `1.5.28`.

## 1. How the Antigravity provider is implemented

It is a first-party ACP driver, not the generic ACP-registry driver and
not a bundled SDK: T3 spawns the `agy` CLI's ACP stdio server, one process
per session, and speaks the Agent Client Protocol to it over pipes.

The executable is resolved in this order
(`apps/server/src/provider/AntigravityInstallation.ts:892-918`):

1. **A custom `binaryPath`** from the instance settings, if set
   (`resolveOverride`, lines 817-845). A custom path takes precedence over
   everything, including the managed runtime (the driver even suppresses
   managed-runtime state when `binaryPath` is non-empty,
   `apps/server/src/provider/Drivers/AntigravityDriver.ts:496-499`).
2. **The `agy` found on PATH** (`resolvePath`, lines 847-890), probed for
   version/ACP support (section 3). Candidates whose basename is not
   `agy`/`antigravity` are skipped (`isAntigravityCli`, lines 186-190).
3. **A managed runtime T3 downloads itself**: Google's release asset
   unpacked under `<baseDir>/tools/antigravity-acp/<platform>-<arch>/`,
   executable named `antigravity` (`agy.exe` on Windows; lines 238-246),
   version-checked by a real ACP handshake at install time (lines
   962-1032). This is the "downloaded Antigravity runtime" the settings UI
   offers when no CLI is on PATH.

The per-session spawn is built in one place
(`buildAntigravityAcpSpawnInput`,
`apps/server/src/provider/antigravityAuthSupport.ts:575-600`):

```
<executable> acp --gemini-dir <profileDir> --app-data-dir antigravity-acp
```

- **cwd**: the thread's worktree. `prepareSpawn` takes the runtime's cwd
  and puts it in both the spawn input and the ACP session requests
  (`AntigravityDriver.ts:605-664`;
  `packages/provider-acp/src/server/AcpSessionRuntime.ts:2489-2522`).
- **env**: `extendEnv: false` — the given environment is complete
  (lines 598, and the comment at `AcpSessionRuntime.ts:106-109`). It is
  the instance environment (host env merged with the per-instance
  overrides, section 2) plus thread variables, then rewritten by
  `antigravityEnvironment` (`antigravityAuthSupport.ts:201-239`), which
  strips credential-shaped variables from the base and re-adds what the
  chosen auth method needs, then sets: `GEMINI_HOME=<profileDir>`,
  `AGY_ACP_FORCE_FILE_STORAGE=1`, `AGY_CLI_DISABLE_AUTO_UPDATE=true`,
  `BROWSER=<a node -e helper, section 5>`, `PYTHONUNBUFFERED=1`,
  `ELECTRON_RUN_AS_NODE=1`, a fake `SSH_CONNECTION` for
  `oauth-personal` (line 228-230), `SSL_CERT_FILE` pointing at a system
  CA bundle when none is set (lines 221-225, 241-266), and
  `GEMINI_API_KEY`/`GOOGLE_API_KEY` only for the API-key auth methods
  (lines 212-217).
- **stdio**: three pipes carrying newline JSON-RPC (ACP). The spawn goes
  through the same systemd user-scope wrap as every other agent
  (`agentScope.wrap`, `AcpSessionRuntime.ts:1523-1535`), with
  `forceKillAfter: "5 seconds"` (line 1569) and a scope-stop finalizer.
  No extra fds, sockets or ports are handed to `agy` by T3. Two stdout/
  stderr transforms sit in front of the protocol
  (`makeAntigravityAcpRuntime`,
  `apps/server/src/provider/acp/AntigravityAcpSupport.ts:115-157`):
  a line on stdout starting `Open the following link to authenticate the
  ACP server: ` is lifted out as an auth URL instead of reaching the
  protocol (`makeAntigravityStdoutTransform`,
  `antigravityAuthSupport.ts:673-737`), and stderr lines are scanned for
  that prefix or for the browser helper's marker (section 5); other
  stderr goes to a bounded tail used in error excerpts
  (`AcpSessionRuntime.ts:1747-1766`).
- **Protocol shape**: `initialize` (90 s startup timeout,
  `AcpSessionRuntime.ts:90,2341-2355`), then — eagerly, before opening
  the session — `authenticate` with the configured method id
  (`authenticateEagerly: true`,
  `apps/server/src/provider/acp/AntigravityAcpSupport.ts:126`;
  `AcpSessionRuntime.ts:2530-2541`), then `session/new`/`session/resume`
  with `cwd` and the MCP servers (lines 2480-2525). Client capabilities
  advertise `fs.readTextFile` (served by T3, section 4) and
  `terminal: false` (lines 137-142), so `agy` still runs its own tools
  (including its terminal tool) itself; only file *reads* it chooses to
  delegate come back over ACP. Measured here, `agy` 1.5.28 answers
  `initialize` with `agentInfo.name` "Antigravity ACP Server",
  `mcpCapabilities.http: true`, session resume/list/additionalDirectories
  capabilities, and the four auth methods — matching what T3's managed
  validation expects (lines 1003-1011).

One process per session, not per provider instance: the orchestration
adapter's `makeRuntime` builds a fresh ACP runtime (and process) for each
thread session in its own forked scope
(`apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts:169-184`),
on top of the generic ACP adapter. Auxiliary runtimes (model refresh,
sign-in, text generation) spawn short-lived processes the same way with a
temporary or caller cwd (section 4). Inside `agy`, a session may in turn
start its own internal language-server worker — visible in its stderr
(`launcher.go: Language server exited with error: …`, measured below);
that worker is `agy`'s child and inherits whatever confinement `agy`
itself runs under, which is exactly what a wrapper provides.

## 2. Per-instance executable, arguments and environment settings

`AntigravitySettings`
(`packages/contracts/src/settings.ts:923-995`) has `authMethod`,
`apiKey`, `gcpProject`, `gcpLocation`, `binaryPath` and `customModels`.
There is **no `launchArgs`** field — the only knobs are:

| Setting | Effect |
|---------|--------|
| `binaryPath` (line 981-988) | "Custom ACP executable. Leave empty to select automatically." Default `""` (auto-select, section 1). `clearWhenEmpty: "persist"` in the form. |
| `authMethod` / `apiKey` / `gcpProject` / `gcpLocation` (lines 929-980) | Which credential source `agy` is told to use (section 5). `apiKey` is a stored secret. |
| per-instance `environment` | The generic `{name, value, sensitive}` array on every `ProviderInstanceConfig`, merged over the host env at spawn (see t3-integration.md section 1). Thread variables are merged on top per session (`AntigravityDriver.ts:727-733`). |

The shipped default instance is **disabled** (`enabled` defaults to
`false`, line 925-928; the driver is in the disabled-by-default list at
line 1965), and multiple instances are supported
(`AntigravityDriver.ts:386`). Settings are stored the same way as every
provider's: `providerInstances.<instanceId>.config` in
`<stateDir>/settings.json` (schema only; the file was not read here).
The settings form is schema-generated like the others, so `binaryPath`
renders as a text input with placeholder "Automatic"
(`apps/web/src/components/settings/ProviderSettingsForm.tsx`, cited in
t3-integration.md); pointing Antigravity at a wrapper is typing the
wrapper's path there. `~` in the path is expanded
(`expandHomePath`, `AntigravityInstallation.ts:896`).

Two acceptance checks matter for a wrapper, and both are in the override
resolver (lines 791-845):

- **It must be an executable file** (`executableFile`, lines 320-331:
  a regular file with any execute bit, off Windows).
- **Its basename must be `agy` or `antigravity`** (optionally `.exe`/
  `.cmd`/`.bat`), checked against the candidate path *or* its real path
  (`isAntigravityCli`, lines 186-190; applied at lines 802 and 828). A
  wrapper at `~/.local/bin/vajra-agy` is rejected with "The custom
  Antigravity executable is missing or not executable, or it is not the
  agy CLI" (line 812); the same script named `agy` in its own directory
  passes. There is no content, size or version check on the override
  path — `resolveOverride` returns `version: null` without probing
  (lines 803-808), so this basename check is the only gate.

Because there is no `launchArgs`, anything Vajra-specific (flags, the
real `agy`'s absolute path) must be baked into the wrapper script itself
— which is also where a wrapper can rewrite arguments if it must
(section 6).

## 3. Probes: what T3 runs on the executable besides sessions

Everything T3 runs through the configured executable, and what a wrapper
must survive:

| Spawn | When | cwd / env | Stdout contract |
|-------|------|-----------|-----------------|
| `<exe> --version` then `<exe> acp --help` (`probeExternalVersion`, `AntigravityInstallation.ts:670-724`) | Only for a **PATH** `agy` (empty `binaryPath`); cached in `tools/antigravity-local-probe.json` keyed by fingerprint+env hash. **Not run for a custom `binaryPath`.** | Server process cwd (no cwd set, lines 631-641); instance env plus `AGY_CLI_DISABLE_AUTO_UPDATE=true`; stdin ignored, **stderr ignored**, 5 s timeout each (lines 636-657) | `--version` stdout must be exactly one parseable version (`^(v\|agy_acp_server_)?\d+\.\d+\.\d+…`, lines 192-195); `acp --help` stdout is drained and discarded — only exit 0 within the timeout counts (lines 642-654, 706-716). A failed/slow probe does not block the PATH candidate; it falls back to unversioned (lines 859-869). |
| ACP `initialize` handshake (`AntigravityDriver.ts:747`) | Every session start, model refresh, sign-in and validation | Thread/temp cwd; full session env (section 1) | Pure JSON-RPC. The reply's `agentInfo.version` is checked: withdrawn versions refused, and versions below 1.5.1 refused with "only serves allowlisted editors, not T3 Code" (`runtimeIncompatibility`, lines 667-692; `antigravityServesT3Code`, `AntigravityAcpSupport.ts:89-93`). |
| `<exe> acp … --login` (`codeLogin`, `AntigravityDriver.ts:825-898`) | `oauth-personal` sign-in only | Fresh temp cwd; session env minus `DISPLAY`/`WAYLAND_DISPLAY` (lines 829-856) | Must print the `https://accounts.google.com/…` link as a line on **stdout** (lines 871-875), read a pasted code on stdin, exit 0. |
| `<exe> usage --json` (`antigravityUsageLimits.ts:173-193`) | Quota probe, when a token file exists | cwd = `<profile>/usage-home`, `HOME` set there (lines 135, 172-183) | JSON on stdout; stderr scanned for "please sign in". |
| `<exe> update` | Only offered for a PATH install whose real path is the official standalone `~/.local/bin/agy` and is writable and not a launcher (`AntigravityDriver.ts:172-291`); a wrapper/custom path is manual-only (lines 204-205, 535) | Instance env | — |

So for the wrapper route (custom `binaryPath`), T3 never runs
`--version` on the wrapper at all in `v0.1.15`: the first contact is the
ACP handshake, whose version check happens on the *reply*, not on a
probe. If instead the wrapper is put on PATH as `agy` with `binaryPath`
left empty, the probes above run through it — with cwd inherited from
the T3 server process, which for Vajra means "project = wherever the T3
server was started", usually `$HOME` or wherever the desktop app was
launched from. Measured here, both probes pass through
`vajra run --headless --no-notice --agent none` anyway (`--version`
stdout exactly `1.5.28`, exit 0; `acp --help` exit 0), so even that
route degrades gracefully — but the per-instance `binaryPath` route is
the clean one and avoids sandboxed probes entirely.

**Stdout/stderr contract for a confining wrapper** (the same as for
Claude, plus ACP specifics):

- Nothing on stdout except the real `agy`'s own output. Vajra already
  guarantees this: its messages go to stderr (measured: the headless
  status line and `env: filtered` line appear on stderr only, stdout is
  byte-identical `1.5.28\n`).
- Stderr noise is acceptable: T3 drains it into a bounded tail for error
  excerpts and scans it for auth URLs (section 1). One measured caveat:
  `agy` itself logs `Failed to redirect ACP output to log file: … mkdir
  …/profile: permission denied` on stderr when its log directory is
  missing — noisy but non-fatal at `initialize`; fatal only later, at
  `session/new` (section 6).
- Exit codes, signals and fd inheritance must pass through: the wrapper
  must `exec` (not fork-and-wait in a way that eats signals), because T3
  kills by pid/process-group and scope unit (section 1).
- argv must pass through unmodified in general — including `--login`
  appended after the ACP args (line 846) and, on the nightly, `--log-file`
  — or be rewritten deliberately (section 6's degraded route).

## 4. Process model, working directory, and needs outside the worktree

Per-thread process, like Claude and unlike Codex/OpenCode: each thread
session gets its own `agy acp` process with **cwd = the thread's
worktree** (the ACP `session/new` also carries that cwd), so "project =
cwd" is the right project for the session process. The exceptions are
the auxiliary spawns, whose cwd is a scratch directory *by design*:

| Spawn | cwd | Why project≠cwd is fine there |
|-------|-----|-------------------------------|
| Session (thread) | Thread worktree | — |
| Model refresh / sign-in disposable runtime (`makeDisposableRuntime`, `AntigravityDriver.ts:779-821`) | `t3-antigravity-setup-*` temp dir | Opens no project files; needs only the profile (auth, models). |
| `--login` sign-in (line 829-840) | `t3-antigravity-login-*` temp dir | Same. |
| `usage --json` probe | `<profile>/usage-home` | Reads the copied token there. |
| Health probe (section 3) | Server cwd | `--version`/`acp --help` only. |

This table is the argument for granting rights by *profile* (agent
state, project-independent, like Claude's `~/.claude`) rather than by
project: a grant keyed on cwd would give the sign-in and refresh
processes an empty temp project and still miss the profile.

What `agy` needs from outside the worktree:

- **Its profile directory** (`GEMINI_HOME`), per *instance*, not per
  thread: `<stateDir>/providers/antigravity/<sha256(instanceId)>`
  (`resolveAntigravityInstanceDirectories`,
  `antigravityAuthSupport.ts:184-195`), i.e. under `~/.t3/userdata` for
  the desktop app. `agy` reads/writes under
  `<profile>/antigravity-acp/`: `settings.json` (written by T3, section
  5), the token files (section 5), `conversations/<sessionId>.db`,
  `brain/…` transcripts and subagent state (which T3 itself host-reads
  for turn outcomes and subagent projection,
  `apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts:367-406`),
  `tmp/`, logs and crash dumps. Measured: without write access here,
  `session/new` never starts its internal language server (section 6).
  Concurrent threads of one instance therefore share one profile —
  the same shape as concurrent Claude threads sharing `~/.claude`
  (t3-integration.md "Unknowns").
- **T3's MCP endpoint over loopback HTTP.** The flavor sets
  `mcpOverHttp: true` (`AntigravityAdapterV2.ts:282`); T3 registers the
  `t3-code` MCP server as `{type: "http", url: session.endpoint,
  headers: [Authorization]}` (`packages/provider-acp/src/server/adapter.ts:1325-1341`)
  and hands it to `agy` in `session/new`, allowed even though some
  runtimes don't advertise HTTP MCP (`acceptsUnadvertisedHttpMcp`,
  `AntigravityAcpSupport.ts:130`). `agy` must open a loopback TCP
  connection to the T3 server: fine in Vajra's open network mode (host
  namespace shared), broken in restricted mode, same as Claude/Codex/
  OpenCode (t3-integration.md section 3). The user's own MCP servers
  reach `agy` the same way (HTTP gateway or a stdio bridge process
  `agy` spawns inside the sandbox).
- **The user's browser, via T3, not via `agy`.** For OAuth sign-in,
  `agy` is given a fake `BROWSER` (a `node -e` helper T3 pre-verifies,
  `antigravityAuthSupport.ts:476-541`); if `agy` runs it, the helper
  writes the authorization URL to stderr and exits 0, and T3 surfaces
  the URL in its UI and forwards the loopback OAuth callback itself
  (section 5). Inside a sandbox the helper needs only a readable node
  binary (PATH directories are granted read-only) — reasoned from
  source, not measured end-to-end.
- **Host-served file reads.** Because the flavor advertises
  `fs.readTextFile` with `clientFileReads: true`
  (`AntigravityAdapterV2.ts:180,336-345`), reads `agy` delegates over
  ACP are served by T3 from the cwd, extra roots and the attachments
  directory (lines 164-168). Those reads therefore bypass the sandbox
  view deliberately (T3's own policy decides them) — a confinement
  note, not a blocker. `agy`'s native tools (terminal, edits) run in
  its own process tree inside the sandbox and see only the view.
  Extra roots are sent as ACP `additionalDirectories` only when the
  agent advertises the capability — measured `agy` 1.5.28 does — so
  other workspace folders are named to `agy` but absent from the view
  for its native tools.
- **Network beyond loopback**: Google's API endpoints (the bundled
  steady state of any session) and, per T3's managed-validation error
  text, working IPv6 sockets (`AntigravityInstallation.ts:1025-1026`).
  Both are host-namespace properties: open mode keeps them, restricted
  mode does not (and restricted mode already breaks the MCP loopback).
- **Symlinked user config.** Before each spawn T3 links the user's real
  `~/.gemini` files into the profile — `AGENTS.md`, `GEMINI.md`,
  `config/skills.json`, `config/mcp_config.json` and the skill
  directories (`linkAntigravityUserConfig`,
  `antigravityAuthSupport.ts:310-385`). Inside a view where the profile
  is granted but `~/.gemini` is not, those symlinks dangle; the files
  are small and user-authored, and a future Vajra profile should grant
  exactly those named files read-only (section 6). Not measured.

## 5. Authentication: where the login lives and how T3 detects it

Three credential sources, selected by `authMethod`
(`settings.ts:908-918`): `oauth-personal` (Google account),
`oauth-business` (Gemini Enterprise; needs `gcpProject`+`gcpLocation`),
`gemini-api-key`, and `agent-platform` (Vertex; API key or GCP pair).
The health check (`probe`, `AntigravityDriver.ts:948-1063`) does **not**
check sign-in at all — it verifies installation/version only and
returns a static `oauth-personal` auth method (line 1056); the web UI
says as much ("Antigravity's local health check verifies installation,
not Google sign-in", `apps/web/src/components/settings/providerStatus.ts:39-41`).

Where state lives (names only, from source; nothing was read on this
machine):

- `<profileDir>/antigravity-acp/settings.json` — written by T3 before
  every spawn, holding only `{auth: {type: <authMethod>}, gcp?: {…}}`,
  never a credential (`antigravityAuthSupport.ts:145-154,561-567`).
- `<profileDir>/antigravity-acp/acp_token.json` — the ACP token path T3
  records (`AntigravityProfile.tokenPath`, lines 88, 499).
- `<profileDir>/antigravity-acp/antigravity-oauth-token` — the file the
  usage probe checks for existence and copies into a scratch home
  before running `agy usage --json`
  (`antigravityUsageLimits.ts:134-171`).
- For API-key methods, no file: the key is injected as `GEMINI_API_KEY`
  / `GOOGLE_API_KEY` in the session env (section 1).

How T3 detects login: by trying. Every session start runs
`initialize` + eager `authenticate` + `session/new`
(`AcpSessionRuntime.ts:2530-2548`); if `agy` answers with the
sign-in-required errors (ACP request error `-32000`, or `-32603`
beginning "No browser is available here", or the transport error T3
itself raises when the auth URL arrives with no flow to show it in),
T3 marks the instance unauthenticated and offers sign-in
(`isAntigravitySignInRequiredError`,
`antigravityAuthSupport.ts:169-176`;
`AntigravityDriver.ts:767-775`). Measured here with an empty fake
profile: `session/new` → `-32000 Authentication required`, exactly the
response T3's sign-in flow is built around.

Sign-in itself has two routes, both through the same configured
executable (so both go through a wrapper):

1. **ACP `authenticate` + browser helper** (default; also the only
   route for `oauth-business`): `agy` runs `$BROWSER <auth-url>`; T3's
   helper instead writes the URL to stderr and exits, T3 parses it
   (loopback `redirect_uri` on a port ≥ 1024, or the code-flow URI,
   `antigravityAuthSupport.ts:605-644`), shows it, listens for the
   callback on that loopback port itself and forwards it into the ACP
   session (`apps/server/src/provider/antigravityCallback.ts`; flow in
   `apps/server/src/provider/AntigravityAuth.ts`). The browser and the
   callback listener are host-side T3 machinery; the sandbox is not
   involved except that the node helper must be runnable by `agy`.
2. **`agy acp … --login`** (only `oauth-personal`, and only when the
   ACP route is not used): a plain subprocess in a temp cwd with
   `DISPLAY`/`WAYLAND_DISPLAY` removed so `agy` prints the Google link
   on stdout instead of opening a browser; the user pastes the code
   back on stdin (`AntigravityDriver.ts:823-898`). A wrapper sees this
   as the ordinary ACP argv plus `--login` and a temp cwd — with a
   profile-based Vajra grant that is exactly the environment it needs.

## 6. Verdict: the wrapper route, what breaks, and what to change

**Can `agy` confined by a Vajra wrapper work for T3's Antigravity
provider today? Not quite — one Vajra feature is missing. With it, no
T3 change is needed.**

The wrapper, assuming the Vajra profile of section 6.1 exists:

```sh
#!/bin/sh
# ~/.local/bin/vajra-agy/agy  (basename must stay "agy", section 2)
exec "$HOME/.local/bin/vajra" run --headless --no-notice \
  --agent antigravity -- "$HOME/.local/bin/agy" "$@"
```

Point the instance's `binaryPath` (Settings → Antigravity → Binary path)
at that script. `--headless` keeps stdout pure and disables the panel/
restart loop (the restart would relaunch `agy` with Vajra's own resume
argv and lose T3's ACP argv — same hazard as Claude,
t3-integration.md section 6.2); `--no-notice` keeps argv exactly T3's
(Vajra has no `agy` notice launcher). The real `agy` is named by
absolute path so the sandbox's PATH — where the wrapper's own directory
may also appear — cannot recurse into the wrapper. Verified parts of
this today, without the profile: the script shape is accepted by every
check in the launch path (executable file; basename `agy`; scope wrap
execs it directly), `--version`/`acp --help` pass through with clean
stdout (measured), and the ACP `initialize` handshake completes
through Vajra with the profile directory denied (its log-mkdir failure
is stderr noise at that stage).

### 6.1 What Vajra must add: an `antigravity` agent profile

Measured today at `aee10af` (`--agent antigravity` is rejected:
"expected claude, opencode, codex, all or none"), and with
`--agent none` under the balanced default:

- the filtered env keeps 11 of ~100 variables and drops `GEMINI_HOME`,
  `AGY_*`, `BROWSER`, `SSL_CERT_FILE`, `SSH_CONNECTION` (measured with
  `env | grep` inside the sandbox; all survive under an explicit
  passthrough policy, again measured);
- the profile directory does not exist in the view at all
  (`touch …/profile/WRITE_TEST` → "No such file or directory");
- consequence, measured: `initialize` succeeds, then `session/new`
  fails with `-32603 Failed to start Antigravity: language server
  failed to start: mkdir <profile>: permission denied` — where the
  identical direct run returns `-32000 Authentication required`.
  In T3's UI that `-32603` reads as "authenticated, but could not
  initialize a session" (`AntigravityAuth.ts:168-170`), which would
  send the user debugging the wrong thing.

The profile, modelled on Claude's (`packages/vajra/src/guard/agents.ts:90-105`,
including its `CLAUDE_CONFIG_DIR` absolute-override handling at lines
92-100):

- `name: 'antigravity'`, `commands: ['agy', 'antigravity']`.
- `write`: the `GEMINI_HOME` override when it is absolute (T3 always
  sets it, per instance), else `~/.gemini/antigravity-cli` — the
  directory `agy` uses for its own CLI state when run standalone
  (`--app-data-dir` default `antigravity-cli`, measured in
  `agy acp --help`). Grant the directory, never `~/.gemini` itself.
  Because the grant is project-independent, the temp-cwd auxiliary
  spawns (sign-in, refresh, usage; section 4) are covered too.
- `read`: the named user-config files the profile symlinks point to
  (section 4): `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`,
  `~/.gemini/config/skills.json`, `~/.gemini/config/mcp_config.json`
  and the two skill directories, when they exist. (Alternative: T3
  could copy instead of symlink, as it already does on Windows,
  `antigravityAuthSupport.ts:326-335` — but the profile grant is
  Vajra's to give.)
- `env` patterns: `GEMINI_HOME`, `GEMINI_*`, `AGY_*`, `BROWSER`,
  `SSL_CERT_FILE`, `SSL_CERT_DIR`, `PYTHONUNBUFFERED`,
  `ELECTRON_RUN_AS_NODE`, `SSH_CONNECTION`, `GOOGLE_*`, and T3's own
  session variables that ride the thread env (`T3CODE_THREAD_ID`,
  `T3_ACP_MCP_*`), so the balanced filtered default stops stripping
  the launch. Secret-looking names are still named in Vajra's warning
  lines; nothing about values changes.
- State creation: `createAgentState` must not need to create the T3
  profile (T3 creates it `0700` before every spawn,
  `antigravityAuthSupport.ts:543-560`); the profile entry should be
  grant-if-exists like the others.

With a passthrough-env `.vajra.json` *and* a writable profile, this
note measured the full startup sequence reaching the same
`-32000 Authentication required` as the unsandboxed run (section 6.2's
degraded route is exactly that experiment with the profile relocated
into the project). That is the proof that the profile is the only
missing piece for session start; a real signed-in session was not run
(no prompt was sent to any model API).

### 6.2 The degraded route available today (not recommended)

Today, without new Vajra code, a session can be made to *start*:
a wrapper that rewrites `--gemini-dir` to a directory inside the
project, plus a committed `.vajra.json` granting that directory
`write` and `env.mode: "passthrough"` (measured: `session/new` then
returns `-32000 Authentication required`, identical to direct).
Why not to ship it:

- T3 host-reads the session files (`conversations/*.db`, `brain/…`
  transcripts, turn outcomes, subagent state) from its own profile
  path (section 4); a relocated profile silently empties those
  features. The usage probe's token-file check (section 5) likewise
  looks in the T3 profile and would report "sign in" forever.
- The login (token) would live inside the worktree, in a directory
  the sandboxed agent may write — i.e. the agent can read its own
  credential, and every worktree of the project gets its own copy of
  the sign-in (the wrapper would have to re-seed `settings.json`
  per launch, by copying host files into the project).
- It only works for sessions in projects whose committed policy
  carries the grant; sign-in/refresh temp-cwd spawns get a temp
  project with no grant and fail.

It proves feasibility; it is not a product shape.

### 6.3 What still breaks with the profile in place

- **Restricted networking**: breaks twice — `agy` cannot reach T3's
  loopback MCP endpoint, and cannot reach Google (or rely on host
  IPv6). Open mode is required, as for every other provider.
- **Attachments and extra roots for `agy`'s native tools**: reads T3
  serves over ACP work; `agy`'s own terminal trying to open
  `~/.t3/userdata/attachments/…` or an extra-root path finds nothing
  in the view (same class as Claude's `--add-dir` attachments gap).
  A narrow read-only grant mechanism (t3-integration.md section 6.4,
  still unbuilt) would cover it.
- **Host-served reads bypass the view by design** (section 4): if the
  product requirement is "the agent can read nothing T3 doesn't also
  sandbox", Antigravity's `fs.readTextFile` delegation is a T3-side
  decision to revisit, not a wrapper problem.
- **Updates**: a custom-path wrapper is manual-only for maintenance
  (section 3) — T3 will not offer to run `agy update` through it.
  Correct behaviour, worth one line in any user docs.
- **Managed-runtime users** (empty `binaryPath`, no PATH `agy`): the
  wrapper route requires setting `binaryPath`; the downloaded runtime
  is then bypassed entirely, which is fine but should be said out
  loud in setup docs.
- **Concurrent threads** share the instance profile (section 4);
  whether `agy` tolerates parallel writers to its token/conversation
  files was not investigated (same open question as Claude's
  `~/.claude.json`).

### 6.4 The upstream T3 issue worth filing

Concise draft:

> **Custom Antigravity `binaryPath` rejects wrapper scripts not named
> `agy`/`antigravity`.** `isAntigravityCli`
> (`AntigravityInstallation.ts`) requires the configured executable's
> basename to be `agy` or `antigravity`. Users who run the CLI behind a
> launcher (e.g. a sandbox wrapper at `~/.local/bin/vajra-agy`) get
> "or it is not the agy CLI" even though the ACP handshake would verify
> the real binary's identity and version anyway (as it already does for
> custom paths, which skip the `--version` probe). Please accept any
> executable file as a custom `binaryPath` and let the handshake judge,
> or document the naming requirement next to the Binary path setting.

No other T3 change is needed for the wrapper route: per-session
processes, worktree cwd, scope-wrapped exec, and pass-through argv are
all already the shape a confining wrapper needs (the nightly's
`--log-file` addition is pass-through-safe).

## 7. Comparison with the Claude provider

| | Claude (`claudeAgent`) | Antigravity (`antigravity`) |
|---|---|---|
| Process model | One CLI process per thread, cwd = worktree, via the Agent SDK's stream-json argv (t3-integration.md section 2) | One `agy acp` process per session, cwd = worktree, ACP JSON-RPC over stdio (section 1) |
| Executable setting | `binaryPath` (default `claude`) **plus** `launchArgs` | `binaryPath` only (default auto-select; PATH `agy` or managed download); no `launchArgs` — wrapper script must bake everything in |
| Executable acceptance | Any executable file; basename unchecked | Basename must be `agy`/`antigravity` (candidate or real path); executable file |
| Probes on the binary | `--version` (20 s) + SDK capabilities probe, through the configured binary | None for a custom path; `--version` + `acp --help` (5 s each) only for PATH auto-select; version judged from the ACP `initialize` reply (≥ 1.5.1) |
| Vajra profile today | Exists (`agents.ts:90-105`), incl. `CLAUDE_CONFIG_DIR` override — the wrapper route is demoable now modulo the known gaps in t3-integration.md section 6 | Does not exist — the blocker in section 6.1 |
| State location | `~/.claude` (+ `~/.claude.json`), granted by the profile | T3-owned profile under `~/.t3/userdata/providers/antigravity/<hash>`, passed as `GEMINI_HOME`/`--gemini-dir`; must be granted writable, per instance |
| Env sensitivity | Instance env + SDK additions; filtered-env gaps are survivable | Launch *depends* on env (`GEMINI_HOME`, `BROWSER` helper, `AGY_*`, fake `SSH_CONNECTION`, CA bundle); filtered env breaks it outright |
| Control channel | stream-json stdio incl. `--permission-prompt-tool=stdio` | ACP stdio incl. `session/request_permission`; auth URLs lifted from stdout/stderr lines |
| T3's own tools | HTTP MCP on loopback (`t3-code`) | HTTP MCP on loopback (`t3-code`), `acceptsUnadvertisedHttpMcp` — same open-mode requirement |
| File reads | Agent reads the filesystem itself (`--add-dir` cwd + attachments) | Mixed: delegated reads served by T3 (cwd/extra/attachments), native tools read the view |
| Auth | `~/.claude` login detected by the SDK/CLI | ACP `authenticate` (+ browser-helper capture / `--login` subprocess); health check deliberately does not test sign-in |
| Extra fds | T3's group-watch shell uses fd 3/4, closed before exec | None (three pipes; systemd scope outside) |
| Git in linked worktree | Read-only git works at `aee10af` (t3-integration.md section 6.1) | Same Vajra view, same result |

**Demo order recommendation: Claude first.** It needs no new Vajra
code — profile, headless mode, `--project`, notice opt-out and
linked-worktree read-only git are all in — and its remaining gaps
(attachments grant, restricted-mode loopback) are shared with
Antigravity. Antigravity becomes the second demo once the profile in
section 6.1 lands; its per-session process model is equally suitable,
and its env/profile demands are the only real delta. Codex and
OpenCode remain blocked on T3's shared-server model regardless.

## Unknowns

- **A real signed-in Antigravity session inside Vajra.** Not run: no
  prompt was sent and no credential was used. The decisive test mirrors
  t3-integration.md's: build the section 6.1 profile, point a throwaway
  T3 instance's `binaryPath` at the wrapper, sign in (ACP `authenticate`
  with the stderr browser-marker capture, and separately `--login`),
  open one thread in a scratch repo, and observe boot, a tool call, an
  MCP `t3-code` call, `git status`, and thread stop.
- **The `BROWSER` helper inside the view.** Reasoned (section 4) that
  the node binary is reachable via PATH grants; whether `agy`'s bundled
  Python finds and runs it under Vajra's filtered env (once the profile
  patterns exist) is unmeasured.
- **Symlinked user config** (section 4): whether dangling
  `~/.gemini` symlinks inside the granted profile degrade `agy`
  silently (missing rules/skills) or noisily.
- **`agy`'s internal language-server worker** under confinement: seen
  only in stderr during the measured failure. Its file/network needs
  beyond the profile dir (temp dirs, sockets) were not traced; it runs
  as `agy`'s child, so the view applies, but its scratch space may want
  the private `TMPDIR` Vajra provides.
- **Concurrent sessions on one profile** (section 4) and **token
  refresh races** between T3's usage probe (which copies the token
  host-side) and live sessions.
- **Nightly drift**: the `v0.1.16-nightly.20261210.6017` diff was read
  for the files cited, not exhaustively; the `--log-file` argument and
  usage-home change are noted where they touch the wrapper contract.
- **The managed runtime under a wrapper**: if `binaryPath` is empty and
  T3 falls back to its downloaded runtime in some environment, a
  PATH-placed wrapper named `agy` competes with it by the resolution
  order in section 1; not exercised here (this machine has a real PATH
  `agy` 1.5.28).
