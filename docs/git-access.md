# Git metadata access from a writable sandbox

Research began on Linux with Git 2.43.0 and `strace`; this checkout later implemented and tested the design through the real bubblewrap, Landlock and seccomp stack. Focused workflow tests use throwaway repositories and HOME directories with global/system Git config controlled explicitly. This document records the shipped behavior and the probes that informed it.

## Threat vectors

The attack model is an agent that can modify a project tree and its `.git` metadata while confined, followed by a developer running Git in that repository outside the sandbox. A marker-file demo is evidence that a vector invokes a command; it does not establish that all Git versions or all modes invoke it in the same way. “Working-tree only” means the attacker can arrange the trigger in tracked/untracked project files but does not need to change `.git`; “metadata write” means the dangerous value/file is stored under the Git directory. The evidence column distinguishes individual probes from mechanism analysis and full-stack protection tests.

| Path / key | How it can execute or read | Demo / evidence in this run | Attacker write needed | Implemented protection |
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
| `include.path`, `includeIf.*.path` | Reads and parses another config file; included keys can select commands or paths. An absolute include reads arbitrary files; relative includes resolve from the including config. | **Executed:** a writable included file selected a hook directory; the hook ran on the developer's later Git command. The full-stack tests cover relative includes, an `includeIf`, a two-file chain, missing targets, a global include under throwaway HOME, and refusal on a writable-parent conflict. | A referenced config file or hooks directory inside a writable project folder. | Before startup, query Git's effective include origins and resolve include paths with Git. Bind project-local included config files read-only; missing targets pin the nearest safe parent, while writable conflicts or unsafe symlink paths refuse startup. |
| `url.<base>.insteadOf` | Rewrites remote URLs; can redirect fetch/push/clone to another transport or local path. Alone it is not a command string, but it changes which endpoint/transport is used. | Not individually exercised. | `.git/config`. | `.git/config` read-only. |
| Credentials stored in config (remote URL userinfo, `http.extraHeader`, secret-named keys, credential helpers) | The agent reads the value and exfiltrates it; no command execution is needed. | **Verified readable before scrubbing:** `cat .git/config` / `git config --get remote.origin.url` printed token URLs from inside the sandbox. | Read access to a config file git needs (project, nested, submodule, linked-worktree common, included, global). | Scrubbed copy bound read-only at the real path; see “Credentials in git config are scrubbed” below. |
| `remote.<name>.uploadpack`, `.receivepack`, `.proxy` | Selects transport-side program/proxy for remote operations; remote helper/transport configuration can invoke a command. | Not individually exercised. | `.git/config`. | `.git/config` read-only. |
| `sendemail.*` (notably `sendemail.smtpServer`, `sendemail.smtpServerOption`, `sendemail.smtpEncryption`, `sendemail.aliasesFile`) | Can select a transport/helper and read configured files when `git send-email` runs. | Not individually exercised; `git send-email` availability was not checked. | `.git/config` and, for paths, config-referenced files. | `.git/config` read-only. This row needs a dedicated probe on a host with `git send-email` installed. |
| `.git/info/attributes` | Attribute rules can activate configured clean/smudge/process filters, textconv, or merge drivers. | Same execution probes above used worktree `.gitattributes`, not this metadata file. | `.git/info/attributes` alone, if matching helper config already exists. | Read-only bind the file; if absent, create empty file before bind. |
| Config that references project files (`include.path`, `includeIf.*.path`, `core.hooksPath`) | Git reads included config and loads hooks from the configured directory. A tracked included config can set `core.hooksPath` even when `.git/config` itself is read-only. | **Executed:** a writable included file selected a hook directory; the hook ran on the developer's later Git command. After mitigation, the include and hook directory are read-only in full-stack tests. | A referenced config file or hooks directory inside a writable project folder. | At startup, ask Git for effective config origins/includes and hook paths; read-only bind project-local included files and hook directories. Missing references warn and pin their nearest existing parent when safe; writable conflicts or unsafe symlink paths refuse startup. |
| `.git/info/exclude` | Ignore patterns affect which untracked files ordinary add/status consider. No command execution mechanism identified. | Not an execution vector; it is a behavioral control. | `.git/info/exclude`. | Optional read-only bind to preserve repository ignore behavior against manipulation; not required to prevent program execution. |
| `.git/objects/info/alternates` | Names another object directory; Git reads objects from that directory. It can make Git read arbitrary paths and object data outside the repo. | Not individually exercised with a crafted alternate object directory. | `.git/objects/info/alternates`. | Read-only bind existing file; pre-create empty file and bind if absent. Also consider `objects/info/http-alternates` (remote URL reads) and alternates referenced by pack metadata. |
| `.git/modules/<name>/config`, `hooks/`, `objects/info/alternates` | A submodule has its own repository config, hooks, and alternates; recursively exposes the same config and hook execution/read vectors. | **Protection tested:** a module hook and a module `core.hooksPath` into a writable project folder cannot be planted; config lookup maps module gitdirs to `.gitmodules` worktree paths without running submodule commands. | Nested `.git/modules/...` metadata; `.gitmodules` can choose submodule URL/path but is declarative. | Protect the metadata recursively in commit mode and query each module config in every mode. Pin any referenced project-local include files and hook directories. |
| `.git/commondir` newly created in an ordinary repository | Redirects Git's common metadata directory, including config and hooks, to the path in the file. | **Executed on Git 2.43:** pointing it at a prepared directory inside the project caused its `pre-commit` hook to run. A placeholder file, directory, or dangling symlink breaks normal Git commands, so this cannot be pinned in advance. | A new `.git/commondir` file plus an attacker-controlled target. | Not prevented. Audit at shell exit and the next Vajra start; report the path and content. |
| `.git/rebase-merge/git-rebase-todo` | A todo `exec <command>` runs when a developer continues the rebase. | **Executed on Git 2.43:** appended `exec touch <marker>` ran on `git rebase --continue`. | Writable rebase todo state. | Not prevented. Audit todo `exec`/`x` lines and advise `git rebase --abort`. |
| `.git/sequencer/todo` | Could be interpreted as a sequenced cherry-pick/revert command list. | **Not proven:** a conflict-driven cherry-pick sequence with an injected `exec` line failed to continue before creating its marker; this did not establish whether another valid sequencer state can execute one. The audit reports such lines as a precaution. | Writable sequencer state. | Audit `exec`/`x` lines; do not treat this probe as proof of execution or non-execution. |
| `.git/worktrees/<id>/` | Linked-worktree metadata includes per-worktree config (`config.worktree`) and pointer files (`gitdir`, `commondir`) that can redirect or alter later Git behavior. | Not individually exercised. | `.git/worktrees/...`. | Safest simple rule: bind the whole existing `worktrees/` subtree read-only and pre-create/bind the directory when absent. Cost: worktree add/prune and metadata updates fail in the sandbox. |
| `.git/config.worktree` | Per-worktree config can select paths and command values when worktree config is enabled. | **Protection tested:** attempts to write the file fail in commit mode. | `.git/config.worktree`. | Create an empty file placeholder when absent and bind it read-only; the whole `worktrees/` directory is also read-only. |
| `.git` regular file: `gitdir: <path>` | Git follows this pointer to the real Git directory, which may be outside the project tree; a writable pointer can redirect reads/writes to arbitrary metadata. Common for linked worktrees. | Implemented for linked worktrees: see “Linked worktrees” below and `packages/vajra/test/linked-worktree.test.mjs`. | The `.git` file in the worktree (not the target directory). | The pointer file stays read-only. At the project root it is accepted only after strict validation (single line, real paths, this worktree's own admin directory under `<common>/worktrees/` with a matching `gitdir` back-pointer, common dir outside the project and outside hidden home dirs); anything else refuses startup. Only the named common-dir pieces and this worktree's admin directory are bound, read-only. |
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

The executable probes emitted `hook EXECUTED`, `hooksPath EXECUTED`, `fsmonitor EXECUTED`, `alias EXECUTED`, `filter EXECUTED`, `textconv EXECUTED`, `merge EXECUTED`, and `editor EXECUTED`. In the hidden-state follow-up, the `commondir` hook and rebase-merge todo exec ran; a properly registered local-file submodule reused a pre-planted `.git/modules/<name>` gitdir and its `post-checkout` hook ran on `git submodule update --init --force`. Sequencer todo execution remains unproven. Pager, `core.sshCommand`, `core.gitProxy`, credential helpers, gpg, include files, URL rewrite, remote upload/receive/proxy, send-email, alternates, and linked-worktree pointers were not successfully demonstrated individually in this run.

## Implemented view and startup scan

`planView` overlays a writable bind for `.git/` only when the top-level policy says `"git": "commit"`, then overlays read-only binds for `.git/config`, `.git/config.worktree`, `hooks/`, `info/attributes`, `objects/info/alternates`, `objects/info/http-alternates`, and the whole `worktrees/` directory. It applies the same protections recursively to real submodule gitdirs under `modules/`. In every policy mode, it also finds nested repositories in writable folders and protects the same metadata; a nested `.git` pointer file is itself read-only. The nested scan never follows symlinks, skips hidden folders, and refuses startup after 10,000 visited directories rather than silently omitting the rest.

Before starting the shell, the host runs `git -C <repo> config --list --show-origin --includes -z` using the developer's real HOME and Git environment. It asks Git to convert path values with `--type=path`. It pins included config files and every `core.hooksPath` directory that resolves inside the project. Config is collected for the root repository and every nested/submodule repository found by the startup scan. If commit mode is on and Git is missing or cannot read the effective config, startup refuses. In read-only mode, repositories Git cannot read are skipped. Each pinned config path is printed before the shell starts.

For an included file or hook directory that is missing, Vajra warns and pins its nearest existing parent if that parent does not overlap a policy path that needs to be writable. If it does overlap, startup refuses with the path and conflict. Existing config/hook paths that pass through symlinks are refused when Vajra cannot pin them safely. A direct policy rule that marks a protected file or directory writable also causes startup refusal; a broad writable folder can still contain a narrower read-only config or hook bind.

The normal root `.git` path must be a real directory in commit mode. A root symlink or pointer file (linked worktree/external gitdir) is refused in commit mode because the metadata would live outside the project; in read-only mode a validated linked worktree is supported as described below. Nested pointer files in writable folders are pinned read-only. Repositories created after the shell starts are not found until a restart rescans the writable folders.

## Linked worktrees

A linked worktree's `.git` is a one-line file, `gitdir: <common>/worktrees/<id>`, and that admin directory's `commondir` file names the common git directory (usually `../..`). At startup, in the outer process (`view/linked-worktree.ts`), Vajra accepts this shape only when every check passes, and refuses with exit 125 otherwise, before anything is bound:

- `.git` is a regular file (not a symlink) with exactly one `gitdir: <path>` line; the path resolves, with no symbolic-link component, to a real directory containing a real `HEAD`, `commondir` and `gitdir` file.
- The admin directory is a direct child of `<common>/worktrees/`, where `<common>` is the real directory its `commondir` line names.
- The admin directory's `gitdir` file points back at this project's `.git` file. This is the proof the admin directory belongs to this worktree and not to another (or to an attacker-chosen directory with convincing files).
- The common directory contains real `HEAD`, `config`, `objects/` and `refs/`; `info/` and `packed-refs` are bound when present and must be real when they are.
- Neither directory is the project, inside the project, or inside `~/.ssh`, `~/.aws`, `~/.gnupg` or `~/.password-store`. These paths are named by resolving the pointer, never granted by a home-directory prefix.

What the view then contains, at the real host paths, read-only, is exactly: empty skeleton directories for the common directory and its `worktrees/` folder; binds for the common directory's `objects`, `refs`, `info`, `HEAD`, `config` and `packed-refs` (when present); and a bind for this worktree's whole admin directory. Landlock grants that same list (`guard/shell-policy.ts`), so the view and the kernel agree by construction; the full-stack test asserts both directions. The pointer file itself is pinned read-only like a nested repo's.

Consequences, stated plainly:

- Read-only git works: `status`, `diff`, `log`, `show`, `blame`, `branch -a`, `rev-parse`, `ls-files`, `grep`. Anything writing under `.git` (`add`, `commit`, `branch`, `checkout -b`, `tag`, `stash`) fails with a read-only-filesystem error and leaves the main repository's git directory byte-identical (the full-stack test hashes the tree before and after).
- `git status` opportunistically refreshes the index. With the admin directory read-only, plain `git status` was verified to work on the tested host, but Vajra sets `GIT_OPTIONAL_LOCKS=0` in the confined environment for a linked worktree, as a computed variable that env filtering cannot drop or forge, so git never tries to take the refresh lock.
- The main repository's working tree is not bound: only the empty ancestor chain that leads to its git directory exists, and its files are `ENOENT`.
- Cross-worktree isolation: `worktrees/` is an empty skeleton with only this worktree's admin directory bound, so thread A cannot read thread B's index or logs. The shared `objects/` and `refs/` are necessarily visible to every worktree of the same repository, as they are outside the sandbox.
- Exposure: the common `config` must be readable by git, so it is bound read-only — but from a scrubbed copy, with credentials removed (see “Credentials in git config are scrubbed” below), so a token in a remote URL is not readable in the shell. `hooks/` is not bound at all in this shape, and the common `config`, the admin directory's `config.worktree` when present, and every bound piece are read-only, so no hook, `core.fsmonitor`, alias or include can be planted through them. The common `modules/` (submodule gitdirs of the main repo) are not bound.
- Commit mode for linked worktrees is not built. `"git": "commit"` in a linked worktree refuses at startup with a message saying linked worktrees support only read-only git for now.

The git audit (`session/git-audit.ts`) treats the admin directory and the common directory as git directories for a pointer-file root, so their protected metadata is snapshot at startup and compared after the shell, and a module under the common directory's `modules/` is recognised when `.gitmodules` declares it.

## Credentials in git config are scrubbed

Git needs config readable in the view, and config files routinely hold secrets: a remote URL with a password or token as userinfo, an `http.extraHeader` carrying an Authorization or Cookie value, an inline credential helper, a `[github] token` key. Before the shell starts, the outer process therefore builds a scrubbed copy of every git config file the view will show — the project `.git/config` and `config.worktree`, nested and submodule repositories' configs, a linked worktree's common config and per-worktree config, included files git actually reads (project-local ones and the ones under the home git-config grants), `~/.gitconfig`, `~/.config/git/config` and `~/.config/git/ignore`, and `/etc/gitconfig` when present — and binds the copy read-only at the real path. The developer's real files are never modified, the copy is never writable from inside, and git outside Vajra is unaffected. Copies live in a private per-session directory (mode 0700, files 0600, created uniquely, never through a symlink) outside the project and outside every grant, and are removed when the session ends. Landlock keeps granting the real paths, exactly as before: inside the view those paths are backed by the copies, so the view and the kernel still agree path for path. The git audit continues to snapshot the real files.

The scrubber (`view/git-config-scrub.ts`) parses git's config syntax — sections and quoted subsections, case-insensitive names, quoted values with escapes, comments, line continuations, CRLF — and removes exactly:

- the userinfo (password, or token used as the username) from every URL-valued setting: `url`, `pushurl`, `remote.*.url`, `submodule.*.url`, `credential.*.url`, a setting whose whole value is a URL, the subsection of a `[url "..."]` (and any other section whose quoted subsection is a URL), and `insteadOf`/`pushInsteadOf` values. `https://user:TOKEN@host/p.git` becomes `https://host/p.git`; scp-style `git@host:org/repo.git` carries no password and is left alone. `git remote -v` inside therefore shows the sanitized URL, and `git fetch` with a scrubbed URL simply fails to authenticate, as expected.
- any setting whose key name matches `token`, `password`, `passwd`, `secret`, `api-key`/`apikey`, `authorization` or `bearer` (case-insensitive), deleted outright;
- `http.extraheader` (including `http.<url>.extraheader`) and `http.cookiefile`, deleted outright;
- a `credential.helper` value containing `password=` or `token=`, deleted outright.

Everything else is kept with its meaning (and, for untouched lines, its exact bytes): `user.name`, `user.email`, branch settings, aliases, `core.*`, URL rewrites after userinfo removal, include/includeIf lines. One stderr line reports categories and counts only, never a value: `vajra: git config: removed credentials from 2 URLs and 1 header (values not shown)`.

What is **not** removed, plainly: anything the parser keeps. Comments are preserved verbatim, so a credential someone typed into a comment stays readable; a value under a key that matches none of the rules above stays (for example a token embedded mid-command in an alias, or a key whose name does not match the secret list); credentials passed through environment variables (`GIT_CONFIG_KEY_*`, tokens in the developer's environment) or held by a credential store outside these files are untouched — those files are not bound in the view in the first place.

An unparseable file fails closed. A config larger than 1 MiB, containing binary content, an unterminated quote, or any line the parser cannot classify makes Vajra refuse to start (exit 125), naming the file. Finding every nested repository's config walks the project without following links and refuses past the same 10,000-directory limit as the nested-repository scan, rather than silently omitting the rest. The explicit opt-in `--allow-unscrubbed-git-config` starts anyway, prints a warning, and binds the real files: their credentials are then readable in the shell. The unit tests are in `packages/vajra/test/git-config-scrub.test.mjs`; the full-stack tests (project, linked worktree, global, included, nested and submodule configs, commit mode, real files byte-identical afterwards) are in `packages/vajra/test/git-config-scrubbed-view.test.mjs`.

### Placeholders and developer cost

Bubblewrap needs a source object for each read-only bind. A direct bubblewrap 0.9.0 probe confirmed that binding onto a missing file creates an empty file in the underlying directory, so startup leaves the same explicit placeholders in the real Git directory: an empty `hooks/` directory, `config.worktree`, `info/attributes`, `objects/info/alternates`, `objects/info/http-alternates`, and an empty `worktrees/` directory (creating the needed `info/` and `objects/info/` parents too). The same placeholders may be created recursively in nested/submodule gitdirs. Empty config and attribute files do not add settings or attributes; blank alternates files name no object directory; an empty hooks directory has no executable hooks; an empty worktrees directory registers no worktree. A missing external config include is not created: Vajra pins its nearest safe existing parent and prints a warning.

Commit mode grants Landlock write, delete, truncate and REFER only on the loader-generated `.git/` rule. The view keeps config, hooks, `config.worktree`, attributes, alternates and worktree metadata read-only. In the full-stack harness, Git config writes fail and leave no `config.lock`; the attempted lock is cleaned up by Git. Ordinary `git add`, commits (including amend), branch, checkout/switch, stash, clean merge, conflict merge, real rebase replay, lightweight/annotated tags, reset, restore, status, log, diff, manual GC and automatic maintenance all passed on the tested host. Git configuration changes and worktree/submodule setup remain blocked: `remote add`, upstream/tracking setup, `push -u`, `submodule add`, and `worktree add` need protected config or worktree metadata.

The startup config query reads configuration but does not invoke hooks or helpers. Root, nested, and submodule config references are checked before the shell starts. Module worktree mappings are accepted only when the `.git` pointer file resolves to that module gitdir; if a module's relative `core.hooksPath` cannot be mapped safely, startup refuses rather than guessing. Project-local include files and hook directories are pinned after policy mounts, so they cannot be changed through a broader writable folder grant. A direct policy rule on the exact protected target is refused rather than silently overridden.

## Remaining accepted class and risk

`"git": "commit"` is opt-in. A writable `.git` still permits hidden state that mounts cannot prevent: a newly created `.git/commondir` can redirect Git to attacker-controlled config and hooks, and `exec`/`x` commands in `.git/rebase-merge/git-rebase-todo` run when a developer continues that rebase. Vajra detects these states after the shell ends and checks them again at the next start, including after a crash. This is after-the-fact detection, not prevention. Between the shell ending or crashing and the next `vajra` start, a developer's own Git command can execute the planted command. If a rebase is present that the developer did not start, run `git rebase --abort` before using Git. Safe-by-construction would require `.git` to stay read-only and Git writes to be mediated outside the sandbox; that is a future design and is not built.

The audit reports a new `commondir` in a main gitdir, a `gitdir` pointer file in a main gitdir, `exec`/`x` todo lines in rebase-merge or sequencer state, `rebase-apply` state, new undeclared module gitdirs, and any change to files/directories pinned read-only (the latter is reported as a security failure). An end-of-shell mismatch means the view changed during that shell. A mismatch found at the next start is also a security failure, but the audit cannot tell whether it changed during the previous shell or afterward on the host. It does not execute or validate suspicious content, repair metadata, detect a shell that never reaches another Vajra start, or guarantee coverage of Git's future/unknown execution mechanisms. An unfinished rebase todo containing only ordinary commands is not itself reported. Linked-worktree admin `commondir` files are excluded. The audit snapshot is stored under the private per-project cache and mounted read-only in the shell.

Config values that name commands are not pinned. Examples are `alias.x = !./scripts/x.sh`, `filter.*.clean`, `diff.*.textconv`, `credential.helper = !./h`, and `core.fsmonitor = ./f`. The agent can edit a project script such an existing Git config value calls; that is the same trust class as editing any script the developer later runs, and tracked script changes appear in `git diff`. Review scripts referenced by Git config entries. A writable tracked `.gitattributes` can also activate a filter already configured by the developer. Developer-side environment variables remain trusted input.

Other limits: nested repositories created after startup need a restart to be protected; network access is controlled separately by the `.vajra.json` network policy and is open unless restricted; this protects current Git config references but does not make arbitrary developer environment or command-line Git overrides safe. The main refused setup operations are also named in the agent notice.

## Measurement record

The earlier `strace` probes showed the Git write paths summarized above. The implementation's full-stack workflow test confirmed those operations against the real bubblewrap and Landlock layers, including a genuine merge conflict and two-commit rebase replay. The commit workflow passed with REFER on the `.git/` Landlock rule; config write failures left no stray `config.lock`. The test host accepted the read-only file binds over writable `.git`, including the config lock-and-rename failure and empty placeholders. Exact Git and kernel versions are host-dependent; the focused tests run on the installed host tools and skip only when bubblewrap cannot build the view.
