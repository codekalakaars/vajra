# Network policy

A confined agent should reach only the hosts you approve. Proxy environment
variables alone are advisory, since a process can ignore them, so Vajra puts the
shell in a private network namespace whose only way out is a small proxy on the
host.

**On this page:** [How it works](#how-it-works) · [The default](#the-default) ·
[Your own list](#your-own-list) · [Refused hosts](#where-a-refusal-is-shown) ·
[Loopback](#loopback-forwarding) · [Learning](#learning-an-allowlist) ·
[Residual risks](#residual-risks) · [Evidence](#prototype-evidence)

## How it works

```text
agent and shell
  |  private network namespace; only its own loopback
  |  HTTPS_PROXY=http://127.0.0.1:<relay-port>
  v
relay inside the namespace (started before Landlock)
  |  one mounted Unix socket
  v
host egress proxy (Unix socket only; no host TCP port)
  |  resolves the name, checks every address, pins one
  v
approved host:443
```

**The proxy's rules**

- CONNECT only, to exact `host:port` entries. Port 443 only.
- No IP literals, wildcards or subdomains.
- It resolves names itself and refuses loopback, private, link-local and
  special-use answers. It connects to the address it checked.
- It rejects ambiguous or body-bearing requests, limits headers to 8 KiB, and has
  DNS, connect, header and TLS-hello timeouts.
- The first thing sent to a named host must be a TLS ClientHello whose server
  name (SNI) is the CONNECT host. Another name, no name, more than one, a
  hello it cannot read the name from, or a protocol that is not TLS (SSH on port
  443, for example) is refused before any byte reaches the host. It does not check
  the rest of the hello. It reads nothing after that hello and decrypts nothing.
  Loopback ports you name are exempt: they carry any protocol.

**Fail closed.** If the namespace, relay, socket or proxy cannot be set up, the
session refuses to start. The banner is printed only after all of them work and
Landlock and seccomp are applied. It never retries without the namespace.

A program that ignores `HTTPS_PROXY` gets no network at all. Vajra sets
`NODE_USE_ENV_PROXY=1` so Node's built-in `fetch` uses the proxy. Maven and
Gradle ignore the variables, so JVM projects also get the proxy as system
properties and generated settings files (see [ecosystems.md](ecosystems.md)).

## The default

With nothing configured, the network is **restricted** to:

- the agent's preset (a plain shell gets every granted agent's; `--agent none`
  gets none);
- the registry of each ecosystem found at the project root.

This also applies to `--preset review`, and to a policy passed with `--policy`
that omits `network` (or states no mode). A policy passed with `--policy` that
does state `network` uses that key as given.

| What sets the network | Effect on the default |
|-----------------------|-----------------------|
| Your configuration's `network.allow` | **Adds** hosts |
| Your configuration's `network.presets` | Replaces the base that hosts are added to |
| Your configuration's `network.mode: open` | Opens the network |
| A policy passed with `--policy <path>`: its `network` key | That policy's complete list, as given for the session |
| `--network open\|restricted` | Replaces everything, for one run |

A checkout `.vajra.json` is never read at launch, so its `network` key never
applies; use `--policy <path>` for a reviewed file, the dashboard for a running
session, or your configuration. The legacy `vajra trust` record authorises
nothing. See also
[how `network.allow` adds](user-config.md#your-networkallow-adds-to-the-default).
An open session prints `network: NOT restricted`.

A host that was never measured, such as a login page or another provider's API,
is refused until you allow it. The refusal names it.

## Your own list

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

Entries are exact ASCII names and ports. Malformed or duplicate entries, IP
literals, wildcards and ports other than 443 are refused. Presets are local,
versioned data: they are never fetched or updated while a shell runs.
`vajra config show` and the [dashboard](dashboard.md) show the resulting
list.

**Changing it while running:** adding or removing a host in the dashboard works
at once and appends a permissions revision. Removing a host also closes its open
connections. If a restart is already pending, or the session is a learning run,
neither is live, and the dashboard says so. Switching mode waits for a restart.

### Agent presets

| Preset | Hosts | For |
|--------|-------|-----|
| `anthropic` | `api.anthropic.com`, `platform.claude.com` | Claude Code |
| `openai` | `api.openai.com` | Codex (API key) |
| `chatgpt` | `chatgpt.com`, `auth.openai.com` | Codex (ChatGPT login) |
| `opencode-go` | `models.opencode.ai`, `opencode.ai` | OpenCode |

All on port 443. The agent can call every host in its preset. How they were
measured is in [agent-hosts.md](agent-hosts.md). Other login, telemetry and
product hosts are not included.

### Ecosystem presets

| Preset | Hosts (port 443) |
|--------|------------------|
| `npm` | `registry.npmjs.org` |
| `pypi` | `pypi.org`, `files.pythonhosted.org` |
| `go` | `proxy.golang.org`, `sum.golang.org` |
| `crates` | `crates.io`, `index.crates.io`, `static.crates.io` |
| `maven` | `repo.maven.apache.org`, `repo1.maven.org` |
| `gradle` | `plugins.gradle.org`, `services.gradle.org`, `repo.maven.apache.org`, `repo1.maven.org` |
| `nuget` | `api.nuget.org` |
| `packagist` | `repo.packagist.org`, `packagist.org`, `api.github.com`, `codeload.github.com` |
| `rubygems` | `rubygems.org`, `index.rubygems.org` |
| `jsr` | `jsr.io`, `deno.land`, `registry.npmjs.org` |
| `pub` | `pub.dev`, `storage.googleapis.com` |
| `hex` | `repo.hex.pm`, `hex.pm` |
| `hackage` | `hackage.haskell.org` |

Each host is marked **measured** (seen in a restricted run and proven enough by
a rerun) or **documented** (from the tool's own docs) in
[ecosystems.md](ecosystems.md) and `NETWORK_PRESET_DETAILS`.

## Where a refusal is shown

The first refusal of a host prints `vajra: network denied <host>:443 (...)` and,
once, how to allow it.

| Situation | Where you see it |
|-----------|------------------|
| A terminal with an agent on screen | Not printed (it would corrupt the screen). See the dashboard or the end-of-session summary |
| A pipe, a log, `--headless`, or a plain shell | Printed as it happens |

`vajra status` also lists refused hosts. Tested on a real terminal in
`packages/vajra/test/terminal-denials.test.mjs`.

## Loopback forwarding

The shell's `127.0.0.1` is its own, so a database on your machine is not
reachable unless you name its port. Each flag opens exact ports only.

| Direction | Flag | Effect |
|-----------|------|--------|
| Shell to host | `--allow-loopback <port>` | Reaches the host's `127.0.0.1:<port>` |
| Shell to host | `--allow-loopback '[::1]:<port>'` | Reaches the host's `[::1]:<port>` |
| Shell to host | `--allow-parent-loopback` | Reaches the ports the programs that started Vajra listen on |
| Host to shell | `--publish <port>` | The host reaches a server inside the shell |

Forwarding a host Unix socket is not built, and the startup line does not list
forwarded ports.

**Details**

- The IPv4 or IPv6 family is kept exactly. Another port, the other family,
  `127.0.0.2` and names that resolve to loopback stay refused.
  `localhost:<port>` uses whichever family is allowed, preferring IPv4. If the
  namespace has no `::1`, one warning says so and `127.0.0.1` still forwards to
  the host's `[::1]`.
- `--allow-parent-loopback` reads the parent processes' listening sockets at
  start, so a port need not be known in advance. It stops at a service manager
  such as `systemd --user`.
- `--publish` uses a Unix socket in a private directory
  (`/tmp/.vajra-inbound`). The host side listens on loopback only.
- The listeners are made before Landlock and seccomp. The confined program
  cannot add one, or create, rename or remove anything in that directory. It can
  change the directory's mode; teardown restores it.
- A published port is reachable by every local process and by web pages in your
  browser, so the server behind it must authenticate.

Tests: `packages/vajra/test/loopback-forward.test.mjs` and
`packages/vajra/test/loopback-hardening.test.mjs`
(`teardown-robust.test.mjs` for the teardown).

## Learning an allowlist

```bash
vajra run --learn-network -- <command>
```

The same namespace and proxy, but any host on port 443 is let through and
recorded. At the end you get a `network` key to put in a policy file you pass
with `--policy <path>`, or in your configuration.

- It keeps the other checks, and there is still no direct route out.
- It is **not** restricted: the status lines say `network: learning (…)` and warn.
- A host the run did not reach, such as an update or login, is not listed.

After an ordinary session, `vajra activity suggest` turns its refusals into
`vajra config set` commands.

## Residual risks

- **An allowed host is a data channel.** The agent can send anything it can read
  to it. Filtering cannot judge whether a request is appropriate.
- **Another site behind the same address.** Many sites share one CDN address, and
  the proxy checks only the server name in the first TLS hello. What it cannot
  see can still name another site there, if the CDN accepts it: the HTTP `Host`
  header inside the encrypted connection, Encrypted Client Hello, or a changed
  name in the second hello after a server's retry request.
- The proxy sees names, addresses and timing, not paths, headers or content.
- The proxy resolves DNS on the host, so your resolver sees the names. Rebinding
  is stopped by pinning a checked address; a compromised resolver is not.
- A bug in the proxy could use the host's network.
- A Unix socket visible inside the sandbox is a separate capability. The view
  hides `/run` and the tested host sockets
  ([`view-invisible.test.mjs`](../packages/vajra/test/view-invisible.test.mjs)),
  but a live Docker request through the whole stack has not been run. A socket
  inside a granted directory stays reachable.
- A forwarded loopback port exposes a host service, on purpose.

## Status

| Part | State |
|------|-------|
| Proxy, policy parsing, session lifecycle, view, status lines, per-agent notice, one-click Allow | Done |
| Closing host socket paths | Partly: no live Docker test; no X11/Wayland fixture |
| Extra Landlock TCP rule as a second layer | Not done |
| Full runs of each agent against real providers | Partly: see [agent-hosts.md](agent-hosts.md) |

In open mode the shell still shares pathname sockets in granted directories and
all abstract sockets.

Code: `packages/vajra/src/network/` (`proxy.ts`, `client-hello.ts`, `session.ts`,
`relay.ts`, `address.ts`), `src/view/launch.ts`, `src/cli/shell-inner.ts`,
`src/cli/shell.ts` and `src/guard/network-policy.ts`. Tests:
`network-isolation`, `network-proxy`, `network-sni`, `network-relay`, `network-policy`,
`panel-network` and `session-notice` in `packages/vajra/test/`.

## Prototype evidence

The design was proven with a prototype in `prototypes/network/`, a plain Node
proxy and relay with no runtime dependencies:

```bash
prototypes/network/run-tests.sh
```

Environment: Ubuntu, kernel `6.8.0-136-generic`, bubblewrap `0.9.0`, Node
`v24.16.0`, non-root. The only Internet request was one HTTPS GET to
`example.com`.

| Question | Result |
|----------|--------|
| Does `bwrap --unshare-net` remove every outside route? | Yes: IPv4, IPv6, LAN, bridges and DNS all failed |
| Can a mounted Unix socket carry proxied requests? | Yes |
| Does the proxy refuse bad requests? | Yes: other hosts, ports, IP literals, loopback answers, smuggling, oversized headers |
| Are Landlock TCP rules enough on their own? | No: they filter ports only, not hosts, UDP or DNS |

The prototype did not apply Vajra's view, so the Docker socket was reachable in
it (the `200 OK` below). The current view does not mount it. Abstract Unix
sockets are isolated by the namespace.

<details>
<summary>Exact output of the run</summary>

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

</details>
