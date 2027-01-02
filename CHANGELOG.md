# Changelog

All notable changes to Vajra are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.0.4] - 2027-01-02

The fourth release, still an experimental one. It fixes security problems in 0.0.3 and
earlier, so please upgrade. If you used 0.0.3, these things behave differently:

- A Claude helper needs a token or key you set yourself. A Codex helper on a ChatGPT
  account needs `vajra helper-login` once.
- An agent installed inside a folder it can write, as Codex's own installer does it,
  cannot update itself in a session. Update it outside.
- Git commit mode does not start while a file Git tracks is hidden.
- Vajra refuses to start where it cannot search the project for secrets, or where a
  session could change a program you run later through `PATH`.

### Security

- **An agent cannot change its own program.** Where an agent is installed inside a folder
  its sessions can write, a session could change the program that you later start, also
  outside Vajra. That part of the folder is now read-only, and so is a folder of `PATH`
  in there. This concerns Codex installed with its own installer, and old Claude installs
  inside `~/.claude`.
- **Secrets stay hidden when the search for them meets a problem.** In some projects the
  search could fail, and the session then started with nothing hidden and with all your
  environment variables. Now Vajra hides what it cannot look into, and refuses to start
  if the search fails.
- **A rule for a file is never dropped without a word.** With one unusual name, a file
  set to hidden could still be read. Such a rule is now refused.

### Added

- **Several helpers at once.** Up to 4, set with **Helpers at once** in the Helpers
  window or `maxAtOnce` in a `--delegate` file. What you saved before stays at one.
- **Codex can have helpers, and every agent can help every agent.** Claude, OpenCode and
  Codex can each have all three, their own kind included. One of its own kind gets none
  of the folders the main agent can write.
- **See what helpers are doing.** The session's page shows each helper's current step,
  its last 100 steps, and a **Stop** button for that helper.
- **The main agent is told when a helper finishes.** `vajra-delegate watch <id>`, run
  in the background, ends when the helper does.

### Changed

- **Codex helpers on a ChatGPT account share one Codex with a sign-in of its own.** Run
  `vajra helper-login` once; it opens the sign-in page in your browser. No helper holds a copy of your login any more, one process
  uses the sign-in as OpenAI asks, and each helper still has a sandbox of its own. These
  helpers get none of your Codex settings, rules or skills. With an API key nothing
  changes.
- **A Claude helper no longer uses a copy of your saved Claude login**, because
  Anthropic asks other programs not to store or pass one on. Set
  `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY` where you
  start Vajra; without one, a Claude helper does not start and says so.
- **Git commit mode does not start while a tracked file is hidden.** Git in the session
  took the file for deleted, so an ordinary `git commit -a` deleted it from the
  repository.
- **The dashboard's machine popup says what matters first.** One sentence names
  what needs attention, with a card and a meter for memory, CPU and each disk, and
  the last two minutes of CPU and memory. The exact figures are folded below.
- **The machine popup shows the CPU temperature**, and says when it stays close to
  the limit the processor reports.
- **The Helpers window is shorter.** Each part is one row that says how it stands and
  unfolds, with a colour where something needs you, and Save stays in sight.

### Fixed

- **Ctrl-C ends a headless session whose shell waits for a program**, with exit code 130.
  Only the shell got it, so the session was killed after 3 seconds with 137.
- **`--allow-edit .` says what is wrong**: rights are given to folders and files, not to
  the whole project. It named a policy file that is not there.
- **A project with thousands of files at its top starts.** Over about 3,000 it failed
  with an error of bubblewrap. New files then need a folder opened with `--allow-edit`.
- **`--deny-read` works on a folder at the top of a project.** In a project without a
  hidden secret there, the session refused to start.
- **A submodule kept in a folder no longer looks like a planted repository.** For one at
  `src/lib`, the check of Git's own files advised deleting `.git/modules/src`, and
  the submodule's history with it. It now says what to look at and never
  gives a command that deletes.
- A path that exists but cannot be executed ends `vajra run` with 126, as documented,
  and no longer says it was not found. The messages of `bugreport`, `undo` and `trust`
  no longer name options or steps that do not exist.
- **The disk limit counts more of what a session writes**, and what a session leaves in
  its temporary folder is removed however deep it is.
- **The dashboard shows the rights a session was started with.** A folder opened with
  `--allow-edit` was described as read only.
- **The dashboard's session list scrolls on its own.** A long list made the whole
  page scroll, taking the open session with it. Another session or tab now opens at
  its top.

## [0.0.3] - 2026-12-26

The third release, still an experimental one. It fixes security problems in 0.0.2,
so please upgrade. If you used 0.0.2, two things behave differently:

- Pasting an image is off until you turn it on with `--clipboard-images`, or
  `vajra settings set clipboardImages on --global`.
- Vajra refuses to start where a session could change Vajra's own settings or
  reach its records, for example with `XDG_CONFIG_HOME` set to a folder an agent
  gets.

### Added

- **Choose helpers in the dashboard (experimental).** A Helpers window sets which
  agents may help `vajra claude` and `vajra opencode`, with which models and
  files, and how much: minutes for each task, tasks in a session, and tasks and
  minutes a day. It is saved for every project or for one, and is off until you
  allow it. OpenCode can now hand out tasks too, to Codex and
  Claude. A running session can
  turn its helpers off at once.
- **Codex can be a helper (experimental).** `vajra --delegate <file> claude` can
  now hand a task to Codex as well as OpenCode. It gets your Codex login and
  settings read-only in a temporary Codex home, without the key that renews the
  login and without your saved conversations. A result that holds the login is
  refused.
  Codex's own sandbox is off there, because it cannot start inside Vajra's.
- **Claude can be a helper too (experimental).** Claude can hand a task to a second
  Claude, for example one with a smaller model. It gets a copy of your login that
  cannot be renewed, in a temporary folder, and none of your settings,
  instructions, skills or saved conversations. It has no agents of its own, no web
  search, and no access to your account's connectors.

### Documentation

- The docs said that Codex runs its own sandbox inside Vajra's. With Codex 0.180.0
  it cannot start there, and the commands Codex runs fail. [Agents](docs/agents.md)
  now says how to turn it off.

### Security

- **Vajra's own settings and records stay out of an agent's reach wherever you
  keep them.** With `XDG_CONFIG_HOME` or `XDG_STATE_HOME` set to a folder an agent
  gets, such as `~/.claude`, a session could change the settings or reach the
  records and control sockets. The same went for a link in such a folder, and for a
  `PATH` entry right beside the default folders, such as `~/.local/state/bin`. Vajra
  now refuses to start there and says why.
- **Pasting an image is now off by default.** The check that you were at the
  keyboard could be met by the agent itself, because a terminal's automatic answer
  to a program counts as input. In 0.0.2 an agent could therefore read an image you
  had copied while you were away. Turn it on with `--clipboard-images` for one run,
  or `vajra settings set clipboardImages on --global`; while it is on, the agent can
  read any image you copy. In 0.0.2, use `--no-clipboard-images`. Text was never
  read.
- **Programs Vajra starts itself are not taken from an agent's folders.** If your
  `PATH` names a folder an agent can write, such as a project's
  `node_modules/.bin`, a program one session left there under the name `git` or
  `du` ran outside the sandbox when a later session started. Vajra now skips such
  folders when it looks for `git`, `du`, the clipboard tools, `xdg-open` and what
  `vajra doctor --fix` runs. Your own shell still uses your `PATH` as it is.
- **More Git setups are protected.** In four uncommon setups, a command could
  change what your next Git command ran outside the sandbox: an include path that
  leaves a writable folder by `..`; a hook or config file with a second name (a
  hard link) in a writable folder; a hooks folder or file named by a conditional
  include that is not in use yet; and a `~/.gitconfig` that links into a writable
  folder. Vajra now keeps the files read-only, or refuses to start and says why.

## [0.0.2] - 2026-12-22

The second release, still an experimental one. If you used 0.0.1, four things
behave differently:

- A checkout's `.vajra.json` is no longer read when a session starts. Review it
  and pass it with `--policy .vajra.json`, or use the session's own settings.
- Node 22.13 or later is required.
- A folder with only `write` keeps its files from being deleted, renamed or
  replaced, also when another folder has `delete` or Git commit mode is on. Use
  `--allow-edit <path>` for folders an agent should edit. In commit mode, Git
  commands that replace working files need `delete` on those folders.
- Commands that publish or change infrastructure, such as `npm publish` and
  `terraform apply`, are refused unless you allow them.

### Security

- **Scripts that a Git hook links to are kept read-only.** A hook that is a
  symbolic link to a script in a writable folder could be changed through that
  script, and your next Git command ran the result outside the sandbox. Vajra now
  keeps the script read-only and says so, or refuses to start where it cannot.
- **Folders above a protected Git path stay in place.** With `delete` on a
  folder, a command could rename a folder that held a read-only hooks folder,
  included config file or repository, and make a new one at the same place.
- **Codex's background service files stay out of a session.** Two folders in the
  Codex home, `app-server-control` and `app-server-daemon`, are now empty inside.
  Logins, settings and history still save as before.
- **`write` without `delete` now holds beside other folders.** Giving any folder
  `delete`, or turning Git commit mode on, also let the command delete, rename and
  replace files in folders that only had `write`. In commit mode, Git commands that
  replace working files (`switch`, `merge`, `rebase`, `restore`) therefore need
  `delete` on those folders now.

### Added

- **Helpers (experimental).** `vajra --delegate <file> claude` lets Claude hand a
  task to OpenCode in a sandbox of its own, within limits you write in the file.
  A request beyond them waits for your answer in the dashboard. The helper works
  on a copy of the last commit, and you apply its patch yourself. What a helper
  reads, its own login included, can come back to Claude.
- **`--allow-edit <path>`.** Lets a session work in a folder with any edit tool:
  it gives write and delete together. With `--allow-write` alone, agents that
  save by replacing a file fail and leave a temporary file behind; a session now
  warns about such folders, and the agent is told to write in place there.
- **Command rules.** Commands that publish a package or change infrastructure
  (`npm publish`, `terraform apply` and similar) are now refused in a session,
  with the rule and how to allow it; the agent is told it can run everything else
  without asking. Add or allow rules with `--block-command`, `--allow-command`,
  `vajra config set default commands.block` or a policy file, and ask with
  `vajra why --command`. A blocked program is also refused by its full path.
  A rule with words stops mistakes, not a determined agent: see
  [docs/command-rules.md](docs/command-rules.md).
- **How much data went to each host.** The activity record now counts the bytes
  sent to and received from every host reached through the proxy, while the
  connection is still open. `vajra activity show`, `tail` and `export` and the
  dashboard's **All traffic** list show them. This makes a large upload visible;
  it does not block one.
- **Remove a host while the session runs.** The dashboard's Network tab has
  **Remove** beside each allowed host. It asks first, then the proxy refuses the
  host at once and closes its open connections, with no restart, and the change
  is recorded as a permissions revision. Taking one host out of a preset keeps
  the preset's other hosts. Before this, a removal waited for a restart.
- **Find a file or folder in the Files tab.** A search box above the permission
  tree finds a name anywhere in the project and narrows the tree to the matches,
  with the folders above them opened, so access can be changed in place without
  opening folders by hand. The session walks the project itself (read-only
  `GET /api/find` on its control socket, forwarded as `/control/find`), never
  through a symbolic link or into `.git`, `node_modules` or `target`, capped at
  200 matches. The filter under the tree is now labelled **Filter changes**.
- **Collapsible dashboard sidebar.** The session list has its own module
  (`ui/sidebar.ts`) and a collapse toggle, also on the `[` shortcut: collapsed
  it becomes a slim rail with just the toggle and a running-count dot, while
  narrow screens fold it into a one-line `Sessions (N) ▸` bar and fold it
  again when a session is selected. The choice is remembered per dashboard
  port in `localStorage` as `collapsed` or `expanded` only, with no credential.
- **Quieter dashboard shell.** The header shows one quiet running pill and a
  small **Stop dashboard** button; machine figures collapse into a
  **Machine OK** / warning chip that opens the details. The sidebar switch is
  a compact segmented control with plain counts, rows show project and human
  start time (exit 130/143 reads **stopped** in muted text), Remove moved to
  the selected session's **More** menu (with the exports), and the first-run
  pane explains Vajra, how to start and what each tab does. Blocked file
  attempts read as a clear alert row to the Files tab.
- **Stop dashboard from the page.** The dashboard header has a secondary
  **Stop dashboard** button with an in-page confirmation. It stops the
  dashboard server and removes its record exactly as `vajra ui --stop` does:
  running sessions keep running, a watching session does not restart it, and
  a later `vajra ui` or new session starts a dashboard again.
- **Dashboard Sessions view.** The dashboard's first list is now **Sessions**
  and includes plain `vajra` shells under their session names; **Commands**
  holds only one-off `vajra run -- <command>` runs.
- **Pasting an image into a session.** Copy an image (a screenshot, or from a
  browser) and Ctrl+V in Claude Code works inside Vajra: the shell's `xclip`
  and `wl-paste` are answered by a small private broker in the outer process,
  which reads your clipboard for a PNG or JPEG only (it lists the types first
  and never asks for text) and checks the bytes before handing them over. For
  Codex, OpenCode and other agents, `vajra-paste` saves a copy in a read-only
  per-session folder and prints its path, and the notice tells the agent to
  use it. On by default; `--no-clipboard-images` turns it off for a run. Each
  image given is noted in `vajra activity show`, the setting is in
  `vajra session permissions`, and the folder is removed when the session ends.
  The broker serves an image only while you are at the keyboard (the terminal
  had input within about ten seconds), and lasts for the whole run, so images
  saved before a restart can still be read after it.
  Needs `xclip` (X11) or `wl-clipboard` (Wayland) on the host.
- **Per-session permissions.** Use `--allow-write`, `--allow-delete` and
  `--deny-read` to set rights for one session. `--permissions-from <session>`
  reuses those explicit grants in the same project. Vajra records permission
  revisions in the private state database `vajra.db`. Inspect them with
  `vajra session permissions [session] [--json]` or through `vajra activity
  show` and `vajra activity export`. Vajra refuses to start a session whose
  permissions cannot be recorded or enforced.

- **Session settings and defaults.** The dashboard has a **Settings** tab for
  the selected session: network mode, Git access, environment, recording,
  overload protection and clipboard images, each with its value, the layer that decided it and whether a
  change needs a restart. A new session starts from built-in, then your
  configuration (global default), then a project default, then the flags typed
  for the run; a choice made for one session in the Settings tab beats them all
  and can be cleared to fall back. Project defaults are kept in `vajra.db`, not
  the checkout; set them with the tab or `vajra settings set|clear|list|history`,
  and global ones with the tab, `vajra settings set --global` or `vajra config
  set` (`config.json` gained `tracing` and `clipboardImages`). Loosening values
  need a confirmation, Git commit mode cannot be a default, and each permissions
  revision now records every setting and its source. See
  [docs/settings.md](docs/settings.md).

- **Clipboard images and overload protection change in a running session with no
  restart.** In the dashboard's Settings tab, turning images off stops the next
  paste at once (and on again works while the session still has its broker; a
  session that started with images off needs a restart to get one), and
  overload protection starts or stops its guard immediately, unless a memory or
  CPU limit was given to the kernel as the session started, which waits for the
  restart. Each live change is a permissions revision. `--no-clipboard-images` no
  longer vetoes a later choice in the tab. See
  [docs/settings.md](docs/settings.md#live-or-restart).

### Changed

- **Dashboard tabs reorganized around plain-language Overview and Activity.**
  The selected session now opens on **Overview** (the default), then **Files**,
  **Network**, **Activity** and **Settings**. Overview shows three plain
  cards — **What the agent can do** (the same rules answer as the Files tab
  summary, network mode and allowed-host count, and Git access, each opening
  its tab), **Blocked** (denied file attempts and refused hosts, with buttons
  to the right tab, or "Nothing blocked") and **What happened** (files
  changed, commands run and hosts reached, with **See Activity**). Times read
  like "today 20:41 (12 min ago)", and technical fields and notes move into a
  collapsed **Technical notes** details element. **Activity** merges the old
  Timeline and Commands tabs behind a **Timeline** / **By program** switch:
  labelled toggle chips with visible on/off states replace the old kind
  words, notes and the shell's own startup line start hidden, timeline rows
  use clock times with relative titles and day/minute grouping, and By program
  drops process ids while showing each program's count, last-run time and
  expandable exact command lines. The old `timeline` and `commands` tab keys
  still map to Activity.

- **Dashboard Network, Files and Settings tabs: plainer wording and less duplication.**
  Network opens with one status line and a host list grouped by preset
  (explicit hosts marked **added by you**), shows **Waiting for restart** only
  when applied and pending rules differ, merges denials and traffic into
  **Blocked hosts** plus a collapsed **All traffic** list, and links to Settings
  for the network mode. Files shows **Git: read only · change in Settings**
  instead of a second Git select, and renames its sections **Changed files** and
  **Blocked attempts**, with project-relative paths, the system zone under a
  collapsed **System files** row, and the `vajra why` fix command in a copyable
  chip. Settings rows use a label/control/description/from-tag layout with
  details under **More**, a compact scope switch, and friendly recording labels
  (**Off**, **Commands**, **Commands + file changes**, **Everything incl.
  reads**) while sending the same values.

- **The dashboard's Files tab now edits permissions by plain access level.**
  Each path offers one select (folders: Hidden, Read only, Add new files, Edit,
  Edit and delete; files stop at Edit; the project root: Read only or Add new
  files), replacing the four right checkboxes. A **What the agent can do here**
  summary above the tree groups explicit rules by level, overlays staged
  changes, ends with the project default and links each path to its row; a
  bar counts unsaved changes with **Review and restart** and **Discard**. A
  path with its own rule offers **Reset** to stage its inherited rights, rows
  with denied attempts show a **N denied** badge that jumps to the denial list,
  locked and create-locked rows explain themselves in visible text, and the
  review panel shows each staged path as `path — old level → new level`. A
  read-only `/api/rules` control route supplies the project-wide rule summary.
  Only levels the policy accepts are offered (children keep their folder's
  Edit/Edit and delete, Hidden is blocked under a folder that allows adding
  files, and root Add new files is withheld while a top-level name is hidden);
  a staged folder constrains its children at once, the review lists descendant
  conflicts with a Reset per path and disables saving while any remain, a
  failed save appears beside the Save button, and an untraced session explains
  that denied-attempt badges need `--trace` or `--trace-reads`.

- **A checkout no longer supplies the launch policy.** Sessions start in the
  current directory by default and use session settings. Dashboard changes
  apply to the selected session and its restarts. To use an existing policy for
  a run, review it and pass `--policy .vajra.json` explicitly.

- `vajra config set default git read-only` now works (it only accepted `unset`);
  `commit` is still refused, as are commit-mode defaults everywhere.

- **Node 22.13 or later is required** (it was 22.0), for the built-in
  `node:sqlite` that holds the permission records.

- **Installing from a checkout now installs `vajra-local`, not `vajra`.**
  `pnpm install:global` still builds everything and writes its launcher to
  `~/.local/bin/vajra-local` (or `<prefix>/vajra-local`), so the checkout
  build can sit beside an npm-installed `vajra` instead of shadowing or
  replacing it; both use the same state and configuration folders, and
  nothing inside the program changed (run the checkout one as
  `vajra-local doctor`, `vajra-local claude` and so on). On install, a
  leftover `vajra` launcher this installer created in the target directory
  is removed after a successful build; an npm or `pnpm -g` copy is no longer
  uninstalled, and a `vajra` or `vajra-local` the installer did not create
  (for example an npm symlink) is never removed or overwritten.
  `pnpm uninstall:global` removes the `vajra-local` launcher and any such
  leftover, and nothing else.

### Fixed

- **A session no longer prints over earlier terminal output.** In some terminals
  (seen in tmux), once a full-screen program had run in a `vajra` shell, every
  later prompt was written over the output above it. The lines Vajra prints when
  an agent restarts or ends had the same fault.
- **The dashboard says what Edit on a folder does not allow.** Many edit tools save
  by replacing the file, which needs **Edit and delete**.
- **No false `GIT SECURITY FAILURE` when commit mode is first turned on.** The empty
  placeholder files Vajra makes for it were reported as changed. Anything with
  content, and any change during a session, is still reported.
  The same goes for using it in a main checkout and a linked worktree by turns.
- **A Git hook that becomes executable is now reported** by the Git audit, not only one
  whose content changed.
- **Abandoned connections no longer use up the shell's network.** The egress proxy and the relay in the shell each serve 64 connections at once. A program that connected and left without a full request, or that was refused and never closed its side, kept its place for the rest of the session, so a port check in a loop could cut the shell off. Both now give the place back.
- **An allowed host no longer opens other sites on the same address.** The egress proxy now reads the server name in the first TLS message and refuses the connection unless it is the host that was allowed. Before, a site that shared a CDN with an allowed host could be reached through it. A connection to a named host must now be TLS; ports named with `--allow-loopback` still carry anything. `docs/network-policy.md` lists what this cannot see.
- **Faster connections when an address does not answer.** The egress proxy tried a host's addresses one at a time and waited 10 seconds for each. It now starts the next after a quarter of a second, alternates IPv6 and IPv4, and keeps the first that answers. Every address is still checked before any is tried.
- **Forwarded ports serve 64 connections, not 32.** `--publish` and `--allow-loopback` counted both ends of each connection towards their limit.
- **Files tab: denied attempts for paths without a row and row hints.** A denial whose exact path is not in the rendered permission tree now counts on the nearest rendered ancestor (or the project root) as a **N denied inside** badge, while a rendered path keeps its own **N denied** badge and is not double-counted on its parent; row hints share the access line with the select and Reset, use shorter visible wording, and keep the full sentence in their title.
- Starting a session when the dashboard is already open in a browser tab now says so in one line instead of printing nothing, and `vajra status` names `vajra ui --open` to open the running dashboard signed in.

## [0.0.1] - 2026-12-13

The first release, and an experimental one. Install it with
`npm install -g @codekalakaars/vajra`. This entry summarises what it contains.

### Added

- **`vajra run --git commit` (and the same flag on the plain shell and the
  agent commands) turns commit mode on for that run only.** Commit mode is
  still off by default and still keeps config, hooks and the other protected
  pieces read-only; the flag writes and trusts nothing, and a project file's
  `"git": "commit"` still needs your consent (`vajra trust`) without it. The
  dashboard shows such a session as allowing commits and refuses to switch it
  to read-only, because the flag lasts until the session ends.
- **Blocked commits now say so up front, and `vajra why` names the real fix.**
  In a Git repository without commit mode the startup status block says Git is
  read-only and commits are blocked, with how the developer can enable commit
  mode, and the agent's notice says the same. `vajra why --op write .git`
  (and the activity record's denial fix for a traced write there) previously
  advised a `".git": { "write": true }` path entry, which the loader refuses;
  both now name the top-level `"git": "commit"` setting (trusted with
  `vajra trust`), the dashboard's Git mode, or `--git commit`, and protected
  pieces such as config and hooks are sent outside the shell in both modes.

- `vajra why` accepts `--op`, `--project` and `--session` for operation
  checks, another project's settings and recorded session context. Interactive
  launches from a subdirectory offer an enclosing project policy.

- **The balanced default no longer silently locks a folder beside a secret,
  and grants more ordinary source folders.** A hidden secret in a folder the
  default would make writable (such as `src/.env`) used to remove the whole
  folder with only its absence from the `writable:` line as a clue. Now the
  folder's other existing files and subfolders are listed individually
  instead (capped at 200 names at one level and 500 in all; beyond that the
  folder stays read-only and says so), new names still cannot be created
  directly in it, and the secret stays unreachable by reading, linking,
  renaming or moving its folder, as the real-sandbox tests show. Startup
  names the file that blocked a folder or root creation and what to do
  (move the hidden name into a folder hidden as a whole, such as `secrets/`,
  or remove it). The default also grants ordinary authored-source folder
  names it previously missed (`components`, `hooks`, `utils`, `styles`,
  `public`, `types`, `pages`, `routes`, `views`, `templates`, `static`,
  `assets`, `stories`, `fixtures`, `mocks` and `util`) — never CI, container
  or build configuration such as `.github/` — names the top-level folders
  it still leaves read-only on one bounded startup line, and `vajra init`
  at a terminal asks which of those to make writable before writing. See
  [docs/cli.md](docs/cli.md#vajra-init) and
  [docs/project-policy.md](docs/project-policy.md).

- **The `vajra` command line tool** confining a shell or one command so an
  AI coding agent inside it cannot act outside a project policy: a
  bubblewrap view built from an allowlist, Landlock rules (requiring
  Landlock ABI 3, Linux 6.2 or later) and a seccomp filter closing escape
  system calls. If a layer cannot be enforced, Vajra refuses to start
  rather than run a weaker sandbox. `vajra init` proposes and (only after
  agreement) writes a `.vajra.json` policy, `vajra doctor` (and
  `vajra doctor --fix`) reports and repairs setup problems, and
  `vajra run` keeps the confined command's own exit code.
- **File learning (`--learn`)**: `vajra run --learn -- <cmd>` and the agent commands
  run confined exactly as usual — nothing is loosened — with full file tracing forced
  on, and end by printing proposed `.vajra.json` rights with their evidence for every
  path the command tried outside its current rights. Ecosystem output folders collapse
  to the folder the ecosystem table names, otherwise to the smallest enclosing folder,
  never to `/`, the home directory, or the project root's write/delete. Secret-looking
  paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, browser profiles, other agents' state, `.env`
  and key files) and hidden paths are reported touched, never proposed. Nothing is
  written unless `--learn-write` or a yes answer at a terminal asks for it, and a write
  keeps the previous file in policy history so `vajra undo` reverts it. The flag is
  command-line only; a `learn` key in a project file is refused as unknown. See
  [docs/learn.md](docs/learn.md).
- **Answers before and during a session**: `vajra why <path|host:port>`
  says what a confined agent may do with one path or host and which rule
  decides it, without starting anything; for a masked path it says plainly
  that the path does not exist in the shell. `vajra status` lists the
  sessions running now, with whether their rules have changed on disk,
  any refused hosts with the
  reason, and whether a dashboard is running; `vajra stop` ends one after
  checking in `/proc` that the recorded process is still that session.
  `vajra doctor` also starts a throwaway restricted run and checks each
  agent, whether command recording can start, the plain shell's grants,
  the dashboard's control directory, the overload guard and cgroup
  availability and the activity record, with `--json`
  for scripts.
- **A support bundle (`vajra bugreport`)**: writes one Markdown file to
  read, trim and attach to a GitHub issue — versions, kernel, distro,
  Landlock ABI, bubblewrap version and cgroup delegation, the
  `vajra doctor` rows from the same collector (the probes that would
  start a session are marked skipped), the effective policy source and
  session limits with their sources, and one sanitised session summary
  (`--session <id|name|last>`, or the last session when one exists) with
  hard size caps that say so in the file when they cut. The whole text is
  privacy-scrubbed before writing (home as `~`, the project as
  `<project>`, user and host names and private-looking values replaced),
  the file is mode `0600` and refuses to overwrite or follow a link, and
  a part that cannot be gathered is a note in the file rather than a
  failure. See [docs/cli.md](docs/cli.md#vajra-bugreport).
- `vajra ui` now starts the dashboard in the background and returns;
  `--foreground` keeps it in the terminal.
- **Browser login for the dashboard**: the token in the opened link is now
  exchanged once at `POST /api/login` and then forgotten by the page (it is
  kept nowhere in the browser). Login sets a signed, port-named session
  cookie and returns a second secret derived from a signing key that is made
  fresh on every start, held only in memory, never written to disk and wiped
  when the server closes — there is no permanent password. The page keeps
  only that secret in `sessionStorage` and sends it in a custom header;
  a browser request needs both halves, because a `127.0.0.1` cookie alone is
  sent to every loopback port. Every login to one run hands out the same
  pair (tabs cannot log each other out), reloading works, and after a
  restart the old pair is refused with a message to run `vajra ui --open`.
  The command line's own calls still use the bearer token.
- **Session `--open` is back, meaning the dashboard**: `vajra --open`,
  `vajra run --open` and `--open` before an agent name start the dashboard
  if needed and open one tab for that command even if a tab is already
  watching, also under `VAJRA_DASHBOARD=0` or without a terminal;
  `--no-browser` still wins and `--headless` wins over both (it starts no
  dashboard). The token address is still never printed at session start.
  `vajra ui --open` likewise opens a tab on every path — background start,
  already running, `--foreground` and `--new`.
- **A dashboard for many sessions**: `vajra ui` serves one local page over
  every recorded session: what each did (commands, hosts reached and
  refused, files changed), a **rules changed** badge, and one action row
  per running session — **Restart session** and **Stop session** — plus
  **Allow now** for a
  refused host and applying a pending change. It acts through a private
  Unix socket each interactive session keeps in the 0700 state directory,
  after verifying the session's process. For the selected session, rights,
  git and network edits are made in the dashboard itself through that socket;
  environment settings are never editable live. The
  detail view has five tabs — **Overview** (the default), **Files**,
  **Network**, **Activity** (a Timeline merging commands, hosts, file changes
  and notes by time, or a By program view grouping traced commands) and
  **Settings** — with notes under a collapsed **Technical notes** section on
  Overview; alerts jump to the tab that explains them. The session list is grouped
  Running then Earlier and can be searched and filtered by status (with
  failed meaning an ended session with a non-zero exit), with no sort
  control; each detail tab filters its own rows client-side, the Network
  and Files tabs have a denied-only toggle, and a session's Overview shows
  its kernel-limits (cgroup) status and how many traced file attempts its
  policy evaluation denied. **Export Markdown** and **Export JSON** buttons
  at the bottom of the detail download exactly what `vajra activity
  export` writes, through the same authenticated route. If the page loses
  its server it says so in a banner and retries with a growing wait, and
  the page is keyboard- and phone-usable with no external resources. One
  dashboard runs at a time by default: it records itself in `ui.json`, a
  second `vajra ui` reports the running one instead of starting another,
  and `vajra ui --stop` (or `--new` for a second) manages it. It prefers
  port 7717 (`VAJRA_DASHBOARD_PORT`, or `--port` for `vajra ui`), warns and
  moves to a following port when that one is taken instead of failing, and
  a session started in a real terminal starts it in the background and
  opens it unless a tab is watching or `--no-browser` is given (with
  `VAJRA_DASHBOARD=0` or headless, it starts none automatically). The
  background dashboard exits after 10 minutes with no running session and
  no viewer, a running session restarts it if it crashes, and
  `vajra ui --stop` leaves it stopped.
- **Changes take effect with as little disruption as possible**: a host
  allowed in the dashboard reaches the running proxy
  and works on the agent's next attempt, with no restart. A change that
  needs a restart says why, what the agent is resumed with, and which other
  processes in the shell will end. `vajra restart [session]` asks a running
  session to restart from any terminal. Sessions have names (`--name`, else
  `<agent>@<folder>`), shown in `status`, `activity`, the summary and the
  shell prompt.
- **Overload protection**, on by default: a session that overloads itself or
  the machine is warned about (in the record, `vajra status` and the
  dashboard, not onto an agent's screen), then if the overload lasts past a
  grace period its heaviest branch is stopped, then the session (exit code
  124). Defaults are relative to the machine, so a long build does not trip
  them; `--max-memory`, `--max-cpu`, `--overload-grace` and
  `--no-overload-guard` adjust it. The same limits live in your user
  configuration (`overload.*`, with `vajra config set/show/unset`) and in a
  project's `.vajra.json` `overload` key: a flag wins field by field, your
  configuration floors the project file (tighten, never loosen or switch
  off), the dashboard shows a banner while overloaded, and `vajra doctor`
  reports the effective guard. See [docs/overload.md](docs/overload.md).
- **Resource caps, on by default for disk**: a session may grow by at most
  half the free space at its start (at least 1 GiB), measured from a
  baseline taken before the command starts and polled every 10 seconds;
  `--max-disk 0` or `"maxDisk": "0"` turns it off. `limits.maxDisk` and
  `limits.maxProcesses` in your user configuration (as a floor) and in
  `.vajra.json`, plus `--max-disk`/`--max-processes` on the command line,
  set the caps field by field; the polling process cap stays opt-in (the
  overload guard's staged thresholds are the polling default), and
  `--max-processes 0` / `limits.maxProcesses: 0` turns the process limit off
  entirely. Across
  concurrent capped sessions there is also an aggregate disk cap: when
  their growth together crosses it, only the largest-growing session is
  stopped (124) and the others are warned in their record and in
  `vajra status`; a session with its cap off neither publishes nor counts.
- **Kernel limits, automatic where the machine allows**: a delegated,
  writable, user-owned cgroup2 parent (discovered automatically, as
  `--no-cgroup` turns it off) makes the kernel enforce a session's process
  limit — yours, or a built-in default cap scaled by cores — inside the
  view, with memory and CPU limits enforced the same way when you set them
  (`memory.max` with swap off); no memory or CPU cap is invented by
  default. Where no parent is available the session runs on the polling
  guards alone, with the reason recorded in its activity record, in
  `vajra status`, and in `vajra doctor`'s Cgroups row (`auto: active` /
  `auto: unavailable`). `--cgroup-dir <path>` still names a parent
  explicitly and fail-closed (125 when a limit cannot be applied). A fork
  refused at `pids.max` is recorded and summarised by name. Disk has no
  cgroup equivalent and no cross-session total is imposed; the polling
  guards still run.
- **Quiet startup, denials named**: no session page address is printed at
  startup (there is no per-session page; the session `--open` option is gone).
  A terminal session does open
  the dashboard tab by default, though, and never prints the dashboard
  token address at session start (`vajra ui` prints it; `--verbose` shows
  the detailed lines). Refusals name what and why everywhere they reach the
  user — `vajra status`, the session-end summary, `vajra activity`, the
  dashboard — and the first-denial hint prints a
  pasteable `vajra config set <agent> network.allow <host>:443` command.
- **Safer defaults for the plain shell and the terminal**: a bare `vajra`
  shell grants the agents installed on the machine (or exactly
  `--agent claude,codex`) instead of every agent's login and API hosts;
  `vajra config set <agent> network.allow <host>` adds to the default list
  instead of replacing it; commands a session runs are recorded by default (`--no-trace` turns
  recording off; `--trace` adds the files it writes, with denied attempts
  marked by the policy evaluation that judged them);
  while an agent runs on a terminal, network denial lines are not printed
  onto its screen (the summary and the dashboard carry them); and a
  session refuses to start when Vajra's state directory is inside the
  project, where the shell could read it and reach a control socket.
- **Shell completion and a man page**: `vajra completion bash|zsh|fish`
  and `vajra(1)` (also printed by the hidden `vajra manpage`), both
  generated from the command tree the parser runs.
- **Workspace-aware `vajra init`**: the members declared by pnpm, npm,
  Cargo, `go.work` and uv workspaces get rules for their own source and
  output folders, at most 200 members.
- **Project policy in `.vajra.json`**: per-path `read`, `write`, `delete`
  and `create` rights that inherit outward-in, discovered secrets hidden,
  git metadata read-only by default with an opt-in commit mode (including
  in linked worktrees) and credential-scrubbed git configuration, plus
  per-project package-manager caches. With no policy file, the balanced
  in-memory preset applies (nothing is written) and `review` gives a
  read-only project. The dashboard edits the rights of the
  running session over its private control socket and restarts it with the agent's original options;
  options that switch the agent's own checks off, and anything that looks
  like a credential, are dropped and named. An OpenCode session is resumed in
  the exact conversation it printed as it closed (`-s <id>`, noted by its
  launcher relay), never with `--continue`; when no id was printed, its
  launch `-s` is reused or it opens plainly, and the restart line says so.
- **Reviewable dashboard rights changes**: ticking file rights or choosing
  the Git mode in the dashboard now stages the change with the session instead
  of saving it at once. A review panel lists the whole batch with the restart
  preview (what resumes, what ends), **Save changes and restart shell** writes
  it in one checked write and restarts, and **Discard unsaved changes** leaves
  `.vajra.json` untouched. If the file was edited outside the dashboard in the
  meantime, saving a batch whose rules moved is refused until it is discarded
  and made again.
- **Saving and removing new files in a `create` folder**: the command may
  rename and remove the names it made during the session, so editors that
  write a temporary file and rename it can save. Names that existed at
  launch stay pinned. A rename that would leave a whiteout device node is
  refused. See the known limitation below.
- **A policy file an agent wrote is never loaded**: a `.vajra.json` that
  appears while a session runs without one is moved aside to
  `.vajra.json.untrusted-<time>`, unless a dashboard save or `vajra init`
  wrote its text. Vajra also warns when the sessions of an enclosing
  project could have written the policy file it is about to use.
- **Agent profiles** for Claude, OpenCode and Codex, with direct commands
  (`vajra claude`, `vajra opencode`, `vajra codex`) and per-agent state
  granted only to the agent that owns it. Per-agent user configuration
  (`~/.config/vajra/config.json`) sets preset, network and environment
  rules per agent, acting as a floor a project file can tighten but never
  loosen. The environment is filtered in the balanced preset so
  secret-looking variables do not reach the shell.
- **Restricted-by-default networking**: a run can reach only the agent's
  own model API and the package registries of the ecosystems found in the
  project, through a namespace-local relay and egress proxy; everything
  else is refused, and the refused host is named.
  Registry and provider presets, `--learn-network` host discovery, and an
  explicit `--network open` opt-in are included. Supported ecosystems
  cover Node.js, Python, Go, Rust, Java/Kotlin, C/C++ toolchains, .NET,
  PHP, Ruby, Deno, Dart/Flutter, Elixir, Haskell, Swift and Zig.
- **Loopback forwarding** inside a restricted network: `--allow-loopback`
  (shell to a named host loopback port, `127.0.0.1` by default and `::1`
  when written `'[::1]:<port>'`), `--allow-parent-loopback` (the
  ports of the programs that started Vajra, for a caller that hands its
  own URL to the agent after it starts), and `--publish` (a server the
  shell runs, reachable on the host's loopback at the same port). The
  address family is kept from end to end.
- **Session lifecycle**: nothing confined outlives what started it. A
  session ends with its signals, `--stop-with-parent` (implied by
  `--allow-parent-loopback`) ends it when the program that started it is
  gone, and a helper removes the session's directories after a SIGKILL.
- **Session activity**: every session is recorded privately, and
  `vajra activity` lists sessions and summarises files changed and hosts
  reached, with a short summary at session end, live activity in the
  dashboard, optional `--trace`/`--trace-reads` syscall-level records,
  and the `--max-processes` / `--max-disk` guardrails above for runaway
  sessions. `vajra activity export` writes one session as a Markdown or
  JSON report. The record is bounded (200 sessions, 30 days, 500 MiB) at
  each session start, and `vajra activity prune` applies the same limits
  or your own on demand. Traced file attempts the session's policy would
  deny are now listed in the record, `vajra activity`, the dashboard and
  the end-of-session summary, grouped by path with the deciding rule and
  a one-line fix — Vajra's policy evaluation of each attempt (hidden in
  the view, or refused for lack of the right), not an observed kernel
  verdict — with `--trace` (commands plus file writes; `--trace-reads` adds reads).
  File operations are not traced by default: each costs about 0.2 ms, which
  a 30,000-file install feels as several seconds.
- **Headless mode** runs a command once for callers that launch agents over pipes.
- **npm packaging**: five packages under the `@codekalakaars` scope (the
  CLI, the sandbox library, the native loader, and one prebuilt native
  addon package per Linux platform) that install with Node only — no
  Rust toolchain or source checkout — verified by an install proof that
  runs with no cargo, rustc or pnpm available. `scripts/release-check.sh
  <version>` rehearses a release and cannot publish anything.
- **Supply-chain verification material for a release**: the packaging
  step now writes `SHA256SUMS` and a CycloneDX SBOM
  (`vajra-sbom.cyclonedx.json`, via the dependency-free
  `scripts/supply-chain.mjs`) beside the tarballs, greps both for
  build-machine paths, and verifies the sums before anything is kept;
  `scripts/release-check.sh` repeats those checks independently. A
  manual-dispatch-only `release-rehearsal` workflow rehearses a named
  version on both platforms (x64 on `ubuntu-22.04`, arm64) and uploads
  the tarballs, sums and SBOM as artifacts — it has no secrets, holds
  only `contents: read`, and cannot publish. `scripts/check-workflows.mjs`
  enforces that no other workflow can publish at all. npm provenance
  via trusted publishing is documented as a maintainer setup that has
  **not** been performed; see [docs/releasing.md](docs/releasing.md) and
  "Verifying a Release" in [SECURITY.md](SECURITY.md).
- **Nightly end-to-end tests**: a workflow runs the opt-in tests that
  install real packages through the restricted network.
- **Agent-readable website documentation**: the website also serves plain
  Markdown generated from its HTML documentation by `website/build.mjs` —
  one Markdown page per docs page beside its HTML, an `llms.txt` index at
  the site root, and `llms-full.txt` with all of it in one file — linked
  from each docs page with `<link rel="alternate" type="text/markdown">`,
  allowed by `robots.txt`, and served with explicit text Content-Type
  headers that keep the existing security headers. The HTML remains the
  single source of truth (`node website/check.mjs` fails while the Markdown
  is stale); all links stay relative because the site has no known domain,
  and download/changelog placeholders stay placeholders.

### Changed

- **Startup output is labelled lines, not one long line.** The quiet status
  summary now prints one labelled line per fact (`project`, `policy`,
  `writable`, `create in`, `hidden`, `env`, `network`, plus `agents` and
  `config` when they apply) instead of joining every fact, path and host into
  a single line that ran off the screen on a large project. On a terminal the
  lines wrap to its width with a hanging indent; when stderr is piped each
  label is one stable, greppable line with no dependence on width. No
  writable path or allowed host is dropped: long lists wrap whole, and paths
  sharing a parent are grouped once as `parent/{child, child}`, which expands
  back to exactly the same paths. The `node_modules/`/`target/` warning is
  now said once, followed by the list of folders, instead of once per folder.
  The same wrapping applies to the verbose list lines, the agent-state and
  cgroup lines, the in-shell network banner and the session-end summary.
- **A cloned repository's `.vajra.json` can no longer loosen the built-in protections without your consent.** Before, the user configuration's floor existed only for developers who wrote a configuration, so a repository shipping `"network": {"mode": "open"}`, `"env": {"mode": "passthrough"}` (or no `env` key at all), `"git": "commit"` or a raised or disabled disk cap had all of it applied silently on the first `vajra` run in that repository: measured in a temporary home, the file passed a sentinel secret to the command, gave it the host's network and made `.git` writable. Now the floor is your configuration for each key you set and the built-in balanced default for the rest (restricted to the agent's model API and the detected registries, filtered environment, the built-in overload grace and default disk cap, read-only git), and a looser key applies only for a file whose exact bytes you trusted for that project (SHA-256 per canonical project path, in the state directory, never inside the project). On a terminal `vajra` lists the looser keys one plain line each and asks `Apply these for this project? [y/N]` before the session starts; with no terminal, headless or in a wrapper it asks nothing and drops them with one stderr line naming them and `vajra trust`. A file no looser than the floor, or no file, starts with no prompt and no new line. Any change to the file revokes the consent. The new `vajra trust [--yes] [--revoke] [--list]` reviews, records, removes and lists it; `vajra init` and your own saves in the dashboard or `vajra undo` record their text as trusted when it replaces no file or a trusted one, and a file the confined command writes is never trusted. `vajra why`, `vajra status` and `vajra doctor` say when the current project's file has looser keys being ignored. `git` is now a floored key (commit mode is looser than read-only), which changes the older rule that a project's `"git": "commit"` always applied over your `"read-only"`; `overload.enabled: false` from a project file is still never applied, trusted or not. A project file that omits `env` is passthrough and so needs your consent too. See [docs/user-config.md](docs/user-config.md#precedence-and-the-floor), [docs/cli.md](docs/cli.md#vajra-trust) and [docs/threat-model.md](docs/threat-model.md).

- **A host allowed live reaches the in-shell notice.** After **Allow now**, the notice file inside the shell (`$VAJRA_NOTICE_FILE`) and the Codex instructions copy are rewritten with the longer list, so an agent launched later in the same session is told what it can reach rather than the list from startup.

- **A kernel that is too old gets this distribution's own route.** `vajra doctor` and the refusal now say, for Ubuntu 22.04 and 20.04, Debian 11 and 12, and the RHEL family, what actually gives a kernel of 6.2 or later (for example the HWE kernel on Ubuntu 22.04). Vajra only advises: replacing a kernel is never offered as an automatic fix.

- **Policy history and `vajra undo`**: every edit made in the dashboard first saves
  the `.vajra.json` text it replaces (newest 20 kept, private to the state
  directory). `vajra undo` lists those copies with a summary of what each
  would change, or restores one (`--steps <n>`) after showing the same
  summary and asking; `--yes` skips the prompt. An undo saves the current
  text first, so it is itself undoable, and a copy that can no longer
  start is refused with the file left unchanged.
- **Every wrong way of using the CLI fails clearly**: an unknown option or
  command, excess arguments, a bad or empty value, a missing command, or
  `HOME` unset prints a short `vajra:` message naming the command's usage
  on stderr, exits 125 (1 where the outcome is the command's own, such as
  `vajra doctor` on a machine that cannot confine), writes nothing to
  stdout, and starts and creates nothing. Repeating a single-value option
  keeps the last value; `--help` anywhere before `--` wins; session
  options may be given before or after `run` (the one after `run` wins),
  and a nested `vajra` start says what is wrong.
- **On a real terminal**: the screen is restored on every exit path,
  SIGTERM is forwarded to the agent, and a nested bash keeps the session
  prompt.
- **Faster to start and cheaper on very large projects** (measured in
  [docs/performance.md](docs/performance.md)): a command loads only the
  module it runs (`--version` and session help come from the light session
  tree; the dashboard server and the activity export renderer load inside
  their own actions), the outer process reuses Node's compile cache from
  a validated 0700 directory under the state directory
  (`VAJRA_NO_COMPILE_CACHE=1` opts out; the inner guard never uses it),
  an interactive session starts its control socket after the first prompt
  is on its way instead of before it, the activity before/after
  comparison covers what the session could write rather than the whole
  tree (the record says so, and a walk that stops at its budget —
  `VAJRA_ACTIVITY_WALK_MS` — never invents a deletion or creation), and
  the inner guard adds a Landlock rule only where a path's rights reach
  past what an ancestor folder's rule already grants. No refusal,
  liveness, privacy or kernel check changed.
- **`GOPATH` joins the per-project caches**, so ordinary Go module work
  (`go mod download`, build, vet) and ordinary Python (`venv` + pip) work
  confined under their registry presets; the checksum-database state Go
  keeps under `GOPATH/pkg/sumdb` is writable instead of falling into the
  denied home directory.
- **Readable terminal output**: the human-readable output of `status`,
  `activity`, `config`, `doctor`, `why`, `stop`, `restart`, `undo`,
  `trust`, `init` and `bugreport` (and their error and usage messages) is
  formatted by one shared helper: session tables align their columns
  (previously `status` ran every column together), `doctor` rows align on
  one text column padded to the longest row name, and on a terminal long
  lines wrap to the terminal width under their label instead of running
  off the edge — a path, host or rule is never broken or truncated to fit.
  Piped output is unchanged in kind: unwrapped, width-independent, one
  logical line per row. JSON output, streams and exit codes are
  unchanged, and recorded text is still sanitised before printing.
  `vajra undo` also no longer repeats its restart sentence after a
  restore it already printed before asking.

### Removed

- **The per-session control page**: each session no longer serves its own
  loopback web page with its own token, and there is no panel address record,
  no `GET /api/sessions/<id>/panel` route, no control-page line in
  `vajra status`, and no session `--open` option (`vajra ui --open` still
  opens the dashboard). The `vajra ui` dashboard is the only web page: it
  edits a selected running session's rights, git mode and network through
  that session's private control socket, which every interactive session
  still opens — including one started with `VAJRA_DASHBOARD=0`, once
  `vajra ui` is run. A session opens no TCP listener for control any more.
- **T3 Code integration** (`vajra wrappers`, `vajra opencode-broker`): removed, to focus on the CLI; a host program can still start confined runs with `--headless`, `--allow-loopback`, `--allow-parent-loopback` and `--stop-with-parent`.
- **Antigravity (`agy`) agent support**: the profile, its network preset,
  and resume handling are gone. `vajra agy`,
  `vajra antigravity`, `--agent agy`/`--agent antigravity` and a user
  configuration naming either now refuse as an unknown agent. The generic
  path is unchanged: `vajra run -- <agy binary>` still runs that binary
  confined, with no agent state granted.
- **macOS support removed from this release scope**: Vajra is Linux only (x86_64 and arm64); the macOS backend, its tests, workflows and docs were removed and remain only in git history.

### Fixed

- **OpenCode inside the sandbox can no longer attach to a background server
  outside it.** OpenCode 2.5.1's client discovers the background service
  from its registration files and runs its commands in that outside process —
  verified before this fix with `--network open`, where a shell command typed
  in the TUI created a file on the host — and for a new user its startup
  failed on the read-only config folder ("Server process exited with code
  1"). OpenCode now always runs with its own private server inside the
  sandbox (`--standalone`, added on the subcommands that accept it, on direct
  runs, in the shell, through the launcher relay and on restarts), its
  service registration files are hidden in the view (including ones written
  on the host during the session), the password environment variables are
  removed, and `--server` is refused with a clear message instead of
  connecting outside. A first run on a fresh home reaches the prompt, saved
  conversations still list, and two sessions at once both start (their
  state-directory creation no longer races). With `--network open` an outside
  OpenCode server's port stays dialable but refuses callers without its
  password, which is now unreadable inside; a local service with no
  authentication at all remains reachable in open mode. See
  [docs/threat-model.md](docs/threat-model.md) and [docs/agents.md](docs/agents.md).
- **OpenCode inside the sandbox now keeps its state in Vajra's own persistent
  copy, so it can save normally again.** Hiding the outside server's
  registration files had rebuilt OpenCode's writable state folder on a tmpfs
  with the staying files bound back, which broke the folder in two ways
  (measured in a throwaway home): OpenCode's usual safe-save — write a new
  file, rename it over the old one — failed, because the old file was a mount
  point, and files OpenCode created new (`kv.json`, `model.json`,
  `prompt-history.jsonl` for a new user) were silently lost when the session
  ended. Masking individual files cannot fix that, because the host replaces
  them by rename too. Now the host state folder is not mounted in the shell
  at all: Vajra keeps a persistent copy under its own state directory
  (mode 0700) and binds it writable at OpenCode's state path, seeded once on
  first use from the host folder's ordinary files — never a registration,
  lock or pty-handoff file, never through a symbolic link. Safe-save renames
  work, new files survive the session in the copy, and no registration file
  or password of an outside server can appear inside, including one started
  mid-session. What is no longer shared follows from that: OpenCode's state
  files (`kv.json`, `model.json`, prompt history and kin) are separate inside
  and outside from the first seeding on — changes made inside stay in the
  copy and never reach the outside OpenCode, and outside changes after
  seeding do not enter — while saved conversations still list the same inside
  as out, from the shared data folder as before. Two OpenCode sessions at
  once share the one copy. The read-only config folder keeps its launch
  snapshot: a settings file added on this machine during a session appears at
  the next launch. Verified with the real binary in a throwaway home: a
  mid-session outside server's registration stays invisible and answers 401
  without its password, two sessions at once both reach the prompt, and the
  restart tests reopen the same conversation. See
  [docs/threat-model.md](docs/threat-model.md) and [docs/agents.md](docs/agents.md).
- **A blocked file write is now named when the session ends.** The
  end-of-session summary is built from the same record `vajra activity show`
  reads, so a traced session that was denied file attempts says so on the
  summary line — count and first paths, in the style of refused hosts — with
  the deciding fix as its suggestion, even when the run went on to succeed.
  The dashboard's Files tab likewise offers **Stage allow** beside a denied
  attempt a rights change could allow: it stages the narrowest right with
  the session for the existing review-and-save batch and writes nothing on
  its own. Hidden paths, `.git`, `.vajra.json` and paths outside the project
  are never offered, and the denials remain policy evaluations, not observed
  kernel verdicts. Untraced sessions still record no file attempts, so they
  show no denied count (not looked, not none); what seeing blocked writes
  without `--trace` would take is set out in
  [docs/activity-trace.md](docs/activity-trace.md#seeing-blocked-writes-without---trace).
- **The dashboard's machine-resources figures now match the machine.** The
  **Details** button under the header opens a popup dialog (closed by
  **Esc**, a click on the backdrop or its **Close** button, and updated in
  place by each poll) instead of expanding the strip inline, laid out in
  sections for memory, swap, CPU, load, each disk, uptime and when the
  values were last updated. Disk used space is now counted as `df` counts
  it — without the space the system reserves, which the popup shows as its
  own row — and the percent divides by used + free, so a disk that `df`
  calls 85% no longer showed about 133 GiB used here. Disks also go by
  plain names (**home disk**, **Vajra data disk**, **project disk**)
  instead of the bare role word behind "state disk", and the popup says
  what each disk holds.
- **The Git audit report is readable lines again.** It was printed through the
  one-line terminal escaper, so every newline and tab in it became a literal
  `\x0a`/`\x09` and a changed `.git/config` arrived as one enormous line
  ending in the whole file. Each finding now prints as real lines — headline
  with the path, what changed (wrapped to the terminal on a TTY), the recorded
  file content quoted behind `  | ` with its tabs shown as spaces, then `Make safe:` —
  without weakening the escaping: paths and other controls are still shown as
  `\xNN` markers, and no content line can start a line of its own or pose as a
  `vajra:` message. What the audit detects is unchanged.
- **A repository can no longer supply the `bwrap` Vajra execs**: bubblewrap
  is now resolved once, safely — a `VAJRA_BWRAP` pin from the outer
  process's environment only (validated like every candidate, never read
  from a project file and never passed into the shell), then the system
  locations, then `PATH` — with a candidate refused when its real path is
  inside the project, it is not owned by root or the current user, it is
  group/world-writable, or an ancestor directory is writable by others
  (a sticky `/tmp` exempt). Before, an absolute `PATH` entry inside a
  repository (`node_modules/.bin`, a direnv `PATH_add`) put the
  repository's own `bwrap` first for every launch, replacing the whole
  sandbox with a script that does nothing; now the resolved absolute path
  is `fstat`-verified at resolution and again at the exec point, pinned
  into doctor's throwaway runs and the broker's children, and a
  refused-only machine exits 125 naming the path, why, and the fix (the
  same wording in `vajra doctor`'s Bubblewrap row, its `--fix` diagnosis,
  `vajra bugreport` and `vajra why`). A user-owned install outside the
  project (`~/.local/bin`, a nix profile, Homebrew on Linux under the
  same ownership rules) still works. See [docs/support.md](docs/support.md#which-bubblewrap-vajra-runs).
- **Renames inside read-write grants**: whole-path read-write grants (the
  per-project caches, the private `TMPDIR`, agent state) now carry
  Landlock `REFER`, so a tool can rename a file between subfolders of a
  folder it may write — as Cabal's Hackage client does in its cache.
  Moves to or from a read-only side stay refused.
- **Loopback forwarding no longer races the relay**: named
  `--allow-loopback` ports bind before the namespace relay starts, so a
  session naming a port in the ephemeral range can no longer fail to
  start because the relay took that port first.
- **Many sessions at once**: a recorded session is shown running, and can
  be stopped or restarted, only while its recorded process still matches
  (owner, command line and start time — a reused pid is never signalled);
  two dashboards started together cannot both claim `ui.json`; concurrent
  policy-trust and planted-policy handling no longer loses updates or
  refuses a session that never loaded the planted file; and a dashboard
  stop during a session's startup still cleans up.

### Known limitations

- **Linux only**: glibc on x86-64 and aarch64, kernel 6.2 or later with
  Landlock ABI 3. Windows and musl systems are not supported either; on an
  unsupported platform the command refuses to start rather than run
  unconfined.
- Node 22 or later is required to run the installed command; building
  from source additionally needs pnpm and a Rust toolchain.
- The disk and overload caps are polling checks, so they can overshoot
  within one poll; the automatic cgroup2 kernel limits need a delegated
  cgroup2 parent (polling-only where there is none) and bound no disk
  growth.
- See "What it does not protect against" in the README and the residual
  risks in [docs/threat-model.md](docs/threat-model.md) for the current
  limits of the plain shell, open networking, git commit mode and the
  activity record.
