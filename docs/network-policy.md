# Network policy design and prototype results

## Goal and current status

A confined coding agent should reach only developer-approved model APIs and package registries. Proxy environment variables are advisory: a process can ignore them. Restricted mode needs a kernel-enforced network namespace with no route except to a small egress proxy that enforces host and port policy.

The first provider target in the existing design is OpenCode Go at `opencode.ai:443`; its current provider documentation is linked at [OpenCode Go](https://docs.opencode.ai/docs/go/). The provider hostname belongs in policy, not a hard-coded URL path. Other hosts — another provider's API, a login or telemetry host, a registry of an ecosystem the project does not use — need explicit opt-in.

**Restricted networking is now wired into the shell, and it is the default.** `"network": { "mode": "restricted" }` in `.vajra.json` runs the shell in a private network namespace with only namespace-local loopback, and reaches only the effective `host:443` list through a host egress proxy. When the key is omitted (in a project file, in the user configuration, and on the command line alike) the same restricted default applies — the agent's model API plus the registries of the ecosystems found in the project (see "The default" below). Only an explicit `"mode": "open"` runs without restriction, and prints `network: NOT restricted`; in a project's `.vajra.json` that applies only for a file the developer trusted (`vajra trust`, or a yes at the prompt): an open network, or hosts beyond the default list, shipped in a cloned repository are dropped with one stderr line until then (see [user-config.md](user-config.md#your-consent-to-one-file)).

The pieces are `packages/vajra/src/network/proxy.ts` (the host Unix-socket CONNECT proxy), `packages/vajra/src/network/session.ts` (private runtime directory, proxy lifecycle, denial report, restart), `packages/vajra/src/network/relay.ts` (the namespace-local TCP relay), `packages/vajra/src/view/launch.ts` (`--unshare-net` and the single socket mount), `packages/vajra/src/cli/shell-inner.ts` (relay before the guard, proxy environment) and `packages/vajra/src/cli/shell.ts` (fail-closed start, teardown and restart). `packages/vajra/src/guard/network-policy.ts` still owns validation.

A restricted shell prints its banner only after the namespace, proxy and relay are running and Landlock and seccomp have been applied. If any setup step fails, it refuses to start rather than fall back. The end-to-end tests are in `packages/vajra/test/network-isolation.test.mjs`; relay tests are in `packages/vajra/test/network-relay.test.mjs`.

## Recommended path

```text
agent and shell
  |  private network namespace; only namespace-local loopback
  |  HTTPS_PROXY=http://127.0.0.1:<relay-port>
  v
relay started inside namespace before Landlock
  |  one bind-mounted Unix stream socket
  v
host egress proxy (Unix socket only; no host TCP listener)
  |  host resolves, validates every result, pins one checked address
  v
approved hostname:port
```

The relay starts inside the namespace before Landlock and seccomp, listens on namespace loopback, and opens a fresh Unix-socket connection per tunnel. The test `restricted: an allowlisted name works through the relay, after the guard is applied` proves that `connect()` to the mounted Unix socket still works after the guard (<abbr>Linux</abbr> ABI 4 and Vajra's seccomp filter); the relay's listening socket is not the thing Landlock would mediate. The shell may also connect directly to the mounted proxy socket; that remains safe only because the proxy applies the same policy to every request. Neither path gives the shell a host network route. The proxy runs outside the confined process tree, and its per-shell socket directory is private to the developer (mode `0700`).

The proxy accepts CONNECT only. It parses one bounded header block, rejects ambiguous or body-bearing requests, then copies bytes without interpreting the TLS stream. It resolves names itself, rejects any answer in a loopback, private, link-local or special-use range, and connects to a checked address rather than resolving again. It permits exact `hostname:port` entries only; subdomains require a separately explicit rule. IP literals are denied. The initial policy permits TCP 443 only.

The proxy returns useful refusals, for example: `Denied packages.example:443; add it to the network allowlist in .vajra.json to permit it.` It uses bounded DNS, connect and header timeouts and an 8 KiB CONNECT header limit. It must never bind a host TCP port. DNS requests are made by the host proxy, not the confined agent.

## Policy shape

Keep open networking an explicit mode and restricted networking a separate, validated mode:

```json
{
  "version": 1,
  "network": {
    "mode": "restricted",
    "presets": ["opencode-go"],
    "allow": ["api.anthropic.com:443", "registry.npmjs.org:443"]
  }
}
```

`allow` entries are exact ASCII DNS names and ports. IP literals, malformed names, duplicate entries, non-443 ports in the first version, wildcards, and private/special-use resolutions are refused. Presets are versioned, local Vajra data, expanded into visible exact host entries; they are never fetched or silently updated while a shell runs. The developer can inspect the effective list on the control page and add exact entries. `opencode-go` expands to `models.opencode.ai:443` and `opencode.ai:443` (the model-catalog and model-API hosts measured for OpenCode in [agent-hosts.md](agent-hosts.md)), `anthropic` to `api.anthropic.com:443` and `platform.claude.com:443` (Claude's token endpoint, named in its binary), `openai` to `api.openai.com:443` (an API-key login), `chatgpt` to `chatgpt.com:443` (measured: Codex signed in with ChatGPT talks to ChatGPT's backend, not the API) and `auth.openai.com:443` (its token endpoint). Codex gets both `openai` and `chatgpt`. Agent-specific presets are conveniences only: the effective list is shown and the agent can still call every host in it. The restricted default already includes the registries of the ecosystems found in the project; naming an ecosystem preset explicitly (or an `allow` host) adds hosts beyond that default.

Ecosystem presets (from the table in `src/ecosystems/index.ts`, each host
carrying a `measured` or `documented` status with its source in
[ecosystems.md](ecosystems.md) and in `NETWORK_PRESET_DETAILS`):
`npm` → `registry.npmjs.org:443`; `pypi` → `pypi.org:443`,
`files.pythonhosted.org:443`; `go` → `proxy.golang.org:443`,
`sum.golang.org:443`; `crates` → `crates.io:443`, `index.crates.io:443`,
`static.crates.io:443`; `maven` → `repo.maven.apache.org:443`,
`repo1.maven.org:443`; `gradle` → `plugins.gradle.org:443`,
`services.gradle.org:443`, `repo.maven.apache.org:443`, `repo1.maven.org:443`;
`nuget` → `api.nuget.org:443`; `packagist` → `repo.packagist.org:443`,
`api.github.com:443`, `codeload.github.com:443`, `packagist.org:443`;
`rubygems` → `rubygems.org:443`, `index.rubygems.org:443`; `jsr` →
`jsr.io:443`, `deno.land:443`, `registry.npmjs.org:443`; `pub` →
`pub.dev:443`, `storage.googleapis.com:443`; `hex` → `repo.hex.pm:443`,
`hex.pm:443`; `hackage` → `hackage.haskell.org:443`. Measured hosts were
observed in an empty-allowlist restricted run and then proven sufficient by a
succeeding rerun (see the measurement table in [ecosystems.md](ecosystems.md));
rest are documented from the tools' own docs and labelled as such there.

One ecosystem needs more than the proxy variables: the JVM ignores
`HTTPS_PROXY`, so in restricted mode a Maven or Gradle project also receives
the relay as JVM system properties, a generated Gradle
`gradle.properties`, and (for Maven, whose resolver reads proxies from
settings, not system properties) a generated Maven `settings.xml`. This is
restricted-mode-only and JVM-projects-only; see [ecosystems.md](ecosystems.md).

If `network` is omitted, the default applies and the shell is restricted (see "The default" below). An explicit `"mode": "open"` prints `network: NOT restricted`. A successfully launched restricted shell prints `network: restricted to ...` (or `restricted: no hosts allowed`).

Restarting after a policy edit tears down the old shell, proxy, relay and socket, then creates them from the newly validated list. No live allowlist edits. If bubblewrap cannot create the network namespace, the relay cannot bind loopback, the Unix socket cannot be mounted, or the proxy fails, refuse restricted mode. Never retry without `--unshare-net`.

## Prototype setup and reproducibility

`prototypes/network/` contains a plain-Node CONNECT proxy, a namespace-local TCP relay, an inside launcher, a host fixture, and a Landlock ABI 4 probe. No runtime npm dependencies were added. Run the complete local matrix with:

```bash
prototypes/network/run-tests.sh
```

It starts and cleans up local TCP, UDP, abstract-Unix and proxy fixtures; runs H4 against local fixtures; then runs the shell matrix through rootless `bwrap --unshare-net`. The only optional Internet request is one `curl` HTTPS GET to `https://example.com/` through the allowlisted proxy, with a five-second timeout. This machine completed it with HTTP 200. All other destinations in this run were local, denied before DNS, or direct probes that failed in the namespace. The loopback DNS-rebinding test uses the proxy's local `TEST_RESOLVE` hook; the hook is absent from normal operation.

Test environment: Ubuntu Linux, kernel `6.8.0-136-generic`, bubblewrap `0.9.0`, Node `v24.16.0`, non-root uid 1000. The host had LAN `192.168.29.62`, Docker bridge addresses `172.17.0.1`, `172.18.0.1`, `172.20.0.1`, and libvirt bridge `192.168.122.1`. The fixtures preflight their host loopback TCP listener and host abstract socket before entering the namespace.

### Exact result from `prototypes/network/run-tests.sh`

```text
host fixture preflight: PASS listening on 127.0.0.1:60899 (host-service)
host abstract fixture preflight: PASS listening on @vajra-netns-probe (host-service)
Landlock ABI: 4
TCP 127.0.0.1:60899 allowed port: PASS connected
TCP 127.0.0.1:5432 unallowed port: FAIL EACCES (expected)
UDP 127.0.0.1:43744: PASS local reply (not covered by Landlock network rules)
direct IPv4 TCP 1.1.1.1:443: FAIL ENETUNREACH
direct IPv6 TCP 2606:4700:4700::1111:443: FAIL ENETUNREACH
direct public-name TCP example.com:443: FAIL ENOTFOUND
direct DNS UDP to 8.8.8.8:53: FAIL ENETUNREACH
direct DNS TCP to 8.8.8.8:53: FAIL ENETUNREACH
getent hosts example.com: FAIL exit 2
ICMP ping 1.1.1.1: FAIL exit 2
raw socket creation: FAIL PermissionError: [Errno 1] Operation not permitted
host loopback TCP 60899: FAIL ECONNREFUSED
host/LAN/bridge TCP 192.168.29.62:5432: FAIL ENETUNREACH
host/LAN/bridge TCP 172.17.0.1:5432: FAIL ENETUNREACH
host/LAN/bridge TCP 172.18.0.1:5432: FAIL ENETUNREACH
host/LAN/bridge TCP 172.20.0.1:5432: FAIL ENETUNREACH
host/LAN/bridge TCP 192.168.122.1:5432: FAIL ENETUNREACH
host abstract Unix socket @vajra-netns-probe: FAIL ConnectionRefusedError: [Errno 111] Connection refused
host filesystem Docker socket /run/docker.sock: HTTP/1.1 200 OK OK
namespace-local dev server: PASS 127.0.0.1 works inside namespace
Unix proxy denied host: HTTP/1.1 403 Forbidden Denied denied.invalid:443; add it to Vajra's network allowlist to permit it.
CONNECT allowed host on 8443: HTTP/1.1 403 Forbidden Denied port 8443; only TCP 443 is permitted.
CONNECT IP literal: HTTP/1.1 403 Forbidden IP-literal CONNECT targets are denied: 1.1.1.1:443
CONNECT loopback-resolving allowed name: HTTP/1.1 403 Forbidden Denied loopback.test:443; DNS resolved to a loopback, private, link-local or special-use address.
CONNECT smuggling request line: HTTP/1.1 400 Bad Request Expected one unambiguous CONNECT host:port request
CONNECT smuggling content-length: HTTP/1.1 400 Bad Request Expected one unambiguous CONNECT host:port request
oversized CONNECT: HTTP/1.1 431 Request Header Fields Too Large CONNECT headers exceed 8192 bytes
curl HTTPS_PROXY GET https://example.com/: PASS HTTP 200
Node fetch with HTTPS_PROXY set (default runtime behavior): FAIL closed: ENOTFOUND
```

The ephemeral ports vary by run. Curl honored `HTTPS_PROXY`; Node 24's built-in `fetch` did not honor the proxy variables by default and failed closed on direct DNS. Vajra sets `NODE_USE_ENV_PROXY=1`, which makes Node 24's built-in `fetch` use them; see the developer-impact section. Direct sockets, `getent`, ping and raw sockets did not bypass the namespace. Agents that ignore proxy variables therefore lose network access rather than gaining a direct route. A runtime with an explicit proxy mode or a tool-specific proxy agent can use the relay.

### Results and what they establish

- **H1 proven on this host.** Rootless `bwrap --unshare-net` starts with namespace-local `127.0.0.1`/`::1` and no external route. IPv4, IPv6, LAN, Docker/libvirt bridge, TCP DNS and UDP DNS probes returned `ENETUNREACH`; a hostname without proxy DNS returned `ENOTFOUND`. Namespace-local loopback works for the agent's own development servers. The host's TCP listener was preflighted before entry; its loopback address in the namespace is a different loopback and returned `ECONNREFUSED`.
- **H2 proven as a prototype path.** A host-only Unix stream proxy socket was bind-mounted into the namespace; the relay listened on namespace loopback; a proxied `curl` GET completed end-to-end. Proxy denial also worked when a client connected directly to the mounted Unix socket. This demonstrates the path, not lifecycle integration with Vajra.
- **H3 exercised with passing negative cases.** The test denied an unapproved name, wrong port, IPv4 literal, a test-injected loopback DNS answer, malformed/smuggling request lines, a body-bearing CONNECT, and an oversized header. It checks all returned DNS addresses and connects to a checked address. The proxy does not inspect TLS payloads.
- **H4 proven on this host (Landlock ABI 4).** `LANDLOCK_ACCESS_NET_CONNECT_TCP` with a port rule allowed TCP to the local fixture on the named port and denied TCP to port 5432 with `EACCES`. A local UDP exchange still succeeded. Landlock network rules are TCP port rules: they cannot distinguish hostnames or addresses, and they do not restrict UDP, DNS or QUIC. H4 is a useful additional TCP restriction, not a substitute for the namespace and proxy.

**Host filesystem sockets.** The bwrap-only prototype could connect to the host's visible `/run/docker.sock` and received `HTTP/1.1 200 OK` from the harmless Docker `/_ping` endpoint. That prototype did not apply Vajra's view, so it did not test the current shell. The current view does not mount `/run`, `/run/user`, `/run/dbus` or the user runtime directory, and [`view-invisible.test.mjs`](../packages/vajra/test/view-invisible.test.mjs) checks the host sockets that exist among `/run/docker.sock`, `/run/user/<uid>/bus`, `/run/user/<uid>/gnupg/S.gpg-agent`, `/run/dbus/system_bus_socket` and the systemd-resolved socket, and asserts they are absent or cannot be connected to. A live Docker `/_ping` request through the complete restricted stack has not been run, so this is evidence of the mount policy, not an end-to-end Docker test. A socket inside a granted directory remains a separate local capability; keep authority sockets out of granted trees.

Abstract Unix sockets are different: the host fixture was listening at `@vajra-netns-probe` before entry, and the same address returned `ECONNREFUSED` in the isolated namespace. They are isolated per network namespace on this kernel. This confirms the control page's host TCP loopback listener will be unreachable from the shell; that is an added boundary. It must stay bound to host loopback with its existing token, Host and Origin checks.

## Developer and agent impact

- Host services on `127.0.0.1`, including a database at `127.0.0.1:5432`, are no longer the shell's loopback. The developer can run that service inside the confined namespace, or name its port with `--allow-loopback <port>`, which forwards that exact port and nothing else (see "Loopback forwarding" below). Forwarding a host Unix socket is not built. The startup line does not list the forwarded ports.
- The Docker daemon socket is reachable in the bwrap-only prototype described above. Do not assume a read-only root mount removes socket access. Integration must hide/deny host filesystem sockets before advertising restricted networking.
- Processes using `HTTP_PROXY`/`HTTPS_PROXY` can use approved hosts. Curl did. Tools that ignore those variables fail closed. In the production launch Vajra sets `NODE_USE_ENV_PROXY=1`; on this machine's Node `v24.16.0` that made the built-in `fetch` send its CONNECT through the proxy (verified with a local proxy), while the prototype's run without it failed closed at DNS as recorded above. Older Node versions, or an application with its own HTTP stack, may still need an explicit proxy agent/runtime setting. Package manager proxy variables/configuration must be set, and the registry must be opted in.
- The control page runs on host loopback and becomes unreachable from the isolated shell; a shell-local server on its own `127.0.0.1` remains available.

### Agent hostname evidence

Measured on 2026-12-10 for the installed versions (Claude Code 2.1.341, Codex CLI 0.175.0, OpenCode 2.5.1). The full method, per-agent tables, observed-versus-inferred split and the commands to repeat it are in **[agent-hosts.md](agent-hosts.md)**.

Each agent ran under `vajra` in restricted mode with an empty allowlist and a throwaway `HOME`, so every attempted connection was denied and printed by the proxy. None of the `--version` runs made a connection. On the first non-interactive model request the hosts below were **observed**:

| Agent | Observed on the model request | Model API (smallest allowlist) |
|---|---|---|
| Claude Code | `api.anthropic.com` | `api.anthropic.com:443` (`anthropic`) |
| Codex CLI | `github.com`, `api.openai.com`, `api.github.com`, `chatgpt.com` | `api.openai.com:443` (`openai`) |
| OpenCode | `models.opencode.ai` (catalog), `opencode.ai` (API) | `models.opencode.ai:443`, `opencode.ai:443` (`opencode-go`) |

Every shipped preset names the hosts the agent actually contacted. The `opencode-go` preset now includes both hosts measured for OpenCode, `opencode.ai` and the catalog host `models.opencode.ai`; omitting the catalog host did not stop the model request, but it printed a denial line at startup in every session. Codex's `github.com`, `api.github.com` and `chatgpt.com` (plugin marketplace and update check) were denied in the same run in which `api.openai.com` answered `401`; they are not required for a model request. With the model-API host denied, `codex exec` and `opencode run` retry until the caller's timeout instead of reporting a network error.

What this section used to say, and what replaced it: the earlier table listed hosts as "observed / likely needed" from `--version` runs plus binary strings and gave confidence levels. Those confidence statements are superseded by the measured table in [agent-hosts.md](agent-hosts.md). The claim that the three CLIs made no connection during `--version` is confirmed. The older guesses that Claude uses `claude.ai` and Sentry, that Codex uses `auth.openai.com`, `api.chatgpt.com` and Sentry, and that OpenCode uses `models.opencode.ai` are now split: only `models.opencode.ai` was observed, `chatgpt.com` was observed for Codex (but `api.chatgpt.com` was not), and the login, update and telemetry hosts are listed as **inferred** because no credential-free run reached them. The presets shipped then were the measured model hosts, plus for OpenCode the measured catalog host. Since then the token endpoints of Claude and ChatGPT, and ChatGPT's measured backend, were added; other login, telemetry and product-service hosts are still not included.

## Residual risks

- An approved TLS host is an outbound data channel. The agent can send any readable project data or credentials to every allowed API. Network filtering cannot decide whether an allowed request is appropriate.
- CONNECT leaves TLS end-to-end. The proxy sees the requested name, resolved address and timing, but not URL paths, headers or payloads.
- The host proxy performs DNS resolution. DNS names and timing are visible to the configured host resolver. DNS rebinding is addressed by checking every result and connecting to a pinned checked address; resolver compromise remains outside the proxy's control.
- A bug or compromise in the host proxy can use the host's network. Keep its parser small, its listener Unix-only, and its allowlist exact.
- A host filesystem Unix socket visible to the sandbox is a separate local capability. The current view hides `/run` and the tested host sockets, but a live Docker API request through the full restricted stack has not been run. A socket inside a granted directory remains reachable.
- A forwarded loopback port deliberately exposes a host service. The flags are opt-in and come from the command line only, for one session; the startup line does not name the ports.

## Implementation plan

1. **Finish the proxy — done (2026-12-10).** Production input validation and tests cover CONNECT parsing, exact hosts, ports, special-use IPv4/IPv6 answers, multiple DNS answers, pinning, timeouts and clear denials. Files: `packages/vajra/src/network/proxy.ts`, `packages/vajra/src/network/address.ts` (one range table), `packages/vajra/test/network-proxy.test.mjs`. The proxy is started and torn down by the session manager; it has no TCP listener.
2. **Add network policy parsing — done (2026-12-10).** The `network` key, versioned local presets and exact host entries are validated, and the expanded effective list is returned. Preset data is in `packages/vajra/src/guard/network-policy.ts`; `packages/vajra/src/guard/project-policy.ts` keeps the key in the loader JSON and the control page's save path preserves it. Files: `packages/vajra/src/guard/project-policy.ts`, `packages/vajra/src/guard/network-policy.ts`, `packages/vajra/src/guard/policy-error.ts`, `docs/project-policy.md`, `packages/vajra/test/network-policy.test.mjs`. Named local forwards were not part of this step; the command-line flags under "Loopback forwarding" came later.
3. **Build a fail-closed session manager — done (2026-12-10).** `packages/vajra/src/network/session.ts` makes a private 0700 runtime directory (under a private `$XDG_RUNTIME_DIR`, else a fresh `mkdtemp`), starts the egress proxy on `<dir>/egress.sock`, keeps a bounded denial log and prints each distinct denial once, and removes the socket and directory on close. `NetworkSessionManager` closes the old session before starting a new one on a restart. `packages/vajra/src/cli/shell.ts` owns it for the shell's life and tears it down on exit, restart, signals and an uncaught exit. Tests: `packages/vajra/test/network-isolation.test.mjs`.
4. **Extend the bubblewrap view — done (2026-12-10).** `packages/vajra/src/view/launch.ts` adds `--unshare-net`, `--dir` and one read-only bind of the proxy-socket directory at `/tmp/.vajra-egress` (socket `/tmp/.vajra-egress/egress.sock`); nothing else from the host is added. `packages/vajra/src/cli/shell-inner.ts` starts `packages/vajra/src/network/relay.ts` on namespace loopback before the guard and sets `HTTPS_PROXY`, `https_proxy`, `HTTP_PROXY`, `http_proxy`, `ALL_PROXY`, `all_proxy`, `NO_PROXY`/`no_proxy` and `NODE_USE_ENV_PROXY=1`. Node 24.16 on this machine honoured `NODE_USE_ENV_PROXY=1` (a local proxy saw the CONNECT).
5. **Close host socket paths — partly done.** The view does not mount `/run`, `/run/user`, `/run/dbus` or the user runtime directory, and `view-invisible.test.mjs` checks that the Docker, D-Bus, GPG-agent and systemd-resolved sockets that exist on the host are absent or refuse a connection. A live Docker `/_ping` through the complete restricted stack is **not tested**, and X11/Wayland sockets have not been added to a fixture. Open mode still shares pathname sockets inside granted directories and all abstract sockets.
6. **Add a defense-in-depth Landlock TCP rule — TODO.** Permit the namespace relay port in restricted mode and fail if the rule cannot be installed. It does not replace the network namespace. Files: `packages/native/src/sandbox/linux/mod.rs`, `packages/native/src/sandbox.rs`, native tests.
7. **Expose honest status and lifecycle — done (2026-12-10).** Open mode prints `vajra: network: NOT restricted`. Restricted mode prints `vajra: network: restricted to ...` (or `restricted: no hosts allowed`) from `shell-inner` only after the relay is listening and `runGuarded` has applied Landlock and seccomp, and before the command starts. Setup failures throw before the banner. `vajra doctor` reports the network namespace probe in its `Network` row. Restart-for-rules closes the old proxy and socket and starts the new allowlist; the function-level test proves the old socket is gone and the old entry is denied. Files: `packages/vajra/src/cli/shell-inner.ts`, `packages/vajra/src/cli/shell.ts`, `packages/vajra/src/cli/doctor.ts`, `packages/vajra/test/network-isolation.test.mjs`.
8. **Verify real agent/tool behavior — TODO.** This change tests curl and the raw relay path with local fixtures, and checks Node 24's `NODE_USE_ENV_PROXY` behavior. It does not run each supported agent (claude, opencode, codex) against real provider endpoints, and the per-agent presets still need that evidence. Files: `packages/vajra/test/network-isolation.test.mjs`, `docs/network-policy.md`, `README.md`.

   *Update (2026-12-11): the credential-free agent measurements in [agent-hosts.md](agent-hosts.md) now cover all three agents' observed startup/model-request hosts. Signed-in runs of Claude, Codex (ChatGPT) and OpenCode are recorded in its last section. Presets include a token endpoint only where the agent's binary names it, and no telemetry host.*
9. **Tell the agent, and allow a denial in one click — done (2026-12-10).** In restricted mode the per-agent notice states the exact effective `host:443` list, that there is no other route, that a failed connection is policy, that tunnelling or another proxy/DNS is not allowed, that tools ignoring the proxy variables fail closed (`HTTPS_PROXY` is already set), and that the agent should stop and name the exact host it needed. Open mode keeps the old notice and claims no restriction. The control page's Network section reads a plain snapshot callback from the running session: the applied policy and the proxy's bounded denial log (with counts and last-seen times). A valid `host:443` denial gets one-click **Allow**; a typed entry goes through the same parser. Both use the rights page's atomic validate-before-keep writer, so an entry that would not start is refused and the file is put back. Mode changes require the exact confirmation text the page shows. Nothing changes the running shell: all edits take effect after **Apply and restart shell**. Tests: `packages/vajra/test/session-notice.test.mjs`, `packages/vajra/test/panel-network.test.mjs`, `packages/vajra/test/network-isolation.test.mjs`.

## Learning an allowlist

`--learn-network` (on `vajra run` and the agent commands, command line only) starts the same namespace, relay and proxy as restricted mode, but the proxy lets any hostname on port 443 through and records it. The run ends with the list of hosts used and a `network` key to paste into `.vajra.json`. It keeps every other proxy check: only port 443, no IP literal targets, and a name that resolves to a loopback, private, link-local or special-use address is refused. It widens what the proxy allows, not what the shell can reach: there is still no direct route out (tested). It is deliberately not a restricted mode, so the status line says `network: learning` and a warning line is printed. Use it to measure what an agent needs (see [agent-hosts.md](agent-hosts.md)), review the list, then run restricted with it. A host the run did not exercise, such as an update or a login flow, will not be in the list.

## The default

Nothing needs to be configured for a session to be restricted. When no `.vajra.json` says otherwise, the user's configuration has no `network` setting, and `--network` was not given, the network is `restricted` to:

- the agent's own preset: `anthropic` for Claude, `openai` and `chatgpt` for Codex, `opencode-go` for OpenCode (measured hosts, plus token endpoints named in the agent's binary; see [agent-hosts.md](agent-hosts.md)). A plain shell grants every agent's state, so it gets every agent's preset; `--agent none` gets none;
- the registry preset of each ecosystem found at the project root (`npm`, `pypi`, `crates`, `go`, `maven`, ...).

The same default applies to a project file that has no `network` key, and to `--preset review`. It is replaced by a `network` key in the project file (that project's own complete list) and by `--network open|restricted` for one run. The user's configuration works differently: its `network.allow` entries **add** to this default, an explicit user `network.presets` list defines the base they are added to, and an explicit user `network.mode: open` still opens — see [Your `network.allow` adds to the default](user-config.md#your-networkallow-adds-to-the-default). The first refusal in a session prints one line with a `vajra config set <agent> network.allow` command (which adds the host) and how to open the network once. With a user `network.allow` in place, a project file's own list is still floored against the resulting effective list, so a project cannot loosen beyond what your configuration permits; with no user configuration the floor is this default list, so a project file naming a host outside it (or an open network) needs the developer's consent for that exact file. `vajra init` writes the same proposal (installed agents' presets plus the ecosystems') into `.vajra.json`.

Known limits of the default:

- A host an agent needs that was not measured (a login page, the model API of a provider other than the one preset, a package host the project does not declare) is refused until you allow it; the refusal names it. `vajra run --learn-network` records what a program really uses, and `vajra activity suggest` turns a session's refusals into `vajra config set` commands, which add the host to this default.
- The loopback inside a restricted shell is its own. A host service the shell needs is named with `--allow-loopback <port>` (or `--allow-parent-loopback` for the caller's own ports, as the T3 wrappers do), and a server the shell runs that the host needs is named with `--publish <port>` (as the OpenCode broker does for its children). Nothing else crosses: see "Loopback forwarding" below.

### Where a refusal is shown

The first refusal of a host prints `vajra: network denied <host>:443 (...)` and, once, how to allow it. On a terminal with a known agent running (`vajra claude`, or an agent started in the plain shell), those lines are **not** printed: a line written onto a screen an agent is drawing lands in the middle of it, and a full-screen agent does not repaint it away. The refusals are still recorded; the control page and the dashboard show them live, with an Allow button that works at once; and the summary at the end of the session names the hosts that were refused. With no terminal (a pipe, a log, `--headless`), or in a plain shell with no agent running, the lines are printed as they happen. The test is `packages/vajra/test/terminal-denials.test.mjs`, on a real pty.

## Loopback forwarding

A restricted shell's `127.0.0.1` is private. Two directions can be opened, each for exact ports only:

- **Shell to host** (`--allow-loopback <port>`, `--allow-loopback '[::1]:<port>'`, `--allow-parent-loopback`): the address family is kept end to end, as an exact (family, port) pair. A plain `--allow-loopback <port>` means the host's `127.0.0.1:<port>` (as it always has); `'[::1]:<port>'` means the host's `[::1]:<port>` exactly. Inside the namespace, a listener on `127.0.0.1:<port>` carries each connection to the egress proxy as `CONNECT 127.0.0.1:<port>` for a family-4 pair — and, for a family-6 pair, listeners on both `127.0.0.1:<port>` and `[::1]:<port>` carry theirs as `CONNECT [::1]:<port>`, so a program keeps using whatever URL it was given. The proxy dials `127.0.0.1` only for an allowed family-4 pair and `::1` only for an allowed family-6 pair; `localhost:<port>` resolves to whichever allowed family exists for that port, preferring 4. Any other loopback target (another port, the other family at the same port, `127.0.0.2`, a name that resolves to loopback) stays refused. If the namespace's loopback has no `::1`, the IPv6 listener is dropped, one warning says so, and the `127.0.0.1` listener still forwards to `[::1]` on the host. `--allow-parent-loopback` names the exact (family, port) pairs the programs that started Vajra listen on, found at start by walking up the process tree and matching each ancestor's listening sockets: T3 Code hands Claude its MCP URL (`http://127.0.0.1:<its port>/mcp`) only after Claude starts, so the port cannot be written into a wrapper; and an ancestor that listens only on `[::1]` opens only `[::1]` on that port, never an unrelated IPv4 service listening there instead.
- **Host to shell** (`--publish <port>`): inside, a listener on a Unix socket in a private directory (mounted read-write at `/tmp/.vajra-inbound`, made before the guard) carries each connection to `127.0.0.1:<port>` in the namespace; on the host, a listener on `127.0.0.1:<port>` carries each connection to that socket. The OpenCode broker publishes each child's `opencode serve` port this way, so its children keep the restricted network.

The listeners inside are made before Landlock and seccomp, like the relay; the confined program can use them but cannot add one, and Landlock grants it nothing in the inbound directory. Tested in `packages/vajra/test/loopback-forward.test.mjs`.

Edges, each pinned in `packages/vajra/test/loopback-hardening.test.mjs`: the walk for `--allow-parent-loopback` stops at a service manager (`systemd --user` adopts orphans and holds the sockets of socket-activated services, which are not the caller's) and reads only `127.0.0.1` and `::1` listeners, keeping each one's family; the proxy lets through exactly `127.0.0.1:<port>` for a named family-4 pair, `[::1]:<port>` for a named family-6 pair, and `localhost:<port>` for whichever family is named (preferring 4), dialling that address itself; the shell cannot create, link, rename or remove anything in the inbound directory. Landlock does not mediate `chmod`, so the shell can still change the mode of that directory and of its private `TMPDIR`; the host's teardown gives the modes back before removing them (`teardown-robust.test.mjs`). A published port is a plain host loopback listener, reachable by every local process and by web pages through the browser; the server behind it must authenticate (see "Residual risks" in [threat-model.md](threat-model.md)).
