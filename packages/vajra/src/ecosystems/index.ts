import { readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The one declarative table of language ecosystems.
 *
 * A language "works" under Vajra only if four things agree, so they live in one
 * row here instead of in four lists that must be edited together:
 *
 * 1. its caches are redirected under the per-project cache directory
 *    (`session/caches.ts` reads `caches` from this table),
 * 2. its build output folders are the ones `vajra init` offers write+delete
 *    rights for (`cli/init-proposal.ts` and `cli/init.ts` read this table),
 * 3. its toolchain manager homes under the real home are granted read-only
 *    when their `bin`/`shims` directory is on `PATH`
 *    (`guard/policy.ts` reads `toolchainHomes` from this table), and
 * 4. its registry hosts are the restricted-network preset named by `preset`
 *    (`guard/network-policy.ts` reads `registries` from this table).
 *
 * Every cache variable below is *paths-only*: it moves where files go and does
 * not change tool behaviour (no telemetry opt-outs, no behavioural flags).
 * The one deliberate exception is Maven's local repository, which has no
 * environment variable of its own, so `MAVEN_OPTS` carries
 * `-Dmaven.repo.local=...`; that is still only a path.
 *
 * `detect` patterns are file names at the project root, or simple `*` globs
 * over those names (`*.csproj`). Detection is root-only on purpose, and
 * guessing deeper would need its own design.
 */

export type RegistryStatus = 'measured' | 'documented'

export interface RegistryEntry {
  /** Exact lowercase `host:443` entry, as the network policy parser requires. */
  host: string
  /**
   * `measured` when the host was observed in the denial/allow logs of a real
   * `vajra` restricted run (see docs/ecosystems.md); `documented` when it
   * comes from the tool's own documentation and was not measured here.
   */
  status: RegistryStatus
  /** Where the claim comes from: a measurement command or a documentation URL. */
  source: string
}

export interface CacheVariable {
  /** Environment variable the confined shell sets. */
  variable: string
  /**
   * Folder under the per-project cache directory. May be nested
   * (`nuget/packages`); every segment is made private and stays under the
   * cache directory. For Maven this is the folder Vajra creates (`m2`), and
   * the repository itself is its `repository` child, named by `value`.
   */
  folder: string
  /**
   * The value to set. Defaults to `<cacheDir>/<folder>`. Used only when the
   * tool has no path variable (Maven): the value is then a JVM option string
   * naming the path. Never a behavioural setting.
   */
  value?: (cacheDir: string) => string
  /** Documentation source for the variable name. */
  source?: string
}

export interface Ecosystem {
  id: string
  label: string
  /** Root file names or simple `*` globs that mark this ecosystem. */
  detect: string[]
  caches: CacheVariable[]
  /** Project folders that should get write+delete when they exist. */
  outputs: string[]
  /**
   * Names directly under the home directory holding this ecosystem's
   * toolchain. Granted read-only only when a `bin`/`shims` directory inside
   * one is on `PATH` (the existing TOOLCHAIN_HOMES rule in guard/policy.ts).
   */
  toolchainHomes: string[]
  /** `host:443` entries this ecosystem needs in restricted mode. */
  registries: RegistryEntry[]
  /** Restricted-network preset name carrying `registries`, when there is one. */
  preset?: string
  /** How this ecosystem's tools find the egress proxy in restricted mode. */
  proxy: string
}

export interface DetectedEcosystem {
  id: string
  label: string
  /** The table entry that matched, so callers can read caches and homes too. */
  ecosystem: Ecosystem
  outputs: string[]
  registries: RegistryEntry[]
  preset?: string
}

const documented = (source: string): RegistryEntry['source'] => source

export const ECOSYSTEMS: readonly Ecosystem[] = [
  {
    id: 'node',
    label: 'Node.js',
    detect: ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'],
    caches: [
      // https://docs.npmjs.com/cli/v10/using-npm/config#cache
      { variable: 'npm_config_cache', folder: 'npm' },
      // pnpm 11+ reads pnpm_config_* and ignores npm_config_*; see caches.ts history.
      // https://pnpm.io/settings#storedir
      { variable: 'pnpm_config_store_dir', folder: 'pnpm-store' },
      // https://yarnpkg.com/configuration/env#yarn_cache_folder
      { variable: 'YARN_CACHE_FOLDER', folder: 'yarn' },
      // https://bun.sh/docs/install/cache (BUN_INSTALL_CACHE_DIR)
      { variable: 'BUN_INSTALL_CACHE_DIR', folder: 'bun' },
    ],
    outputs: ['node_modules/', 'dist/', 'build/', 'out/', 'coverage/', '.next/', '.nuxt/', '.turbo/', '.cache/'],
    toolchainHomes: ['.nvm', '.nodenv', '.volta', '.fnm'],
    registries: [
      { host: 'registry.npmjs.org:443', status: 'measured', source: 'measured in a restricted vajra run (npm and pnpm installs of abab@2.0.6; docs/ecosystems.md)' },
    ],
    preset: 'npm',
    proxy: 'npm, pnpm, yarn and bun honour HTTPS_PROXY (npm/pnpm via their proxy config from the environment).',
  },
  {
    id: 'python',
    label: 'Python',
    detect: ['pyproject.toml', 'requirements*.txt', 'setup.py', 'setup.cfg', 'Pipfile'],
    caches: [
      // https://pip.pypa.io/en/stable/topics/cache/
      { variable: 'PIP_CACHE_DIR', folder: 'pip' },
      // https://docs.astral.sh/uv/reference/environment/#uv_cache_dir
      { variable: 'UV_CACHE_DIR', folder: 'uv' },
    ],
    // .pytest_cache/ is pytest's root cache directory (created by a normal
    // `pytest` run); without a rule a pre-existing one stays read-only and
    // pytest warns on every run under the default policy (measured by
    // test/stack-workflows.test.mjs).
    outputs: ['build/', 'dist/', '__pycache__/', '.venv/', 'venv/', '.pytest_cache/'],
    toolchainHomes: ['.pyenv'],
    registries: [
      { host: 'pypi.org:443', status: 'measured', source: 'measured in a restricted vajra run (pip install iniconfig==2.3.0, round 1 deny; docs/ecosystems.md)' },
      { host: 'files.pythonhosted.org:443', status: 'measured', source: 'measured in a restricted vajra run (pip install iniconfig==2.3.0, round 2 deny; docs/ecosystems.md)' },
    ],
    preset: 'pypi',
    proxy: 'pip and uv honour HTTPS_PROXY for index and file downloads.',
  },
  {
    id: 'go',
    label: 'Go',
    detect: ['go.mod'],
    caches: [
      // https://pkg.go.dev/cmd/go#hdr-Build_and_installation_commands (GOCACHE)
      { variable: 'GOCACHE', folder: 'go-build' },
      // https://pkg.go.dev/cmd/go#hdr-Compile_and_install_packages (GOMODCACHE)
      { variable: 'GOMODCACHE', folder: 'go-mod' },
      // GOPATH (default ~/go) is not a cache, but the go command keeps the
      // checksum-database lookup state under GOPATH/pkg/sumdb and fails module
      // verification when that directory cannot be created: with the default,
      // `go mod tidy`/`go mod download` die with "open
      // <home>/go/pkg/sumdb/sum.golang.org/latest: no such file or directory"
      // because the home directory is denied inside the shell (measured by
      // test/ecosystem-compat.e2e.test.mjs; the same commands succeed outside
      // Vajra). Pointing GOPATH at the project cache leaves GOMODCACHE, set
      // above, as the module cache; it also relocates the default install
      // target (GOPATH/bin) there, so `go install` stays out of the denied
      // home too. Paths-only, like the other variables here.
      // https://pkg.go.dev/cmd/go#hdr-Build_and_installation_commands (GOPATH)
      { variable: 'GOPATH', folder: 'gopath' },
      // `go test` builds the test binary in a temporary work directory and
      // executes it from there; the shell's /tmp is a noexec view tmpfs, so
      // the default TMPDIR fails with "fork/exec ...: permission denied".
      // GOTMPDIR (`go help environment`) is the go command's own override
      // for that directory, so pointing it at the project cache — an
      // exec-allowed bind, unlike the view tmpfs — makes a plain
      // `go test ./...` work under the default policy with no per-project
      // workaround (measured by test/stack-workflows.test.mjs).
      { variable: 'GOTMPDIR', folder: 'go-tmp' },
    ],
    outputs: ['bin/', 'build/'],
    toolchainHomes: ['.goenv'],
    registries: [
      { host: 'proxy.golang.org:443', status: 'measured', source: 'measured in a restricted vajra run (go mod download github.com/pkg/errors, round 1 deny; docs/ecosystems.md)' },
      { host: 'sum.golang.org:443', status: 'measured', source: 'measured in a restricted vajra run (go mod download github.com/pkg/errors, round 2 deny; docs/ecosystems.md)' },
    ],
    preset: 'go',
    proxy: 'The go command honours HTTPS_PROXY when fetching modules through GOPROXY.',
  },
  {
    id: 'rust',
    label: 'Rust',
    detect: ['Cargo.toml'],
    caches: [
      // https://doc.rust-lang.org/cargo/reference/environment-variables.html#cargo_home
      { variable: 'CARGO_HOME', folder: 'cargo' },
    ],
    outputs: ['target/'],
    toolchainHomes: ['.rustup'],
    registries: [
      { host: 'crates.io:443', status: 'documented', source: documented('https://doc.rust-lang.org/cargo/reference/registries.html (sparse index at index.crates.io; crates.io is the registry entered in Cargo config)') },
      { host: 'index.crates.io:443', status: 'measured', source: 'measured in a restricted vajra run (cargo fetch of itoa, round 1 deny; docs/ecosystems.md)' },
      { host: 'static.crates.io:443', status: 'measured', source: 'measured in a restricted vajra run (cargo fetch of itoa, round 2 deny; docs/ecosystems.md)' },
    ],
    preset: 'crates',
    proxy: 'Cargo honours HTTPS_PROXY for the index and crate downloads.',
  },
  {
    id: 'maven',
    label: 'Java (Maven)',
    detect: ['pom.xml'],
    caches: [
      {
        // Maven has no environment variable for the local repository. MAVEN_OPTS
        // is passed to the JVM by the mvn launcher on every Maven version, so
        // -Dmaven.repo.local works on Maven 3.x and 4.x. MAVEN_ARGS (added in
        // Maven 3.9.0, https://maven.apache.org/docs/history.html) is not used
        // so older Maven does not silently ignore the redirect. Verified with
        // Maven 3.9.16 on 2026-12-10 (see docs/ecosystems.md).
        // https://maven.apache.org/configure.html and
        // https://maven.apache.org/ref/3.9.16/maven-embedder/ (MAVEN_OPTS)
        variable: 'MAVEN_OPTS',
        folder: 'm2',
        value: cacheDir => `-Dmaven.repo.local=${join(cacheDir, 'm2', 'repository')}`,
        source: 'https://maven.apache.org/configure.html#maven_opts and https://maven.apache.org/settings.html (localRepository)',
      },
    ],
    outputs: ['target/', 'build/'],
    toolchainHomes: ['.sdkman'],
    registries: [
      { host: 'repo.maven.apache.org:443', status: 'measured', source: 'measured in a restricted vajra run (Maven 3.9.16 dependency:resolve of commons-io, and a single-file java probe; docs/ecosystems.md)' },
      { host: 'repo1.maven.org:443', status: 'documented', source: documented('https://maven.apache.org/repository-management.html (repo1.maven.org is the legacy Central host name)') },
    ],
    preset: 'maven',
    // The JVM ignores HTTPS_PROXY. In restricted mode shell-inner appends
    // -Dhttp(s).proxyHost/Port (and nonProxyHosts) to MAVEN_OPTS for Maven
    // projects and generates a settings.xml in the cache passed with
    // MAVEN_ARGS, because Maven's resolver transport reads proxies from
    // settings.xml, not from system properties (measured; see
    // mavenSettingsContent below).
    proxy: 'JVM ignores HTTPS_PROXY; restricted mode sets MAVEN_OPTS proxy system properties and a generated settings.xml (via MAVEN_ARGS, Maven 3.9+) for Maven projects.',
  },
  {
    id: 'gradle',
    label: 'Java (Gradle)',
    detect: ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.properties', 'gradlew'],
    caches: [
      // https://docs.gradle.org/current/userguide/directory_layout.html (GRADLE_USER_HOME, default ~/.gradle)
      { variable: 'GRADLE_USER_HOME', folder: 'gradle' },
    ],
    outputs: ['build/', '.gradle/', 'target/'],
    toolchainHomes: ['.sdkman'],
    registries: [
      { host: 'plugins.gradle.org:443', status: 'measured', source: 'measured denial in a restricted vajra run (Gradle 9.9.4 resolving an external plugin, round 1 deny; that plugin version was incompatible with Gradle 9.9.4, so portal sufficiency was not proven end to end; docs/ecosystems.md)' },
      { host: 'services.gradle.org:443', status: 'documented', source: documented('https://services.gradle.org/distributions/ (wrapper distributions)') },
      { host: 'repo.maven.apache.org:443', status: 'measured', source: 'measured in a restricted vajra run (Gradle 9.9.4 resolving commons-io from mavenCentral(); docs/ecosystems.md)' },
      { host: 'repo1.maven.org:443', status: 'documented', source: documented('https://docs.gradle.org/current/userguide/declaring_repositories.html#sec:maven-settings (legacy Central host)') },
    ],
    preset: 'gradle',
    // Gradle reads proxy system properties; restricted mode writes them to
    // <cache>/gradle/gradle.properties and to GRADLE_OPTS (shell-inner).
    proxy: 'JVM ignores HTTPS_PROXY; restricted mode writes systemProp.http(s).proxyHost/Port to the generated gradle.properties and sets GRADLE_OPTS.',
  },
  {
    id: 'cpp',
    label: 'C/C++',
    detect: ['CMakeLists.txt', 'Makefile', 'meson.build', 'configure'],
    caches: [
      // https://ccache.dev/manual/latest.html#_configuration (CCACHE_DIR);
      // harmless when ccache is not installed: nothing reads it.
      { variable: 'CCACHE_DIR', folder: 'ccache' },
    ],
    outputs: ['build/', 'cmake-build-*/', 'out/'],
    toolchainHomes: [],
    registries: [],
    proxy: 'No cache registry of its own. FetchContent/ExternalProject and Meson subprojects download over HTTPS through libcurl, which honours HTTPS_PROXY; that is documented behaviour of those downloaders, not measured here.',
  },
  {
    id: 'dotnet',
    label: '.NET',
    detect: ['*.csproj', '*.fsproj', '*.vbproj', '*.sln', 'global.json'],
    caches: [
      // https://learn.microsoft.com/en-us/nuget/consume-packages/managing-the-global-packages-and-cache-folders#global-packages-folder
      { variable: 'NUGET_PACKAGES', folder: 'nuget/packages' },
      // https://learn.microsoft.com/en-us/nuget/consume-packages/managing-the-global-packages-and-cache-folders#http-cache
      { variable: 'NUGET_HTTP_CACHE_PATH', folder: 'nuget/http-cache' },
      // https://learn.microsoft.com/en-us/dotnet/core/tools/dotnet-environment-variables#dotnet_cli_home
      { variable: 'DOTNET_CLI_HOME', folder: 'dotnet' },
      // The .NET runtime keeps named-mutex files in $XDG_RUNTIME_DIR, or in ~/.dotnet when it is unset.
      // The host's /run/user/<uid> is not in the view and home is read-only, so the CLI fails on both.
      // A private writable directory in the project cache gives it somewhere to put them.
      { variable: 'XDG_RUNTIME_DIR', folder: 'dotnet/run' },
    ],
    outputs: ['bin/', 'obj/'],
    toolchainHomes: ['.dotnet'],
    registries: [
      { host: 'api.nuget.org:443', status: 'documented', source: documented('https://learn.microsoft.com/en-us/nuget/consume-packages/install-use-packages (nuget.org source is https://api.nuget.org/v3/index.json)') },
    ],
    preset: 'nuget',
    proxy: 'NuGet and the .NET CLI honour HTTPS_PROXY for feeds (HttpClient default proxy).',
  },
  {
    id: 'php',
    label: 'PHP (Composer)',
    detect: ['composer.json'],
    caches: [
      // Verified with Composer 2.11.4 (`composer config home --global` and
      // `cache-dir --global`, 2026-12-10): COMPOSER_HOME and COMPOSER_CACHE_DIR.
      // https://getcomposer.org/doc/03-cli.md#composer-home
      { variable: 'COMPOSER_HOME', folder: 'composer' },
      { variable: 'COMPOSER_CACHE_DIR', folder: 'composer/cache' },
    ],
    outputs: ['vendor/'],
    toolchainHomes: [],
    registries: [
      { host: 'repo.packagist.org:443', status: 'measured', source: 'measured in a restricted vajra run (Composer install of psr/log 3.0.2, round 1 deny; docs/ecosystems.md)' },
      { host: 'api.github.com:443', status: 'measured', source: 'measured in a restricted vajra run (Composer install of psr/log 3.0.2, round 2 deny; docs/ecosystems.md)' },
      { host: 'codeload.github.com:443', status: 'measured', source: 'measured in a restricted vajra run (Composer install of psr/log 3.0.2, round 3 deny; docs/ecosystems.md)' },
      { host: 'packagist.org:443', status: 'measured', source: 'measured in a restricted vajra run (Composer install of psr/log 3.0.2, round 4 deny; docs/ecosystems.md)' },
    ],
    preset: 'packagist',
    proxy: 'Composer honours HTTPS_PROXY through its HTTP client for Packagist and dist downloads.',
  },
  {
    id: 'ruby',
    label: 'Ruby',
    detect: ['Gemfile', '*.gemspec', 'Gemfile.lock'],
    caches: [
      // Bundler settings (https://bundler.io/v2.7/man/bundle-config.1.html):
      //  - BUNDLE_USER_HOME: where Bundler stores user-level files (config,
      //    cache, credentials), default ~/.bundle.
      //  - BUNDLE_PATH (`path`): "the location on disk where all gems in your
      //    bundle will be located regardless of $GEM_HOME or $GEM_PATH".
      // BUNDLE_PATH is therefore the variable that decides where
      // `bundle install` puts gems, so it is set, and pointed at the same
      // folder as GEM_HOME so `gem install` and `bundle install` share one
      // per-project gem home instead of diverging.
      // https://rubygems.org/man/gem-environment.1.html (GEM_HOME)
      { variable: 'BUNDLE_USER_HOME', folder: 'bundle' },
      { variable: 'GEM_HOME', folder: 'gem' },
      { variable: 'BUNDLE_PATH', folder: 'gem' },
    ],
    outputs: ['vendor/', '.bundle/'],
    toolchainHomes: ['.rbenv', '.rvm'],
    registries: [
      { host: 'rubygems.org:443', status: 'documented', source: documented('https://guides.rubygems.org/rubygems-basics/ (rubygems.org serves gem files)') },
      { host: 'index.rubygems.org:443', status: 'documented', source: documented('https://blog.rubygems.org/2023/02/22/new-index-rubygems-org (Bundler dependency API at index.rubygems.org)') },
    ],
    preset: 'rubygems',
    proxy: 'RubyGems and Bundler honour HTTPS_PROXY (their HTTP client reads the proxy environment).',
  },
  {
    id: 'deno',
    label: 'Deno',
    detect: ['deno.json', 'deno.jsonc', 'deno.lock'],
    caches: [
      // Verified with Deno 2.9.9 (`deno info --json` reports denoDir under
      // DENO_DIR, 2026-12-10). https://docs.deno.com/runtime/reference/env_variables/ (DENO_DIR)
      { variable: 'DENO_DIR', folder: 'deno' },
    ],
    outputs: ['vendor/', 'node_modules/'],
    toolchainHomes: ['.deno'],
    registries: [
      { host: 'jsr.io:443', status: 'measured', source: 'measured in a restricted vajra run (Deno 2.9.9 importing jsr:@std/assert, round 1 deny; docs/ecosystems.md)' },
      { host: 'deno.land:443', status: 'documented', source: documented('https://docs.deno.com/runtime/manual/tools/remote_modules (remote modules from deno.land)') },
      { host: 'registry.npmjs.org:443', status: 'documented', source: documented('https://docs.deno.com/runtime/fundamentals/node/ (npm packages resolve through the npm registry)') },
    ],
    preset: 'jsr',
    proxy: 'Deno honours HTTPS_PROXY for module downloads and fetch (https://docs.deno.com/runtime/reference/env_variables/ lists HTTP_PROXY/HTTPS_PROXY).',
  },
  {
    id: 'dart',
    label: 'Dart / Flutter',
    detect: ['pubspec.yaml'],
    caches: [
      // https://dart.dev/tools/pub/environment-variables (PUB_CACHE, default $HOME/.pub-cache)
      { variable: 'PUB_CACHE', folder: 'pub-cache' },
    ],
    outputs: ['build/', '.dart_tool/'],
    // ~/.pub-cache is deliberately not a toolchain home: it is the cache
    // PUB_CACHE replaces, not a version manager whose bin must reach a
    // read-only install. There is no canonical Dart/Flutter dot-home under
    // ~ either: an SDK is cloned or installed wherever the developer put
    // it, and that path is already on PATH.
    toolchainHomes: [],
    registries: [
      { host: 'pub.dev:443', status: 'documented', source: documented('https://dart.dev/tools/pub/environment-variables (PUB_HOSTED_URL defaults to https://pub.dev; the pub.dev API returns archive_url values on pub.dev itself)') },
      // The pub repository specification allows archive_url to be a signed
      // S3/GCS URL (clients must follow redirects), so the storage host a
      // redirect can name is part of the preset even though pub.dev
      // currently serves the archives it returns itself.
      // https://dart.googlesource.com/pub/+show/refs/tags/SDK-3.10.0-107.0.dev/doc/repository-spec-v2.md
      { host: 'storage.googleapis.com:443', status: 'documented', source: documented('https://dart.googlesource.com/pub/+show/refs/tags/SDK-3.10.0-107.0.dev/doc/repository-spec-v2.md (archive_url may be a signed GCS/S3 URL; pub must follow redirects)') },
    ],
    preset: 'pub',
    // Pub fetches through Dart's HttpClient, whose proxy resolution from
    // the environment is HttpClient.findProxyFromEnvironment (HTTP_PROXY /
    // HTTPS_PROXY / NO_PROXY): https://api.dart.dev/dart-io/HttpClient/findProxyFromEnvironment.html
    // Not measured here: no dart/flutter is installed on this machine.
    proxy: 'Pub honours HTTPS_PROXY through Dart HttpClient.findProxyFromEnvironment (documented, not measured here).',
  },
  {
    id: 'elixir',
    label: 'Elixir',
    detect: ['mix.exs'],
    caches: [
      // https://hexdocs.pm/mix/Mix.html (MIX_HOME, default ~/.mix, where Mix
      // stores configuration files and scripts)
      { variable: 'MIX_HOME', folder: 'mix' },
      // https://hexdocs.pm/hex/Mix.Tasks.Hex.Config.html (HEX_HOME, default
      // ~/.hex, where Hex stores its cache and configuration)
      { variable: 'HEX_HOME', folder: 'hex' },
    ],
    outputs: ['_build/', 'deps/'],
    // ~/.mix and ~/.hex are deliberately not toolchain homes: HEX_HOME's
    // own configuration (hex.config) can hold a Hex API key, and both are
    // replaced by the per-project MIX_HOME/HEX_HOME above. Elixir version
    // managers are already covered by the generic .asdf home.
    toolchainHomes: [],
    registries: [
      // The default hexpm repository is https://repo.hex.pm, the read-only
      // endpoint that delivers the registry and package tarballs (Mix.Hex
      // Repo docs; by default Fastly serves it under this same name).
      { host: 'repo.hex.pm:443', status: 'documented', source: documented('https://hexdocs.pm/hex/Mix.Tasks.Hex.Repo.html (the default hexpm repository points to https://repo.hex.pm)') },
      { host: 'hex.pm:443', status: 'documented', source: documented('https://hex.pm/docs/self-hosting (the Hex HTTP API service; hex.pm is the public Hex service name)') },
    ],
    preset: 'hex',
    // Hex documents its https_proxy config key as overridable by the
    // HTTPS_PROXY environment variable (Mix.Tasks.Hex.Config), which is
    // what restricted mode sets. Not measured here (mix is not installed).
    proxy: 'Hex honours HTTPS_PROXY (its https_proxy config is overridden by the HTTPS_PROXY environment variable; documented, not measured here).',
  },
  {
    id: 'haskell',
    label: 'Haskell',
    detect: ['stack.yaml', '*.cabal', 'cabal.project'],
    caches: [
      // https://cabal.readthedocs.io/en/stable/config.html (CABAL_DIR: if
      // set, all cabal-install content files are stored under it)
      { variable: 'CABAL_DIR', folder: 'cabal' },
      // https://docs.haskellstack.org/en/stable/configure/environment_variables/
      // (STACK_ROOT specifies the Stack root directory)
      { variable: 'STACK_ROOT', folder: 'stack' },
    ],
    outputs: ['dist-newstyle/', '.stack-work/'],
    // GHCup is the Haskell toolchain manager: its bin directory on PATH
    // fronts the GHC/Cabal/Stack installs under ~/.ghcup, which hold no
    // credentials. ~/.cabal and ~/.stack are not listed: they are the
    // content/config homes CABAL_DIR and STACK_ROOT above replace, and a
    // Hackage token can live in that configuration.
    toolchainHomes: ['.ghcup'],
    registries: [
      { host: 'hackage.haskell.org:443', status: 'documented', source: documented('https://cabal.readthedocs.io/en/stable/config.html (cabal configures the central Hackage server, hackage.haskell.org, as its default repository)') },
    ],
    preset: 'hackage',
    // Stack documents using an HTTP proxy by setting http_proxy in the
    // environment (https://docs.haskellstack.org/en/stable/install_and_upgrade/),
    // and its downloads go through the http-client manager that reads
    // https_proxy. Cabal fetches the Hackage index over HTTPS through its
    // own HTTP transport. Neither was measured here (cabal/stack are not
    // installed on this machine), so a restricted fetch fails closed if a
    // transport ignores the proxy variables rather than reaching out.
    proxy: 'Stack honours http_proxy/https_proxy for downloads (documented); Cabal\'s default config fetches Hackage over plain HTTP, which the proxy refuses (seen in CI), so a restricted session writes a config naming https://hackage.haskell.org/ in its CABAL_DIR (cabalConfigContent). Not measured here (no cabal/stack installed).',
  },
  {
    id: 'swift',
    label: 'Swift (SwiftPM)',
    detect: ['Package.swift'],
    // SwiftPM has no documented environment variable for its shared
    // dependency cache: on Linux it lives under ~/.cache/org.swift.swiftpm,
    // which follows XDG_CACHE_HOME, and that variable never moves (moving
    // it would also move the agent's own state). --cache-path is a command
    // flag, not an environment variable, so there is no paths-only variable
    // to redirect; the project-local .build output below is what init grants.
    caches: [],
    outputs: ['.build/'],
    // Swift toolchains install into system locations or a directory of the
    // developer's choosing, and ~/.swiftpm can hold registry/security
    // configuration, so no home dot-name is granted here.
    toolchainHomes: [],
    // SwiftPM has no central registry host to preset: Package.swift names
    // source repositories (cloned with git) and binary-artifact URLs by
    // their own hosts, so those exact hosts belong in a project's allow
    // list, not in a shared preset (the C/C++ precedent above).
    registries: [],
    // Git subprocesses inherit https_proxy, but on Linux there is no
    // system proxy for SwiftPM's own URLSession downloads (binary
    // artifacts), so those fail closed in restricted mode
    // (https://github.com/swiftlang/swift-evolution/blob/main/proposals/0549-swiftpm-proxy-configuration.md).
    proxy: 'No registry of its own: SwiftPM clones dependencies with git (which honours https_proxy) from the hosts Package.swift names; its own Linux downloads have no proxy support, so they fail closed in restricted mode (documented, not measured here).',
  },
  {
    id: 'zig',
    label: 'Zig',
    detect: ['build.zig', 'build.zig.zon'],
    caches: [
      // https://ziglang.org/documentation/master/build.html (The Cache
      // System: ZIG_GLOBAL_CACHE_DIR and ZIG_LOCAL_CACHE_DIR override the
      // global cache and the per-project local cache)
      { variable: 'ZIG_GLOBAL_CACHE_DIR', folder: 'zig-global' },
      { variable: 'ZIG_LOCAL_CACHE_DIR', folder: 'zig-local' },
    ],
    // .zig-cache is the current (0.14+) local cache name next to build.zig;
    // zig-cache was the name before 0.13, kept so older projects' folders
    // are granted too. zig-out/ is where `zig build` installs artifacts.
    outputs: ['.zig-cache/', 'zig-cache/', 'zig-out/'],
    // Zig installs as a plain tarball/system package; its cache under the
    // home directory is exactly what the two variables above replace.
    toolchainHomes: [],
    // Zig has no central registry: build.zig.zon lists dependency URLs on
    // whatever hosts the author chose, so no preset host exists to allow
    // automatically (the C/C++ precedent above).
    registries: [],
    // Dependencies are fetched by Zig's own HTTP client, which does not
    // read HTTPS_PROXY (upstream-reported; https://github.com/ziglang/zig/issues/18679),
    // so restricted-mode fetches of remote dependencies fail closed until
    // Zig honours the proxy environment; local/path dependencies are
    // unaffected. Not measured here (zig is not installed).
    proxy: 'No registry of its own and no HTTPS_PROXY support in Zig\'s HTTP client (documented upstream issue, not measured here): dependency URLs in build.zig.zon must be allowed explicitly, and restricted fetches fail closed.',
  },
]

/**
 * Toolchain-manager homes not tied to one ecosystem row: asdf is a generic
 * multi-language version manager. Kept in the same union so policy.ts has
 * exactly the old grants plus the new rows' homes, and nothing else.
 */
export const ADDITIONAL_TOOLCHAIN_HOMES: readonly string[] = ['.asdf']

/** Every toolchain-manager home name, de-duplicated, in table order. */
export const TOOLCHAIN_HOME_NAMES: readonly string[] = [
  ...new Set([...ECOSYSTEMS.flatMap(ecosystem => ecosystem.toolchainHomes), ...ADDITIONAL_TOOLCHAIN_HOMES]),
]

/** Every cache variable, in table order. The first nine are the original set. */
export function allCacheVariables(): CacheVariable[] {
  return ECOSYSTEMS.flatMap(ecosystem => ecosystem.caches)
}

/** The folders to create under the cache directory (nested folders included). */
export function allCacheFolders(): string[] {
  const folders = new Set<string>()
  for (const cache of allCacheVariables()) {
    const segments = cache.folder.split('/')
    for (let index = 1; index <= segments.length; index += 1) {
      folders.add(segments.slice(0, index).join('/'))
    }
  }
  return [...folders]
}

function globToRegExp(pattern: string): RegExp {
  // `*` never matches a path separator: detect patterns only ever match one
  // root entry name.
  const source = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')
  return new RegExp(`^${source}$`)
}

/**
 * Which ecosystems a project root declares, by the files at its root.
 * Returns the matched rows with their outputs and registries, for the JVM
 * proxy decision in shell-inner. (`vajra init` matches the same table in
 * `cli/init-proposal.ts`, additionally requiring each detect name to be a
 * real file rather than a symbolic link.)
 * A directory that cannot be read matches nothing.
 */
export function detectEcosystems(projectRoot: string): DetectedEcosystem[] {
  let names: string[]
  try {
    names = readdirSync(projectRoot)
  } catch {
    return []
  }
  const detected: DetectedEcosystem[] = []
  for (const ecosystem of ECOSYSTEMS) {
    const matched = ecosystem.detect.some(pattern => names.some(name => globToRegExp(pattern).test(name)))
    if (!matched) continue
    detected.push({
      id: ecosystem.id,
      label: ecosystem.label,
      ecosystem,
      outputs: [...ecosystem.outputs],
      registries: [...ecosystem.registries],
      ...(ecosystem.preset === undefined ? {} : { preset: ecosystem.preset }),
    })
  }
  return detected
}

/** Ecosystem ids whose tools run on the JVM and ignore HTTPS_PROXY. */
export const JVM_ECOSYSTEM_IDS: readonly string[] = ['maven', 'gradle']

export function hasJvmEcosystem(detected: readonly DetectedEcosystem[]): boolean {
  return detected.some(entry => JVM_ECOSYSTEM_IDS.includes(entry.id))
}

/**
 * The JVM system properties that send HTTP and HTTPS through the named relay
 * port. The JVM ignores HTTPS_PROXY, so restricted mode has to say it in the
 * JVM's own terms. Loopback bypasses the proxy, mirroring NO_PROXY.
 */
export function jvmProxyProperties(port: number): string[] {
  return [
    '-Dhttp.proxyHost=127.0.0.1',
    `-Dhttp.proxyPort=${port}`,
    '-Dhttps.proxyHost=127.0.0.1',
    `-Dhttps.proxyPort=${port}`,
    '-Dhttp.nonProxyHosts=localhost|127.0.0.1',
    '-Dhttps.nonProxyHosts=localhost|127.0.0.1',
  ]
}

/** The generated `<cache>/gradle/gradle.properties` body for restricted mode. */
export function gradlePropertiesContent(port: number): string {
  return [
    '# Generated by Vajra for this restricted session; do not edit, it is rewritten at startup.',
    'systemProp.http.proxyHost=127.0.0.1',
    `systemProp.http.proxyPort=${port}`,
    'systemProp.https.proxyHost=127.0.0.1',
    `systemProp.https.proxyPort=${port}`,
    'systemProp.http.nonProxyHosts=localhost|127.0.0.1',
    'systemProp.https.nonProxyHosts=localhost|127.0.0.1',
    '',
  ].join('\n')
}

/**
 * The generated Maven settings.xml body for restricted mode.
 *
 * Maven's resolver transport reads proxies from settings.xml, not from the
 * JVM system properties in MAVEN_OPTS/JAVA_TOOL_OPTIONS (measured 2026-12-10:
 * with only the system properties set, Maven tried direct DNS and no CONNECT
 * reached the proxy). shell-inner writes this file under the project cache
 * and passes it with MAVEN_ARGS `-s ...`, which exists since Maven 3.9.0; an
 * older Maven ignores MAVEN_ARGS and simply fails closed in restricted mode.
 * The system properties are still set, for other JVM code in the build.
 */
export function mavenSettingsContent(port: number): string {
  const proxy = (protocol: string): string => `    <proxy>
      <id>vajra-${protocol}</id>
      <active>true</active>
      <protocol>${protocol}</protocol>
      <host>127.0.0.1</host>
      <port>${port}</port>
      <nonProxyHosts>localhost|127.0.0.1</nonProxyHosts>
    </proxy>`
  return [
    '<!-- Generated by Vajra for this restricted session; rewritten at startup. -->',
    '<settings>',
    '  <proxies>',
    proxy('http'),
    proxy('https'),
    '  </proxies>',
    '</settings>',
    '',
  ].join('\n')
}

/** Append JVM options to an existing option variable's value, space-separated. */
export function appendJvmOptions(existing: string | undefined, options: readonly string[]): string {
  const additions = options.join(' ')
  const current = existing?.trim()
  return current ? `${current} ${additions}` : additions
}

/**
 * The cabal config Vajra starts a restricted session's cabal with, in its per-project CABAL_DIR.
 *
 * Left alone, cabal writes a default config naming http://hackage.haskell.org/, plain HTTP. A restricted shell's
 * proxy only carries HTTPS tunnels (CONNECT), so every cabal download was refused (measured in CI: "Only CONNECT is
 * accepted, not GET"). Hackage serves the same repository over HTTPS, and cabal fills in Hackage's root keys itself
 * for a repository with this name, so naming the https URL keeps the signed-index checks and only changes the
 * transport. Everything else is cabal's own default.
 */
export function cabalConfigContent(): string {
  return [
    '-- Written by Vajra for a restricted session: Hackage over HTTPS, the only transport the egress proxy carries.',
    '-- cabal adds Hackage\'s root keys for this repository name itself. Edit freely; Vajra only replaces a plain-HTTP',
    '-- hackage.haskell.org URL.',
    'repository hackage.haskell.org',
    '  url: https://hackage.haskell.org/',
    '',
  ].join('\n')
}

/** The cabal config with a plain-HTTP Hackage URL moved to HTTPS, or null when there is nothing to change. */
export function cabalConfigUpgraded(existing: string): string | null {
  const upgraded = existing.replace(/^(\s*url:\s*)http:\/\/hackage\.haskell\.org\/?\s*$/m, '$1https://hackage.haskell.org/')
  return upgraded === existing ? null : upgraded
}
