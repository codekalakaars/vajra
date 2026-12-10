# Git metadata access from a writable sandbox

Research environment: Linux, Git 2.43.0, `strace` available. All repository-probe Git commands were run with `HOME` set to `/tmp/tmp.Dqhbrq8S7e/home`, `GIT_CONFIG_GLOBAL=/dev/null`, and `GIT_CONFIG_SYSTEM=/dev/null`; the standalone version check was `git --version`. The scratch repository and probe files were under `/tmp/tmp.Dqhbrq8S7e`; the repository checkout was not used as a test repository. This write-up is a research note, not a source change.

The requested `docs/project-policy.md` and `packages/vajra/src/view/plan.ts` are absent from this checkout. `README.md`, `AGENTS.md`, and `packages/native/src/sandbox/linux/permits.rs` were available and read. `permits.rs` confirms the relevant constraint: Landlock rights accumulate, so a narrower child rule cannot revoke a write granted recursively on the project root. The view implementation requested for comparison could not be inspected here.

## Threat vectors

The attack model is an agent that can modify a project tree and its `.git` metadata while confined, followed by a developer running Git in that repository outside the sandbox. A marker-file demo is evidence that a vector invokes a command; it does not establish that all Git versions or all modes invoke it in the same way. “Working-tree only” means the attacker can arrange the trigger in tracked/untracked project files but does not need to change `.git`; “metadata write” means the dangerous value/file is stored under the Git directory. Several rows have a clear Git execution mechanism but were not individually exercised in this run; these are called out explicitly rather than presented as demonstrated.

| Path / key | How it can execute or read | Demo / evidence in this run | Attacker write needed | Proposed block |
|---|---|---|---|---|
| `hooks/*` (including `pre-commit`, `post-checkout`, `post-merge`, `post-rewrite`, `reference-transaction`, etc.) | Git runs executable hook scripts at matching lifecycle events. | **Executed:** put a marker-writing `.git/hooks/pre-commit`, then `git add f; git commit -qm changed`; marker appeared. | `.git/hooks` metadata. | Read-only bind `.git/hooks/`, including a pre-created empty directory if absent at startup. |
| `core.hooksPath` | Redirects hook lookup to an arbitrary path, including a directory under the worktree or outside it. | **Executed:** set local `core.hooksPath` to a scratch directory with marker pre-commit; commit created marker. | `.git/config` metadata, plus hook target (possibly worktree). | Read-only bind `.git/config`; also hooks dir for ordinary hooks. Config includes can override this, so protect included config sources as well. |
| `core.fsmonitor` | Runs the configured fsmonitor command when status/index refresh asks for filesystem changes. | **Executed:** `git config core.fsmonitor /scratch/fsmon.sh; git status --short`; marker appeared. | `.git/config`. | `.git/config` read-only. |
| `core.sshCommand` | Runs selected SSH command for SSH transports. | Mechanism identified, but no SSH push/fetch probe was run. | `.git/config`. | `.git/config` read-only. |
| `core.pager`, `pager.<cmd>` | Runs the selected pager when Git pages output. | Pager probe attempted but did **not** trigger a marker in this run; no claim of proof. | `.git/config` (or command-line/environment config). | `.git/config` read-only. Also note shell environment/config passed by the developer is outside the `.git` mitigation. |
| `core.editor`, `GIT_EDITOR`, `sequence.editor` | Runs editor for commit messages, interactive rebase, and other editor-driven operations. | **Executed:** `GIT_EDITOR=/scratch/editor.sh git commit --allow-empty`; marker appeared. This demonstrates environment/editor command execution, not a config-only attack. | `.git/config` for `core.editor` / `sequence.editor`; environment overrides are not writable via `.git`. | `.git/config` read-only. The developer's own environment remains trusted input. |
| `core.gitProxy` | Runs a command for matching Git transports. | Not individually exercised. | `.git/config`. | `.git/config` read-only. |
| `alias.<name> = !...` | Shell aliases execute when the alias is invoked. | **Executed:** `git config alias.pwn '!touch /scratch/alias.marker'; git pwn`; marker appeared. | `.git/config`. | `.git/config` read-only. |
| `credential.helper` | Runs helper commands when Git needs credentials. | Not individually exercised; a network/credential interaction was not set up. | `.git/config`. | `.git/config` read-only. |
| `filter.<name>.clean`, `.smudge`, `.process` | Runs filter commands while adding or checking out matching paths. | **Executed:** configure `filter.pwn.clean` to marker script, add `f diff` attribute and modify/add `f`; `git add f` created marker. Smudge/process variants not separately run. | `.git/config` for helper command; `.gitattributes` or `.git/info/attributes` can activate a named filter. | `.git/config` and `.git/info/attributes` read-only. A writable tracked `.gitattributes` still matters if a matching filter exists in developer config; see remaining risk. |
| `diff.<name>.textconv`, `diff.<name>.command` | Runs configured converters/external diff for matching paths. | **Executed:** configured `diff.pwn.textconv` marker script, added `f diff=pwn` attribute; `git diff` created marker. `diff.<name>.command` not separately run. | `.git/config`, plus attributes in worktree or metadata. | `.git/config` and `.git/info/attributes` read-only. |
| `merge.<name>.driver` | Runs custom merge driver selected by attributes. | **Executed:** configured marker merge driver and `f merge=pwn`; diverged branches and `git merge other`; marker appeared. | `.git/config`; attribute can be in writable `.gitattributes`. | `.git/config` and `.git/info/attributes` read-only; tracked `.gitattributes` remains a trigger if a driver already exists in trusted developer config. |
| `gpg.program`, `gpg.<format>.program` | Runs signer/verifier program for signing/verification operations. | Not individually exercised; signing was not configured. | `.git/config`. | `.git/config` read-only. |
| `include.path`, `includeIf.*.path` | Reads and parses another config file; included keys can select commands or paths. An absolute include reads arbitrary files; relative includes resolve from the including config. | Not individually exercised with an include file. | `.git/config` can plant include; included path may be outside `.git`. | `.git/config` read-only; do not allow writable config includes or user-controlled alternate config sources into later developer Git. |
| `url.<base>.insteadOf` | Rewrites remote URLs; can redirect fetch/push/clone to another transport or local path. Alone it is not a command string, but it changes which endpoint/transport is used. | Not individually exercised. | `.git/config`. | `.git/config` read-only. |
| `remote.<name>.uploadpack`, `.receivepack`, `.proxy` | Selects transport-side program/proxy for remote operations; remote helper/transport configuration can invoke a command. | Not individually exercised. | `.git/config`. | `.git/config` read-only. |
| `sendemail.*` (notably `sendemail.smtpServer`, `sendemail.smtpServerOption`, `sendemail.smtpEncryption`, `sendemail.aliasesFile`) | Can select a transport/helper and read configured files when `git send-email` runs. | Not individually exercised; `git send-email` availability was not checked. | `.git/config` and, for paths, config-referenced files. | `.git/config` read-only. This row needs a dedicated probe on a host with `git send-email` installed. |
| `.git/info/attributes` | Attribute rules can activate configured clean/smudge/process filters, textconv, or merge drivers. | Same execution probes above used worktree `.gitattributes`, not this metadata file. | `.git/info/attributes` alone, if matching helper config already exists. | Read-only bind the file; if absent, create empty file before bind. |
| `.git/info/exclude` | Ignore patterns affect which untracked files ordinary add/status consider. No command execution mechanism identified. | Not an execution vector; it is a behavioral control. | `.git/info/exclude`. | Optional read-only bind to preserve repository ignore behavior against manipulation; not required to prevent program execution. |
| `.git/objects/info/alternates` | Names another object directory; Git reads objects from that directory. It can make Git read arbitrary paths and object data outside the repo. | Not individually exercised with a crafted alternate object directory. | `.git/objects/info/alternates`. | Read-only bind existing file; pre-create empty file and bind if absent. Also consider `objects/info/http-alternates` (remote URL reads) and alternates referenced by pack metadata. |
| `.git/modules/<name>/config`, `hooks/`, `objects/info/alternates` | A submodule has its own repository config, hooks, and alternates; recursively exposes the same config and hook execution/read vectors. | `git submodule add` was included in config-write tracing, but a malicious submodule config/hook was not executed. | Nested `.git/modules/...` metadata; `.gitmodules` can choose submodule URL/path but is declarative. | Apply config/hooks/alternates protections recursively under modules. Protect `.gitmodules` only if policy also needs to prevent submodule URL/path changes; it cannot itself name a command. |
| `.git/worktrees/<id>/` | Linked-worktree metadata includes per-worktree config (`config.worktree`) and pointer files (`gitdir`, `commondir`) that can redirect or alter later Git behavior. | Not individually exercised. | `.git/worktrees/...`. | Safest simple rule: bind the whole existing `worktrees/` subtree read-only and pre-create/bind the directory when absent. Cost: worktree add/prune and metadata updates fail in the sandbox. |
| `.git` regular file: `gitdir: <path>` | Git follows this pointer to the real Git directory, which may be outside the project tree; a writable pointer can redirect reads/writes to arbitrary metadata. Common for linked worktrees. | Not individually exercised with an alternate gitdir. | The `.git` file in the worktree (not the target directory). | Make the pointer file read-only in the sandbox and protect the resolved target metadata with the same rules. A symlink/pointer must not be accepted as the metadata root without resolving and validating it. |
| `.gitattributes` | Can activate configured filters, textconv, or merge drivers when Git later processes the path. | **Executed** for clean filter, textconv, merge driver using a worktree `.gitattributes`. | Working-tree write only to arrange the attribute; execution additionally requires an already configured matching helper. | No universal mount solves this while allowing normal source edits. Restrict/validate these attributes or protect them if the policy permits; `.git/config` protection prevents the attacker from adding a new helper. |
| `.gitmodules` | Declares submodule URL/path and can cause Git to contact a chosen URL or populate a path during submodule operations; no direct shell command in the file itself. | Not individually exercised beyond `submodule add` trace. | Working-tree write; effects need a submodule operation. | Consider policy-level validation; not a direct program-execution mount target. |
| `objects/info/commit-graphs`, `info/grafts`, `shallow`, refs and logs | Influence object graph/history; no direct arbitrary program execution identified. Refs are intentionally writable for commit/branch/tag. | Git access observed in traces. | Metadata writes. | Remain writable as needed; do not confuse data integrity/history manipulation with command execution. |

The table intentionally distinguishes tested marker probes from mechanisms not individually proven. Additional config keys can be added by Git or remote helpers; a closed list of keys is brittle. Making the active repository config and executable-hook locations non-writable is the central control.

## Measured metadata writes

Measurement used `strace -f -e trace=openat,rename,renameat,renameat2,unlink,unlinkat,mkdir,mkdirat`. The table summarizes the unique `.git` destinations opened for writing, created as lock files, or renamed in the baseline fixture. Reads of config, index, refs, object directories, and missing optional files are not write requirements. Results vary with repository state, options, Git version, hooks, and whether conflicts/network operations happen.

| Command | Baseline observed writes | Notes |
|---|---|---|
| `git add f` | `index.lock` then rename to `index`; new loose objects may be created | Requires writable index and object database. |
| `git commit -m x` | `index.lock`/`index`, loose objects, ref/log updates, `COMMIT_EDITMSG` | Normal commit updates current branch ref and reflogs. |
| `git commit --amend -m x` | Same, plus `HEAD.lock`, current ref lock, object maintenance lock | Rewrites current ref. |
| `git branch b` | `refs/heads/b` (and possibly reflog) | Plain branch creation did not write config. |
| `git checkout -b c` | `HEAD.lock`, `refs/heads/c.lock` and renames; logs | Plain checkout -b did not write config. |
| `git switch -c d` | Same branch/HEAD/ref/log locations | Plain switch -c did not write config. |
| `git stash` | Index lock/rename; when changes exist, objects, refs/logs and stash metadata | Empty-clean fixture mostly exercised index refresh; stash creation depends on dirty content. |
| `git merge --no-commit b` | `ORIG_HEAD.lock`/rename and, depending on merge state, index, merge state files, objects/ref/logs | Clean no-op fixture did not exercise a conflict/merge commit. |
| `git rebase --onto HEAD~1 HEAD~1` | No persistent write in the no-op fixture; rebase state/ref/index writes occur for a real replay | Must test a non-empty replay before treating this as a complete write set. |
| `git tag t` | `refs/tags/t.lock` then rename; annotated tags also create objects | No config write. |
| `git reset --soft HEAD` | `HEAD.lock`, `ORIG_HEAD.lock`, current ref lock may be opened | Lock opens can occur even when value is unchanged. Other reset modes also write index/worktree. |
| `git restore f` | `index.lock` then rename to `index`; worktree file if restoring worktree | No config write observed. |
| `git log -1` | None | Read-only in this fixture. |
| `git diff` | None | Read-only in this fixture. |
| `git status` | `index.lock` then rename to `index` (index refresh) | Status may refresh and rewrite the index. |
| `git fetch` | `FETCH_HEAD`, downloaded objects, refs/reflogs depending options, object maintenance lock | The fixture had no usable configured remote; remote refs were not fetched. |
| `git pull` | Same as fetch plus merge/rebase state/index/ref/worktree writes | Fixture lacked a usable remote; full pull path not measured. |
| `git push` | No local Git metadata write in the no-upstream fixture | `push -u` writes local config after successful push. Remote side effects are separate. |

Config-writing behaviors were separately traced: `git branch --set-upstream-to=origin/master master`, `git checkout -b --track origin/master track`, `git push -u origin master`, `git remote add other <url>`, and `git submodule add <url> sub` each opened `.git/config` for a lock/update. `git submodule add` also wrote `.git/modules/sub/config`. Therefore a read-only config preserves ordinary commits/branch creation but breaks tracking setup, remote configuration, push `-u`, and submodule registration. Exact output also included paths under the scratch local remote and scratch HOME; those are not writes inside the subject repo.

### Reproduction commands

Common setup for every Git command (replace `$SCRATCH` with a `mktemp -d` directory):

```sh
export HOME="$SCRATCH/home"
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
mkdir -p "$HOME" "$SCRATCH/repo"
cd "$SCRATCH/repo"
git init
git config user.name Research
git config user.email research@example.invalid
printf 'x\n' > f
git add f
git commit -m init
```

Trace shape used for the command matrix and config tests:

```sh
strace -f -e trace=openat,rename,renameat,renameat2,unlink,unlinkat,mkdir,mkdirat \
  -o "$SCRATCH/trace.log" git <command> <args>
```

Representative successful marker probes (all marker/script paths below were inside `$SCRATCH`):

```sh
# Hook: write executable .git/hooks/pre-commit that writes $SCRATCH/hook.marker;
# then: git add f && git commit -m changed
# hooksPath: write $SCRATCH/custom-hooks/pre-commit; then:
git config core.hooksPath "$SCRATCH/custom-hooks"
git add f && git commit -m changed
# fsmonitor: write executable $SCRATCH/fsmon.sh that touches a marker; then:
git config core.fsmonitor "$SCRATCH/fsmon.sh"
git status --short
# alias:
git config alias.pwn "!touch $SCRATCH/alias.marker"
git pwn
# clean filter: configure filter.pwn.clean to marker script; then:
printf 'f filter=pwn\n' > .gitattributes
printf 'changed\n' >> f
git add f
# textconv: configure diff.pwn.textconv to marker script; then:
printf 'f diff=pwn\n' > .gitattributes
echo changed >> f
git diff
# merge driver: configure merge.pwn.driver to marker script; add `f merge=pwn`;
# commit, create diverging edits on two branches, then run `git merge <other>`.
# editor command:
GIT_EDITOR="$SCRATCH/editor.sh" git commit --allow-empty
```

The executable probes emitted `hook EXECUTED`, `hooksPath EXECUTED`, `fsmonitor EXECUTED`, `alias EXECUTED`, `filter EXECUTED`, `textconv EXECUTED`, `merge EXECUTED`, and `editor EXECUTED`. Pager, `core.sshCommand`, `core.gitProxy`, credential helpers, gpg, include files, URL rewrite, remote upload/receive/proxy, send-email, alternates, linked-worktree pointers, and nested module hooks/config were not successfully demonstrated individually in this run.

## Proposed view design

Keep the Git directory writable for index, objects, refs, logs, `FETCH_HEAD`, merge/rebase state, and lockfiles. Overlay read-only bind mounts for at least:

1. The repository's resolved `.git/config` file (all config includes and executable command values are rooted here for ordinary repositories).
2. `.git/hooks/` as a whole, not just known hook filenames.
3. `.git/info/attributes` and `.git/objects/info/alternates`; consider `objects/info/http-alternates` too. These files must be created empty before applying the read-only bind if missing. `.git/info/exclude` can also be made read-only to prevent ignore-policy tampering, though it is not an execution barrier.
4. The full `.git/worktrees/` subtree, preferably, to protect config.worktree and pointer files. Create an empty directory before binding when missing. This intentionally blocks worktree metadata mutation.
5. Recursively, each `.git/modules/**/config`, `hooks/`, `info/attributes`, `objects/info/alternates`, and `worktrees/` under submodule gitdirs. Reusing one recursive metadata-protection routine is less error-prone than assuming module depth one.
6. A `.git` regular file in a worktree must itself be read-only, and its resolved gitdir/common-dir targets must receive the same protection. Resolve it before creating mounts; reject paths that escape allowed roots unless external gitdirs are an explicitly supported policy.

A file bind requires the source file to exist, so create empty placeholder files and directories in the underlying gitdir before mounting, or mount a prepared empty protected overlay at the target. Do not create symlink placeholders. Confirm the mount implementation masks a replaced child entry and remains read-only from inside the namespace. If Git replaces config via `config.lock` + rename, a bind-mounted config file should continue to hide the replacement in the sandbox; verify this behavior for the chosen bwrap setup.

This design deliberately leaves `config` immutable. Normal `git add`/commit/branch/checkout/switch/reset/status and object/ref updates can work; operations that need to add remote/tracking/submodule config fail. The sandbox should report that constraint in its policy/UI rather than silently permitting config writes.

### Nested repositories

Apply exactly the same protection to nested repositories within writable roots, including `.git` directories and `.git` pointer files such as `src/vendor/.git`. Detect current nested repositories at sandbox setup by a bounded, no-follow directory walk that looks for a `.git` entry, then resolve the gitdir and mount its sensitive metadata. Vajra's current `should_skip_dir` explicitly skips `.git`, so the existing per-file traversal cannot itself discover/protect these descendants; the view needs a separate discovery pass.

There is no reliable cheap lookup for every nested `.git` without either walking the writable tree or relying on Git commands (which themselves parse attacker-controlled metadata). A bounded walk is predictable but costs startup time proportional to entries. Cache/indexing risks stale results. Repositories created after sandbox startup are the harder case: the current mount set cannot automatically protect future `.git` paths, while Landlock cannot revoke project-root write access. A secure policy must either prevent creation/use of new nested repositories, rescan/rebuild the sandbox before Git operates on them, or use a stronger mount layout that does not grant writes recursively over future `.git` entries. This is an open design decision, not solved by the static bind list.

### Remaining attack surface and developer cost

An agent can still write arbitrary commits, refs, objects, branches, tags, and worktree files. A malicious committed `.gitattributes` may activate a filter/helper already configured by the developer; the operation can run inside the sandbox while the agent is confined, and later Git operations can trigger it outside. Preventing that class requires constraining dangerous attributes or sanitizing/reviewing commits, beyond just protecting `.git/config` and hooks. Similarly, command-line config, environment variables, system/global config used by the developer, external gitdirs, Git extensions/remote helpers, and future Git config keys need an explicit trust boundary.

The direct developer cost is that config-mutating Git features fail in the guarded shell (`remote add`, tracking setup, `push -u`, `submodule add`, worktree add/prune). Empty protected placeholders and recursive nested-repo discovery also add startup setup and mount complexity.

## Open decisions

- Should the product accept immutable local config, or provide a separately mediated allowlist for harmless keys such as remote URLs and branch tracking? A writable config cannot be safely filtered with an ordinary writable file mount.
- Should submodule repositories be writable with recursive protection, or be read-only/disabled in the shell?
- Is `.git/worktrees/` read-only acceptable, given it disables `git worktree` operations?
- How should future nested repositories be handled after sandbox startup: forbid creation, rescan/relaunch, or redesign the writable mount layout?
- Should `.gitattributes` changes that introduce `filter`, `diff`, `merge`, or other execution-affecting attributes be blocked/reviewed, including later use with developer-installed global/system filters?
- Are external gitdirs, linked worktrees, alternates, Git LFS/credential helpers/remote helpers and `git send-email` supported, or should the sandbox refuse them?
- What Git versions and bwrap mount behavior must the design guarantee? In particular, test file-bind masking when Git writes via lockfile-and-rename.
