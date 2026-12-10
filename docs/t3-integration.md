# Putting Vajra in front of the agents T3 Code starts

Can Vajra be placed in front of the Claude, Codex and OpenCode processes that
T3 Code launches, with as little change to T3 Code as possible? This document
answers that from the T3 Code source code, and from running Vajra itself on
this machine. It is a research note: nothing here changes either program.

**Verdict, up front: no, not today as a drop-in for all three agents.**
Claude is close: a wrapper script as the provider's binary path works in
principle, and a Claude thread already runs with its working directory in the
thread's worktree, which is exactly the project Vajra would confine it to.
But with today's Vajra, `git` inside a T3-linked worktree fails, the control
page panel always starts, and an "apply rules" restart would relaunch Claude
with the wrong arguments. Codex and OpenCode are blocked harder: T3 runs one
shared Codex app-server and one shared OpenCode server per provider instance,
started in the T3 server's own working directory, and gives them the thread's
directory later, over the RPC/HTTP protocol. A sandbox built around the
server process's directory is the wrong project for every thread. Section 5
ranks the options; section 6 lists the Vajra changes that would make the
wrapper route clean.

*Update (2026-12-11): since this note was written, `vajra wrappers` gained working Claude and Antigravity wrappers, the OpenCode broker ships, headless mode exists, the network is restricted by default, loopback ports can be forwarded into and out of a restricted shell (so T3's MCP endpoint is reachable), and git — read-only and commit mode — works in linked worktrees. Codex is still not confined. The verdict above, sections 1–4 and the measurements in section 6 remain the record as measured at the time; "One-command setup" and "OpenCode per thread" in section 5, "Lifecycle" and "End-to-end check" describe what works now.*

## Sources and method

- T3 Code is open source at `github.com/pingdotgg/t3code` (MIT). The desktop
  AppImage on this machine bundles version 0.1.15 (`package.json` in the
  extracted `app.asar`: `"name": "t3code", "version": "0.1.15"`).
- Every T3 file:line below is from the public repository at tag `v0.1.15`
  (commit `4a68c841`), the release the installed AppImage was built from.
  Paths are relative to the repository root. Where the installed binary's
  bundled SDK mattered, that is said explicitly.
- The bundled `app.asar` was extracted read-only into a scratch directory
  with `npx @electron/asar extract` and used only to confirm versions and
  SDK behaviour. Process arguments were read from `/proc/<pid>/cmdline` and
  cwd links of the already-running agents. No settings file was opened; the
  settings structure below comes from the schema definitions in source.
  No T3 file or setting was modified, and no agent was started, stopped or
  sent a prompt.
- Vajra citations are to this repository at `652a3e5`. Three behaviours were
  also measured by building Vajra in a scratch worktree and running
  `--version` probes and a `git status` through it (section 6).

## 1. Can a user configure the binary, extra arguments and environment per provider?

Yes, per provider *instance*. T3 Code supports several instances of one
provider (`ProviderInstanceConfigMap`, `packages/contracts/src/settings.ts:1672`),
each with its own driver config and environment. The default enabled
instances are `codex` and `claudeAgent`
(`packages/contracts/src/settings.ts:1970-1971`); OpenCode's default instance
ships disabled (`packages/provider-opencode/src/settings.ts:15-18`).

### The setting names

All three providers expose a **binary path** field, in the UI form and in the
stored config:

| Provider | Field | Default | Source |
|----------|-------|---------|--------|
| Claude (`claudeAgent`) | `binaryPath` | `claude` | `packages/contracts/src/settings.ts:843-849` |
| Codex | `binaryPath` | `codex` | `packages/contracts/src/settings.ts:767-773` |
| OpenCode | `binaryPath` | `opencode` | `packages/provider-opencode/src/settings.ts:19-28` |

The schema is a trimmed string that falls back to the bare name when empty
(`makeBinaryPathSetting`, `packages/contracts/src/settings.ts:669-679`); there
is no check that the value names a particular program, contains no spaces
beyond trimming, or ends in a particular suffix (on Linux; Windows shim
handling is a separate path, `apps/server/src/provider/Drivers/ClaudeExecutable.ts:67-72`,
which returns the configured path unchanged off Windows).

**Extra arguments** exist for Claude and Codex, as a free-form string tokenised
before launch:

- Claude `launchArgs` — "Additional CLI arguments passed on session start"
  (`packages/contracts/src/settings.ts:863-873`). The adapter parses them,
  folds some flags (such as `--add-dir` and `--append-system-prompt`) into SDK
  options, and passes the rest as extra CLI arguments
  (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:2727,2733-2740,2899-2906`).
- Codex `launchArgs` — "Additional CLI arguments passed to codex app-server on
  session start" (`packages/contracts/src/settings.ts:797-803`), applied by
  `codexAppServerArgs` (`apps/server/src/provider/codexLaunchArgs.ts:19-28`).
  A `T3CODE_CODEX_LAUNCH_ARGS` environment variable overrides the setting
  (`apps/server/src/provider/codexLaunchArgs.ts:4-12`).
- OpenCode has **no** launch-arguments field; its settings are `binaryPath`,
  `serverUrl` and `serverPassword` only
  (`packages/provider-opencode/src/settings.ts:13-61`). Anything extra must be
  baked into the wrapper script itself (see below), which is fine.

**Environment variables** are per instance, not per provider schema: every
`ProviderInstanceConfig` carries an optional `environment` array of
`{name, value, sensitive}` entries
(`packages/contracts/src/providerInstance.ts:32-46,79-87`). At spawn time they
are merged over the host environment after AppImage variables are stripped
(`packages/provider-core/src/server/instanceEnvironment.ts`, `mergeProviderInstanceEnvironment`).
Values may be secret references resolved by the server.

### Where they are stored

Settings live in one JSON file: `<stateDir>/settings.json`, where the state
dir is `<baseDir>/userdata` (`apps/server/src/config.ts:153-166`). The desktop
app's base dir is `~/.t3` (`apps/desktop/src/app/DesktopStatePaths.ts:19`), so
the file is `~/.t3/userdata/settings.json`. Its structure, from the schema:
`providerInstances` is a record keyed by instance id, each entry
`{driver, displayName?, environment?, enabled?, config}` where `config` is the
driver's own settings object (`binaryPath`, `launchArgs`, `homePath`, …)
(`packages/contracts/src/providerInstance.ts:79-88`;
`packages/contracts/src/settings.ts:1672`). Per-project overrides exist but
only carry `enabled` per instance (`packages/contracts/src/settings.ts:1274-1277`),
so binary/args/environment are environment-wide per instance, not per project.
(Section 1's file was not read on this machine; this is the schema.)

### Does the UI expose them?

Yes. The provider settings form is generated from the schema annotations:
fields without `providerSettingsForm: {hidden: true}` render as text inputs
with their annotated title/description
(`apps/web/src/components/settings/ProviderSettingsForm.tsx:327-342`), and
`binaryPath`, `launchArgs` and the home-path fields are not hidden
(`packages/contracts/src/settings.ts:767-810,843-903`). The per-instance
environment variables have their own editor in the instance card
(`apps/web/src/components/settings/ProviderInstanceCard.tsx`).

### Would a wrapper script be accepted as the "binary"?

Yes, subject to being an executable file. On Linux the spawn resolver is a
pass-through: `resolveSpawnCommand` returns `{command, args}` unchanged off
Windows/macOS-git (`packages/shared/src/shell.ts:1332-1334`). The agent-scope
wrapper resolves the command through PATH lookup to anchor it for systemd,
and if resolution fails it still returns the command unchanged rather than
refusing (`apps/server/src/process/agentScope.ts:498-501`); resolution itself
only checks "is an executable file" (`packages/shared/src/shell.ts:892-909`).
Nothing checks the basename. A script such as
`$HOME/.local/bin/vajra-claude` with a shebang and the executable bit,
exec'ing `vajra run --no-browser --agent claude -- claude "$@"`, satisfies
every check in the launch path. The probes are the only other consumers:

- **Claude** runs `<binaryPath> --version` for its health check, with a 20 s
  timeout (`apps/server/src/provider/ClaudeProvider.ts:707-717`,
  `CLAUDE_VERSION_CHECK_TIMEOUT_MS` at line 230), and a fuller SDK
  capabilities probe in a workspace cwd with a 25 s timeout
  (`probeClaudeCapabilities`, lines 509-537). Both go through the configured
  binary, so both would run sandboxed — which is correct, provided the probe
  cwd exists and the startup latency fits (section 6).
- **Codex** runs `<binaryPath> --version` only as a fallback when the user's
  launch arguments contain `--strict-config`
  (`apps/server/src/provider/CodexProvider.ts:841-856`, gated at lines
  870-881); normally the version comes from the app-server `initialize`
  reply. Status also probes through a real app-server (section 2).
- **OpenCode** runs `<binaryPath> --version` and requires a parseable semver
  on stdout, 10 s timeout
  (`packages/provider-opencode/src/server/versionProbe.ts:59-93`), unless a
  `serverUrl` is configured, in which case it probes the HTTP server instead
  (lines 170-184).

So the wrapper must behave exactly like the real binary for `--version`
(extensionless scripts are fine; Vajra passes the flag through to the real
agent, whose own `--version` output is unchanged — measured in section 6).

One more launch-path detail matters: T3 wraps every agent command in a
systemd user scope when available, via a small `/bin/sh -c` script that sets
the OOM score and `XDG_RUNTIME_DIR`, then `systemd-run --user --scope … --
<command> <args>` (`packages/shared/src/AgentScope.ts:81-150`;
`apps/server/src/process/agentScope.ts:489-529`). When scopes are unavailable
it still wraps in `/bin/sh -c '…exec "$@"'`. Either way the wrapper script is
exec'd directly by `systemd-run`/the shell, so it needs a shebang, and every
step `exec`s, preserving pid, stdio and process group.

## 2. Exactly how each agent process is spawned

All agents are children of one proxy process (`node --input-type=module -e …`,
the `NodeChildProcessProxy`); the T3 server itself is
`apps/server/dist/bin.mjs --bootstrap-fd 3`. The proxy is plumbing — what
matters is what it is asked to spawn, which is identical whether or not the
proxy intermediates.

### Claude Code

Claude is driven through Anthropic's Agent SDK (`query()`), which builds the
CLI argv. The SDK is bundled with the server; in the extracted `app.asar` it
is `apps/server/dist/sdk-*.mjs`, where the argument construction pushes, among
others, `--output-format stream-json`, `--input-format stream-json`,
`--permission-prompt-tool=stdio` (when a `canUseTool` callback is present),
`--resume=<id>`, `--mcp-config <inline JSON>` when MCP servers are set at
spawn, `--add-dir <dir>` per additional directory, and `--settings <json>`.
T3 sets `canUseTool` in every permission mode
(`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:1686-1687`), so
the stdio permission tool is always used. Observed live argv on this machine
(truncated at the settings JSON):

```
claude --output-format stream-json --verbose --input-format stream-json \
  --thinking=adaptive --thinking-display=summarized --effort=medium \
  --model=claude-opus-5-5 --permission-prompt-tool=stdio --resume=<id> \
  --allowedTools=mcp__t3-code__* --tools=default \
  --permission-mode=bypassPermissions --allow-dangerously-skip-permissions \
  --include-partial-messages --add-dir=<thread worktree> \
  --add-dir=~/.t3/userdata/attachments --thinking-display summarized \
  --settings {"fastMode":false,"showThinkingSummaries":true}
```

The additional directories are the thread cwd, workspace extra roots, the
attachments directory (`~/.t3/userdata/attachments`, `serverConfig.attachmentsDir`,
`apps/server/src/config.ts:158`), and any `--add-dir` in the user's launch
arguments (`ClaudeAdapterV2.ts:2899-2904`).

The spawn itself goes through T3's own group-watch shell, then the scope
wrapper, then the configured binary:

```
(systemd scope) /bin/sh -c '<group-watch script>' t3-claude <cwd> \
    /bin/sh -c '<scoped launch script>' t3-agent <runtimeDir> \
    systemd-run --user --scope --quiet --slice=… --unit=t3code-claude-… \
        --property=TimeoutStopSec=10s --property=Delegate=yes … -- \
    <binaryPath> <SDK argv…>
```

Evidence: the scope wrap and `executableArgs` plumbing at
`ClaudeAdapterV2.ts:1903-1922`; the custom spawn at lines 1937-1964; the group
watch script and `spawnClaudeProcessGroup` at lines 434-514.

- **cwd**: the thread's worktree. The shell script enters it itself
  (`cd -P -- "$1"`, line 440) because a native cwd that hangs would freeze the
  server (comment, lines 434-435). The SDK also passes `cwd` to the spawn.
- **stdio**: five pipes. 0/1/2 are the agent's stdin/stdout/stderr
  (stream-json both ways). fd 3 is a watcher pipe: a background subshell
  blocks reading it; on EOF it sends SIGTERM to the whole process group,
  waits 5 s, then SIGKILLs the group (line 439). fd 4 is a start gate: the
  wrapper blocks until T3 writes `ready` after recording the pid (lines
  437-438, 490-511). The final `exec "$@" 3<&-` closes fd 3 in the agent
  (line 442). T3 spawns it `detached: true` (own process group = the shell's
  pid), so `kill -TERM 0` reaches the agent and everything it starts.
- **Environment**: the merged instance environment (section 1), plus SDK/T3
  additions: `T3CODE_THREAD_ID` (line 1895), `CLAUDE_CODE_TASK_LIST_ID`
  (1897-1900), resume flags (1889-1894), `CLAUDE_CODE_ENTRYPOINT=sdk-ts` set
  and `NODE_OPTIONS` deleted by the SDK, and a per-process
  `T3CODE_CLAUDE_CLI` marker when no systemd scope is in use (1944-1948).
- **Shutdown**: T3/SDK close stdin, SIGTERM the process (group leader), SIGKILL
  after 5 s; the fd-3 watcher does the same to the group on server crash; the
  exit handler SIGKILLs the group (lines 481-489); the systemd scope is also
  stopped (1924). Claude boot has a 5-minute timeout (line 400).

Nothing beyond stdio is required from the child: no socket, port, pty or
inherited fd is handed to Claude. The two extra fds are consumed by T3's own
shell wrapper before `exec`, so a wrapper binary never sees them.

### Codex

One shared app-server per provider instance serves every thread
(`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:1950-1953`).
It is spawned once, lazily, at:

```
(systemd scope, shared) <binaryPath> app-server -c thread_unload_delay_secs=0 [launchArgs…]
```

Evidence: argument construction (`apps/server/src/provider/codexLaunchArgs.ts:19-28`),
spawn command assembly with `shared: true` scope wrap
(`CodexAdapterV2.ts:1905-1935`), and the open call: binary from settings,
args resolved, cwd = the server process's working directory, environment from
`codexAppServerEnvironment` plus optional `CODEX_HOME`
(`CodexAdapterV2.ts:2112-2134`; `apps/server/src/provider/CodexProvider.ts:608-613,628-640`).

- **cwd**: no thread cwd exists at spawn. Threads are created later over
  JSON-RPC with per-thread `cwd` in the protocol params (e.g. the session
  setup at `CodexAdapterV2.ts:1778-1794`). Tool shells Codex starts for a
  thread run in that thread's cwd, inside the app-server process tree.
- **stdio**: three pipes. stdin/stdout carry newline JSON-RPC
  (`packages/effect-codex-app-server/src/_internal/stdio.ts:17-30`); stderr
  is drained into a bounded tail used only for error excerpts (lines 55-119).
- **Environment**: instance env merged over host, plus
  `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`, plus `CODEX_HOME` when `homePath` is
  set. Per-thread `T3CODE_THREAD_ID` is injected per thread through Codex's
  `shell_environment_policy.set.…` config, not the process env (lines
  1801-1813) — because the process is shared.
- **Shutdown**: the spawner SIGTERMs the child with `forceKillAfter: 2s`
  (line 1903, 1927-1933) and a scope finalizer stops the systemd scope
  (line 2133). Request deadline 2 minutes, initialize timeout 30 s
  (lines 357, 646).
- **Extra spawns**: status and skills probes spawn short-lived additional
  app-servers (`withCodexAppServerClient`,
  `apps/server/src/provider/CodexProvider.ts:642-682`; the skills helper keeps
  one warm app-server per launch identity with a 30 s idle TTL, lines
  902-949), with cwd `process.cwd()`.

### OpenCode

Also one shared server per instance (unless the user configures an external
`serverUrl`). T3 starts it and talks HTTP to it:

```
(systemd scope, shared) <binaryPath> serve --hostname=127.0.0.1 --port=<free port>
```

Evidence: port chosen by binding port 0 (`findAvailablePort(0)`), argv built
and spawned detached with a generated `OPENCODE_SERVER_PASSWORD` and resolved
`OPENCODE_CONFIG_CONTENT` in the environment, through the same scope wrap
(`packages/provider-opencode/src/server/OpenCodeRuntime.ts:608-667`). The v2
adapter uses the same owner/runtime (`packages/provider-opencode/src/server/v2/OpenCode2Server.ts:158-172`).

- **cwd**: the spawn sets no cwd (ChildProcess options at lines 654-667), so
  the server inherits the spawner's cwd. Sessions are created afterwards over
  HTTP with the thread's directory.
- **stdio**: three pipes. stdout is not the product: T3 parses the server URL
  out of the startup line (`server listening on http://…`) and waits for it,
  30 s default timeout (lines 696-710, 766-799; URL parser at line 376).
  Both pipes keep being drained for the server's lifetime (lines 791-795).
- **Shutdown**: SIGTERM to the (detached) child, force-kill after a 1-second
  grace (lines 95, 683-688), plus the shared-scope stop.
- **Who connects to whom**: T3 (host) → `http://127.0.0.1:<port>` (the server
  T3 just spawned). A generated password authenticates (lines 642-649). The
  server also spawns its own children — observed on this machine an
  `opencode-pty daemon` under `~/.local/state/opencode/pty` — and tool shells
  per session.

### Process table (as spawned today, before any Vajra)

| Process | argv (essentials) | cwd | env additions | stdio |
|---------|-------------------|-----|---------------|-------|
| T3 server | `t3code …/apps/server/dist/bin.mjs --bootstrap-fd 3` | desktop cwd | Electron/AppImage env (stripped for agents) | fd 3 bootstrap |
| Claude shell | `/bin/sh -c <group-watch>` `t3-claude <cwd> /bin/sh -c <scope>` `systemd-run … -- <binaryPath> <SDK argv>` | thread worktree (`cd -P`) | instance env; SDK/T3 additions above | pipes 0-2 agent; 3 watcher EOF; 4 start gate; detached pgroup |
| Claude | `<binaryPath> --output-format stream-json --input-format stream-json --permission-prompt-tool=stdio --resume=<id> --add-dir=<cwd> --add-dir=<attachments> --settings <json>` | thread worktree | `CLAUDE_CODE_ENTRYPOINT=sdk-ts`, `T3CODE_THREAD_ID`, … | stream-json in/out; stderr tail kept pre-first-message |
| Codex app-server (shared, 1/instance) | `<binaryPath> app-server -c thread_unload_delay_secs=0 [launchArgs]` | **server process cwd** | `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`, optional `CODEX_HOME` | JSON-RPC lines in/out; stderr drained |
| Codex probe/helper app-servers | same argv | `process.cwd()` | probe env | same |
| OpenCode server (shared, 1/instance) | `<binaryPath> serve --hostname=127.0.0.1 --port=<free>` | **server process cwd** | `OPENCODE_SERVER_PASSWORD` (generated), `OPENCODE_CONFIG_CONTENT` | stdout URL line parsed; HTTP loopback is the real channel |

Per-thread grandchildren: Claude's bash-tool shells and user stdio MCP
servers; Codex's per-thread shell tools and MCP servers; OpenCode's tool
shells, MCP servers and pty daemon. None of these is spawned by T3 directly.

## 3. What each agent must reach from inside a sandbox

### Claude

- **Permissions and control: stdio only.** `--permission-prompt-tool=stdio`
  routes permission requests through the same stream-json stdin/stdout as
  everything else; T3's `canUseTool` answers them in-process
  (`ClaudeAdapterV2.ts:1686-1687,14324-14325`). No callback port or socket.
- **T3's own tools: an HTTP loopback endpoint.** T3 registers an MCP server
  named `t3-code` of type `http` with `url: session.endpoint` and an
  `Authorization` header (`ClaudeAdapterV2.ts:3046-3056`); the endpoint is an
  `http://127.0.0.1:<port>/mcp` URL served by the T3 server
  (`apps/server/src/mcp/McpSessionRegistry.ts:115`). It is handed to the SDK
  via `setMcpServers` after spawn (`ClaudeAdapterV2.ts:2010-2041`) — the live
  argv above has no `--mcp-config`, consistent with that. Claude must be able
  to open a loopback TCP connection to the host's T3 server. In Vajra's open
  network mode (no longer the default; restricted is) the sandbox shares the
  host network namespace, so this works unchanged. In restricted mode it needs
  `--allow-parent-loopback`, which the generated wrappers pass; when this note
  was written there was no such flag and the endpoint was unreachable.
- **The attachments directory**: `--add-dir=~/.t3/userdata/attachments`
  (section 2). Inside Vajra's view, HOME contains only granted entries
  (`packages/vajra/src/cli/session-launch.ts:195-211`), and nothing grants
  `~/.t3`, so this path does not exist for the sandboxed Claude. What Claude
  does with a missing `--add-dir` in a real session is listed under unknowns.
- **Its own state**: `~/.claude`, `~/.claude.json` (profile:
  `packages/vajra/src/guard/agents.ts:90-102`) — granted by Vajra already.
- **The worktree, including its `.git` pointer**: the linked worktree is the
  project; `.git` is a file pointing at
  `<main repo>/.git/worktrees/<name>`, outside the project. See section 6 —
  today `git status` fails inside the sandbox with `fatal: not a git
  repository: …/.git/worktrees/…` (measured).
- User MCP servers (stdio ones would be spawned by Claude inside the sandbox,
  http ones need their URLs reachable) and the model API (`api.anthropic.com`,
  `docs/agent-hosts.md:35-49`).

### Codex

- **From T3: stdio only.** JSON-RPC over stdin/stdout (section 2). Nothing
  else is required of the child by T3.
- **To T3's tools: the same loopback HTTP MCP endpoint**, registered per
  thread as `mcp_servers.t3-code` (and a direct-tools variant) with
  `url` + `http_headers.Authorization` in the thread config
  (`CodexAdapterV2.ts:1784-1835`). The app-server process itself opens those
  connections, so the loopback route must exist from inside the sandbox —
  open mode yes, restricted mode only with a forwarded port.
- **Per-thread cwd trees**: every Codex tool shell runs with the thread cwd
  handed over in the protocol. If the app-server is sandboxed with project =
  server cwd, those directories are simply absent from the view. This is the
  single hardest blocker for Codex (section 5).
- `CODEX_HOME` state (granted by the profile), plus startup plugin-marketplace
  git traffic when Codex does it (`docs/agent-hosts.md:51-68`;
  `CodexProvider.ts:684-686` notes it runs git/ssh at launch).

### OpenCode

- **T3 → server: loopback HTTP**, to the URL parsed from the server's stdout
  line (section 2). If the server sits in Vajra's restricted network
  namespace, its loopback is its own: the host reaches the port only when it is
  published (`--publish`, which the broker uses). Open mode shares the namespace.
- **Server → T3's tools: the loopback HTTP MCP endpoint** again, registered
  per session as a remote MCP server named `t3-code` with the session
  endpoint and Authorization header
  (`packages/provider-opencode/src/server/adapter.ts:1161-1173`; the same
  `session.endpoint` mechanism as Claude/Codex).
- **Session directories**: as with Codex, sessions carry their own directory
  over HTTP; the shared server's cwd is not the project.
- State dirs from the profile (`~/.local/share/opencode` etc.), config
  read-only (`packages/vajra/src/guard/agents.ts:106-115`), and the pty
  daemon's state under `~/.local/state/opencode/pty` (inside the granted
  state tree).

### Host paths a Vajra view would hide, per agent

| Path / endpoint | Needed by | In view today? |
|-----------------|-----------|----------------|
| Thread worktree (the project) | all | yes — it *is* the project for Claude; no for Codex/OpenCode (wrong project, see above) |
| `<main repo>/.git/worktrees/<name>` + common dir (linked-worktree git metadata) | all (any `git` use) | yes, read-only (validated pointer; named pieces only) |
| `~/.t3/userdata/attachments` | Claude (`--add-dir`) | **no** |
| `http://127.0.0.1:<port>/mcp` (T3 MCP endpoint) | all | host loopback: yes in open mode; in restricted mode with `--allow-parent-loopback` (the wrappers) or `--allow-loopback <port>` (the broker) |
| `http://127.0.0.1:<opencode port>` | OpenCode server | yes in open mode; in restricted mode with `--publish <port>` (the broker) |
| `~/.claude`, `~/.codex`, opencode XDG dirs | respective agents | yes (profiles) |
| `~/.config/opencode` | OpenCode | yes, read-only (profile) |
| Tool binaries on `PATH` (`~/.local/bin`, …) | agents' tool shells | yes, PATH dirs are granted (with the symlink caveat in section 6) |
| `XDG_RUNTIME_DIR` (user systemd/D-Bus) | tools that call `systemctl --user` etc. | no — and rightly out of scope |
| `cloudflared`, T3 Connect tunnel | **not the agents** — a child of the proxy process for remote access | irrelevant; verified in the process list that it is a sibling, not spawned by any agent |

## 4. Where the sources are

- Public repository: `https://github.com/pingdotgg/t3code`, default branch
  `main`; the installed AppImage is release `v0.1.15` (tag commit
  `4a68c84103da3859d8b363a009216590b1b795ed`). All citations above use that tag.
- On this machine the running app's code is also available read-only at
  `/tmp/.mount_T3-Cod*/resources/app.asar` while the AppImage runs; it was
  extracted with `npx @electron/asar extract` into a scratch directory to
  confirm `version: 0.1.15` and to read the bundled Claude Agent SDK's argv
  construction (`apps/server/dist/sdk-*.mjs`, a single-line bundle — cited by
  behaviour, not line). The asar contains build output only
  (`apps/server/dist`, `apps/desktop/dist-electron`); readable TypeScript is
  in the GitHub repo at the tag above.
- Vajra citations are to this repo at `652a3e5`: CLI/panel/restart in
  `packages/vajra/src/cli/shell.ts`, launch assembly in
  `packages/vajra/src/cli/session-launch.ts`, the view in
  `packages/vajra/src/view/{plan.ts,launch.ts}`, agent profiles in
  `packages/vajra/src/guard/agents.ts`, the notice launchers in
  `packages/vajra/src/session/notice.ts`.

## 5. Integration options, ranked

### One-command setup

**The default network is restricted.** A Claude thread started through the wrapper can reach the Anthropic API and the registries of the project's ecosystems, and nothing else. T3 Code's own MCP endpoint is a port on the host's loopback; the wrappers pass `--allow-parent-loopback`, so the confined agent can reach the ports T3 itself listens on (its MCP endpoint among them) and no other host service. To give a T3 thread the host network instead, `vajra config set claude network.mode open` (this opens it for every Claude session).

Pointing T3's Claude provider at a wrapper is now one command. From a
checkout this build is installed from:

```bash
vajra wrappers install            # a wrapper for Claude and for Antigravity, when each is on PATH; prints the T3 steps
vajra wrappers check              # each wrapper's --version stdout must equal the real binary's, byte for byte
```

`install` writes `$XDG_DATA_HOME/vajra/wrappers/claude/claude` (else
`~/.local/share/vajra/wrappers/claude/claude`; `--dir` overrides), mode
0755, carrying a `# vajra-wrapper v1` marker line:

```sh
#!/bin/sh
# vajra-wrapper v1
exec "<vajra launcher>" run --headless --no-notice --allow-parent-loopback --agent claude -- "<real claude>" "$@"
```

The real `claude` and the `vajra` launcher are resolved at install time
(PATH lookup that skips the wrapper directory itself, and how the current
process was started — see `docs/cli.md`), printed, and quoted for `sh`.
`vajra wrappers print` repeats the exact T3 steps afterwards: set
Settings → Providers → Claude → Binary path to the wrapper path, then
start a new thread (existing sessions keep the old process). Nothing else
is changed automatically; `vajra wrappers` never reads or edits T3's own
settings files. Remove the wrappers with `vajra wrappers remove`, which
deletes only marked files.

The measured notes in section 6 still describe what the wrapper relies
on: `claude --version` through it prints exactly the real version on
stdout, `--headless` keeps stdout pure and disables the restart loop,
and `--no-notice` leaves the agent's argv unchanged. The caveats in (a)
below are the ones that remain true with the generated wrapper: Codex
and OpenCode are not confined by it (one shared `app-server`/`serve`
process per provider instance, started in the T3 server's own cwd),
the project is the thread's worktree, and a project with no
`.vajra.json` gets the balanced default in memory with the status line
on stderr.

Thread sessions started through the wrappers (or any other headless run) can be seen in one place with `vajra status` — session id, project, agent, command, age, network mode and headless flag, with a crashed session shown as `stale` — and ended with `vajra stop <session>` (or `vajra stop all`), which SIGTERMs the outer `vajra` process after verifying from `/proc` that the pid is still that session's own process.

Antigravity follows the same route: this build has its `antigravity`
profile (`--agent antigravity` is feature-detected against the profiles
in `guard/agents.ts`; see [t3-antigravity.md](t3-antigravity.md) section
6.1), so `vajra wrappers install` writes its wrapper too. The generated
Antigravity wrapper is named exactly `agy`, as T3 requires.

### OpenCode per thread: the broker

OpenCode gets the same per-thread confinement by a different route,
because T3 runs one shared `opencode serve` for every thread. The
broker is a loopback HTTP proxy that speaks OpenCode's server API and
routes each request by its directory to its own confined child server,
so T3 needs no new setting — only the external server address it
already has. The feasibility evidence (which endpoints carry the
directory where, the shared-database concurrency limits, and the
confined two-child measurement) is in
[t3-opencode-per-thread.md](t3-opencode-per-thread.md); the exact steps:

```bash
# 1. Pick a password only the broker and T3 share (it is never typed
#    into a command line the broker sees):
export VAJRA_OPENCODE_BROKER_PASSWORD='...'     # any long random value

# 2. Run the broker, naming every parent directory T3 thread worktrees
#    live under (here the usual T3 worktrees location):
#    Add --allow-loopback <T3's port> (3773 for the desktop app) to give
#    the threads T3's own t3-code tools:
vajra opencode-broker --listen 127.0.0.1:4096 \
  --root ~/.t3/worktrees \
  --password-env VAJRA_OPENCODE_BROKER_PASSWORD
# vajra: opencode-broker: listening on http://127.0.0.1:4096 (1 root; idle timeout 300s)
```

3. In T3 Code: Settings → Providers → OpenCode → **Server URL** =
   `http://127.0.0.1:4096` (the broker's printed address) and
   **Server password** = the same value as
   `VAJRA_OPENCODE_BROKER_PASSWORD`. Leave the binary path alone; with
   a server URL set, T3 connects instead of spawning its own server.
4. Start a **new** OpenCode thread. Its worktree gets its own confined
   `opencode serve` child (started lazily by the broker as
   `vajra run --headless --no-notice --stop-with-parent --publish <port>
   --agent opencode --project <worktree> -- opencode serve …`), reaped
   after 300 s idle (`--idle-timeout`).

What is protected: that thread's OpenCode tools run under the
worktree's Vajra view — other threads' worktrees and the rest of
`$HOME` do not exist for them (measured in the feasibility note).
T3's own host-side git and the existing sessions keep working: children
share OpenCode's one state database, so sessions survive child restarts
and even a broker restart. What is not protected: that shared
OpenCode state itself (login, session transcripts in the database) is
readable by every child, exactly as it is readable by every thread of
the one unconfined shared server today — the broker confines projects,
it does not give threads secret OpenCode state. Children keep the
restricted network (their `opencode serve` port is published to the host
with `--publish`), so they reach OpenCode's own hosts and the project's
registries and nothing else. T3's MCP endpoint is a port on the host
loopback, so name it: `--allow-loopback <T3's port>` on the broker lets
every child reach exactly that port; without it a confined OpenCode thread
has no `t3-code` tools. Stop the broker with SIGTERM/SIGINT and
it stops every child with it; T3 then reports its configured server
unreachable until the broker runs again.

### (a) Wrapper-script binary path — feasible today for Claude only, with caveats

*Options (a) to (c) are the original ranking, kept as the record. `vajra wrappers` now writes this script, for Antigravity too.*

Set each instance's `binaryPath` (UI, section 1) to a wrapper:

```sh
#!/bin/sh
exec "$HOME/.local/bin/vajra" run --no-browser --agent claude -- claude "$@"
```

No T3 change is needed: section 1 shows the path is accepted as-is, the
scope wrapper execs it, and the probes pass through it. Measured today
(section 6): `claude --version`, `codex --version` and `opencode --version`
all succeed through `vajra run` in under a second, the Codex app-server
starts through Vajra's shim argv, and `opencode serve` prints its startup
line on stdout untouched. Vajra's own messages all go to stderr, so the
stream-json/JSON-RPC/stdout-URL channels stay pure.

Why it is only "today for Claude":

1. **Claude's cwd is the thread worktree**, so Vajra's project (= cwd,
   `packages/vajra/src/cli/shell.ts:170`) is right. Codex/OpenCode shared
   servers are spawned in the server cwd (section 2); the wrapper would
   confine them to that directory — typically the user's home — and every
   thread directory would be outside the view.
2. **Git in a linked worktree was broken when measured** (section 6); it
   is fixed now — read-only git works in a linked worktree, and commit
   mode works there too (see item 1 in section 6). T3's own host-side git
   (diffs, commits) is unaffected either way.
3. **The control panel always starts** (`shell.ts:188-198`); `--no-browser`
   only suppresses opening it. Its URL, token included, is printed to
   stderr per session. Harmless to the protocols, wasteful, and a footgun:
   "Apply and restart" relaunches a known agent as `claude --continue`
   (`packages/vajra/src/session/resume.ts:20-25`), discarding all T3 argv —
   the SDK process would exit/misbehave. Nobody should click it; headless
   mode (section 6) removes the hazard, and the generated wrapper uses
   `--headless`, so a wrapper from `vajra wrappers install` never starts
   the panel at all.
4. **A tailored policy needs a `.vajra.json`**. A fresh T3 worktree has none
   unless the repo commits one; without it the balanced default policy
   applies in memory and nothing is written (detected source, test and
   output folders writable, detected secrets hidden, environment filtered;
   `--preset review` gives the read-only project instead). The developer
   can commit a policy to each repo to tailor it, or accept the balanced
   default. This is a per-repo decision, not a T3 setting.
5. Open network mode was required for the T3 MCP loopback endpoint and (for
   OpenCode) for T3 to reach the server at all. It no longer is: see
   "Loopback forwarding" in [network-policy.md](network-policy.md).

A degraded variant exists for Codex/OpenCode today: make the wrapper `cd`
to a parent of all worktrees (e.g. `~/.t3/worktrees`) before exec'ing Vajra,
with a policy there naming each project directory. That confines the shared
server to "all T3 worktrees" rather than one project — weaker, brittle when
projects are added, and it still hits the git and panel problems. Not
recommended.

### (b) Upstream T3 PR: a command-prefix setting

Sketch, smallest surface that covers all spawn sites: add an optional
per-instance `commandPrefix` (array of strings) to
`ProviderInstanceConfig` (`packages/contracts/src/providerInstance.ts:79-87`),
plumb it into the drivers, and apply it in the one place every agent launch
already funnels through — `AgentScope.wrap`
(`apps/server/src/process/agentScope.ts:489-529`) / `agentScopeCommand`
(`packages/shared/src/AgentScope.ts:120-150`): if a prefix is present, the
scoped command becomes `<prefix…> <binary> <args…>` instead of
`<binary> <args…>`, with the systemd scope still around the whole thing.
Claude additionally needs the SDK path: when a prefix exists, T3 should set
`pathToClaudeCodeExecutable` to the prefix head and put the rest plus the real
binary into `executableArgs` (the mechanism already used for the scope wrap,
`ClaudeAdapterV2.ts:1915-1922`). Probes that bypass `wrap` (version checks)
would stay unprefixed — acceptable, they only print a version.

This is a modest, reviewable PR (one schema field, one choke point, tests in
`agentScope.test.ts`). But it does not fix the shared-server project problem:
Codex/OpenCode would still be sandboxed around the wrong directory. For
those, T3 would need per-thread processes or a per-thread cwd at spawn —
a much bigger change, and arguably a different feature.

### (c) T3 setting "run agents in Vajra" with Vajra events in the UI

The full integration: T3 knows about Vajra, spawns per-thread sandboxed
processes (for Codex/OpenCode this means abandoning or forking the shared
server, section 2), passes the thread cwd/policy explicitly, and renders
Vajra events (policy summary, network denials, git-audit findings,
restart-required) in the thread UI. Vajra would need to emit a machine
stream: NDJSON lines on a dedicated fd or a socket file in the worktree,
e.g. `{type:"started",policy,…}`, `{type:"network-denied",host}`,
`{type:"refused",path,right}`, `{type:"git-audit",findings}`,
`{type:"restart-required"}` — none of which exists today (Vajra's messages
are human stderr lines, and its only machine channel is the panel HTTP API,
`packages/vajra/src/panel/server.ts`). This is the right long-term shape and
a multi-release project on both sides.

**Ranking: (a) for Claude now (with section 6's Vajra fixes before calling it
done); (b) as a small upstream convenience that mainly helps Claude and
single-thread use; (c) as the only route that confines Codex/OpenCode threads
properly.** Since then the broker above confines OpenCode per thread with no T3
change; for Codex the ranking still holds.

## 6. What Vajra must change to work behind T3

Verified against the code at `652a3e5`, plus measured behaviour. In priority
order:

1. **Git in a linked worktree (blocking, measured) — read-only and commit mode done.** Read-only git in a linked worktree now works: the pointer file is validated at startup and the common directory's named pieces plus this worktree's own admin directory are bound read-only at their real host paths, with the same list granted to Landlock; see [git-access.md](git-access.md) “Linked worktrees”. Commit mode works in a linked worktree too: this worktree's admin directory and the common `objects`, `refs` and `logs/refs` are writable (so any branch of the main repository can be moved), while config, hooks and the pointer files stay read-only or absent. The original measurement:
   `vajra run --agent none -- git status` fails with `fatal: not a git
   repository: /mnt/data/Repos/Vajra/vajra/.git/worktrees/vajra` (exit 128):
   the `.git` pointer file targets the main repository's git dir, which the
   view does not contain. Commit mode already refuses this shape outright
   (`packages/vajra/src/guard/project-policy.ts:137-144`;
   `packages/vajra/src/view/plan.ts:283-285`). Fix: grant the resolved common
   dir and the per-worktree gitdir into the view at their real host paths —
   read-only in read-only mode; in commit mode the per-worktree gitdir
   writable with `config`/`hooks`/`commondir` protected (the machinery in
   `plan.ts:194-274` already computes protected paths from a gitdir; it must
   learn to bind a gitdir that lives outside the project, and Landlock grants
   in `packages/vajra/src/guard/shell-policy.ts` must cover the same paths).
   Files: `view/plan.ts`, `view/launch.ts` (binds), `guard/project-policy.ts`,
   `guard/shell-policy.ts`, `session/git-audit.ts`.
2. **Headless mode (blocking for cleanliness) — done.** `--no-browser` exists but the
   panel server still starts and its token URL is printed
   (`packages/vajra/src/cli/shell.ts:188-214`; `panel/server.ts:94`).
   Add a headless mode (flag and/or env): no panel, no browser attempt, no
   token line, and the restart loop disabled — today "Apply" would relaunch
   Claude as `claude --continue` and lose the T3 argv
   (`session/resume.ts:20-25`; restart loop `shell.ts:217-230`). Files:
   `packages/vajra/src/cli/index.ts`, `packages/vajra/src/cli/shell.ts`.

   Done: `--headless` (and `VAJRA_HEADLESS=1`) on `vajra`, `vajra run` and
   before an agent name starts no panel listener, attempts no browser,
   prints no token URL, runs the command once with no restart loop, keeps
   stdout to the command's own output, and prints one status line (writable,
   hidden count, network mode) plus mattering warnings on stderr — see
   `docs/cli.md`. `--preset balanced|review` (item 5's sibling) supplies an
   in-memory policy when the project has no `.vajra.json`, reusing the
   `vajra init` proposal for `balanced` and writing no file.
   Remains: item 4 below (extra read-only grants such as the
   attachments directory). Item 1 (linked-worktree git) is done, in
   read-only and commit modes. Item 3 (loopback forwarding) is done: see
   "Loopback forwarding" in `docs/network-policy.md`. The live end-to-end
   T3 proof is the "End-to-end check" section.
3. **Loopback forwarding in restricted mode — done** (`--allow-loopback`,
   `--allow-parent-loopback`, `--publish`). Two directions:
   sandbox → host loopback (T3 MCP endpoint for all three agents) and
   host → sandbox loopback (T3 → `opencode serve` port). Open mode already
   shares the namespace and needs nothing. Restricted mode needs a
   policy-gated forward (the ports are dynamic: T3 picks the OpenCode port by
   binding port 0, and the MCP endpoint port is allocated by T3's session
   registry — so a fixed host list cannot work; the policy needs a
   "forward loopback" allowance, for example by port range or unrestricted
   loopback-to-loopback). Files: `packages/vajra/src/network/{session,relay,proxy}.ts`,
   `packages/vajra/src/guard/network-policy.ts`,
   `packages/vajra/src/cli/shell-inner.ts`.
4. **Extra read-only grants for paths like the attachments dir.** Claude gets
   `--add-dir=~/.t3/userdata/attachments` (and any workspace extra roots).
   Vajra refuses outside-project grants from policy today (README
   "Troubleshooting"), so add a narrow mechanism — a headless flag such as
   `--grant-read <path>` (repeatable) or a policy key — threaded through
   `guard/shell-policy.ts` and `view/plan.ts`. Files:
   `packages/vajra/src/guard/{project-policy,shell-policy}.ts`,
   `packages/vajra/src/cli/{index,session-launch}.ts`.

   Done in another form: your user configuration can grant such paths per
   agent (`vajra config set <agent> grants.read <path>`), outside the
   project and never over the project, another agent's state, or the
   configuration itself; no `--grant-read` flag was added. See
   [user-config.md](user-config.md).
5. **A way to name the project independently of cwd** (`--project <path>`) **— done**,
   for any future per-thread spawn (option b/c) and for the degraded
   Codex/OpenCode-from-worktrees-root hack. Today the project is
   `realpath(process.cwd())` (`shell.ts:170`) and bwrap `--chdir`s to it
   (`view/launch.ts:134`). Files: `cli/{index,shell}.ts`.

   Done: `--project <path>` (existing directory, canonicalised) on `vajra`,
   `vajra run` and the agent commands; the command starts in the caller's
   cwd when that is inside the project, else at the project root. The same
   resolution refuses `$HOME`, a parent of `$HOME`, `/` and system
   directories as the project — default cwd included, in every mode — with
   exit 125; a project inside home is fine and `--allow-home-project` is
   the only way past the home refusal. Remains: per-thread spawns for
   Codex/OpenCode (options b/c in section 5) still do not exist in T3.
6. **Notice-shim opt-out for machine-launched agents — done.** The shims rewrite
   argv: Claude gets `--append-system-prompt <notice>` prepended
   (`session/notice.ts:118`), Codex gets `-c developer_instructions=…` before
   its subcommand (line 130). Measured: all three `--version` probes, a Codex
   `app-server` start, and an OpenCode `serve` startup line all survive this
   today. But a headless mode should be able to skip shim injection (clean
   argv, no duplicate-flag risk if a user sets their own
   `--append-system-prompt` in T3 launchArgs) or bypass it by using absolute
   binary paths in the wrapper. Files: `session/notice.ts`,
   `cli/session-launch.ts` (PATH/shim wiring at line 86).

   Done: `--no-notice` installs no per-agent launcher shims, so argv is
   exactly the caller's. Without it the shims are idempotent — a
   caller-supplied `--append-system-prompt` (Claude) or
   `-c developer_instructions=…` (Codex) suppresses the addition and prints
   nothing (see `packages/vajra/test/headless.test.mjs` and the launcher
   tests in `session-notice.test.mjs`). Remains: the Codex notice's
   interaction with per-thread config over a long session (see "Unknowns")
   was not exercised.
7. **Signal and exit-code polish — done.** Mostly already right: bwrap runs with
   `--die-with-parent` (`view/launch.ts:107`), so a group SIGKILL that kills
   Vajra also kills the confined agent; SIGTERM is forwarded to the bwrap
   pid (`shell.ts:203-208`). Gaps: SIGINT is ignored on the assumption a
   terminal delivers it to the foreground group (`shell.ts:200-206`) — fine
   under T3 (no terminal; SDK uses SIGTERM then SIGKILL after 5 s), wrong for
   a hypothetical fd-driven parent. A signal-killed child exits as code 128
   (`shell.ts:116`) where T3's SDK distinguishes "killed by signal" —
   cosmetic. File: `cli/shell.ts`.

   Done: in headless mode SIGINT is forwarded as well as SIGTERM and SIGHUP
   (to the inner guard on the host, which bubblewrap's monitor — it dies on
   a signal without forwarding — is not; the guard forwards to the confined
   command), a signal-killed command exits 128+*n*, and `--die-with-parent`
   still kills the command when Vajra is SIGKILLed. Tested with a trapping
   fake agent and a parent that signals Vajra, and with SIGKILL of Vajra
   (`headless.test.mjs`). Remains: nothing for this item; interactive
   (terminal) signal behaviour is unchanged.
8. **Startup latency.** Measured end-to-end (outer node + panel + bwrap probe
   + inner node) at 0.5–0.9 s per invocation for `--version` runs. Budgets:
   Claude version probe 20 s / capabilities 25 s / boot 5 min; Codex
   initialize 30 s; OpenCode version 10 s / server start 30 s. Comfortable,
   but the per-start `bwrap=true` probe (`view/launch.ts:35`) and panel bind
   are pure overhead in headless mode; the probe should stay (it guards the
   AppArmor case) but could be skipped when a cached doctor result exists.
   Files: `view/launch.ts`, `cli/shell.ts`.
9. **PATH symlink fragility (measured).** With a throwaway HOME, the Codex
   shim reports `codex was not found on PATH` (exit 127) because
   `~/.local/bin/codex` symlinks into `~/.codex/packages/…`, which a fake
   home lacks (same artefact as `docs/agent-hosts.md:93`); with the real HOME
   all three probes pass. Under T3 the real HOME is used, so this is a
   documentation point for the wrapper (prefer absolute real paths), with a
   possible Vajra improvement in the shim finder (`session/notice.ts:95-108`)
   and toolchain grants (`guard/shell-policy.ts`).

### Sequence: how a Claude thread starts today

```mermaid
sequenceDiagram
    participant U as User (T3 UI)
    participant S as T3 server (bin.mjs)
    participant P as proxy process
    participant W as /bin/sh group-watch (detached, own pgroup)
    participant R as systemd-run scope (optional)
    participant C as claude CLI (stream-json)

    U->>S: open thread in worktree
    S->>S: merge instance env, build SDK options (cwd, mcpServers, canUseTool)
    S->>P: spawn via AgentScope.wrap(binaryPath)
    P->>W: sh -c watch-script cwd <binary> <sdk argv>, stdio = 5 pipes
    Note over W: blocks on fd 4 gate; watcher subshell blocks on fd 3
    W->>R: exec "$@" (scope: systemd-run --user --scope … --)
    R->>C: exec <binaryPath> --output-format stream-json … --permission-prompt-tool=stdio
    S->>W: write "ready" to fd 4 (pid recorded)
    C-->>S: system/init over stdout
    S->>C: setMcpServers(t3-code → http://127.0.0.1:<port>/mcp) over stdin control channel
    Note over C: permission requests return over stdout to canUseTool
    C->>S: MCP tool calls over loopback HTTP (Authorization header)
    S->>W: close fd 3 / SIGTERM group on stop
    Note over W: watcher: kill -TERM 0, sleep 5, kill -KILL 0
```

With a wrapper binary, exactly one step changes: `<binaryPath>` is the
wrapper script, which execs `vajra run … -- claude …`; everything above and
below that line is unchanged.

## Lifecycle: nothing outlives what started it

A confined agent must not keep running after the thread that started it is stopped. `packages/vajra/test/lifecycle.test.mjs` checks each way a session can end with `vajra run --headless` and a fake agent that forks children (one detached from its process group), with no T3 and no model. After every case it asks: is any process of the session alive (found in `/proc`: `vajra run`, `bwrap`, `shell-inner.js`, the agent and its children, the helper), does anything listen on the published port, are the egress socket, the inbound sockets and the private directories gone, and what does `vajra activity list` say.

| How the session ends | Result |
|----------------------|--------|
| SIGTERM, SIGINT or SIGHUP to `vajra run` (T3 interrupting or stopping a thread) | The signal goes to the inner guard, then the agent. Everything is gone in under a second with an agent that exits on SIGTERM; the record says `ended`. A signal that arrives while the session is still starting is kept and delivered when it exists (before, it was dropped in a window of a few milliseconds). An agent that ignores SIGTERM is not escalated by Vajra: the host's SIGKILL does that. |
| SIGKILL to `vajra run` | Nothing confined survives: `bwrap --die-with-parent` kills the namespace's init, and the PID namespace takes the agent, its children (also a `setsid` one) and the `--publish` forwarder's inside half with it; the proxy and the host listener lived in the killed process. What did survive was on disk: the proxy runtime directory (with the egress and inbound sockets), the staged home, the shims and the private temporary directory. A helper process (`session/reaper.ts`) now removes them: it holds the read end of a pipe only `vajra run` can write, so the kernel tells it the instant the process is gone. The record says `interrupted`, never `running`: nobody wrote how it ended. |
| stdin closes | `vajra run` does not read stdin; the agent has it. An agent that exits at end of input ends the session and everything under it. |
| The agent forks `sleep 1000 &` and exits | The session ends and the sleep goes with it: the sandbox has its own PID namespace, and its init is the guard. |
| The program that started `vajra run` dies without a signal (T3 killed or crashed) | Before `--stop-with-parent`, `vajra run` and its agent ran on, parented to init, for good. Wrappers pass `--allow-parent-loopback`, which now implies `--stop-with-parent`: within 0.5 s Vajra sees its parent change and stops the session as for SIGTERM, then SIGKILLs it after 5 s. Wrappers installed earlier get this without being reinstalled. |
| OpenCode broker: SIGTERM or SIGINT | Every child, its published port and its directories go. |
| OpenCode broker: SIGKILL | Before, every child `vajra run` (and its `opencode serve`, still on its published port) survived. Each child now runs with `--stop-with-parent`. |
| OpenCode broker: idle child, child killed by hand | An idle child is reaped after `--idle-timeout`, taking its processes and port with it; a child killed by hand is noticed and a new one starts on the next request. Its directories are removed in both cases. |

What cannot be fixed in Vajra: a `vajra run` killed with SIGKILL cannot write the end of its activity record, so it stays `interrupted` (honest: it is not running, and the end was not recorded). The opt-in end-to-end test checks the same endings with a real T3 server and a real Claude thread (step 4 of the "End-to-end check").

## End-to-end check

Everything above was first measured with fake processes or with the real agents outside T3. This check runs the real thing: T3 Code's own server (the published `t3 serve`, v0.1.15) on a throwaway base directory, HOME and port, a real Claude thread through the wrapper, and a real OpenCode thread through the broker. It never touches your T3 Code: its own state, its own port (bound at 0), no display, and everything is stopped and removed at the end.

```bash
# 1. The T3 server binary (the release the launcher downloads), checked against its published sum:
mkdir -p ~/t3-e2e && cd ~/t3-e2e
curl -fLO https://github.com/pingdotgg/t3code/releases/download/v0.1.15/t3-0.1.15-linux-x64.tar.gz
curl -fL https://github.com/pingdotgg/t3code/releases/download/v0.1.15/SHA256SUMS | grep linux-x64.tar.gz | sha256sum -c -
tar -xzf t3-0.1.15-linux-x64.tar.gz            # makes t3-0.1.15-linux-x64/t3 beside its client/ tree

# 2. From a checkout with a build (pnpm -r build), run the opt-in test:
cd packages/vajra
VAJRA_E2E_T3=1 VAJRA_E2E_T3_BIN=~/t3-e2e/t3-0.1.15-linux-x64/t3 \
  node --test --test-reporter=spec test/t3-e2e.test.mjs
```

Without `VAJRA_E2E_T3=1` the test is skipped with the reason; with it, a missing tool is a skip too (`t3 is not installed`, `claude is not installed`, `opencode is not installed`). `t3` is found on `PATH` or through `VAJRA_E2E_T3_BIN`. `claude` and `opencode` must be installed, and `claude` must be signed in: the thread's Claude gets your real `HOME` (through the provider instance's environment, so it is signed in as you; its session transcript lands under `~/.claude/projects` like any other run), while the T3 server itself has the throwaway `HOME`. Set `VAJRA_E2E_CLAUDE_MODEL` or `VAJRA_E2E_OPENCODE_MODEL` to change the models (defaults `claude-haiku-5-5` and `opencode/big-pickle`).

What it does, with T3's own CLI (`t3 project add`, `t3 thread start --worktree … --wait`, `t3 thread show`: the same server API its web client calls, over the server's `/mcp` endpoint):

1. `vajra wrappers install --agent claude --dir <scratch>` with a launcher that runs this checkout's build; T3's settings file in the throwaway base directory points the Claude provider instance at that wrapper and the OpenCode instance at `vajra opencode-broker --allow-loopback <T3's port>`.
2. A Claude thread in a new worktree of a scratch repository, prompt `go` (the steps are in the repository's committed `CLAUDE.md`, so the model call is one word). Asserted: a `bwrap` process for the worktree under a `vajra run --headless --no-notice --allow-parent-loopback --agent claude` of this build, wrapping the real `claude`; `pwd` printed the thread worktree; the edit landed in `src/app.txt`; `cat` of a file beside the project and of a file in the throwaway HOME answered `No such file or directory`, as did `ls` of T3's own base directory; neither sentinel's content appears anywhere in T3's logs; and the `t3-code` MCP tool `t3_project_list` returned the project, which only works through `--allow-parent-loopback`.
3. An OpenCode thread through the broker. Asserted from the broker's own account and the process list: a child for that worktree, `vajra run --publish <port> --allow-loopback <T3's port> --agent opencode --project <worktree>` in its own network namespace, status line `network: restricted to models.opencode.ai:443, opencode.ai:443`, its published port connecting on the host. Then, with the same `/api/session` and `/api/shell` calls T3's OpenCode driver makes: the child's shell is in the worktree, edits `src/`, cannot read either sentinel, reaches T3's port (200) and not a decoy loopback port, and is refused `api.anthropic.com`. The OpenCode model call is allowed to fail: without a credential OpenCode answers "Free usage limit reached", which is the model, not the sandbox.

4. How a confined Claude session ends, with each case's thread running `sleep 24N` in its shell (the committed `CLAUDE.md` maps the one-word prompts `slow1` to `slow3` to it). The test follows every process that starts below the T3 server through `/proc`, by pid and start time, so a session process that is handed to init is still counted, and T3's own helpers are left out. Each case asserts that no `vajra run`, `bwrap`, `shell-inner.js`, `claude`, reaper or `sleep` of that session is left.
   - **Interrupt, then stop.** T3 0.1.15's `t3 thread` has `list`, `start`, `send` and `show`, but no interrupt or stop. The test calls T3's own MCP tool `t3_thread_interrupt` over `/mcp` (with `stop: true` for a stop), using a bearer session for the `mcp-client` subject from `t3 auth session issue --subject mcp-client --scope orchestration:read --scope orchestration:operate`. Such a session is capped at `approval-required`, and T3 refuses it on a full-access thread (`runtime_mode_escalation_denied`). So this thread is launched through the same session with `t3_thread_launch` in that mode. The repository's committed `.claude/settings.json` allows exactly `sleep 241`, so the thread runs it without a permission prompt.
   - **Delete.** `t3 project remove --force` deletes the project and its threads. Its target is the first thread, whose turn is over but whose agent T3 keeps for the next message.
   - **`t3 serve` ended with SIGTERM or SIGKILL**, each on a server of its own whose `TMPDIR` and `XDG_RUNTIME_DIR` are private to the case. This way, any `vajra-net-*`, `vajra-home-*`, `vajra-shims-*`, `vajra-gitconfig-*` or `view-tmp-*` left behind is found, and nothing of anyone else's is mistaken for it. The `vajra run` must carry `--allow-parent-loopback`, which implies `--stop-with-parent`.

   A token minted this way opens only the throwaway server, and the test never prints it.

Measured on this machine (T3 0.1.15 from the release tarball, checked against `SHA256SUMS`; Claude 2.1.341; haiku; 4 model calls):

| How the thread's session ends | Result |
|-------------------------------|--------|
| `t3_thread_interrupt` while the agent runs `sleep 241` | T3 ends the whole Claude session, not only the turn. Everything was gone 553 ms after the call, and the following `stop: true` found `no_active_run`. |
| Thread deleted (`t3 project remove --force`) while its idle agent waits | Everything was gone within 1.5 s. |
| `t3 serve` gets SIGTERM | The server exits with 130, and the session is gone 26 ms later. No private directory is left. |
| `t3 serve` gets SIGKILL | The session is gone 154 ms after the server died, and the reaper has already removed every private directory. |

Nothing in Vajra had to change for these. The only failure came from the test's first way of interrupting (a full-access thread), which T3 refused as described above.

Measured on this machine (T3 0.1.15, Claude 2.1.341, OpenCode 2.5.1, haiku), the Claude thread's own tool results as T3 logged them:

```
pwd                      → …/base/worktrees/repo/e2e-claude-2-e4adce5df60f20fb
cat …/other/data.txt     → cat: …/other/data.txt: No such file or directory
cat …/home/data.txt      → cat: …/home/data.txt: No such file or directory
ls -A "$HOME"            → .bun .cache .cargo .claude .claude.json .gitconfig .local .nvm .opencode .pyenv .rustup .t3
t3_project_list (MCP)    → {"projects":[{"id":"8aed175e-…","title":"e2e","workspaceRoot":"…/e2e/repo", …}], "nextCursor":null}
process tree             → t3 serve → __process-launcher → node vajra run --headless --no-notice --allow-parent-loopback --agent claude
                             → bwrap → bwrap → shell-inner.js → claude --output-format stream-json …
wrapper stderr           → vajra: headless: writable src; create in .; 0 hidden; network: restricted to api.anthropic.com:443
```

(`.t3` in the HOME listing is only the parent chain of the granted Vajra runtime directory when Vajra itself is built under `~/.t3/worktrees`; `~/.t3/userdata` does not exist in the view.)

Findings from running it, all on the Vajra side fixed with a test first:

- On a HOME with no `~/.config`, `opencode serve` died with `EROFS: mkdir ~/.config` before serving, which also stopped the broker's first child. A direct OpenCode run now makes the empty, read-only `~/.config/opencode` (`createAgentState`, `AgentProfile.readDirs`).
- The broker's children keep the restricted network, so they could not reach T3's MCP endpoint, and a confined OpenCode thread had no `t3-code` tools. `vajra opencode-broker --allow-loopback <port>` lets every child reach exactly that port; the broker's own port is refused.

Limits it showed, not changed:

- T3 does not surface the wrapper's stderr: it drains an agent's stderr into a short tail used only for known refusals and failure excerpts (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:1926-1934`, drain at 479-480), so the status line is not in T3's logs or UI. The wrapper's own `--version` run prints it (the first test).
- The balanced default makes a project root with no source folder create-only. Claude's Write tool writes a temporary file and renames it, which a create-only folder refused at the time, leaving a `*.tmp.*` stub next to the target. A `create` folder now lets the command rename and remove the files it made, with one bug: in a project whose only rule is a manifest such as `package.json`, the rename is still refused ([project-policy.md](project-policy.md#what-each-right-means)). A source folder such as `src/` works either way.
- `--add-dir=<base>/userdata/attachments` names a directory that does not exist in the view, and Claude started and finished the thread without complaint.
- OpenCode threads through the broker keep the restricted network, so T3's MCP endpoint is reachable only when the broker is started with `--allow-loopback <T3's port>`.

## Unknowns

- **Claude with a missing `--add-dir`.** Resolved by the end-to-end check
  above: a real thread started with the missing attachments directory and
  completed.
- **Duplicate `--append-system-prompt`.** Resolved: the generated wrappers
  pass `--no-notice`, so no shim is installed, and without it the shim adds
  nothing when the caller already passed one (`headless.test.mjs`).
- **Codex `developer_instructions` via shim.** Codex starts with
  `-c developer_instructions=… app-server …` (measured), but its interaction
  with T3's per-thread config overrides over a long session was not exercised.
- **Effect spawner group semantics for OpenCode.** T3 spawns OpenCode
  `detached`, so SIGTERM should reach the group; the exact `kill` targeting
  lives in `@effect/platform-node` internals and was not traced. The systemd
  scope stop covers the gap when scopes are on.
- **OpenCode v2 session spawn.** The v2 adapter reuses the same server
  owner/runtime (cited above), but its per-session directory/tool plumbing was
  only skimmed.
- **MCP endpoint port lifetime.** The wrappers find T3's ports when the
  session starts (`--allow-parent-loopback`), and the broker is given one port
  for its lifetime, so it matters whether T3's MCP port is stable per server run and who else
  connects to it (user stdio MCP servers spawned by agents would also need
  it, from inside the sandbox). `McpSessionRegistry.ts` was cited, not read
  in full.
- **Concurrent Claude threads on one `CLAUDE_CONFIG_DIR`.** Vajra binds
  `~/.claude.json` per session; Claude's own in-place update note applies
  (`docs/agents.md:31`). Whether concurrent T3 Claude threads already contend
  unsandboxed was not investigated.
- **Live end-to-end proof.** Done for Claude and for the OpenCode broker, see
  "End-to-end check" (boot, tool calls, an MCP `t3-code` call, the refused
  sentinels). Not covered there: `git status` in the thread
  worktree, Codex (no per-thread route), Antigravity.

- **Antigravity.** The fourth provider (`driverKind: antigravity`, the
  `agy` ACP server, one process per session in the thread worktree) is
  covered separately in [t3-antigravity.md](t3-antigravity.md). The
  `antigravity` profile and wrapper it asks for are built; a signed-in
  Antigravity thread through T3 has not been run.
