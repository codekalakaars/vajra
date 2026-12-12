import { readdirSync } from 'node:fs'
import { join } from 'node:path'

export type RegistryStatus = 'measured' | 'documented'

export interface RegistryEntry {
  host: string
  status: RegistryStatus
  source: string
}

export interface CacheVariable {
  variable: string
  folder: string
  value?: (cacheDir: string) => string
  source?: string
}

export interface Ecosystem {
  id: string
  label: string
  detect: string[]
  caches: CacheVariable[]
  outputs: string[]
  toolchainHomes: string[]
  registries: RegistryEntry[]
  preset?: string
  proxy: string
}

export interface DetectedEcosystem {
  id: string
  label: string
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
      { variable: 'npm_config_cache', folder: 'npm' },
      // pnpm 11+ reads pnpm_config_* and ignores npm_config_*.
      { variable: 'pnpm_config_store_dir', folder: 'pnpm-store' },
      { variable: 'YARN_CACHE_FOLDER', folder: 'yarn' },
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
      { variable: 'PIP_CACHE_DIR', folder: 'pip' },
      { variable: 'UV_CACHE_DIR', folder: 'uv' },
    ],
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
      { variable: 'GOCACHE', folder: 'go-build' },
      { variable: 'GOMODCACHE', folder: 'go-mod' },
      // GOPATH is not a cache, but go keeps checksum-database state under GOPATH/pkg/sumdb and fails module verification when that directory cannot be created (home is denied inside the shell); pointing GOPATH at the project cache leaves GOMODCACHE as the module cache.
      { variable: 'GOPATH', folder: 'gopath' },
      // go test builds the test binary in a temporary work directory, and the default TMPDIR fails inside the shell with "fork/exec ...: permission denied"; pointing it at the project cache (a writable directory) is the workaround.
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
        // Maven has no environment variable for the local repository; MAVEN_OPTS -Dmaven.repo.local works on Maven 3.x and 4.x, while MAVEN_ARGS (3.9+) is not used here so older Maven does not silently ignore the redirect.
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
    // Maven's resolver transport reads proxies from settings.xml, not from the JVM system properties, so restricted mode generates a settings.xml in the cache and passes it with MAVEN_ARGS.
    proxy: 'JVM ignores HTTPS_PROXY; restricted mode sets MAVEN_OPTS proxy system properties and a generated settings.xml (via MAVEN_ARGS, Maven 3.9+) for Maven projects.',
  },
  {
    id: 'gradle',
    label: 'Java (Gradle)',
    detect: ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.properties', 'gradlew'],
    caches: [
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
    // Gradle reads proxy system properties; restricted mode writes them to <cache>/gradle/gradle.properties and to GRADLE_OPTS.
    proxy: 'JVM ignores HTTPS_PROXY; restricted mode writes systemProp.http(s).proxyHost/Port to the generated gradle.properties and sets GRADLE_OPTS.',
  },
  {
    id: 'cpp',
    label: 'C/C++',
    detect: ['CMakeLists.txt', 'Makefile', 'meson.build', 'configure'],
    caches: [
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
      { variable: 'NUGET_PACKAGES', folder: 'nuget/packages' },
      { variable: 'NUGET_HTTP_CACHE_PATH', folder: 'nuget/http-cache' },
      { variable: 'DOTNET_CLI_HOME', folder: 'dotnet' },
      // The host's /run/user/<uid> is not in the view and home is read-only, so the CLI fails on both; a private writable directory in the project cache gives it somewhere to put them.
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
      { variable: 'PUB_CACHE', folder: 'pub-cache' },
    ],
    outputs: ['build/', '.dart_tool/'],
    // ~/.pub-cache is deliberately not a toolchain home: it is the cache PUB_CACHE replaces, not a version manager whose bin must reach PATH.
    toolchainHomes: [],
    registries: [
      { host: 'pub.dev:443', status: 'documented', source: documented('https://dart.dev/tools/pub/environment-variables (PUB_HOSTED_URL defaults to https://pub.dev; the pub.dev API returns archive_url values on pub.dev itself)') },
      // Pub fetches can redirect to an S3/GCS URL, so the storage host a redirect can name is part of the preset even though pub.dev is the front door.
      { host: 'storage.googleapis.com:443', status: 'documented', source: documented('https://dart.googlesource.com/pub/+show/refs/tags/SDK-3.10.0-107.0.dev/doc/repository-spec-v2.md (archive_url may be a signed GCS/S3 URL; pub must follow redirects)') },
    ],
    preset: 'pub',
    proxy: 'Pub honours HTTPS_PROXY through Dart HttpClient.findProxyFromEnvironment (documented, not measured here).',
  },
  {
    id: 'elixir',
    label: 'Elixir',
    detect: ['mix.exs'],
    caches: [
      { variable: 'MIX_HOME', folder: 'mix' },
      { variable: 'HEX_HOME', folder: 'hex' },
    ],
    outputs: ['_build/', 'deps/'],
    toolchainHomes: [],
    registries: [
      { host: 'repo.hex.pm:443', status: 'documented', source: documented('https://hexdocs.pm/hex/Mix.Tasks.Hex.Repo.html (the default hexpm repository points to https://repo.hex.pm)') },
      { host: 'hex.pm:443', status: 'documented', source: documented('https://hex.pm/docs/self-hosting (the Hex HTTP API service; hex.pm is the public Hex service name)') },
    ],
    preset: 'hex',
    proxy: 'Hex honours HTTPS_PROXY (its https_proxy config is overridden by the HTTPS_PROXY environment variable; documented, not measured here).',
  },
  {
    id: 'haskell',
    label: 'Haskell',
    detect: ['stack.yaml', '*.cabal', 'cabal.project'],
    caches: [
      { variable: 'CABAL_DIR', folder: 'cabal' },
      { variable: 'STACK_ROOT', folder: 'stack' },
    ],
    outputs: ['dist-newstyle/', '.stack-work/'],
    // ~/.cabal and ~/.stack are not listed as toolchain homes: a Hackage token can live in that configuration.
    toolchainHomes: ['.ghcup'],
    registries: [
      { host: 'hackage.haskell.org:443', status: 'documented', source: documented('https://cabal.readthedocs.io/en/stable/config.html (cabal configures the central Hackage server, hackage.haskell.org, as its default repository)') },
    ],
    preset: 'hackage',
    // Neither cabal's nor Stack's transport was measured here; a restricted fetch fails closed if a transport ignores the proxy variables rather than reaching out.
    proxy: 'Stack honours http_proxy/https_proxy for downloads (documented); Cabal\'s default config fetches Hackage over plain HTTP, which the proxy refuses (seen in CI), so a restricted session writes a config naming https://hackage.haskell.org/ in its CABAL_DIR (cabalConfigContent). Not measured here (no cabal/stack installed).',
  },
  {
    id: 'swift',
    label: 'Swift (SwiftPM)',
    detect: ['Package.swift'],
    // SwiftPM's cache follows XDG_CACHE_HOME, and that variable never moves (moving it would also move the agent's own state); the project-local .build output is what init grants.
    caches: [],
    outputs: ['.build/'],
    // Swift toolchains install into system locations or a directory of the developer's choosing, and ~/.swiftpm can hold registry/security material, so neither is granted wholesale.
    toolchainHomes: [],
    registries: [],
    // Git subprocesses inherit https_proxy, but on Linux there is no system proxy for SwiftPM's own URLSession downloads (binary artifacts), so those fail closed in restricted mode.
    proxy: 'No registry of its own: SwiftPM clones dependencies with git (which honours https_proxy) from the hosts Package.swift names; its own Linux downloads have no proxy support, so they fail closed in restricted mode (documented, not measured here).',
  },
  {
    id: 'zig',
    label: 'Zig',
    detect: ['build.zig', 'build.zig.zon'],
    caches: [
      { variable: 'ZIG_GLOBAL_CACHE_DIR', folder: 'zig-global' },
      { variable: 'ZIG_LOCAL_CACHE_DIR', folder: 'zig-local' },
    ],
    outputs: ['.zig-cache/', 'zig-cache/', 'zig-out/'],
    toolchainHomes: [],
    registries: [],
    // Restricted-mode fetches of remote dependencies fail closed until Zig honours the proxy environment; local/path dependencies are unaffected.
    proxy: 'No registry of its own and no HTTPS_PROXY support in Zig\'s HTTP client (documented upstream issue, not measured here): dependency URLs in build.zig.zon must be allowed explicitly, and restricted fetches fail closed.',
  },
]

export const ADDITIONAL_TOOLCHAIN_HOMES: readonly string[] = ['.asdf']

export const TOOLCHAIN_HOME_NAMES: readonly string[] = [
  ...new Set([...ECOSYSTEMS.flatMap(ecosystem => ecosystem.toolchainHomes), ...ADDITIONAL_TOOLCHAIN_HOMES]),
]

export function allCacheVariables(): CacheVariable[] {
  return ECOSYSTEMS.flatMap(ecosystem => ecosystem.caches)
}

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
  // `*` never matches a path separator: detect patterns only ever match one path segment.
  const source = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')
  return new RegExp(`^${source}$`)
}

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

export const JVM_ECOSYSTEM_IDS: readonly string[] = ['maven', 'gradle']

export function hasJvmEcosystem(detected: readonly DetectedEcosystem[]): boolean {
  return detected.some(entry => JVM_ECOSYSTEM_IDS.includes(entry.id))
}

// The JVM ignores HTTPS_PROXY, so restricted mode has to say it in the JVM's own terms; loopback bypasses the proxy, mirroring NO_PROXY.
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

// Maven's resolver reads proxies from settings.xml, not from JVM system properties (measured: with only those set, Maven tried direct DNS and no CONNECT reached the proxy).
// Passed with MAVEN_ARGS -s (Maven 3.9+); older Maven ignores MAVEN_ARGS and simply fails closed in restricted mode.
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

export function appendJvmOptions(existing: string | undefined, options: readonly string[]): string {
  const additions = options.join(' ')
  const current = existing?.trim()
  return current ? `${current} ${additions}` : additions
}

// Cabal's default config names http://hackage.haskell.org/ (plain HTTP), but the restricted proxy only carries HTTPS CONNECT tunnels, so every download was refused; Hackage serves the same signed repository over HTTPS, and naming the https URL only changes the transport.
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

export function cabalConfigUpgraded(existing: string): string | null {
  const upgraded = existing.replace(/^(\s*url:\s*)http:\/\/hackage\.haskell\.org\/?\s*$/m, '$1https://hackage.haskell.org/')
  return upgraded === existing ? null : upgraded
}
