# Package manager caches

The shell cannot write under the home directory, so a package manager that keeps its cache there fails. npm says `Log files were not written due to an error writing to the directory: ~/.npm/_logs`, and pnpm, yarn, pip, uv, go, bun and Cargo have the same problem.

Each project gets its own cache instead, at:

```
<home>/.cache/vajra/projects/<project name>-<hash>/
```

The hash is taken from the project's real path, so two projects with the same name do not share a directory. `vajra` makes the directory and each tool's folder before the shell starts, mode 0700, mounts only that one project's directory read-write, and points the tools at it inside the shell.

The table below follows the ecosystem table, the single source of truth in [`packages/vajra/src/ecosystems/index.ts`](../packages/vajra/src/ecosystems/index.ts),
which also carries detection files, build outputs, toolchain homes and
registry presets per ecosystem (see [ecosystems.md](ecosystems.md) for tried
and verified status). `src/session/caches.ts` reads its variables and folders
from that table.

| Tool | Environment variable | Folder under the project cache |
|------|----------------------|--------------------------------|
| npm | `npm_config_cache` | `npm` |
| pnpm | `pnpm_config_store_dir` | `pnpm-store` |
| yarn | `YARN_CACHE_FOLDER` | `yarn` |
| bun | `BUN_INSTALL_CACHE_DIR` | `bun` |
| pip | `PIP_CACHE_DIR` | `pip` |
| uv | `UV_CACHE_DIR` | `uv` |
| go | `GOCACHE` | `go-build` |
| go modules | `GOMODCACHE` | `go-mod` |
| go workspace | `GOPATH` | `gopath` |
| go test binaries | `GOTMPDIR` | `go-tmp` |
| Cargo | `CARGO_HOME` | `cargo` |
| Maven | `MAVEN_OPTS=-Dmaven.repo.local=<cache>/m2/repository` | `m2` |
| Gradle | `GRADLE_USER_HOME` | `gradle` |
| ccache | `CCACHE_DIR` | `ccache` |
| NuGet (packages) | `NUGET_PACKAGES` | `nuget/packages` |
| NuGet (http cache) | `NUGET_HTTP_CACHE_PATH` | `nuget/http-cache` |
| .NET CLI | `DOTNET_CLI_HOME` | `dotnet` |
| .NET runtime (named mutexes) | `XDG_RUNTIME_DIR` | `dotnet/run` |
| Composer | `COMPOSER_HOME` | `composer` |
| Composer (cache) | `COMPOSER_CACHE_DIR` | `composer/cache` |
| Bundler | `BUNDLE_USER_HOME` | `bundle` |
| RubyGems | `GEM_HOME` | `gem` |
| Bundler (gems) | `BUNDLE_PATH` | `gem` |
| Deno | `DENO_DIR` | `deno` |
| Dart / Flutter | `PUB_CACHE` | `pub-cache` |
| Mix | `MIX_HOME` | `mix` |
| Hex | `HEX_HOME` | `hex` |
| Cabal | `CABAL_DIR` | `cabal` |
| Stack | `STACK_ROOT` | `stack` |
| Zig (global) | `ZIG_GLOBAL_CACHE_DIR` | `zig-global` |
| Zig (local) | `ZIG_LOCAL_CACHE_DIR` | `zig-local` |

Maven has no environment variable for its local repository, so `MAVEN_OPTS`
carries `-Dmaven.repo.local=…` (honoured by the `mvn` launcher on all Maven
versions; `MAVEN_ARGS` exists only since Maven 3.9.0 and is used in
restricted mode for the generated proxy `settings.xml` instead — see
[ecosystems.md](ecosystems.md)). In restricted mode a Maven or Gradle project
also gets the egress proxy as JVM system properties, because the JVM ignores
`HTTPS_PROXY`.

`HOME` and `XDG_CACHE_HOME` are left alone, so the agent's own state does not move. The rest of `~/.cache` and `~/.cache/vajra` stay denied, and a shell on one project cannot list or write another project's cache.

pnpm 11 and later read `pnpm_config_store_dir`; an older pnpm ignores that name and cannot write its store, so it fails closed rather than reaching the denied home directory.

The first install in a project is cold. Later installs in the same project reuse the directory. To free the space, stop the shell and remove that one directory; Vajra makes a fresh one next time. A cache is deliberately not shared between projects: caches hold packages and compiled objects keyed by name and version, so one project could plant a package that another project then trusts.

## Cargo and rustup

`cargo` and `rustc` can run through the rustup proxy. When `~/.rustup` exists it is granted read and execute access, so rustup can read `settings.toml` and the installed toolchains; it stays read-only. A custom toolchain can contain arbitrary user-provided files, so keep private material out of toolchain directories.

Cargo's writable home is the project's `cargo/` cache directory, set with `CARGO_HOME`. Registry data, downloaded crates and Git checkouts are therefore separate for each project. The shell does not grant `~/.cargo`: its `bin/` directory can be used from `PATH`, while `~/.cargo/credentials.toml`, `config.toml` and registry contents remain denied.

Rust build output belongs in a project folder with both `write` and `delete`, usually:

```json
{ "target/": { "write": true, "delete": true } }
```

Cargo and rustc rename and remove build artifacts there; `write` alone is not enough.

## Build output and deletion

A folder rule lets a tool remove entries inside the folder, including nested entries, but not the folder itself. (A bug stops it removing nested *folders* when the project root has `create`; see "Known bug" in [project-policy.md](project-policy.md#what-each-right-means).) Removing the folder's own name needs `delete` on its parent, and the project root cannot have `delete` because the policy file would then be removable.

A tool that clears the folder's contents and leaves the folder works. A tool that removes and recreates the output folder does not. Put such output under a disposable parent with `delete`, for example a `build/` directory that contains `dist/`, or change the tool to clear contents in place. The experiments and the reasons are in [output-folders.md](output-folders.md).

`node_modules/` and `target/` can each have one rule on the folder itself, with a trailing slash, for `read`, `write` and `delete`; `create` is not supported there. A path inside either folder, or a file named `node_modules` or `target`, cannot have a rule. A writable `node_modules/` or `target/` prints a warning at startup because changes there do not show in `git diff` and can run when you build or test.

The cache tests are in [`packages/vajra/test/caches.test.mjs`](../packages/vajra/test/caches.test.mjs).
