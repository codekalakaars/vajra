# OpenCode per thread, through a Vajra broker

> **Status: experimental.** The T3 Code integration is paused and is **not
> part of the 0.1.0 CLI support promise** (see
> [support.md](support.md#support-promise-for-010)). It may change or be
> removed without notice; this document is kept as the record of the work.

Can one shared OpenCode server be replaced by a small Vajra broker, so that
each T3 thread's OpenCode work runs in its own confined child server, with no
change to T3 Code except pointing its existing external-server setting at the
broker? This document answers that from the T3 Code source at `v0.1.15`, from
the pinned OpenCode 2.0.28 client/protocol packages T3 ships, and from running
the installed OpenCode 2.5.1 server, unconfined and under Vajra, with throwaway
state only. It is the feasibility record for task O1; the broker it justifies
is specified in section 4 and implemented as `vajra opencode-broker`.

**Verdict, up front: GO.** Every endpoint T3's OpenCode 2 driver uses can be
routed: location-scoped calls carry the directory in one of three places the
broker can read (the `location[directory]` query parameter, the JSON body's
`location.directory` on session create, or the v1 `x-opencode-directory`
header / `directory` query), session-scoped calls carry only a session id and
the broker routes those by a session→directory map it learns from create/get
responses (the session's directory is also recoverable from the shared
database on a map miss), the global health/info endpoints can go to a neutral
child, and the one global stream, `/api/event`, can be merged from the
children. Concurrent children sharing one OpenCode state directory are safe
once the first start has migrated the database; the broker therefore
serialises child starts. Nothing in T3 needs to change.

## Sources and method

- T3 Code at tag `v0.1.15` (commit `4a68c84103da3859d8b363a009216590b1b795ed`),
  cloned shallowly into a scratch directory (`/tmp/opencode/o1/t3code`).
  Paths below are relative to that repository root.
- The OpenCode client/protocol packages T3 pins (`@opencode/client`,
  `@opencode/protocol`, `@opencode/schema` all `2.0.28`,
  `packages/provider-opencode/package.json:52-55`) were fetched from the npm
  registry into scratch and read for the wire format; the installed server is
  OpenCode **2.5.1**.
- Measured on this machine, all with a throwaway `HOME`/XDG tree under
  `/tmp/opencode/o1/`, `DISPLAY`/`WAYLAND_DISPLAY`/`XAUTHORITY` unset, own
  free loopback ports, and a fake server password: `/api/info`,
  `/openapi.json` (571048 bytes, paths enumerated), session
  create/list/get/patch, provider/model/agent/location/config reads, the
  `/api/shell` command endpoint (no model involved), the `/api/event` SSE
  stream, two servers sharing one state tree, simultaneous first starts, and
  the same two servers confined by Vajra per directory (section 3).
- Safety: the user's running T3 Code was not signalled, restarted or probed.
  No file under `~/.t3/userdata` or `~/.config/t3code-v2` was read or printed.
  No prompt was sent to any model API; every request below needs no model
  (health, session metadata, shell `cat` of a sentinel file through
  OpenCode's own shell endpoint).

## 1. What T3 sends, and how the directory travels

### The external-server setting and its probe

Settings are `serverUrl` and `serverPassword` beside `binaryPath`
(`packages/provider-opencode/src/settings.ts:19-52`). With a `serverUrl` set,
T3 never spawns OpenCode; it connects to that URL and verifies it with
`server.info()` (`packages/provider-opencode/src/server/v2/OpenCode2Server.ts:87-88,150-166`).
The version probe for an external server tries `GET /api/info` first, then
`GET /global/health`, with no directory on either, and sends
`Authorization: Basic base64("opencode:" + password)` only when a password is
configured (`packages/provider-opencode/src/server/versionProbe.ts:96-115,182-184`).
A 200 JSON `/api/info` naming `{version, pid}` classifies the server as
generation **v2** (`versionProbe.ts:24-35,53-56`), which selects the v2
driver for everything else; the installed 2.5.1 binary is v2, so the v2
driver is the one that matters here. (The v1 driver, used only against
OpenCode 1.x servers, sends the same Basic header and conveys its directory
as a client-level `x-opencode-directory` header — see
`OpenCodeRuntime.ts:594-606` and the SDK inventory test's header/query
fallback at `OpenCodeRuntime.inventory.test.ts:63-64`. The broker supports
both conveyances; section 4 says how.)

For its own spawned v2 server T3 generates a password and passes it as
`OPENCODE_PASSWORD`, explicitly dropping any inherited
`OPENCODE_SERVER_PASSWORD`
(`packages/provider-opencode/src/server/v2/OpenCode2Server.ts:45-58,168-174`).
Measured against the real server: with `OPENCODE_PASSWORD` set, Basic
`opencode:<password>` is accepted and any other user name (including empty)
is rejected with the same 401 — matching T3's comment "OpenCode 2 accepts
only HTTP Basic auth, always with this user name"
(`packages/provider-opencode/src/server/v2/OpenCode2Client.ts:22-23`). The
header is set on every v2 request (`OpenCode2Client.ts:283-286`, builder at
201-205).

### The calls the v2 driver makes, and where the directory is

Read from `packages/provider-opencode/src/server/v2/adapter.ts`,
`driver.ts`, `textGeneration.ts`, `openCode2Catalog.ts` and the pinned
protocol package (`@opencode/protocol@2.0.28`, `dist/groups/*.js`). There are
four shapes:

1. **Location in the query string**, as `location[directory]=<dir>`:
   model/provider/agent/skill/command/MCP/shell/fs/worktree/vcs reads and
   writes all take a `location` argument (for example
   `openCode2Catalog.ts:10-14`, `adapter.ts:4161,4187,4957-4958,5013,2091,4572,4641,4702`,
   and the hand-built `/api/fs/read/<file>?location[directory]=…` at
   `OpenCode2Client.ts:340-343`). The server also accepts the
   `x-opencode-directory` header for the same purpose (measured).
2. **Location in the JSON body, session create only**:
   `client.session.create({ location: { directory }, … })`
   (`adapter.ts:5192-5193`). The protocol definition puts `location` in the
   payload, not the query (`@opencode/protocol` `groups/session.js`,
   `session.create` endpoint). **Measured:** on a server started in
   directory A, create with the directory in the body made the session in B;
   create with it only in a header or query silently made the session in A.
   A broker that routes create by header/query alone would put every session
   in the neutral/wrong child, so the broker must read this body.
3. **Session id only**: everything under `/api/session/{sessionID}/…`
   (prompt, command, interrupt, compact, inbox, form list/reply/cancel,
   permission list/reply, message list/get, revert, switch agent/model,
   instructions, shell jobs via `?sessionID=`, and `session.get` itself)
   carries no directory from T3 (for example `adapter.ts:2609-2614` interrupt,
   `2653-2677` permission reply/list, `5250` get, `5330-5393` switch calls).
   Server-side, those endpoints run under a session-location middleware that
   looks the session up by id and provides its stored location (visible in
   the server binary; the protocol attaches the middleware to exactly these
   endpoints, `groups/session.js`). So the directory is *derivable*, but only
   from the session id — the broker needs its own session→directory map
   (section 4). Two neighbours carry the directory differently and the broker
   must treat them specially: `session.move` takes the *destination* in the
   body (`adapter.ts:5270-5273`, body field `directory`), so it routes by the
   session's current directory and then re-maps the session; and
   `session.list` takes `?directory=` (or a project id) in the query
   (protocol `groups/session.js`, `session.list`).
4. **No directory at all (global)**:
   - `GET /api/info` — version probe/verify above; only the version is used
     (`OpenCode2Server.ts:118`).
   - `GET /api/event` — the event stream. T3's hand-built reader requests
     exactly `/api/event` with `Accept: text/event-stream` and no directory
     (`OpenCode2Client.ts:175-181`). It subscribes **once** per connection,
     before any session/prompt work (`adapter.ts:4095-4098`), and again in
     the driver to watch location scans (`driver.ts:437-474`); every event
     carries its own `location.directory` when it has one
     (`driver.ts:448-452`). Measured (section 2): a process's `/api/event`
     carries events **across all locations loaded in that process**, so a
     merged stream of the children's streams is a faithful substitute.
   - `GET /api/session/active` — `client.session.active()` has no arguments
     (`adapter.ts:3873,4326,5068,5330`). Its own description says it lists
     "foreground Session drains currently owned by this OpenCode process" —
     it is per-process, not derivable from the shared database. The broker
     merges the per-child answers into one object.
   - `GET /api/experimental/usage/limits` optionally takes
     `location[directory]` (`v2/usageLimits.ts:76-79`) and otherwise answers
     for the server's default location; routed by the query when present.

T3 does not use OpenCode's PTY HTTP/WebSocket surface in the v2 driver (its
terminal is a host-side node-pty, `apps/server/src/terminal/`). The server
does expose `GET /api/pty/{ptyID}/connect`, a WebSocket upgrade that carries
`location[directory]` as a query parameter and may authenticate with a
single-use `ticket` query parameter instead of Basic auth (protocol
`groups/pty.js`). The broker proxies that upgrade by the same query (or a
pty→directory map learned at create) and lets the child validate the ticket;
requiring Basic there too would break ticket-only clients for no gain, and
the broker still replaces the header with the child's own credential
upstream. No other T3 request uses a WebSocket.

## 2. What the real opencode 2.5.1 server does (measured)

With `OPENCODE_PASSWORD` set and a throwaway state tree:

- Auth: `GET /api/info` without/with wrong credentials → 401
  `{"_tag":"UnauthorizedError",…}`; Basic `opencode:<password>` → 200.
  Non-API paths (unknown routes, `/global/health` on this v2 build) fall
  back to the web UI's HTML with 200, which is why T3's probe requires a
  JSON content type before classifying (section 1).
- Per-directory vs global, from `/openapi.json` and live calls on a server
  started in directory A: `/api/provider`, `/api/model`, `/api/agent`,
  `/api/location`, `/api/config`, `/api/pty`, `/api/shell` and friends answer
  for the **requested** location when given `location[directory]` (the
  response echoes `location.directory`), and for the server's start
  directory otherwise. One process therefore multiplexes locations
  in-process — but its tools, file reads and shell commands execute with the
  process's own rights, which is exactly what per-thread confinement must
  shrink. `/api/info` is global. `/api/session` list with `?directory=B`
  returned only B's session; unfiltered it returned every session in the
  database. `/api/session/active` returned `{}` on both of two servers
  (per-process, section 1).
- Sessions are stored in one SQLite database,
  `$XDG_DATA_HOME/opencode/opencode.db` (WAL sidecars beside it), keyed by
  session id with a `directory` column per session (the harvested schema in
  T3's own `usage.fixture.ts` shows `session_v2(id, project_id, …, directory, …)`;
  T3 even reads this database directly for usage, `usage.ts`). Measured:
  a session created on server A (started in A, body location B) was returned
  by `GET /api/session/{id}` on server B, with its B location intact, and
  both servers kept serving concurrently afterwards. So a session id alone
  is enough to *find* a session from any child, and the response carries the
  directory the broker needs for the map.
- **First-start race (measured, load-bearing):** two servers started
  simultaneously against a *fresh* state tree: one died with
  `SQLiteError: table account_state already exists` while running its
  migrations; the survivor served normally. Staggered starts, and any starts
  after the database exists, were fine. The broker must serialise child
  starts (start one, wait until `/api/info` answers, then start the next)
  and retry a child that dies during startup once. This is the only
  concurrency hazard found in shared storage.
- Events: subscribing to server A's `/api/event` delivered, unprompted,
  the `*.updated` location-scan events for directory B (loaded on A by a
  B-scoped read) as well as A's own, each with `location.directory`;
  server B's stream delivered the `session.renamed` event for a rename B
  itself performed. I.e. the stream is per-process and cross-location —
  merging the children's streams reproduces one server's stream. The
  protocol says the same in words: "Subscribe to native events … across all
  server locations" (`/api/event` in the OpenAPI document). Heartbeats
  (`: heartbeat` comments) arrive on each stream; T3 tolerates 45 s of
  silence (`OpenCode2Client.ts:132-133`), so the merged stream must keep at
  least one child's heartbeat flowing — the always-present neutral child
  guarantees that.

## 3. The real server, confined per directory by Vajra (measured)

Two children at once, each exactly the broker's planned command shape
(throwaway `HOME` with the opencode profile directories pre-created, the
real `opencode` binary resolved from `PATH`, open network mode so the host
can reach loopback):

```
vajra run --headless --no-notice --agent opencode --project <dirA> -- opencode serve --hostname 127.0.0.1 --port <pA>
vajra run --headless --no-notice --agent opencode --project <dirB> -- opencode serve --hostname 127.0.0.1 --port <pB>
```

Each printed Vajra's status line on stderr (`writable none (read-only); …
network: open` for these scratch repos) and OpenCode's `server listening`
line on stdout, and answered `/api/info` from the host. Through each
child's own API:

- `POST /api/session` created a session located in that child's directory.
- `POST /api/shell?location[directory]=<own>` with `cat sentinelA.txt`
  (resp. B) returned that child's sentinel via the shell output endpoint.
- The same call with the other directory's sentinel — by absolute path and
  by `../` relative path — returned `No such file or directory` in both
  directions: inside child A, dirB does not exist in the view, and vice
  versa.

So a child confined to one thread directory cannot even *see* the other
thread's files, while sharing the profile state (both children used the
one throwaway `HOME`'s opencode directories and the one database).
Section 4's broker is a routing layer in front of exactly these children.

## 4. Broker routing design (what phase 2 builds)

`vajra opencode-broker [--listen 127.0.0.1:<port>] --root <dir>...
[--idle-timeout <seconds>] [--password-env <NAME>]
[--allow-loopback <port>]...`

*Since this design was written the children keep the restricted network: each
runs with `--publish <port>`, so the broker reaches it through the host's
loopback, and with `--stop-with-parent`, so none outlives the broker.
`--allow-loopback` names a host port, such as T3's, that every child may reach.
At most 32 directory children are alive at once. The flags are in
[cli.md](cli.md#vajra-opencode-broker).*

- **Auth.** The broker requires the Basic credential T3 sends
  (`opencode:<password>`, password read from the environment variable the
  user names with `--password-env`; never a command-line value, never
  printed). Comparison is constant-time. The one exception is the PTY
  WebSocket upgrade with a `ticket` query parameter, which the child
  validates (section 1). Everything upstream to a child uses that child's
  own freshly generated `OPENCODE_PASSWORD`, never exposed.
- **Directory validation.** Any directory a request names (query, header, or
  body `location.directory`/`directory`) is resolved with `realpath` and
  must lie inside one of the `--root` directories (no symlink escape), and
  must not be `$HOME`, a parent of `$HOME`, `/` or a system directory —
  the same refusals `resolveProject` already applies
  (`packages/vajra/src/cli/project-root.ts:86-144`). Otherwise 403, before
  any child starts. This is what stops an API caller from choosing an
  arbitrary project for a child. Requests with no directory go to a neutral
  child whose project is an empty broker-created directory.
- **Routing, in order.** (a) `/api/event`: merged stream (below).
  (b) `/api/session/active`: merged answer from all live children.
  (c) A real session id in the path (or `?sessionID=` on the job endpoints):
  the session→directory map; on a miss the broker asks a live child (or the
  neutral child, whose shared database answers for every session) for
  `GET /api/session/{id}`, learns the directory from the response, validates
  it against the roots, and only then forwards. `session.move` is routed by
  the session's current directory, its body destination is validated, and
  the map is updated on success. (d) An explicit directory hint:
  `location[directory]` query, then `directory` query, then
  `x-opencode-directory` header (URL-decoded), then the JSON body's
  `location.directory` / `directory`. The body is read only when the request
  needs it for routing (create/move) and is then forwarded intact.
  (e) Otherwise the neutral child. Successful session create/fork/import/
  get/list responses are observed (headers/status preserved, bodies passed
  through unbuffered apart from the small JSON copy needed to learn
  id→directory) so the map stays current across child restarts; a restarted
  child re-learns its sessions from the shared database the same way.
- **Children.** One per directory, keyed by the validated directory,
  started lazily exactly as measured in section 3, **serialised** (one
  start at a time, readiness polled on the child's `/api/info`) because of
  the first-start migration race, and restarted once if it dies. Idle
  children are reaped after `--idle-timeout`; the broker forwards
  SIGTERM/SIGINT/SIGHUP to every child and leaves no orphans. Each child is
  bound to its own free loopback port with its own generated password.
- **Events.** The broker subscribes to each child's `/api/event` as soon as
  the child is ready (before forwarding the request that triggered its
  start, so a location scan the child performs for that request is not
  missed) and fans the raw chunks out, unbuffered, to every downstream
  `/api/event` response. A child that is reaped or dies simply stops
  contributing; the neutral child is never idle-reaped, so a heartbeat
  always flows while the broker runs.
- **WebSockets.** An upgrade request (the PTY connect) is routed by its
  `location[directory]` query or the pty→directory map learned from pty
  create/list responses, then proxied as a raw byte pipe to the child.

### What this does and does not protect

Protected, per thread: the agent's tools and the OpenCode server run under
that thread directory's Vajra view — the other thread's project files,
`~/.ssh`, other agents' state and the rest of `$HOME` are absent, as
measured in section 3. Not protected, by design and worth saying plainly:
all children share the one opencode profile state (login, the shared
session database, shell-output files), because that is the state the real
server itself uses and sessions must survive child restarts; a confined
agent that bypasses OpenCode and reads the database file directly could
read other threads' transcripts. That is strictly less exposure than the
one shared server T3 runs today (where every thread already shares one
process in one directory), but it is not per-thread secrecy of OpenCode's
own state. The network is restricted: a child reaches
OpenCode's own hosts, the project's registries and the loopback ports named
with `--allow-loopback`, and the broker refuses to name its own port there.
File reads T3 asks for *outside* the roots (for example an image
preview whose file is not under the thread directory,
`OpenCode2Client.ts:332-343`) are refused 403 rather than routed — the
preview fails, the session does not.

### Unknowns and residual risks

- The skill-scan event race (`driver.ts:465,498-535`): T3 waits for a
  scan-end event on its subscription before trusting a first skill/command
  read of a directory. The broker's subscribe-at-child-start ordering
  (section 4) covers the paths measured; a scan that completes on a child
  before any downstream subscriber exists is missed exactly as it would be
  on a single server between subscriptions, and T3 already handles that
  case (`driver.ts:536-537`).
- Per-process surfaces other than the two merged ones (for example
  `/api/event-watches/*`, global form/permission lists) are routed to the
  neutral child. The v2 driver does not use them (it uses the
  session-scoped variants); a future driver that did would see only the
  neutral child's in-memory state.
- Session `move` to a directory outside the roots is refused (403) instead
  of performed; T3's resume-move only targets the thread's own worktree,
  which the user must include in `--root`.
- A v1 OpenCode binary behind the broker would answer the probe's
  `/global/health` instead of `/api/info`; the broker forwards both to the
  neutral child, so generation detection still works, and v1's
  header/query directory conveyance is routed as in section 4(d). Not
  measured here (only 2.5.1 is installed); the v2 path is the tested one.

## Verdict against the criteria

Routing by directory is possible for every endpoint T3 uses (section 1,
shapes 1–3); the global endpoints and the event stream can be served by a
neutral child or merged (section 1 shape 4, section 2); concurrent
children are safe once starts are serialised (section 2 race, section 3
live test). **GO.** No change in T3 is required beyond setting its
existing OpenCode `serverUrl`/`serverPassword` to the broker's loopback
address and password.
