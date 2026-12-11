# Language ecosystems

One declarative table, `ECOSYSTEMS` in
[`packages/vajra/src/ecosystems/index.ts`](../packages/vajra/src/ecosystems/index.ts),
says everything Vajra needs to know about a language ecosystem:

- `detect` — root file names (or simple `*` globs) that mark the ecosystem;
- `caches` — environment variable, folder under the per-project cache
  directory, and an optional value function (Maven only);
- `outputs` — project folders that should get write+delete rights when they
  exist (`vajra init` proposes them, and `--create-output-dirs` creates the
  literal ones when they are missing, except dependency folders and tool
  caches: `node_modules/`, `out/`, `venv/`, `vendor/` and dot names);
- `toolchainHomes` — dot-names under the real home holding the toolchain,
  granted read-only only when a `bin`/`shims` directory inside one is on
  `PATH` (the long-standing `TOOLCHAIN_HOMES` rule in `guard/policy.ts`);
- `registries` — exact `host:443` entries for restricted mode, each marked
  `measured` or `documented` with its source;
- `preset` — the restricted-network preset name carrying those registries;
- `proxy` — how the ecosystem's tools find the egress proxy.

Places that read the table instead of keeping their own lists:
`session/caches.ts` (cache environment and folder creation),
`guard/policy.ts` (toolchain homes), `guard/network-policy.ts` (network
presets), `cli/shell-inner.ts` (the JVM proxy variables, via
`detectEcosystems`), and `cli/init-proposal.ts` / `cli/init.ts` (`vajra init`).
`vajra init` now follows this table as its single source for ecosystem
detection (root `detect` names and globs, real files only — a symbolic link
is never followed), the labels it prints, each ecosystem's output folders
with their proposal rights, the literal folders `--create-output-dirs` will
create, and the registry presets in the restricted `network` key it writes
(next to the presets of the agents installed on the machine). The one glob
output,
`cmake-build-*/`, is expanded by `init` only against real folders already at
the root and is never created from the pattern.

`vajra init` is also workspace-aware. From the manifests that declare them —
`pnpm-workspace.yaml` `packages:`, the `package.json` `workspaces` field
(array or `{packages: [...]}`), Cargo `[workspace] members`, `go.work` `use`
directives, and uv `[tool.uv.workspace] members` in `pyproject.toml` — it
reads the workspace members and expands simple globs (`dir/*`, `dir/**` as
one level, and literal paths) against the real filesystem, without following
symbolic links and never outside the project. Each member then gets the
same per-folder logic as the root, reusing this table per member directory:
its existing source folders and the existing output folders of the
ecosystems detected in it get write+delete, reasoned as
`packages/web/src/: write+delete (workspace member "packages/web", pnpm)`.
The member directory itself and any parent such as `packages/` get no write
rule, so a member's manifest stays read-only and one package cannot be used
to rewrite another's. At most 200 members are proposed, and the proposal's
risks say so when the cap is hit. A manifest that cannot be read in the
simple form its parser accepts is ignored with a risk line naming it, never
guessed at and never fatal.

Every cache variable is **paths-only**: it changes where files go, never tool
behaviour. No telemetry opt-outs or behavioural flags are set. The single
non-path value is Maven's `MAVEN_OPTS=-Dmaven.repo.local=<cache>/m2/repository`,
because Maven has no environment variable for its local repository; it still
only names a path. `HOME` and `XDG_CACHE_HOME` never move.

## Ecosystems

`<cache>` below is the per-project cache directory
(`<home>/.cache/vajra/projects/<name>-<hash>/`, see [caches.md](caches.md)).

| Ecosystem | Detected by | Redirected to `<cache>/…` | Outputs (write+delete) | Toolchain homes | Preset |
|---|---|---|---|---|---|
| Node.js | `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `yarn.lock`, `bun.lockb`, `bun.lock` | `npm_config_cache`→`npm`, `pnpm_config_store_dir`→`pnpm-store`, `YARN_CACHE_FOLDER`→`yarn`, `BUN_INSTALL_CACHE_DIR`→`bun` | `node_modules/`, `dist/`, `build/`, `out/`, `coverage/`, `.next/`, `.nuxt/`, `.turbo/`, `.cache/` | `.nvm`, `.nodenv`, `.volta`, `.fnm` | `npm` |
| Python | `pyproject.toml`, `requirements*.txt`, `setup.py`, `setup.cfg`, `Pipfile` | `PIP_CACHE_DIR`→`pip`, `UV_CACHE_DIR`→`uv` | `build/`, `dist/`, `__pycache__/`, `.venv/`, `venv/`, `.pytest_cache/` | `.pyenv` | `pypi` |
| Go | `go.mod` | `GOCACHE`→`go-build`, `GOMODCACHE`→`go-mod`, `GOPATH`→`gopath`, `GOTMPDIR`→`go-tmp` | `bin/`, `build/` | `.goenv` | `go` |
| Rust | `Cargo.toml` | `CARGO_HOME`→`cargo` | `target/` | `.rustup` | `crates` |
| Java (Maven) | `pom.xml` | `MAVEN_OPTS=-Dmaven.repo.local=<cache>/m2/repository` | `target/`, `build/` | `.sdkman` | `maven` |
| Java (Gradle) | `build.gradle`, `build.gradle.kts`, `settings.gradle`, `settings.gradle.kts`, `gradle.properties`, `gradlew` | `GRADLE_USER_HOME`→`gradle` | `build/`, `.gradle/`, `target/` | `.sdkman` | `gradle` |
| C/C++ | `CMakeLists.txt`, `Makefile`, `meson.build`, `configure` | `CCACHE_DIR`→`ccache` (harmless when ccache is absent) | `build/`, `cmake-build-*/`, `out/` | — | — |
| .NET | `*.csproj`, `*.fsproj`, `*.vbproj`, `*.sln`, `global.json` | `NUGET_PACKAGES`→`nuget/packages`, `NUGET_HTTP_CACHE_PATH`→`nuget/http-cache`, `DOTNET_CLI_HOME`→`dotnet`, `XDG_RUNTIME_DIR`→`dotnet/run` | `bin/`, `obj/` | `.dotnet` | `nuget` |
| PHP (Composer) | `composer.json` | `COMPOSER_HOME`→`composer`, `COMPOSER_CACHE_DIR`→`composer/cache` | `vendor/` | — | `packagist` |
| Ruby | `Gemfile`, `*.gemspec`, `Gemfile.lock` | `BUNDLE_USER_HOME`→`bundle`, `GEM_HOME`→`gem`, `BUNDLE_PATH`→`gem` | `vendor/`, `.bundle/` | `.rbenv`, `.rvm` | `rubygems` |
| Deno | `deno.json`, `deno.jsonc`, `deno.lock` | `DENO_DIR`→`deno` | `vendor/`, `node_modules/` | `.deno` | `jsr` |
| Dart / Flutter | `pubspec.yaml` | `PUB_CACHE`→`pub-cache` | `build/`, `.dart_tool/` | — | `pub` |
| Elixir | `mix.exs` | `MIX_HOME`→`mix`, `HEX_HOME`→`hex` | `_build/`, `deps/` | — | `hex` |
| Haskell | `stack.yaml`, `*.cabal`, `cabal.project` | `CABAL_DIR`→`cabal`, `STACK_ROOT`→`stack` | `dist-newstyle/`, `.stack-work/` | `.ghcup` | `hackage` |
| Swift (SwiftPM) | `Package.swift` | — (see below) | `.build/` | — | — |
| Zig | `build.zig`, `build.zig.zon` | `ZIG_GLOBAL_CACHE_DIR`→`zig-global`, `ZIG_LOCAL_CACHE_DIR`→`zig-local` | `.zig-cache/`, `zig-cache/`, `zig-out/` | — | — |

Plus the generic version manager `.asdf`, which is not tied to one row.
`~/.m2`, `~/.gradle` and `~/.nuget` are deliberately **not** toolchain homes:
each can hold credentials or settings, and the per-project cache replaces them.
The same applies to `~/.pub-cache` (the cache `PUB_CACHE` replaces),
`~/.mix` and `~/.hex` (`~/.hex`'s config can hold a Hex API key), `~/.cabal`
and `~/.stack` (replaced by `CABAL_DIR`/`STACK_ROOT`; a Hackage token can live
in that configuration), and `~/.swiftpm` (SwiftPM security/registry
configuration). The one new toolchain home is `.ghcup`: GHCup's `bin` on
`PATH` fronts the GHC/Cabal/Stack installs under it, which hold no credentials.

SwiftPM and Zig have no preset because neither has a central registry host:
SwiftPM clones the repositories `Package.swift` names (with git) and Zig
fetches the URLs `build.zig.zon` names, on whatever hosts those are. Those
exact hosts belong in the project's network allow list — the C/C++ row is
the precedent. SwiftPM also has no cache variable to redirect: its shared
cache follows `XDG_CACHE_HOME`, which never moves (see the paths-only note
above), and `--cache-path` is a flag, not an environment variable; its
project-local `.build/` output is granted by `vajra init` as usual.

## Registries and presets

Presets stay what they were: local, visible, expanded into exact `host:443`
entries, never fetched. Each entry below is `measured` (observed in a
restricted `vajra` run's denial log, then proven sufficient by a succeeding
rerun — except where noted) or `documented` (from the tool's own docs, not
measured here). The same status and source strings live in the table and are
exported as `NETWORK_PRESET_DETAILS` for the control page.

| Preset | Hosts |
|---|---|
| `npm` | `registry.npmjs.org:443` — **measured** (npm and pnpm) |
| `pypi` | `pypi.org:443` — **measured** (pip, round 1); `files.pythonhosted.org:443` — **measured** (pip, round 2) |
| `go` | `proxy.golang.org:443` — **measured** (round 1); `sum.golang.org:443` — **measured** (round 2) |
| `crates` | `index.crates.io:443` — **measured** (round 1); `static.crates.io:443` — **measured** (round 2); `crates.io:443` — documented (not contacted on the sparse-index path; kept because older Cargo git-index flows and the registry web host use it) |
| `maven` | `repo.maven.apache.org:443` — **measured**; `repo1.maven.org:443` — documented (legacy Central host name) |
| `gradle` | `plugins.gradle.org:443` — **measured** as a denial (see quirks); `repo.maven.apache.org:443` — **measured**; `services.gradle.org:443` — documented (wrapper distributions); `repo1.maven.org:443` — documented |
| `nuget` | `api.nuget.org:443` — documented, **not verified locally** (dotnet is not installed here) |
| `packagist` | `repo.packagist.org:443` — **measured** (round 1); `api.github.com:443` — **measured** (round 2); `codeload.github.com:443` — **measured** (round 3); `packagist.org:443` — **measured** (round 4) |
| `rubygems` | `rubygems.org:443`, `index.rubygems.org:443` — documented, **not verified locally** (ruby/bundle are not installed here) |
| `jsr` | `jsr.io:443` — **measured**; `deno.land:443` — documented; `registry.npmjs.org:443` — documented (Deno npm packages use the npm registry) |
| `pub` | `pub.dev:443` — documented, **not verified locally** (no `dart`/`flutter` is installed on this machine: the `flutter/bin` entries on `PATH` point at directories that do not exist); `storage.googleapis.com:443` — documented (the pub repository spec allows `archive_url` to be a signed GCS/S3 URL and requires following redirects; pub.dev currently serves the archives its API returns itself — checked 2026-12-11 against the pub.dev API for `characters`, which returned `archive_url` values on `pub.dev` and a 200 with no redirect, which is a documentation check, not a restricted-run measurement) |
| `hex` | `repo.hex.pm:443` — documented, **not verified locally** (mix is not installed here); `hex.pm:443` — documented |
| `hackage` | `hackage.haskell.org:443` — documented, **not verified locally** (cabal/stack are not installed here). Cabal's own default config names Hackage over plain HTTP, which the restricted proxy refuses (CI's real install failed on it), so a restricted session writes `$CABAL_DIR/config` naming `https://hackage.haskell.org/`, or moves a plain-HTTP Hackage URL there to HTTPS; another mirror you set is left alone |

The agent presets (`opencode-go`, `anthropic`, `openai`, `chatgpt`,
`antigravity`) are not in this table. Their model hosts are measured and their
token endpoints documented; see [agent-hosts.md](agent-hosts.md).

**uv** is not measured separately: it uses the same PyPI hosts as pip, and
pip's measured set is what the `pypi` preset carries. A project whose uv
config points at a private index needs that host added explicitly, as with
any tool.

## Verifying the presets against the real registries

[`packages/vajra/test/registry-presets.e2e.test.mjs`](../packages/vajra/test/registry-presets.e2e.test.mjs)
turns the table above into a check that can be re-run: for each preset it
creates a tiny project with one small, pinned dependency (`is-odd` for npm,
`six` for pip, `itoa` for Cargo, `github.com/pkg/errors` for Go,
`commons-io` for Maven/Gradle, `psr/log` for Composer, …), runs a real
install through `vajra run --no-browser --headless --agent none` in
restricted mode with **only that preset** allowed (in a fresh project with
a throwaway sibling `HOME`), asserts the install produced its expected
output, and then asserts that a CONNECT to `example.com:443` — a host in
no preset — is refused with a proxy 403 and appears in the denial log. A
pass therefore proves the preset's hosts are sufficient for that install
and that nothing else was reachable. If a case fails, its diagnostic
prints the proxy's exact denied hosts (`vajra: network denied <host>:443
(...)`): a host the tool really needs belongs in the table above, marked
`measured` with that run as its source, never in a loosened proxy rule.

The file is skipped unless the opt-in is set, so an ordinary test run
never touches the internet:

```bash
pnpm build:all
VAJRA_E2E_NETWORK=1 node --test packages/vajra/test/registry-presets.e2e.test.mjs
```

A case whose tool is not installed skips with `<tool> is not installed`.
Composer may be given as a phar instead of an installed binary with
`COMPOSER_PHAR=/path/to/composer.phar` (PHP still required), the same
escape hatch the measurement script uses. On CI the separate
`registry-presets` job in `.github/workflows/ci.yml` runs exactly this
file on Ubuntu 24.04 with Node 24 (plus pinned Maven/Gradle/Deno/Composer
downloads where the runner image lacks a new enough tool), writes a
per-preset pass/fail/skip table to the step summary, and is
continue-on-error: it depends on the public internet and registry
uptime, so it informs rather than gates.

Measured by this harness (local run, 2026-12-10, with Maven 3.9.16,
Gradle 8.10.2, Deno 2.9.9 and a Composer phar fetched into a throwaway
directory, as in the measurement runs below): `npm`, `pypi`, `go`,
`crates`, `maven`, `gradle` (the core-plugin `mavenCentral()` case only;
plugin-portal sufficiency is still not proven), `packagist` and `jsr`.
Not yet measured by it: `nuget` — the local case fails before any network
attempt, in the .NET CLI's first-run `NuGet-Migrations` mutex inside the
shell (the same failure occurs in open mode with a tarball SDK, and no
host is denied; it is a confinement/tool issue to fix separately, not a
missing registry host) — and `rubygems`, because Ruby/Bundler are not
installed on the development machine. Both stay `documented` in the
table until a harness run succeeds for them; in CI they run whenever the
runner provides `dotnet`/`bundle`. The same applies to the newest
presets: `pub`, `hex` and `hackage` have pinned-install cases in the
harness files (a `dart pub get` of `characters`, a `mix local.hex` +
`mix deps.get` of `jason`, a `cabal build` depending on `split`), but no
`dart`, `mix` or `cabal` is installed on the development machine, so each
case skips with `<tool> is not installed` there and all three presets
stay `documented` until a run with the tool present succeeds. SwiftPM
and Zig have no case because they declare no preset (above).

## Default-policy stack workflows

[`packages/vajra/test/stack-workflows.test.mjs`](../packages/vajra/test/stack-workflows.test.mjs)
proves the assessment behind the restricted default: a new user can enter a
typical Node, Python, Go or Rust project with **no `.vajra.json`**, start an
agent, run the test suite, make a normal edit, and exit — without editing
JSON or repairing permissions. Each offline case runs one agent-like script
through `vajra run --headless --agent none -- sh -c '...'` (test, `sed -i`
edit, test again, new source file in an existing source folder, create and
remove a real build output, `git diff`) in a throwaway project with a
throwaway `HOME`, and asserts a planted host env secret is filtered and
`.env`/`secret.key` at the root stay unreadable. Output folders must exist
before launch to be granted (the rule `vajra init` already follows), so the
fixtures create them host-side first, as a project that has installed or
built once outside Vajra already has them.

Two gaps the cases found were fixed in the table above, never by loosening
the sandbox:

- **Go:** `go test` builds its test binary in a temporary work directory
  and executes it there; the shell's `/tmp` is noexec, so a plain
  `go test ./...` failed with `fork/exec .../math.test: permission denied`.
  `GOTMPDIR` (`go help environment`) is the go command's own override for
  that directory, so the Go row now redirects it to `<cache>/go-tmp` — an
  exec-allowed bind — and the plain test command passes. Both `GOCACHE`
  and `GOTMPDIR` are paths-only.
- **Python:** pytest writes `.pytest_cache/` at the root; with no rule for
  it, a pre-existing cache folder stayed read-only and every run warned
  (`PytestCacheWarning: could not create cache path ...`). `.pytest_cache/`
  is now a Python output, granted with write+delete when it exists.
- **Go (`GOPATH`):** the go command keeps its checksum-database lookup
  state under `GOPATH/pkg/sumdb`, and the default `GOPATH` is `~/go`, in
  the denied home directory. Without a redirect, `go mod download` and
  `go build` failed verifying the module with `open
  <home>/go/pkg/sumdb/sum.golang.org/latest: no such file or directory`
  and no host denied (measured by `test/ecosystem-compat.e2e.test.mjs`,
  2026-12-11; the same commands succeed outside Vajra). `GOPATH` now
  redirects to `<cache>/gopath`, paths-only like the other variables;
  `GOMODCACHE` still names the module cache itself.

One step does **not** succeed by design, and is asserted as a clean refusal
in every case: read-only git refuses `git add` as well as `git commit`,
because `add` writes `index.lock` and loose objects under `.git` (see
[git-access.md](git-access.md)). Making `add` succeed needs the
`"git": "commit"` opt-in, which widens `.git` enough for the agent to move
any branch of the repository — an isolation loosening this work deliberately
does not make. `git diff` works, and the cases assert `HEAD` is unchanged.

The file also carries an opt-in variant (skipped unless
`VAJRA_E2E_NETWORK=1`) that drops the workflow down to its install step
against the real registries through the same no-config restricted default
(`npm install` of `is-odd`, `pip install` of `six` into a project `.venv`,
`go mod download` of `github.com/pkg/errors`, `cargo fetch` of `itoa`):
a pass proves the default network — ecosystem preset only, no agent — is
sufficient for those installs, complementing the preset-only proof in
`registry-presets.e2e.test.mjs`.

## Ordinary Go and Python workflows in a restricted session

[`packages/vajra/test/ecosystem-compat.e2e.test.mjs`](../packages/vajra/test/ecosystem-compat.e2e.test.mjs)
(same `VAJRA_E2E_NETWORK=1` gate and fixture discipline as the registry
harness) runs the commands a person actually runs next, unchanged, inside
`vajra run --headless --agent none` restricted to that ecosystem's preset
only, with one tiny pinned dependency each. Measured on 2026-12-11 with
Go 1.26.6 and this machine's `python3`:

- **Go:** with `github.com/pkg/errors` v0.9.1 pinned in `go.mod`
  host-side, `go mod download`, a plain `go build ./...` and a plain
  `go vet ./...` all succeed with only `proxy.golang.org` and
  `sum.golang.org` allowed. The module cache (`<cache>/go-mod`), build
  cache (`<cache>/go-build`) and sumdb state (`<cache>/gopath/pkg/sumdb`)
  land under the per-project cache; nothing is written to the home
  directory's default `go/` folder, and `example.com:443` is refused and
  logged. Commands that rewrite an existing manifest still do not work
  under the default create-only policy, by design: `go mod tidy` fails
  with `updating go.mod: open <project>/go.mod: read-only file system`
  (measured the same day), because a manifest stays read-only unless the
  project grants it a write rule. Pinning the requirement and creating
  `go.sum` needs no grant, which is the flow the harness proves.
- **Python:** `python3 -m venv .venv`, the venv's pip installing
  `six==1.16.0` from a requirements file, and the venv interpreter
  importing it all succeed with only the `pypi` preset allowed.
  `PIP_CACHE_DIR` names `<cache>/pip`, pip's http cache is written there,
  nothing appears under the home directory's `.cache/pip`, and
  `example.com:443` is refused and logged.

## Proxy behaviour and quirks

Tools that honour `HTTPS_PROXY` need nothing extra: npm, pnpm, yarn, bun,
pip, uv, go, cargo, Composer, NuGet, RubyGems/Bundler and Deno all read the
proxy variables Vajra sets in restricted mode (Deno's are documented at
<https://docs.deno.com/runtime/reference/env_variables/>). Of the newer
ecosystems, Hex documents `HTTPS_PROXY` overriding its `https_proxy`
config, Dart's `HttpClient.findProxyFromEnvironment` resolves the proxy
variables for pub, and Stack documents `http_proxy` for its downloads —
all documented, none measured here, because none of `dart`/`mix`/`cabal`
is installed on this machine. SwiftPM is split: its git clones inherit
`https_proxy`, but on Linux its own URLSession downloads have no proxy
support at all, so binary-artifact fetches fail closed in restricted
mode. Zig's HTTP client does not read `HTTPS_PROXY` either, so remote
`build.zig.zon` dependencies fail closed in restricted mode until Zig
honours the proxy environment (upstream issue
<https://github.com/ziglang/zig/issues/18679>); that is a tool limitation
to surface, not a host to add to a preset.

### The JVM ignores `HTTPS_PROXY`

In restricted mode, and only for projects detected as Maven or Gradle, and
only when the relay port is known, `shell-inner.ts` sets JVM system
properties (`-Dhttp(s).proxyHost=127.0.0.1`, `-Dhttp(s).proxyPort=<relay>`,
`-Dhttp(s).nonProxyHosts=localhost|127.0.0.1`) via, in order of preference:

1. **Tool-specific variables.** `MAVEN_OPTS` for Maven (appended to the
   cache-table value, so `-Dmaven.repo.local=…` survives), and `GRADLE_OPTS`
   plus a generated `<cache>/gradle/gradle.properties` with
   `systemProp.http(s).proxyHost/Port` for Gradle, whose daemon does the
   downloading. These avoid console noise.
2. **`JAVA_TOOL_OPTIONS`**, carrying the same properties, so an arbitrary JVM
   program in a JVM project (a plain `java Foo.java`, a test runner) honours
   the proxy too. The cost is documented: every JVM prints
   `Picked up JAVA_TOOL_OPTIONS` on stderr. That noise appears only in
   restricted mode in JVM-detected projects; open mode and non-JVM projects
   get none of it (both directions are tested).

One measured correction to the obvious plan: **Maven's resolver transport
ignores those system properties.** With only them set, Maven 3.9.16 went to
direct DNS, no CONNECT reached the proxy, and no denial was recorded. So for
Maven, restricted mode also writes a generated `<cache>/m2/settings.xml`
with `<proxy>` entries and passes it with `MAVEN_ARGS=-s <path>`
(`MAVEN_ARGS` exists since Maven 3.9.0; an older Maven ignores it and fails
closed). The system properties remain for other JVM code in the build.
This was verified end to end: the restricted Maven run below succeeded only
after this change.

Maven's local repository itself is redirected with
`MAVEN_OPTS=-Dmaven.repo.local=…`, which the `mvn` launcher passes to the JVM
on every Maven version. `MAVEN_ARGS` was *not* used for the repository so
that Maven older than 3.9.0 does not silently ignore the redirect; it is
used only for the restricted-mode settings file above.

### Ruby: `BUNDLE_PATH`, not just `GEM_HOME`

Bundler's `path` setting (`BUNDLE_PATH`) is documented as "the location on
disk where all gems in your bundle will be located regardless of `$GEM_HOME`
or `$GEM_PATH` values" (<https://bundler.io/v2.7/man/bundle-config.1.html>),
so it — not `GEM_HOME` alone — decides where `bundle install` writes.
Vajra sets all three: `BUNDLE_USER_HOME` (Bundler's user-level config,
cache and credentials, default `~/.bundle`), and `GEM_HOME` and
`BUNDLE_PATH` pointed at the *same* per-project `gem/` folder so
`gem install` and `bundle install` share one gem home instead of diverging.

### C/C++

No package cache is needed. `CCACHE_DIR` is set anyway (harmless when ccache
is absent — nothing reads it). Meson needs no variable: its caches are
project-local. Output folders are `build/`, `cmake-build-*/` and `out/`.
For `vajra init`, the glob is expanded only against real folders already at
the root (each match gets write+delete); with no match it is named in the
proposal's risks, gets no rule, and is never created by
`--create-output-dirs`.

## What is verified, and how

"Verified" below means a test in
[`packages/vajra/test/ecosystems.test.mjs`](../packages/vajra/test/ecosystems.test.mjs)
or a measurement run proves it on this machine; anything less is labelled.

| Ecosystem | Cache redirect | Build/install | Registry hosts |
|---|---|---|---|
| Node (npm/pnpm) | verified (existing caches tests, plus the table unit tests) | verified offline (existing caches tests) and online in restricted mode (measurement) | **measured**: `registry.npmjs.org` only |
| Node (yarn/bun) | verified (existing caches tests) | offline verified (existing caches tests) | documented via the npm preset (same registry host) |
| Python (pip) | verified (existing caches tests) | verified online in restricted mode (measurement), and **measured** as an ordinary workflow (`python3 -m venv .venv`, venv pip install of `six`, import) in `ecosystem-compat.e2e.test.mjs` on 2026-12-11 | **measured**: `pypi.org`, then `files.pythonhosted.org` |
| Python (uv) | documented, not verified locally (uv is not installed here) | not verified | documented (same PyPI hosts) |
| Go | verified (existing caches tests), including `GOPATH` (sumdb state) since 2026-12-11 | **measured** build-cache and module download in restricted mode, and **measured** as an ordinary workflow (`go mod download`, plain `go build ./...`, `go vet ./...`) in `ecosystem-compat.e2e.test.mjs` on 2026-12-11 | **measured**: `proxy.golang.org`, then `sum.golang.org`; succeeded with only those two |
| Rust | verified (existing caches tests) | `cargo fetch` **measured** in restricted mode | **measured**: `index.crates.io`, then `static.crates.io`; `crates.io` documented (not contacted) |
| Maven | verified: Maven 3.9.16 (downloaded to a throwaway dir) honoured `-Dmaven.repo.local` via `MAVEN_OPTS` outside Vajra, and resolved into the project cache inside a restricted run | **measured**: `dependency:resolve` of commons-io succeeded in restricted mode with only `repo.maven.apache.org` allowed | **measured**: `repo.maven.apache.org` |
| Gradle | redirects verified (Gradle 9.9.4 downloaded to a throwaway dir; a cold restricted build resolved into the project `GRADLE_USER_HOME`) | build verified for a core-plugin project resolving from Maven Central; **plugin-portal sufficiency not proven** (the external plugin version tried was incompatible with Gradle 9.9.4 after its host was observed denied) | **measured**: `repo.maven.apache.org` (sufficient for the successful run); `plugins.gradle.org` measured as a denial; `services.gradle.org`, `repo1.maven.org` documented |
| C/C++ | `CCACHE_DIR` documented, not verified locally (ccache is not installed) | **verified with real make and cmake**: out-of-source `cmake -B build` (with `build/` existing), build, `ctest`, `cmake --build --target clean`, `make test`, `make clean` all pass under a write+delete output policy (in `ecosystems.test.mjs`) | none needed |
| .NET | documented, **not verified locally** (dotnet is not installed here) | not verified | documented |
| PHP (Composer) | verified with Composer 2.11.4's phar downloaded to a throwaway dir: `composer config home/cache-dir --global` reported the redirected paths; the full-stack test in `ecosystems.test.mjs` runs the same probes when a `composer` is installed and skips with `composer is not installed` otherwise | **measured**: `composer install` of psr/log 3.0.2 succeeded in restricted mode with only the four measured hosts | **measured**: `repo.packagist.org`, `api.github.com`, `codeload.github.com`, `packagist.org` (in that discovery order) |
| Ruby | documented, **not verified locally** (ruby/bundle are not installed here); variable choice decided from Bundler's docs, above | not verified | documented |
| Deno | verified with Deno 2.9.9 downloaded to a throwaway dir: `deno info --json` reported `denoDir` under `DENO_DIR`; the full-stack test runs when a `deno` is installed and skips with `deno is not installed` otherwise | **measured**: importing `jsr:@std/assert` succeeded in restricted mode with only `jsr.io` allowed | **measured**: `jsr.io`; `deno.land`, `registry.npmjs.org` documented |
| Dart / Flutter | documented, **not verified locally** (no dart/flutter installed here); the shell-level cache test in `ecosystems.test.mjs` proves `PUB_CACHE` reaches the confined shell under the project cache, and the `dart`-guarded probe skips with `dart is not installed` otherwise | not verified | documented: `pub.dev`, and `storage.googleapis.com` for the signed-storage `archive_url` redirects the pub spec allows |
| Elixir | documented, **not verified locally** (mix is not installed here); shell-level cache test covers `MIX_HOME`/`HEX_HOME`, and the `mix`-guarded probe skips with `mix is not installed` otherwise | not verified (the harness case runs `mix local.hex --force && mix deps.get` when mix is present) | documented: `repo.hex.pm`, `hex.pm` |
| Haskell | documented, **not verified locally** (cabal/stack are not installed here); shell-level cache test covers `CABAL_DIR`/`STACK_ROOT`, and the `cabal`-guarded probe skips with `cabal is not installed` otherwise | not verified (the harness case runs `cabal build` when cabal is present) | documented: `hackage.haskell.org` |
| Swift (SwiftPM) | no cache variable exists to redirect (see the ecosystems table); `.build/` is granted as an output by `vajra init` (table-driven init test) | not verified (swift is not installed here) | none — no central registry; dependency hosts are per-project |
| Zig | documented, **not verified locally** (zig is not installed here); shell-level cache test covers `ZIG_GLOBAL_CACHE_DIR`/`ZIG_LOCAL_CACHE_DIR`, and the `zig`-guarded probe (`zig env`) skips with `zig is not installed` otherwise | not verified | none — no central registry; dependency URLs are per-project, and Zig's HTTP client ignores `HTTPS_PROXY` |

The JVM proxy path itself is proven by an offline full-stack test in
`ecosystems.test.mjs`: a single-file `java Foo.java` program in a Maven
project, in restricted mode with an injected resolver/connector (the
approach from `network-isolation.test.mjs`, no Internet), reads the proxy
system properties shell-inner set, CONNECTs to an allowed host through the
relay and gets `200` plus an echo, and to a denied host and gets `403`.
A second test proves open mode sets none of these properties.

## Measurements

Reproduce with [`scripts/measure-ecosystem-hosts.mjs`](../scripts/measure-ecosystem-hosts.mjs)
(not run by `pnpm test`; it uses the Internet on purpose, with tiny
credential-free installs). For each tool it runs a cold install/build inside
`vajra` in restricted mode, first with an **empty** allowlist, adds only the
hosts the proxy denied, and repeats in a fresh project and throwaway `HOME`
until the command succeeds. The denial lines are
`vajra: network denied <host>:443 (not in the allowlist)`.

Exact commands run on 2026-12-10 (Ubuntu, OpenJDK 21.0.11; Maven 3.9.16,
Gradle 9.9.4, Composer 2.11.4 phar and Deno 2.9.9 downloaded into a
`mktemp -d` outside the repository and deleted afterwards; everything else
was already installed):

```bash
pnpm --filter @codekalakaars/vajra-sandbox build && pnpm --filter @codekalakaars/vajra build
node scripts/measure-ecosystem-hosts.mjs npm pip go cargo pnpm java
COMPOSER_PHAR=<throwaway>/composer.phar node scripts/measure-ecosystem-hosts.mjs composer
MAVEN_HOME=<throwaway>/apache-maven-3.9.16 PATH=<throwaway>/apache-maven-3.9.16/bin:$PATH \
  node scripts/measure-ecosystem-hosts.mjs maven
PATH=<throwaway>:<throwaway>/gradle-9.9.4/bin:$PATH node scripts/measure-ecosystem-hosts.mjs gradle deno
```

(The script internally runs, per tool, e.g. `npm install abab@2.0.6`,
`python -m pip install iniconfig==2.3.0`, `go mod download
github.com/pkg/errors`, `cargo fetch` of `itoa`, `mvn dependency:resolve`
of commons-io, `composer install` of psr/log 3.0.2, a Gradle `resolveDeps`
task resolving commons-io from `mavenCentral()`, `deno run` importing
`jsr:@std/assert`, and a single-file `java Foo.java` HTTPS probe of
`repo.maven.apache.org` — each in a fresh project each round.)

Results, in discovery order (round 1 = first host denied with an empty
allowlist):

| Tool | Round 1 denial | Round 2 | Round 3 | Round 4 | Final round |
|---|---|---|---|---|---|
| npm  (installs `abab@2.0.6`) | `registry.npmjs.org` | — | — | — | succeeded, only `registry.npmjs.org` allowed |
| pnpm (same package) | `registry.npmjs.org` | — | — | — | succeeded, only `registry.npmjs.org` allowed |
| pip  (`iniconfig==2.3.0`) | `pypi.org` | `files.pythonhosted.org` | — | — | succeeded with both |
| go   (`github.com/pkg/errors`) | `proxy.golang.org` | `sum.golang.org` | — | — | succeeded with both |
| cargo (`itoa`) | `index.crates.io` | `static.crates.io` | — | — | succeeded with both |
| maven (`commons-io`) | `repo.maven.apache.org` | — | — | — | succeeded, only `repo.maven.apache.org` allowed (after the settings.xml fix above) |
| java (HTTPS probe) | `repo.maven.apache.org` | — | — | — | reached the host with only `repo.maven.apache.org` allowed |
| gradle (`commons-io`) | `repo.maven.apache.org` | — | — | — | succeeded, only `repo.maven.apache.org` allowed |
| gradle (external plugin attempt) | `plugins.gradle.org` | `repo.maven.apache.org` | — | — | build then failed on plugin-version incompatibility, not on network |
| composer (`psr/log 3.0.2`) | `repo.packagist.org` | `api.github.com` | `codeload.github.com` | `packagist.org` | succeeded with all four |
| deno (`jsr:@std/assert`) | `jsr.io` | — | — | — | succeeded, only `jsr.io` allowed |

Two script details worth knowing when repeating this: pip is run through the
real interpreter behind the pyenv shim (the shim itself exits non-zero
trying to rehash its read-only directory inside the shell), Go is given a
project-local `GOPATH` (the sumdb lookup wants a writable `GOPATH/pkg/sumdb`
and the default `~/go` is in the hidden home), and Cargo is run the way
`caches.test.mjs` runs it (rustup proxy from a fake `~/.cargo/bin` on PATH
with the real `~/.rustup` symlinked read-only).

## How to add an ecosystem

One row in `ECOSYSTEMS`, then nothing else:

1. Name the detection files from the tool's own convention.
2. Find each redirect variable in the tool's documentation and cite the URL
   in a comment next to it. Paths only — never a behavioural or telemetry
   variable.
3. List the build output folders the tool writes to.
4. List toolchain-manager homes under `~` only if the tool is installed
   through one and its `bin`/`shims` on `PATH` must reach the rest of its
   install. Never list a home that can hold credentials (`~/.m2`,
   `~/.gradle`, `~/.nuget`).
5. List registry hosts as exact `host:443`, each `measured` (with the
   measurement in this document) or `documented` (with the doc URL). Measure
   with `scripts/measure-ecosystem-hosts.mjs` where the tool is available;
   where it is not, say so.
6. Say how the tool finds the proxy. If it is a JVM tool, it does not read
   `HTTPS_PROXY`: check whether its resolver reads system properties at all
   (Maven's does not) before assuming.
7. The unit tests in `ecosystems.test.mjs` will fail until the row is
   well-formed with no colliding variables or folders; add a full-stack
   cache probe when the tool is installed on the test machine, skipping with
   `<tool> is not installed` otherwise.
