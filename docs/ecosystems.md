# Language ecosystems

One table, `ECOSYSTEMS` in
[`ecosystems/index.ts`](../packages/vajra/src/ecosystems/index.ts), says
everything Vajra knows about each language. Caches, toolchain homes, network
presets and `vajra init` all read it.

**On this page:** [The table](#ecosystems) · [Registry presets](#registries-and-presets) ·
[Proxy quirks](#proxy-behaviour-and-quirks) · [What is verified](#what-is-verified-and-how) ·
[Tests](#verifying-the-presets-against-the-real-registries) ·
[Measurements](#measurements) · [Adding one](#how-to-add-an-ecosystem)

## What a row contains

| Field | Meaning |
|-------|---------|
| `detect` | Root files that mark the ecosystem (never a symbolic link) |
| `caches` | Variables pointed into the per-project cache |
| `outputs` | Build folders that get write and delete |
| `toolchainHomes` | Read-only toolchain folders under home, only when their `bin` or `shims` is on `PATH` |
| `registries`, `preset` | Exact `host:443` entries for restricted mode |
| `proxy` | How its tools find the proxy |

**Cache variables only change where files go**, never tool behaviour or
telemetry. The one exception in form is Maven's
`MAVEN_OPTS=-Dmaven.repo.local=…`, which still only names a path. `HOME` and
`XDG_CACHE_HOME` never move.

## What `vajra init` does with it

- Proposes no write rights: output folders are read-only until you make them
  writable.
- `--create-output-dirs` creates missing output folders and proposes write and
  delete for those, but never `node_modules/`, `out/`,
  `venv/`, `vendor/` or dot folders. `cmake-build-*/` is matched against real
  folders and never created.

## Ecosystems

`<cache>` is `~/.cache/vajra/projects/<name>-<hash>/` ([caches.md](caches.md)).

| Ecosystem | Detected by | Redirected to `<cache>/…` | Outputs | Toolchain homes | Preset |
|---|---|---|---|---|---|
| Node.js | `package.json`, lock files, `pnpm-workspace.yaml` | `npm`, `pnpm-store`, `yarn`, `bun` | `node_modules/`, `dist/`, `build/`, `out/`, `coverage/`, `.next/`, `.nuxt/`, `.turbo/`, `.cache/` | `.nvm`, `.nodenv`, `.volta`, `.fnm` | `npm` |
| Python | `pyproject.toml`, `requirements*.txt`, `setup.py`, `setup.cfg`, `Pipfile` | `pip`, `uv` | `build/`, `dist/`, `__pycache__/`, `.venv/`, `venv/`, `.pytest_cache/` | `.pyenv` | `pypi` |
| Go | `go.mod` | `go-build`, `go-mod`, `gopath`, `go-tmp` | `bin/`, `build/` | `.goenv` | `go` |
| Rust | `Cargo.toml` | `cargo` (`CARGO_HOME`) | `target/` | `.rustup` | `crates` |
| Java (Maven) | `pom.xml` | `m2/repository` | `target/`, `build/` | `.sdkman` | `maven` |
| Java (Gradle) | `build.gradle*`, `settings.gradle*`, `gradle.properties`, `gradlew` | `gradle` | `build/`, `.gradle/`, `target/` | `.sdkman` | `gradle` |
| C/C++ | `CMakeLists.txt`, `Makefile`, `meson.build`, `configure` | `ccache` | `build/`, `cmake-build-*/`, `out/` | | |
| .NET | `*.csproj`, `*.fsproj`, `*.vbproj`, `*.sln`, `global.json` | `nuget/…`, `dotnet`, `dotnet/run` | `bin/`, `obj/` | `.dotnet` | `nuget` |
| PHP (Composer) | `composer.json` | `composer`, `composer/cache` | `vendor/` | | `packagist` |
| Ruby | `Gemfile`, `*.gemspec`, `Gemfile.lock` | `bundle`, `gem` | `vendor/`, `.bundle/` | `.rbenv`, `.rvm` | `rubygems` |
| Deno | `deno.json`, `deno.jsonc`, `deno.lock` | `deno` | `vendor/`, `node_modules/` | `.deno` | `jsr` |
| Dart / Flutter | `pubspec.yaml` | `pub-cache` | `build/`, `.dart_tool/` | | `pub` |
| Elixir | `mix.exs` | `mix`, `hex` | `_build/`, `deps/` | | `hex` |
| Haskell | `stack.yaml`, `*.cabal`, `cabal.project` | `cabal`, `stack` | `dist-newstyle/`, `.stack-work/` | `.ghcup` | `hackage` |
| Swift | `Package.swift` | none | `.build/` | | |
| Zig | `build.zig`, `build.zig.zon` | `zig-global`, `zig-local` | `.zig-cache/`, `zig-cache/`, `zig-out/` | | |

- `.asdf` is also a toolchain home, for any row.
- `~/.m2`, `~/.gradle`, `~/.nuget`, `~/.pub-cache`, `~/.mix`, `~/.hex`,
  `~/.cabal`, `~/.stack` and `~/.swiftpm` are **not** granted: they can hold
  credentials, and the per-project cache replaces them.
- **Swift and Zig have no preset**: their dependencies come from whatever hosts
  the manifests name. Add those to your allow list. Swift has no cache variable
  either.

## Registries and presets

Each host is **measured** (seen refused in a restricted run, then proven enough
by a rerun) or **documented** (from the tool's docs, not tested here). The same
labels appear in the dashboard.

| Preset | Measured | Documented only |
|---|---|---|
| `npm` | `registry.npmjs.org` | |
| `pypi` | `pypi.org`, `files.pythonhosted.org` | |
| `go` | `proxy.golang.org`, `sum.golang.org` | |
| `crates` | `index.crates.io`, `static.crates.io` | `crates.io` (older flows) |
| `maven` | `repo.maven.apache.org` | `repo1.maven.org` |
| `gradle` | `repo.maven.apache.org`; `plugins.gradle.org` seen refused | `services.gradle.org`, `repo1.maven.org` |
| `packagist` | `repo.packagist.org`, `api.github.com`, `codeload.github.com`, `packagist.org` | |
| `jsr` | `jsr.io` | `deno.land`, `registry.npmjs.org` |
| `nuget` | | `api.nuget.org` |
| `rubygems` | | `rubygems.org`, `index.rubygems.org` |
| `pub` | | `pub.dev`, `storage.googleapis.com` (signed archive redirects) |
| `hex` | | `repo.hex.pm`, `hex.pm` |
| `hackage` | | `hackage.haskell.org` |

All on port 443. The documented-only ones are untested because the tool is not
installed here.

- Cabal's default config uses plain HTTP, which the proxy refuses, so a
  restricted session switches Hackage to HTTPS (other mirrors are left alone).
- **uv** uses the same hosts as pip; a private index must be added.
- Agent presets are separate: see [agent-hosts.md](agent-hosts.md).

## Proxy behaviour and quirks

These honour `HTTPS_PROXY` with nothing extra: npm, pnpm, yarn, bun, pip, uv, go,
cargo, Composer, NuGet, Bundler and Deno. Hex, Dart and Stack document it too
(not measured). **SwiftPM** binary downloads and **Zig** ignore it, so they fail
closed ([Zig issue](https://github.com/ziglang/zig/issues/18679)). Do not add
hosts to work around that.

### The JVM ignores `HTTPS_PROXY`

In restricted mode, Maven and Gradle projects also get the proxy by:

1. `MAVEN_OPTS`, or `GRADLE_OPTS` plus a generated `gradle.properties`;
2. `JAVA_TOOL_OPTIONS`, so other Java programs use it too (every JVM prints
   `Picked up JAVA_TOOL_OPTIONS`);
3. for **Maven**, a generated `settings.xml` passed with `MAVEN_ARGS`, because its
   resolver ignores system properties. This needs Maven 3.9+; older fails closed.

The repository redirect uses `MAVEN_OPTS` so older Maven still honours it. Open
mode and non-Java projects get none of this (tested).

### Ruby and C/C++

- Bundler writes where `BUNDLE_PATH` says, not `GEM_HOME`, so both point at the
  same folder, plus `BUNDLE_USER_HOME`.
- C/C++ needs no cache; `CCACHE_DIR` is set anyway.

## What is verified, and how

| Ecosystem | Cache redirect | Build or install | Hosts |
|---|---|---|---|
| Node (npm, pnpm) | Verified | Verified, offline and restricted | Measured |
| Node (yarn, bun) | Verified | Offline | Via npm preset |
| Python (pip) | Verified | Restricted, including a venv workflow | Measured |
| Python (uv) | Documented | Not verified | Documented |
| Go | Verified | Restricted `mod download`, `build`, `vet` | Measured |
| Rust | Verified | Restricted `cargo fetch` | Measured |
| Maven | Verified (3.9.16) | Restricted `dependency:resolve` | Measured |
| Gradle | Verified (9.9.4) | Core plugin from Maven Central. **Plugin portal not proven** | Mostly measured |
| C/C++ | Documented (no ccache) | Real `make` and `cmake` verified | None needed |
| PHP (Composer) | Verified (2.11.4) | Restricted `composer install` | Measured |
| Deno | Verified (2.9.9) | Restricted JSR import | `jsr.io` measured |
| .NET, Ruby | Documented | Not verified | Documented |
| Dart, Elixir, Haskell, Zig | Documented; the variable reaches the shell (tested) | Not verified | Documented (Zig: none) |
| Swift | Nothing to redirect | Not verified | None |

The JVM proxy path is proven offline in `ecosystems.test.mjs`: an allowed host
succeeds, a refused one gets 403, and open mode sets no properties.

## Verifying the presets against the real registries

```bash
pnpm build:all
VAJRA_E2E_NETWORK=1 node --test packages/vajra/test/registry-presets.e2e.test.mjs
```

For each preset this installs one small pinned dependency with **only that
preset** allowed, then checks that `example.com` is refused. If a case fails, it
prints the refused hosts; a host the tool really needs goes in the table above as
`measured`, never as a looser proxy rule.

- Missing tools are skipped. `COMPOSER_PHAR=/path` gives Composer as a phar.
- A registry that answers `429 Too Many Requests` (after one retry) is reported
  as skipped: that preset was not verified in that run.
- `cabal` can catch Hackage's index while it changes ("Invalid hash for
  <repo>/snapshot.json"). It is tried up to three times, 75 seconds apart, because
  Hackage's servers keep each file for 60 seconds. After that it fails. The same
  holds when Maven Central says that a package it has does not exist.
- Some GitHub-hosted machines send `api.github.com` to a proxy of GitHub's at
  `127.0.0.2` ([report](https://github.com/actions/runner-images/issues/15583)),
  which Vajra refuses as it should. `scripts/ci-public-dns.sh` switches such a
  machine to its ordinary DNS. If that does not help, the preset is reported as
  skipped, with the address.
- CI's `registry-presets` job runs it, informationally.
- Passed here on 2026-12-10: npm, pypi, go, crates, maven, gradle (core plugin),
  packagist, jsr.
- Not yet: nuget (a .NET first-run problem in the sandbox, unrelated to hosts),
  rubygems, pub, hex and hackage (tools not installed).

### Policy-file stack workflows

[`stack-workflows.test.mjs`](../packages/vajra/test/stack-workflows.test.mjs)
exercises tested Node, Python, Go and Rust project setups with a session policy
file: test, edit, add a file, build and `git diff`, with host secrets filtered
and `.env` unreadable. Output folders must exist before start.

Gaps it found, fixed in the table: Go needed `GOTMPDIR` (the sandbox `/tmp` cannot
execute) and `GOPATH`; pytest needed `.pytest_cache/`.

`git add` and `git commit` are **refused by design**; turning on commit mode would
let the agent move any branch.

### Go and Python as you would use them

[`ecosystem-compat.e2e.test.mjs`](../packages/vajra/test/ecosystem-compat.e2e.test.mjs),
measured 2026-12-11:

- Go: `mod download`, `build`, `vet` work with only the two Go hosts. `go mod
  tidy` fails, because `go.mod` is read-only unless you grant it write.
- Python: creating a venv and installing into it works with only `pypi`.

## Measurements

[`measure-ecosystem-hosts.mjs`](../scripts/measure-ecosystem-hosts.mjs) starts
with an empty allowlist and adds only refused hosts until a tiny install
succeeds. It uses the Internet and is not part of the tests.

```bash
pnpm --filter @codekalakaars/vajra-sandbox build && pnpm --filter @codekalakaars/vajra build
node scripts/measure-ecosystem-hosts.mjs npm pip go cargo pnpm java
```

`composer`, `maven`, `gradle` and `deno` were measured with tools downloaded to a
temporary folder (`COMPOSER_PHAR`, `MAVEN_HOME`, `PATH`). Hosts in the order they
were refused, 2026-12-10:

| Tool | Hosts, in order | Result |
|---|---|---|
| npm, pnpm | `registry.npmjs.org` | Succeeded |
| pip | `pypi.org`, `files.pythonhosted.org` | Succeeded |
| go | `proxy.golang.org`, `sum.golang.org` | Succeeded |
| cargo | `index.crates.io`, `static.crates.io` | Succeeded |
| maven, java, gradle | `repo.maven.apache.org` | Succeeded |
| gradle with an external plugin | `plugins.gradle.org`, `repo.maven.apache.org` | Failed on a plugin version, not the network |
| composer | `repo.packagist.org`, `api.github.com`, `codeload.github.com`, `packagist.org` | Succeeded |
| deno | `jsr.io` | Succeeded |

To repeat: run pip through the real interpreter (not the pyenv shim), give Go a
project `GOPATH`, and run Cargo as `caches.test.mjs` does.

## How to add an ecosystem

Add one row to `ECOSYSTEMS`:

1. Detection files, from the tool's convention.
2. Cache variables, citing the docs. Paths only.
3. Output folders.
4. Toolchain homes only if the tool needs them, never one holding credentials.
5. Exact `host:443` entries, marked measured or documented.
6. How it finds the proxy (check whether a JVM tool reads system properties).
7. Make `ecosystems.test.mjs` pass, and add a cache probe that skips when the tool
   is missing.
