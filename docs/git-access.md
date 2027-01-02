# Git access

Git runs commands named in its own metadata: hooks, config keys, todo files. An
agent that can write `.git` could leave something there that runs **later,
outside the sandbox**, when you use Git. So Git is **read-only by default**, and
committing is something you opt into.

**On this page:** [The two modes](#the-two-modes) ·
[Linked worktrees](#linked-worktrees) ·
[Credentials](#credentials-in-git-config-are-scrubbed) ·
[What can still go wrong](#remaining-accepted-class-and-risk) ·
[Threats](#threat-vectors) · [Measurements](#measured-metadata-writes)

## The two modes

| | Read-only (default) | Commit (`"git": "commit"`) |
|---|---|---|
| `status`, `diff`, `log`, `blame` | Work | Work |
| `add`, `commit`, `branch`, `checkout`, `stash`, `tag`, `merge`, `rebase`, `reset` | Fail | Work |
| `remote add`, `push -u`, upstream setup, `submodule add`, `submodule update`, `worktree add` | Fail | Fail |
| `.git/config`, hooks, attributes, alternates | Read-only | Read-only, until the file is replaced from outside: see below |

Git changes a working file by removing the old one and writing a new one. So
`switch`, `checkout`, `merge`, `rebase`, `restore`, `stash` and `reset --hard` also
need `delete` on the folders whose files they change. With `write` alone they stop
with `unable to unlink old`; `add`, `commit`, `branch` and `tag` do not need it.

A checkout `.vajra.json` is never read at launch, so it cannot switch commit
mode on. Everything here was tested on Linux with Git 2.43.0, through the real
bubblewrap, Landlock and seccomp stack.

In commit mode these files are read-only for as long as nothing outside the session
replaces them. `git config`, and commands that save an upstream, replace `.git/config`. The
session can change the new file. When the session ends, Vajra reports that the file is not
as it was, with `GIT SECURITY FAILURE` and exit code 125, whoever changed it. So change
Git settings before the session, or restart it afterwards.

Commit mode does not start while a file Git tracks is hidden, by you or because it
looks like a secret. In the shell that file is absent, so Git takes it for deleted, and
`git commit -a` or `git add -A` would delete it from the repository. Do not hide it, or
commit outside Vajra. A hidden file that Git does not track, such as an ignored `.env`,
is no obstacle. The check is made at the start: a branch switched to later can track
more.

A project that is only one folder of a bigger repository has no Git in the shell at
all, reading included: the repository's `.git` is above the project, and nothing above
the project is shown. Start Vajra in the repository's top folder instead, and use
`--allow-edit` for the part the agent works in.

### Turning commit mode on

Only the developer can, and only three ways reach it (path rules naming
`.git` or anything inside it are refused):

- the dashboard's Git mode (`vajra ui`), staged and applied to the selected
  running session's pending rules; applying it restarts that session and
  appends a permissions revision (no checkout file is written);
- the top-level `"git": "commit"` in a policy file passed with
  `--policy <path>` for one session, or in your own configuration;
- `--git commit` on a session command (`vajra run --git commit -- ...`,
  `vajra --git commit`, `vajra --git commit claude`), for that run only:
  nothing is written, and the protections above still apply.

When Git is read-only, Vajra says so before the session starts (the startup
status block and, for an agent, its sandbox notice name the blocked writes),
and `vajra why --op write .git` names these ways instead of a path entry.

### What commit mode pins read-only

`.git/config`, `.git/config.worktree`, `hooks/`, `info/attributes`,
`objects/info/alternates`, `objects/info/http-alternates` and `worktrees/`, plus
the same in every submodule under `modules/`.

- **Nested repositories** in writable folders are protected in both modes. The
  scan does not follow links, skips hidden folders, and refuses to start past
  10,000 folders.
- **Repositories created after start** are protected only after a restart.
- **`.git` must be a real folder**, or a validated linked-worktree pointer.
  Anything else refuses to start.

### Files your config points to

Before starting, Vajra asks Git for your effective config and pins, read-only,
every included file (`include.path`, `includeIf.*.path`) and `core.hooksPath`
folder that is inside the project. Each is printed.

- A missing one: Vajra warns and pins the nearest existing parent.
- If pinning would conflict with a path the policy makes writable, or goes
  through a symlink, or out of a writable folder by `..`, it refuses to start.
- A conditional include that is not in use now, such as `onbranch`, is read too,
  and what it names is pinned from the start. Where the condition is `hasconfig`
  and a path named inside that file cannot be pinned, Vajra warns instead of
  refusing. The contents of a `gitdir` include for another place are not looked at.
- A config file that is itself a link into a writable folder, such as a
  `~/.gitconfig` that points into your dotfiles project, is pinned there.
- In commit mode, if Git cannot read the config, it refuses to start.

### Files with a second name

A hard link is a second name for the same file, and a read-only mount protects
only one name. If a hook, a file in a hooks folder, or a config file Git reads
has another name in a folder the agent can write to, Vajra refuses to start and
prints both names. Replace the second one with a copy.

### Hooks that are links

A hook, or a whole hooks folder, can be a symbolic link to a script in your
project. If the script is in a folder the policy makes writable, Vajra keeps
that script read-only for the session and prints its path. It refuses to start
if the link:

- goes through another link, or out of a folder by `..`, in a writable folder;
- leads to something missing that the agent could create;
- leads to a script that has a second name in a writable folder, or that the
  policy makes writable by name.

Any link in a hooks folder whose name has a hyphen counts as a hook, as Git's own
names do.

**Not covered**

- **What a hook calls.** If your hook runs another script, such as
  `./scripts/check.sh`, the agent can edit that one wherever it may write.
- **Repositories Vajra does not look for:** bare ones, and ones inside a
  read-only folder that cannot be listed or whose name starts with a dot.

### Folders above a protected path

The agent cannot rename or remove a folder that has a protected path somewhere
beneath it, so it cannot put a copy of its own in that place. Other files in such
a folder can still be changed as the policy allows. One thing differs: a program
that moves a file into or out of the folder by renaming it, such as `git mv`,
fails with `Invalid cross-device link`. `mv` works, because it copies instead.

### Placeholders left in your repository

A read-only mount needs something to mount over, so commit mode leaves empty
`hooks/`, `config.worktree`, `info/attributes`, `objects/info/alternates`,
`objects/info/http-alternates` and `worktrees/` where they were missing. They
have no effect on Git.

## Linked worktrees

In a linked worktree, `.git` is a one-line file, `gitdir: <common>/worktrees/<id>`.
Vajra accepts it only if **all** of these hold, else exit 125:

- it is a regular file with exactly one `gitdir:` line, leading to a real folder
  (no symlinks) with `HEAD`, `commondir` and `gitdir`;
- that folder is directly under `<common>/worktrees/`;
- its `gitdir` file points back to this project, which proves it is yours;
- the common folder has a real `HEAD`, `config`, `objects/` and `refs/` (and
  `info/`, `packed-refs` must be real if present);
- neither folder is in the project, or in `~/.ssh`, `~/.aws`, `~/.gnupg` or
  `~/.password-store`, and the project is not inside the common folder.

**Read-only mode** shows only the common `objects`, `refs`, `info`, `HEAD`,
`config`, `packed-refs`, and this worktree's admin folder, all read-only.

- Reading works; anything that writes fails and leaves the main repository
  byte-identical.
- `GIT_OPTIONAL_LOCKS=0` is set, so `git status` does not try to refresh the
  index.
- You cannot see the main working tree or other worktrees' index and logs.
  `objects` and `refs` are shared by nature.
- The common `hooks/` and `modules/` are not there at all.

### Commit mode in a linked worktree

| Writable | Read-only | Absent |
|----------|-----------|--------|
| This worktree's admin folder | Its `config.worktree`, `commondir`, `gitdir`, `hooks` | Common `hooks/` and `modules/` |
| Common `objects`, `refs`, `logs/refs` | Common `config`, `HEAD`, `info/`, `packed-refs`, `shallow`, `logs/HEAD`, alternates | Other worktrees' folders, the main working tree |

> **Know this before opting in:** the agent can move **any branch or tag** of
> the main repository, not only its own, and add objects to the shared store.
> It cannot run hooks, change config, or reach another worktree's index.

The whole `refs` folder is writable because Git creates new ref files under
names the agent chooses. Deleting a branch or tag, `pack-refs` and `gc` fail,
because Git locks `packed-refs` for them. `stash pop` and `rebase` print the same
error about `packed-refs.lock` and still do their work; an emptied stash leaves
`refs/stash` behind. The other ordinary commands work.

## Credentials in git config are scrubbed

Config often holds secrets, such as a token in a remote URL. The shell sees a
**scrubbed copy** of every config file it can read (project, submodules,
worktree, included files, `~/.gitconfig`, `~/.config/git/`, `/etc/gitconfig`).
Your real files are never changed. The copies are private, outside the project,
and removed when the session ends.

**Removed**

| What | Example |
|------|---------|
| Passwords and tokens inside URLs | `https://user:TOKEN@host/p.git` becomes `https://host/p.git` |
| Keys named like `token`, `password`, `secret`, `apikey`, `authorization`, `bearer` | Deleted |
| `http.extraheader`, `http.cookiefile` | Deleted |
| A `credential.helper` containing `password=` or `token=` | Deleted |

Everything else is kept, including `user.name`, aliases and `git@host:org/repo`
URLs. One line reports counts, never values.

**Not removed**

- Secrets in **comments**.
- Secrets under other key names, or buried in an alias command.
- Environment variables and credential stores (the latter are not in the view).

**A file that cannot be parsed** (over 1 MiB, binary, unterminated quote, an
unknown line) refuses the start, naming it.
`--allow-unscrubbed-git-config` starts anyway, with the credentials readable.

Tests: `packages/vajra/test/git-config-scrub.test.mjs` and
`git-config-scrubbed-view.test.mjs`.

## Remaining accepted class and risk

Commit mode is prevention for the common cases, and **only detection** for two:

| Hidden state | Effect if you run Git |
|--------------|----------------------|
| A new `.git/commondir` | Git reads the agent's config and hooks |
| An `exec` line in `.git/rebase-merge/git-rebase-todo` | It runs on `git rebase --continue` |

Vajra reports these when the shell ends, and again at the next start, even after
a crash. **Between those, your own Git command can run them.**

> If there is a rebase you did not start, run `git rebase --abort` first.

The audit also reports a `gitdir` pointer in the main folder, `exec` lines in
sequencer state, `rebase-apply` state, undeclared module folders, and any change
to a pinned file (a security failure). It does not execute or repair anything,
and cannot cover ways Git may run code that are not yet known.

**Config values that run your scripts are not pinned**, for example
`alias.x = !./scripts/x.sh`, filters, textconv, `core.fsmonitor = ./f`. The
agent can edit a script that your existing config calls, as with any script you
run later. Tracked changes show in `git diff`. A tracked `.gitattributes` can
also activate a filter you already configured.

A safer design, with `.git` read-only and writes handled outside the sandbox, is
not built.

## Threat vectors

The attacker edits the project and `.git` while confined; you run Git afterwards.
**Run** means a marker script actually executed in testing; **not tested** means
only the mechanism is known.

### Stopped by the read-only pins

| Vector | What it can do | Tested |
|--------|----------------|--------|
| `.git/hooks/*` | Run a script on commit, checkout, merge and so on | Run |
| `core.hooksPath` | Move hooks anywhere | Run |
| `core.fsmonitor` | Run on `git status` | Run |
| `alias.* = !…` | Run when the alias is used | Run |
| `filter.*.clean`, `.smudge`, `.process` | Run on add or checkout | Run (clean only) |
| `diff.*.textconv`, `.command` | Run on diff | Run (textconv only) |
| `merge.*.driver` | Run on merge | Run |
| `core.editor`, `sequence.editor` | Run when Git opens an editor | Run (with `GIT_EDITOR`) |
| `include.path`, `includeIf.*` | Load config that sets any of these | Run |
| `core.pager`, `pager.*` | Run when Git pages | Probe did not trigger |
| `core.sshCommand`, `core.gitProxy` | Run during transport | Not tested |
| `credential.helper`, `gpg.program` | Run for credentials or signing | Not tested |
| `remote.*.uploadpack`, `.receivepack`, `.proxy` | Choose transport programs | Not tested |
| `url.*.insteadOf` | Redirect remote URLs | Not tested |
| `sendemail.*` | Choose a transport for `send-email` | Not tested |
| `.git/info/attributes` | Activate a configured filter or driver | Not tested directly |
| `objects/info/alternates` | Read objects from elsewhere | Not tested |
| `.git/modules/*` config and hooks | The same, in submodules | Protection tested |
| `.git/config.worktree` | Per-worktree commands and paths | Protection tested |
| `.git` pointer file | Redirect Git to other metadata | Validated or refused |

### Not fully stopped

| Vector | Status |
|--------|--------|
| New `.git/commondir` | **Run.** Cannot be pinned in advance; detected afterwards |
| `rebase-merge/git-rebase-todo` `exec` | **Run.** Detected afterwards |
| `sequencer/todo` | Not proven to execute; reported as a precaution |
| `.gitattributes` | **Run.** Needs a filter or driver already in your config |
| `.gitmodules` | Chooses URLs for submodule commands |
| Credentials in config | Readable before scrubbing; see above |
| Refs, logs, `shallow`, `grafts` | Can rewrite history, not run programs |
| `.git/info/exclude` | Writable in commit mode; changes what is ignored, runs nothing |

New Git config keys may appear, so the main protection is that config and hooks
are not writable at all.

## Measured metadata writes

Measured with `strace` on a small fixture; real repositories may differ.

| Command | What it wrote in `.git` |
|---------|------------------------|
| `add` | `index` (via `index.lock`), new objects |
| `commit` | `index`, objects, refs and logs, `COMMIT_EDITMSG` |
| `commit --amend` | As `commit`, plus `HEAD` lock and a maintenance lock |
| `branch`, `checkout -b`, `switch -c` | `HEAD`, `refs/heads/…`, logs |
| `stash` | `index`, and objects, refs and logs when there are changes |
| `tag` | `refs/tags/…`, and objects if annotated |
| `merge --no-commit` | `ORIG_HEAD`, and merge state |
| `rebase` | Nothing in the no-op fixture; a real replay writes state, refs and index |
| `reset --soft` | `HEAD` and ref locks |
| `restore`, `status` | `index` |
| `log`, `diff` | Nothing |
| `fetch`, `pull` | `FETCH_HEAD`, objects, refs (not measured with a real remote) |
| `push` | Nothing without upstream; `push -u` writes config |

`branch --set-upstream-to`, `checkout -b --track`, `push -u`, `remote add` and
`submodule add` write `.git/config`, which is why they fail.

The full workflow (including a merge conflict and a two-commit rebase) passes in
commit mode through the real stack. Refused setup commands are also named in the
agent's notice.

```bash
strace -f -e trace=openat,rename,renameat,renameat2,unlink,unlinkat,mkdir,mkdirat \
  -o trace.log git <command>
```

## Source

`view/plan.ts` (mounts), `view/linked-worktree.ts`, `view/git-config-scrub.ts`,
`guard/shell-policy.ts` and `session/git-audit.ts` under `packages/vajra/src/`.
Network access is separate: see [network-policy.md](network-policy.md).
