<!-- Generated from docs/network.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Network policy

A confined agent should reach only developer-approved model APIs and package registries. Proxy environment variables alone are advisory — a process can ignore them — so restricted mode puts the shell in a private network namespace where the only way out is a small egress proxy that enforces exact `host:443` rules.

On this page

- [Restricted by default](#restricted-default)
- [Presets and the allowlist](#presets)
- [Ecosystem presets in the default list](#ecosystem-presets)
- [Open mode](#open-mode)
- [Live Allow](#live-allow)
- [Loopback options](#loopback)

## Restricted by default

Nothing needs configuring. When no file, configuration or `--network` flag says otherwise, a session is restricted to:

- the agent’s own preset — `anthropic` for Claude, `openai` and `chatgpt` for Codex, `opencode-go` for OpenCode (a plain shell grants every installed agent’s preset; `--agent none` gets none); and
- the registry preset of each ecosystem found at the project root (for example `npm` for a Node project, `pypi`, `crates`, `go`, `maven`, `gradle`, `nuget`).

```
agent and shell
  |  private network namespace; only namespace-local loopback
  |  HTTPS_PROXY=http://127.0.0.1:<relay-port>
  v
host egress proxy (Unix socket only; no host TCP listener)
  |  resolves, validates every answer, pins one checked address
  v
approved hostname:443
```

The proxy accepts CONNECT only, for exact hostname-and-port entries.

- It resolves names itself, refuses any answer in a loopback, private, link-local or special-use range, and connects to a checked address rather than resolving again.
- IP literals, wildcards, subdomain rules, malformed names and ports other than 443 are refused.
- Tools that ignore the proxy variables have no direct route and fail closed; Vajra sets `NODE_USE_ENV_PROXY=1` so Node’s built-in `fetch` uses them too.

## Presets and the allowlist

Presets are versioned, local data expanded into visible exact hosts — never fetched or silently updated while a shell runs. Agent presets:

| Preset | Hosts it expands to |
| --- | --- |
| `anthropic` | `api.anthropic.com:443`, `platform.claude.com:443` |
| `openai` | `api.openai.com:443` |
| `chatgpt` | `chatgpt.com:443`, `auth.openai.com:443` |
| `opencode-go` | `models.opencode.ai:443`, `opencode.ai:443` |

Ecosystem presets (such as `npm` → `registry.npmjs.org:443`, `pypi` → `pypi.org:443` and `files.pythonhosted.org:443`, `crates` → `crates.io:443`, `index.crates.io:443`, `static.crates.io:443`) widen the default only when the project uses that ecosystem, or when you name the preset yourself.

A host an agent needs that was not measured — a login page, another provider’s API, an update check — is refused until you allow that exact `host:443`; the refusal names it.

Measure first with [--learn-network](learn.md#learn-network) if you would rather see everything a program uses.

Where the list comes from, in short: `--network open|restricted` on the command line replaces every other source for that run (and comes from the command line only).

- Your configuration’s `network.allow` **adds** to the default list; an explicit `network.presets` list of your own defines the base instead.
- A project file that names its own `network` states that project’s **complete** list, intersected with your effective list as the floor — a host you allowed everywhere reaches such a project only when it is also in its `.vajra.json`.
- `vajra config show` prints the built-in hosts, your added hosts, and the resulting list;
- `vajra why <host>:443` shows the result without starting anything.

## Ecosystem presets in the default list

When a project uses an ecosystem, its registry preset joins the default restricted list. These are the main measured presets — a host below that was observed in a restricted run and then proven sufficient by a succeeding rerun:

| Preset | Hosts |
| --- | --- |
| `npm` | `registry.npmjs.org:443` |
| `pypi` | `pypi.org:443`, `files.pythonhosted.org:443` (uv uses the same PyPI hosts; a private index needs its exact host added) |
| `go` | `proxy.golang.org:443`, `sum.golang.org:443` |
| `crates` | `index.crates.io:443`, `static.crates.io:443`, plus `crates.io:443` for older Cargo flows |
| `maven` | `repo.maven.apache.org:443`, plus the legacy `repo1.maven.org:443` |
| `gradle` | `plugins.gradle.org:443`, `repo.maven.apache.org:443`, plus `services.gradle.org:443` for wrapper distributions |
| `packagist` | `repo.packagist.org:443`, `api.github.com:443`, `codeload.github.com:443`, `packagist.org:443` |
| `jsr` | `jsr.io:443`, plus `deno.land:443` and `registry.npmjs.org:443` |

Documented presets also ship for the ecosystems whose toolchains were not measured locally — `nuget` (`api.nuget.org:443`), `rubygems` (`rubygems.org:443`, `index.rubygems.org:443`), `pub` (`pub.dev:443`, plus `storage.googleapis.com:443` for signed archive redirects) and `hex` (`repo.hex.pm:443`, `hex.pm:443`); truth for those is present but not locally verified.

- SwiftPM, Zig and C/C++ have no registry preset, because they fetch the repositories or URLs their manifests name, on whatever hosts those are — add those exact `host:443` entries.
- `vajra config show` prints the resulting list for your machine, and the dashboard shows the same hosts grouped by preset.
- Caches and output folders for these ecosystems are covered in [Configuration](configuration.md#ecosystems-caches).

## Open mode

Only an explicit `"mode": "open"` (in your own configuration, in a trusted project file, or `--network open` for one run) shares the host network, printing `network: NOT restricted`.

In open mode the shell shares host abstract Unix sockets (the X11 server, and on many desktops the D-Bus session bus) below Linux 6.12;

Landlock scoping on ABI 6 and later closes that gap, and a restricted network closes it on every kernel.

## Live Allow

When a host is refused, Vajra names it — `vajra: network denied example.com:443 (not in the allowlist)` — and prints how to allow it.

On a terminal where a known agent is drawing the screen, those lines are not printed over it: refusals are recorded and shown live in the dashboard instead, and named again in the session-end summary (`vajra status` lists refused hosts with reasons from any terminal).

Pressing **Allow now** in the dashboard adds exactly that `host:443` to the running proxy and saves it in `.vajra.json`.

- It works on the agent’s next attempt, with no restart.
- The shell cannot extend its own allowlist: the proxy’s allow operation is a method only the host process holds, and CONNECT requests from inside cannot add an entry. Only additions are live.
- Removing a host and switching modes wait for **Apply and restart shell**. Rights and Git changes wait for the dashboard’s staged batch to be saved and restarted (**Save changes and restart shell**); environment changes apply at the next restart.

> **An allowed host is a data channel.** The agent can send any readable project data to every allowed API. The proxy sees the requested name, resolved address and timing — CONNECT leaves TLS end-to-end — but cannot judge whether a request is appropriate.

## Loopback options

A restricted shell’s `127.0.0.1` is its own; host services on loopback are not reachable unless named. Each flag opens exact ports only, for restricted sessions, and the startup line does not list forwarded ports:

- `--allow-loopback <port>` — the shell may reach that port on the host’s `127.0.0.1`; write `'[::1]:<port>'` for the host’s `::1` instead. The family is kept exactly: never another port, never `127.0.0.2`, never the other family at the same port.
- `--allow-parent-loopback` — also allow the loopback ports the programs that started Vajra are listening on (its ancestors, never other processes; the walk stops at a service manager such as `systemd`). For a caller that hands the agent a URL back to itself after it starts. Implies `--stop-with-parent`.
- `--publish <port>` — the host may reach a server the shell runs on `127.0.0.1:<port>`, at the same port on the host’s loopback. The host side listens on loopback only and closes with the session; a published server must authenticate itself, because every local process can reach a published port.
- `--stop-with-parent` — end the session when the program that started Vajra exits, however it exits (checked every 0.5 s).

With an open network these flags are ignored: open mode already shares the host loopback.
