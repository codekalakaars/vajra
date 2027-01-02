# The dashboard (`vajra ui`)

One local web page over all your sessions: what each one did, and — for the
selected running session — where its rules are changed, plus buttons to
restart or stop it. This is the only web page Vajra opens: a session keeps no
page of its own, only a private control socket the dashboard talks to. A
session started with `VAJRA_DASHBOARD=0` (so no dashboard was started for it)
still opens that socket, so running `vajra ui` later can edit it.

## Open it

A session you start in a terminal starts the dashboard and opens it for you.
You can also run it yourself:

```bash
vajra ui --open           # start it (or find the running one) and open it
vajra ui                  # start it in the background and print its address
vajra ui --port 4319      # try this port first
vajra ui --stop           # stop it
vajra ui --new            # start a second one beside the first, in this terminal
vajra ui --foreground     # serve from this terminal until Ctrl-C
```

The address looks like `http://127.0.0.1:7717/#<token>`. The token is the key
to the page, so keep it private.

`vajra ui` returns as soon as the dashboard is up. One you start yourself stays
up until `vajra ui --stop` or the page's **Stop dashboard** button. If it does
not start, `vajra ui --foreground` shows why.

### Why the address has a token, and how the page logs in

Listening on `127.0.0.1` keeps other machines out, but not other programs on
this one. A confined shell in `open` network mode shares the host network and
can connect to the port. The dashboard can stop sessions and change their rules,
so without a secret an agent could widen its own limits. Every API call needs
the token, which is kept in `ui.json` in the state directory, readable only by
you.

It follows `#` because a browser never sends that part to a server, so it does
not end up in request lines or `Referer` headers. The page reads it, removes it
from the address bar, and sends it once to `POST /api/login` as a bearer token
(the same `Host`, `Origin` and body-size checks as every other route). That
exchange is the only time the page sends the access token: it is then
forgotten and never kept in storage.

Login sets a signed session cookie (`HttpOnly`, `Secure`, `SameSite=Strict`,
`Path=/api`, no `Max-Age` or `Expires`, with the port in its name) and returns a
second secret derived from a signing key made fresh on every dashboard start.
The key lives only in the server's memory, is never written anywhere, and is
wiped when the server closes; there is no permanent or reused password. The
page keeps that second secret in `sessionStorage` (port-scoped, for the tab's
life) and sends it in a custom header on every API call, beside the cookie the
browser sends itself. A browser request is authorised only with both halves,
compared in constant time: a cookie alone is never enough, because a browser
hands a `127.0.0.1` cookie to every port, so any other local server you visit
receives it. Both halves are the same for every login to one server run, so
several tabs — and the same link opened in a second tab — do not log each other
out. Reloading the tab with no fragment keeps working from the stored secret
and the cookie. After the server restarts, the old cookie and secret are
refused and the page asks for a fresh sign-in link (run `vajra ui` in a
terminal and open the link it prints, ending in `#…`), then stops polling. The command line's own calls (for example the viewers route) keep
using `Authorization: Bearer <token>`.

## What you see

**On the left**, at the top, a compact segmented **Sessions** / **Commands**
control chooses which kind of session the list shows, grouped **Running**
then **Earlier** (100 at most). The header shows **Vajra**, one quiet **N
running** pill for every running session, and on the right the **Helpers**
button, the machine chip and **Stop dashboard**; the segmented control carries
only plain counts. **Sessions** is the default: sessions whose record names an
agent (`claude`, `opencode` or `codex`), including a headless
`vajra run -- claude`, and plain interactive `vajra` shells (no command). A
session row shows its session name (by default
`<agent-or-shell>@<project folder>`), the project folder, a human start time
(`today 20:41`, `yesterday`, `Dec 13`) so identical names stay
distinguishable, and a small status dot. **Commands** holds only one-off
commands that ran an explicit command, such as `vajra run -- curl
https://example.com` (including a headless run of a non-agent command). A
command row is titled by the command that ran, shortened (the full line is in
its tooltip, in the Overview's Technical notes and in Activity by program). An ended session with exit code 130 or
143 reads **stopped** in muted text (Ctrl-C/terminate); any other non-zero
exit gets an **exit N** warning badge. Search by project, agent, name, id or
command, or filter by status (all, running, ended, stale — the process is
gone — or failed, ended with a non-zero exit code); search and filter act
only within the shown view. Remove is not repeated on every row: a finished
session offers **Remove** in the selected session's **More** menu, and
**Remove all** is a quiet text button on the Earlier heading.

The session list collapses from the toggle at its top, or with the `[` shortcut
while focus is not in a text field. Collapsed, it becomes a narrow rail with
only the toggle and a dot plus running count, so the selected session takes the
full width; on a narrow screen it folds into a one-line `Sessions (N) ▸` bar
that opens in place, and selecting a session there folds it again. The choice
is remembered per dashboard port in `localStorage` as only `collapsed` or
`expanded` (it holds no credential; the login secret stays in
`sessionStorage`).

**On the right**, the selected session: its header card, then any alerts, then
five tabs — **Overview** (the default), **Files**, **Network**, **Activity**
and **Settings**. The header shows the project folder name (the full path is in its
tooltip), `started 20:41 · 12 min`, and the network mode as a small chip,
with **Restart**, **Stop** and a **More** menu grouped on the right. **More**
holds **Export Markdown**, **Export JSON**, and **Remove** for a finished
session; exports are not repeated under the tabs. When nothing is selected or
there are no sessions, the pane shows a short guide: what Vajra is, how to
start (`vajra` in a project folder), and one line for each tab. An alert is a
clear row that opens the tab explaining it, such as `6 file attempts were
blocked — Review in Files` or `2 hosts refused — Review in Network`.

| Tab | What is in it |
|-----|---------------|
| **Overview** | Plain-language cards. **What the agent can do** summarizes the explicit file rules the same way as the Files tab summary (for example "Edit: src/ · Hidden: secrets/ · everything else read only", or **See Files** while they are not loaded), the network mode ("Restricted: 8 allowed hosts" or "Open") and Git access ("read only" or "can commit"); each line opens its tab. **Blocked** counts denied file attempts and refused hosts, with a button to the Files or Network tab, or says "Nothing blocked". **What happened** counts files changed by created, modified and deleted, commands run and hosts reached, with **See Activity**. Times read like "today 20:41 (12 min ago)". Technical fields and recorded notes sit collapsed under **Technical notes** at the bottom. |
| **Files** | **File permissions** first (see below), then a **Git: read only · change in Settings** line, then **Changed files** (files created, modified and deleted, with project-relative paths, and traced file operations; the system zone is folded under **System files**), then **Blocked attempts** — the attempts the policy denied, with project-relative paths, a short hint, its `vajra why` command in a copyable chip, and **Stage allow** on an attempt a rights change could allow (see below). A session started without `--trace` or `--trace-reads` records no file operations and says so: denied attempts and their **N denied** badges need one of those flags. |
| **Network** | One status line (**Restricted — the agent can reach N hosts**, or **Open — the agent shares your network**), then the host list grouped by preset with friendly names (hosts you allowed yourself are marked **added by you**), an **Add a host** row, and **Blocked hosts** with **Allow** and a folded per-project command. A **Waiting for restart** box lists the difference only when the running shell and pending rules differ. **All traffic** starts collapsed. A **Change in Settings** link opens the Settings tab for the network mode. |
| **Activity** | One tab with a **Timeline** / **By program** switch. **Timeline** lists files changed and timed rows newest first, grouped by day and minute; times show as a clock time with the relative time in the title, and search filters the text. Toggle chips **Commands**, **Network**, **Files** and **Notes** turn row kinds on or off (pressed is filled, unpressed outlined); notes and the shell's own startup line are off by default, with a **Shell startup** chip to show the startup line. **By program** groups commands by program with count and last-run time, without process ids, and expands to the exact command lines; it filters by program or line. |
| **Settings** | The session's settings, each laid out as a label and value control, one short description line, and a muted **from: built-in / global default / project default / typed for this run / this session** tag, with longer explanations under **More**; recording is shown as **Off**, **Commands**, **Commands + file changes** or **Everything incl. reads** while storing the same values. A compact **This session / Project default / Global default** switch picks where a change is saved (see below). When the session can hand tasks to helpers, **Turn off helpers now** sits above the settings. Only for a running session the dashboard can reach. |

The page refreshes every 2 seconds and keeps your selection, your filters and
your Sessions/Commands choice. If it loses the server it says so and retries by
itself.

A session started with `--allow-edit`, `--allow-write`, `--allow-delete` or
`--deny-read` has a line for these too, in Overview and above the file tree: they lie
over the rules the page edits, and a restart keeps them.

## Machine resources

The machine strip is collapsed into one quiet chip in the header: **Machine
OK** when every figure is below its high mark, or the warning text itself
(`Machine high: Memory … · home disk …`) in the warning colour and bold when
memory, swap or a disk is at 90% or more, or load is above the core count.
Clicking the chip opens the full details popup — a dialog that **Esc**, a
click on the backdrop and its **Close** button all close, handing focus back
to the chip — with memory used of total (from `MemAvailable`), CPU use, load
against the core count, swap when there is any, and each relevant disk as a
percentage (the filesystems holding home, Vajra's state directory and running
sessions' projects, each listed once). Disks go by plain names: **home disk**
whenever home is on the filesystem, **Vajra data disk** when Vajra's records
are on a filesystem of their own, and **project disk** (then **project disk
2**, and so on) for the rest.

The popup opens with one sentence on what matters most, such as "Home disk is
filling up: 15.7 GiB left", or "Nothing needs attention". Below it is a card for
memory, CPU and each disk, with the percentage, a meter and what is left. A card
says so in words when memory, swap or a disk passes 80% (**Filling up**, **Getting
tight**) and again at 90%, when load is above the core count, or when the CPU
stayed at 90% or more for three readings; those cards come first. The chip in the
header speaks up only at the high mark. CPU and memory also show their last two
minutes, which only the open page remembers. Percentages on the cards are rounded
down.

**CPU temperature** has a card when the machine has a processor sensor (most
virtual machines have none). It is judged only against the limit the processor
itself reports, and only after three readings in a row: **Hot** within 10°C of it,
**At its limit** on reaching it, which the header chip also reports. Without a
reported limit the temperature is shown but not judged.

**All figures**, folded below, has the exact values in sections: memory used,
available and total; swap
(or that none is configured); CPU use over its cores, from a short sample;
the CPU temperature and its limit;
the 1, 5 and 15 minute load averages against the core count; each disk's
used, free, size and percent, the space the system reserves (used + free
need not make the size without it), and in words what that disk holds (for
example "home folder, Vajra's records, project files", so a filesystem
shared by several of them is still explained); uptime; and when the values
were last updated. Disk used and percent follow `df`: used is counted
without the space the system reserves for itself, and the percent is
used ÷ (used + free), so the figures match what `df` shows for the same
filesystem. A value is marked high, in words and not colour alone,
only when it is a concern (memory, swap or disk at 90% or more, load above the
core count), and the warning travels in words on the chip and popup rows, not
colour alone; overload banners above a selected session's tabs stay
prominent too. The chip and popup refresh with the page poll and its backoff;
a popup left open updates in place on each poll without closing or losing its
place. When the server cannot be reached the chip reads `· stale` and the
popup labels the last figures stale, and a figure that cannot be read is shown
as unavailable, never as zero. They come
from `GET /api/system`, behind the same authentication, `Host` and `Origin` checks as
every other API route, and the route takes no input: it returns only the
aggregates above, the plain disk names and each disk's roles (`state`,
`home`, `project`) as short fixed names, with no
paths, processes, command lines, environment or mount table.

## What you can do

| Action | What it does |
|--------|--------------|
| **File permissions** (Files tab) | Choose one plain access level for a path — folders go Hidden, Read only, Add new files, Edit, Edit and delete; files stop at Edit, and the project root chooses Read only or Add new files. Only levels the policy accepts are offered: a child cannot have less than its folder (Edit and delete, or a file's inherited level, is shown as text when there is no choice), a folder that allows adding new files blocks Hidden on its direct children, and the root offers no Add new files while a top-level name is hidden; a staged folder constrains the rows below it at once. If a staged folder makes a saved rule below it invalid, the review panel lists each conflict with a **Reset** for that path and disables **Save changes and restart shell** until the conflicts are cleared or the batch is discarded. The **What the agent can do here** summary groups explicit rules by level, includes staged changes, ends with the project default, and links each path to its row in the tree below. A bar under it counts unsaved changes and offers **Review and restart** and **Discard**. Changes are *staged* with the session, not yet in its pending rules: review them, then save or discard the batch. |
| **Find a file or folder** (Files tab) | The box above the tree searches the whole project by name (or by path, when the text has a slash) and narrows the tree to the matches and the folders leading to them, opened, so a file deep in a large project can be found and its access changed in place. Opening a found folder shows everything inside it. The search never follows a symbolic link and never looks inside `.git`, `node_modules` or `target` (their contents inherit the folder's access), stops at the depth the tree can open, and shows at most 200 matches, saying when there are more. **Clear** shows the whole tree again. The box below the tree, **Filter changes**, filters only the changed files and blocked attempts. |
| **Reset** (Files tab) | On a path with its own explicit rule, stages the rights it would inherit from its folder (or the project default) so the session can remove the path's own rule; it saves nothing until you save the batch. Paths that inherit their rights say where they inherit from instead. |
| **Git access** (Settings tab) | Read-only or commit mode; the Files tab shows **Git: read only · change in Settings** and links there. A Git change already staged in a batch still appears in the review panel. |
| **Network** (Network tab) | One status line and the host list grouped by preset, **Blocked hosts** with **Allow** and a folded `vajra config set …` command, **Add a host**, **Remove** beside each host, and a collapsed **All traffic** section. Mode changes are the **Network** setting in the Settings tab, where its loosening sentence is confirmed first. Allowing or removing a host works at once and records a permissions revision; switching mode waits for a restart, and **Waiting for restart** lists that difference. |
| **Save changes and restart shell** | In the Files tab's review panel, while changes are staged: lists every staged right with its old and new access level and the Git change, why a restart is needed, and the preview (what resumes, what ends), then puts the batch into this session's pending rules together and restarts. A failed save shows its message in the review beside the Save button as well as in the banner, with the `.vajra.json: ` prefix stripped from the display. **Discard unsaved changes** beside it forgets the batch and leaves the pending rules unchanged. |
| **Apply and restart shell** | Shown when a change already in this session's pending rules needs a restart, with the reasons and the restart preview (what resumes, what ends). **Apply the network change now** is shown instead when only a live host change is pending. Neither is offered while file or Git changes are merely staged. |
| **Restart session** | Restarts it under this session's pending rules and resumes the agent. The button reads **Restart to apply the new rules** when the pending rules differ from the running shell. |
| **Stop session** | Asks you to confirm, then stops it, as `vajra stop` does. |
| **Turn off helpers now** (Settings tab) | Stops a running helper and refuses new ones until this session ends, restarts included. What you chose for other sessions stays. |
| **Stop dashboard** (header) | A small secondary button that asks you to confirm in the page, then stops the dashboard server as `vajra ui --stop` does. Running sessions keep running; start the dashboard again with `vajra ui` or a new session. |
| **Remove** (session **More** menu) | Deletes that finished session's record (ended or stale), after asking you to confirm. Running sessions have no Remove. **Remove all** (a quiet text button on the Earlier heading) deletes the earlier sessions shown in the current view (Sessions or Commands); with a search or status filter on, only those shown. |
| **Allow now** (Network tab) | Adds a refused host to the selected session's pending rules and running proxy. It works on the agent's next attempt, with no restart, and is recorded as a new permissions revision. |
| **Stage allow** (Files tab) | Stages the narrowest rights change that would allow one policy-denied file attempt — the file's own write right, create on its folder, delete on its folder, the project root's create, or write on a dependency folder — with the session, for the review panel. A row with denied attempts shows a **N denied** badge that jumps to the attempt list in **Blocked attempts**. It saves nothing: saving the batch and restarting is still your explicit choice. Hidden paths, `.git`, `.vajra.json` and paths outside the project are never offered; their line keeps a short hint and a copyable `vajra why` command saying what to do instead. The denials are policy evaluations, not observed kernel verdicts. |
| **Copy** (Network tab) | In a blocked host's folded **Allow in every project** row, copies the `vajra config set <agent> network.allow <host>:443` command, which allows the host in every project. |
| **Export Markdown / JSON** (session **More** menu) | Downloads the same report `vajra activity export` writes. The exports live in **More**, not under every tab. |

Changing rules here talks to the selected session itself, over the private
control socket described under [API](#api), and only after the dashboard has
verified that session's process. The session validates every change itself;
the dashboard sends only the fields each change needs and refuses anything
misshapen before sending. Neither the dashboard nor a session writes
`.vajra.json` or any other checkout file, and it cannot change the environment.

Editing controls appear only for a running session the dashboard can actually
reach. An ended or stale session, a **headless** session (which has no control
socket), and a running session whose socket does not answer are read-only:
their Files and Network tabs say why in one line and show no editing controls.
The same applies to **Allow now** when the state directory path is too long for
a Unix socket (about 100 bytes). Your chosen tab, expanded folders, an edit
still in flight and a half-typed host survive the page's refreshes, and
switching sessions starts that state again, so one session's half-typed host
is never offered to another. A staged batch is held by the session itself, not
the page, so it also survives a page reload and switching away and back; it
dies with the session, unsaved, if the session ends first.

Above the tabs, a running session's overload and a pending policy that cannot
be used are bannered on every tab.

### Changing a running session's rules

Each session holds its own pending policy in memory: the preset it started
with, an imported `--policy` snapshot, or the dashboard's earlier edits. Nothing the dashboard does touches a checkout file or another session. Adding or
allowing a host updates this session's pending rules and takes effect live on
the running proxy, recorded as a new permissions revision. File rights are not
applied live: choosing an access level *stages* the change with the session, in
memory only. (Git access is the **Git access** setting in the Settings tab; a
Git change already staged in a batch still appears in the review panel.) Nothing enters the pending rules —
and the running shell is unchanged — until you review the batch and choose
**Save changes and restart shell**, or discard it. Choosing the level a path
already has in the pending policy unstages that one change; **Discard unsaved
changes** (which asks first) forgets the whole batch. While a batch is staged,
the plain **Restart session** and **Apply and restart shell** buttons are not
offered, so no restart can quietly leave the batch behind; a notice on the
other tabs points to the review panel in the Files tab instead. The panel lists
each staged path as `path — old level → new level` and the Git change,
followed by the restart preview described below.
Saving validates the whole batch against the session's current pending policy,
replaces the pending policy, and restarts the shell, which also applies
anything already pending there (a network mode switch, say). With no earlier
edit the pending policy is the one the session started with (the balanced
default, `review`, or an imported `--policy` file). Edits made while the shell
is still starting are refused with "try again in a moment".

If the session's pending rules changed around a staged batch (another save
touched an affected rule or inherited default, or the Git mode changed),
the panel says which affected rule moved and **Save changes and restart shell**
is refused until the batch is discarded and made again. An unrelated pending
edit (a host allowed live, for instance) does not block the save: the batch is
applied onto the pending policy as it stands, keeping that edit.

In **File permissions** the columns are **Path** and **Agent access**, with
one row per file and folder. Each editable row offers the levels that apply:
folders can be Hidden, Read only, Add new files, Edit or Edit and delete;
files stop at Edit; the project root chooses Read only or Add new files. Many
edit tools save by replacing the file, so a folder an agent should work in
normally needs Edit and delete; the review panel says so for a folder at Edit. The
tree offers only levels the policy loader and view planner accept: a child
cannot lose its folder's Edit or Edit and delete, a folder that allows adding
new files blocks Hidden on its direct children, and the root drops Add new
files while a top-level name is hidden; a leaf with only one legal level, or a
file under a folder that allows deleting, shows its level as text with the
reason instead of a select. A staged folder constrains its children at once.
When a staged change makes a saved rule below it invalid, the review panel
lists each conflict with a **Reset** for that path and disables saving until
they are cleared or the batch is discarded. A path with its own explicit rule is highlighted and offers **Reset**, which
stages the rights it inherits (and so removes its own rule on save); an
inherited path says whether it inherits from its folder or the project
default. A staged row is marked `changed`. Some rows are locked, showing their
level as plain text with a lock marker and the reason on the row: the policy
file is always read-only for the shell, a symbolic link cannot have a rule, a
path inside `.git` cannot have a rule (use the Git access setting), a path
deeper than eight folders cannot unless a dependency-folder rule targets it,
and anything inside `node_modules/` or `target/` cannot (only the folder
itself can). A `node_modules/` or `target/` folder does not offer Add new
files, because create is not supported there, and says why on the row. Denied
file attempts for a path add a **N denied** badge linking to **Blocked
attempts**, and a denied attempt whose path has no row of its own is counted on
the nearest rendered folder above it (or the project root) as **N denied
inside** rather than on its parent as well; when the session was not started
with `--trace` or `--trace-reads`, the Files tab says file operations were not
recorded, so denied attempts and their badges do not appear.

For **Network**, the page opens with one plain status line — **Restricted — the
agent can reach N hosts**, or **Open — the agent shares your network** — then
the host list grouped by preset with friendly names, with explicit `allow`
entries marked **added by you** and any entry outside a preset under **Added by
you**. The **Add a host** box has a short placeholder hint (`e.g.
api.example.com:443 — applies on the agent's next try`). When the running shell
and this session's pending rules agree, nothing else is shown about the rules;
when they differ, a **Waiting for restart** box lists the difference (mode,
presets, hosts added or removed). **Blocked hosts** merges recent denials with
the session's refused hosts, giving each its count, last time, reason, **Allow**
action, and an **Allow in every project** details row with the copyable `vajra config set <agent> network.allow <host>:443` command. **All traffic**
is collapsed and holds the host filter, **Denied only** chip and full traffic
list. The network mode is the **Network** setting in Settings (the status line
links there). **Allow** adds exactly that `host:443` for a valid lowercase DNS
name on port 443: the agent's next attempt works, with no restart. The add box
accepts one such entry; an invalid one is refused and the pending rules are left
unchanged. **Remove** beside a host asks first, then refuses the host from the next
connection on and closes the open ones, with no restart. Removing a host that
came from a preset keeps the preset's other hosts. Switching mode waits for a
restart, because a running shell cannot move into or out of its network
namespace, and a host added or removed while a restart is already pending waits
for that restart too: until then the shell can still reach a removed host. Switching to open mode
clears `presets` and `allow`, which open mode does not accept.

Before restarting, the preview tells you why a restart is needed (rights
changed, git access changed, a host was removed), which agent is **resumed**
and with what command (options that look like secrets are named, never
shown), and which other processes **end and are not resumed**, such as a dev
server. For a staged batch it is in the Files tab's review panel, before
anything is saved; for a change already pending it is in the banner above the
tabs, beside **Apply and restart shell**. From a terminal, `vajra restart [session]`
restarts under the session's pending rules. The message that announces a
restart (or a stop) goes away once the restart is over, with at least a few
seconds on screen so it can be read; problems with the rules and a lost
connection stay until they are gone. A headless session cannot be
restarted. For OpenCode the preview cannot show the
session the restart will name: that is the id OpenCode prints as it closes,
noted by its launcher relay before the restart is rebuilt — and if none was
printed, the restart line says it opens without continuing one (see
[`vajra restart`](cli.md#restarting-after-a-policy-change)).

Every applied change is recorded as an append-only permissions revision for
this session in the SQLite database `vajra.db` (mode `0600` in the private
state directory, out of the shell's reach): the session start, each restart under changed rules, and
each live host addition. `vajra session permissions` shows each revision, its
rule source and when it was in force. No `.vajra.json` is written, so there is
no dashboard copy to restore with `vajra undo` (that command remains for legacy
compatibility files written by `vajra init` or `--learn-write`).

### Settings, and defaults for new sessions

The **Settings** tab lists the settings a session has in more than one place —
network mode, Git access, environment, recording, overload protection and
clipboard images. Each row puts the label and its value control on one line, a
single short description line (the full description is in its title), and a
small muted tag naming the layer that decided it (**from: built-in**, **global
default**, **project default**, **typed for this run** or **this session**; **the
session policy** when a `--policy` file or earlier rights edits state it), with
whether a change applies now or on restart. Longer explanations, the chain of
every layer's value such as `Now commit — built-in read-only → global read-only →
this session commit`, the placeholder note and live behaviour sit under
**More**. Recording is presented as **Off**, **Commands**, **Commands + file
changes** and **Everything incl. reads**, while sending and storing the same
`off`, `exec`, `full` and `reads` values. **Clipboard images**
and **Overload protection** apply now when the session can take the change
(images off, or on again while the session still has its broker; overload
protection on or off unless a memory or CPU limit was given to the kernel as it
started), and the page says `Applied … now, with no restart.`; every other
change, and a live one the session cannot take, waits: the row says `Waiting for
a restart: the running shell has …`, the banner names the reason (`recording
changed (exec to off)`), and **Apply and restart shell** — in the tab, and beside
the session's actions — uses the ordinary restart flow and its receipt message. The order of the layers, where
each is kept and the security reasoning are in [settings.md](settings.md).

The compact segmented switch at the top picks what a choice edits: **This
session** (the default), **Project default** or **Global default**, with one
line saying what the current scope covers.

- *This session*: choosing a value stores it for the running session only (in the
  session's memory, kept across its restarts), and **Clear: back to …** removes
  it, naming the value and layer it falls back to. A value that loosens
  confinement (`network` open, `git` commit, `env` passthrough, overload
  protection off) shows its sentence first and sends nothing until you confirm;
  a value the next start would refuse (Git commit mode with no `.git`) is
  refused at once and not kept.
- *Project default*: the value every new session in this session's project starts
  with (a session already running keeps what it has until it restarts). Stored in
  the private state directory, never in the checkout. **not set** removes it.
- *Global default*: the same for every project, written to your configuration
  file. Git commit mode cannot be stored as a default, so that choice is shown
  disabled in these two scopes.

Git access and the network mode are edited only in the Settings tab: the Files
tab shows **Git: read only · change in Settings** and the Network tab's status
line links there, so the two places cannot disagree. The same defaults are set
from a terminal with [`vajra settings`](cli.md#vajra-settings) and
[`vajra config`](cli.md#vajra-config).
An ended session has no Settings to change; what it had is in
`vajra session permissions`, whose revisions now list each setting and its source.

## Helpers

The **Helpers** button in the header opens a window for `vajra claude`,
`vajra opencode` and `vajra codex`. The switch at the top chooses which one you are setting.
The window sets whether the agent may hand tasks to helpers, which helper agents
and exact models, which files, extra hosts, and limits: minutes for each task,
tasks in a session, tasks a day and minutes a day. Each part is one row saying how
it stands, and its arrow unfolds the choices. Green means an agent can help, and
yellow means something needs you, such as helpers being on with no model chosen,
today's limit being used up, or changes not saved yet.

- **Where it applies:** **Every project** saves the choice in `config.json` under
  `agents.claude.helpers`, or the same under `opencode` or `codex`; **Only <project>** saves
  it for the project of the selected session in `vajra.db`. A project's own
  choice replaces the general one whole, and **Use the general choice again**
  clears it.
- **Agents and models:** each of the three can have Claude, OpenCode and Codex as
  helpers. One of the main agent's own kind gets none of the folders that agent can
  write ([details](cli.md#handing-a-task-to-a-helper)).
  **Show all models** asks the agent's own command (`opencode models` or
  `codex debug models`) in a confined session on an empty folder. Claude has no
  such command, so names Vajra knows are offered. A name can
  also be typed. An agent with no models chosen cannot help.
- **Files:** choose **The whole project, except files that look like secrets**,
  with or without **It may propose changes, which you apply yourself**, or
  **Only what I list** with folders to read, folders to propose changes in and
  paths to hide. The whole project means the files of the last commit, without
  files that look like secrets and without what the session itself may not
  read. A helper works on its own copy; you apply its patch.
- **Limits:** minutes at most for each task, tasks at most in a session, and
  optional tasks and minutes at most a day (empty means no limit). The daily
  count covers every session and project. A task counts from before it starts,
  with all the minutes it asked for, also when it fails or ends early. The day
  is the UTC day. Tokens and cost are not limited, because only the helper
  itself could report them. Anything beyond the limits waits for your answer in
  the dashboard, as with `--delegate`.
- **Helpers at once:** from 1 to 4. A first choice starts at 3; one saved before this
  limit existed keeps running one at a time until you raise it.
- **Network:** extra hosts besides the helper's own model service.

Saving a choice that allows more asks you to confirm a sentence naming what it
adds and where it applies. Allowing less needs no confirmation. The saved choice
applies to sessions started later, and to a running one at its next restart; if
it changed, that restart stops a running helper and takes earlier replies away
from the main agent. The patches stay for you. It applies only to
`vajra claude`, `vajra opencode` and `vajra codex` typed at a terminal: not `--headless`, a
script without a terminal, `vajra run`, a shell, a session started with
`--policy`, or a helper itself. `--delegate <file>` replaces it whole for one
session.

Vajra starts a helper with a chosen model and turns off the agent's own
sub-agents. It cannot stop a misled helper from calling its provider with your
login in another way. The project needs at least one commit, and helpers stay off
while the session could change Vajra's configuration or its own program, such as
a build of Vajra inside the project. If helpers cannot be used, the session says
why and runs without them.

While helpers work, the session's page lists them above its tabs: the agent, the
model, the task, the time used, and the tool or message of the moment. **Show
steps** unfolds the last 100, newest first, and **Stop** ends that helper only.
The last three that ended stay listed. The steps name tools, paths and commands, and
quote what the helper says, but not what it read. They are kept only while the session runs,
are never given to the main agent, and leave out a line that holds the helper's
Codex or Claude login.

In a running session's **Settings** tab, **Turn off helpers now** stops a
running helper and refuses new ones until that session ends, restarts included.
What you chose for other sessions stays.

## Automatic start

A session starts the dashboard when **stdin and stderr are both a terminal**,
it is not headless, and `VAJRA_DASHBOARD` is not `0`.

- It starts in the background, before the sandbox.
- It opens a browser tab, unless a tab is already watching or you passed
  `--no-browser`. When a tab is already watching, the session says so in one
  line (`vajra: dashboard already open in a browser tab (vajra ui --open for
  another)`) rather than staying silent; `vajra ui --open` opens another tab
  on the running dashboard, signed in. `--no-browser` prints no such line.
- Passing `--open` to a session (`vajra --open`, `vajra run --open`, or before
  an agent name) asks for a tab explicitly: the dashboard starts if needed and
  one tab opens for that command even if another is already watching, also
  when `VAJRA_DASHBOARD=0` or stderr is not a terminal. `--no-browser` still
  wins over `--open`, and `--headless` wins over both — a headless run has no
  dashboard or browser at all, so it starts none for `--open` either.
- The token address is not printed, `--open` included. If the browser cannot
  be opened, the session says to run `vajra ui` for the address.
- If it cannot start, you get a warning and the session runs without it.
- It exits after 10 minutes with no running session and no open tab.
- If it crashes, the session that started it restarts it.
- If you stop it with `vajra ui --stop` or the page's **Stop dashboard**
  button, it stays stopped until another session starts or you run `vajra ui`.
- `VAJRA_DASHBOARD=0` only turns this automatic start off. The session still
  opens its private control socket, so a `vajra ui` you run yourself later
  can show and edit it.

## Ports and running copies

It tries port **7717** (or `VAJRA_DASHBOARD_PORT`, or `--port <n>`). If the
port is taken it tries the following ones, then any free port, and warns:

```text
vajra: warning: port 7717 is not available; the dashboard is on port 7718
```

Only one dashboard runs by default:

- A second `vajra ui` prints the running one's address and exits 0.
- Asking for a *different* port with `--port` while one is running starts
  nothing and exits 1.
- A record left by a dead process is removed, and a new dashboard starts.
- `--new` starts an extra dashboard that `vajra status` and later runs ignore.

`vajra status` shows the running dashboard's address **without** the token.

## Security

- It listens on `127.0.0.1` only.
- Every API call needs the token, or — from the browser — the login cookie
  plus its derived header secret together. A wrong `Host` or `Origin` is
  refused, at the login route too.
- Changing a selected session's rules needs that authentication too, and the dashboard
  contacts that session's socket only after verifying its recorded process is
  still that same `vajra` process; the session then judges the change itself.
- Removing a record needs that authentication too, and the server refuses a session whose process is still running.
- The token is kept in `ui.json` under the state directory
  (`$XDG_STATE_HOME/vajra/`, else `~/.local/state/vajra/`), mode `0600`. The
  confined shell cannot see that directory. The login signing key is never
  written there (or anywhere): it exists only in the running server's memory
  and is wiped when it closes, so neither it nor the values derived from it —
  the cookie signature or the header secret — appear in any state file.
- The page removes the token from the address bar, sends it once to the login
  route, and forgets it: the access token is kept nowhere in the browser, not
  in `sessionStorage`, `localStorage` or a cookie. What the tab keeps in
  `sessionStorage` only, for its life, is the login's derived header secret,
  so reloading the tab works. A token in a newly opened link exchanges again
  for the same pair, and a pair the server rejects (for example after a
  restart) is dropped, with a message to run `vajra ui` in a terminal and
  open the link it prints.
- A record is trusted only if its process is still that same `vajra` process
  and the port answers.
- Recorded names, hosts and commands come from inside the sandbox, so they are
  treated as untrusted: bounded, secrets redacted, and shown as plain text.
- The page's Content Security Policy allows only its own script. It loads
  nothing external and works offline.
- A shell in open network mode can reach the port, but has no token and no login pair.
- The Settings routes add no door: a setting change reaches a session only through the same private socket and authentication, with the name and value checked against the registry by the page, the dashboard and the session, and the answer rebuilt from the registry's own words. A default is written by the dashboard process itself, for the project of the session named in the request and never a typed path. Loosening values need their exact confirmation sentence. See [settings.md](settings.md#security).
- Stopping the dashboard from the page needs the same authentication, `Host` and `Origin` checks as every other state-changing route. It takes no input and stops only the dashboard server: running sessions are untouched, and the record is removed so a watching session does not restart it.
- A session opens no TCP listener of its own. Its control socket is a Unix
  socket at `<state>/control/<pid>.sock`, mode `0600` in a `0700` directory
  the confined shell cannot see, and its permissions are the authority on
  that side; the dashboard's authentication, `Host` and `Origin` checks and its
  process verification guard the forwarding side.

**Know the trade-off:** the address, token included, is passed to the browser on
its command line, where other local users may be able to read it. With the
token they can change each running session's rules here, in the dashboard
itself. See the [threat model](threat-model.md). Use `--no-browser` to avoid
it.

## Limits

At most 100 sessions, 100 hosts, 100 files per change kind, 100 blocked file
attempts, 100 command lines, 50 notes and 300 timeline rows are sent; a name
or line is cut at 1024 characters. The page says when something is left out.
An untraced session shows its commands and file operations as "not recorded",
not as empty, and no denied attempts — which means not looked, not none.

## API

Browser calls need both browser-login halves: the signed session cookie the
login route set, and the derived secret it returned, sent as
`X-Vajra-Dashboard-Secret`. The command line's own calls instead send
`Authorization: Bearer <token>`, which is also how the page logs in.

| Request | Result |
|---------|--------|
| `POST /api/login` | The one exchange: `Authorization: Bearer <token>` with a bounded JSON body returns `{"ok": true, "secret": …}` and sets the signed cookie. A wrong token is 401 and sets nothing. |
| `GET /api/sessions` | Every listed session, each with its recorded `agent` and its redacted `command` (`null` for a plain shell). |
| `GET /api/sessions/<id>` | One session's detail. |
| `GET /api/sessions/<id>/export?format=md\|json` | The export (`md` by default; another format is 400). |
| `GET /api/sessions/<id>/control` | What a pending change needs, and refused hosts. |
| `GET /api/sessions/<id>/control/status` | The session's status: pending change and preview, staged (unsaved) file and Git changes with any conflict against changes in the session's pending policy, Git mode, problem, overload, whether helpers are on, and any helper request waiting for an answer. |
| `GET /api/sessions/<id>/control/network` | Applied network rules, this session's pending rules, recent denials, and the mode confirmation texts. |
| `GET /api/sessions/<id>/control/activity` | The running session's bounded activity answer, including blocked file attempts (`blockedFiles`, each marked offerable only when a staged rights change could allow it). |
| `GET /api/sessions/<id>/control/list?path=<rel>` | One folder's entries with their rights, for the permissions tree. Only `path` is taken from the query. |
| `GET /api/sessions/<id>/control/rules` | Read-only project-wide permission summary: the pending policy's default rights and every explicit rule with its resolved rights; writes nothing. |
| `POST /api/sessions/<id>/control/draft/rights` | Body as for `/rights` below; stages the change with the session and writes nothing. The page uses this one. |
| `POST /api/sessions/<id>/control/draft/allow-denied` | Body `{"path": "<recorded path>", "op": "<operation>"}`; stages the narrowest rights change that would allow that recorded, policy-denied attempt and writes nothing. The session re-checks its own record and refuses hidden, protected and outside-project paths. |
| `POST /api/sessions/<id>/control/draft/git` | Body `{"git": "read-only"}` or `{"git": "commit"}`; stages the Git change with the batch. |
| `POST /api/sessions/<id>/control/draft/discard` | Forgets the staged batch; the session's pending rules are untouched. |
| `POST /api/sessions/<id>/control/draft/save` | Validates the whole staged batch, replaces this session's pending policy, then restarts like `/apply`; 409 (the batch stays staged) if a rule it touches changed in the pending policy meanwhile. |
| `POST /api/sessions/<id>/control/rights` | Body `{"path": "<rel>", "isDir": bool, "read": bool, "write": bool, "delete": bool, "create": bool}`; the session judges the path and the rights, and replaces its pending policy at once. Kept for callers that save directly; the page stages instead. |
| `POST /api/sessions/<id>/control/git` | Body `{"git": "read-only"}` or `{"git": "commit"}`; replaces the pending Git mode at once, like `/rights`. |
| `POST /api/sessions/<id>/control/network/allow` | Body `{"host": "<host>:443"}`; adds a host to the pending policy and applies it live when nothing else is pending, recording a revision. |
| `POST /api/sessions/<id>/control/network/allow-denied` | Body `{"host": "<host>:443"}`; only a host that was refused. `POST .../control/allow` is the same call. |
| `POST /api/sessions/<id>/control/network/mode` | Body `{"mode": "open"\|"restricted", "confirm": "<the session's text>"}`; updates the pending mode for the next restart. |
| `GET /api/sessions/<id>/control/settings` | Every setting: value, deciding layer, each layer's value, what the running shell has, what clearing falls back to. Labels, sentences and choices come from this build's registry, never from the session. |
| `POST /api/sessions/<id>/control/settings` | Body `{"name": "<setting>", "value": <value>\|null, "confirm": "<sentence>"}`; sets (or, with `null`, clears) this session's own value. An unknown name, a value outside the registry's list, or a loosening value without its exact sentence is 400 and changes nothing. Answers with the new rows. |
| `POST /api/sessions/<id>/defaults` | Body `{"scope": "project"\|"global", "name": …, "value": …\|null, "confirm": …}`; stores a default for new sessions, for the project the named session ran in or for every project, with the same checks; Git commit mode is refused. Handled by the dashboard itself, not forwarded; works for any listed session. |
| `GET /api/helpers` | The Helpers window's answer: for `claude`, `opencode` and `codex`, the helper agents and whether they are installed, the every-project and project choices, and today's runs and minutes by model. An optional `session` query names the project from that listed session. |
| `POST /api/helpers` | Body `{"main": "claude"\|"opencode"\|"codex", "value": <choices>\|null, "session": "<id>", "confirm": "<sentence>"}`; saves the every-project choice in `config.json`, or with `session` the project's own choice in `vajra.db` (`null` clears it). A change that allows more answers `{"ok": false, "confirm": "<sentence>"}` until sent back as `confirm`; otherwise `{"ok": true}`. |
| `GET /api/helpers/models?agent=<agent>` | The model names the agent's own command printed, asked in a confined session on an empty folder, or for `claude` the names Vajra knows. |
| `POST /api/sessions/<id>/control/helper-stop` | Body `{"id": "<helper>"}`; stops that helper only. 409 when it is not running. |
| `POST /api/sessions/<id>/control/helpers-off` | Turns helpers off for the rest of that session: stops a running helper and refuses new ones until it ends, restarts included. 409 when helpers are not on. |
| `POST /api/sessions/<id>/control/apply` | Applies the pending change, restarting if needed and recording a revision. |
| `POST /api/sessions/<id>/restart` | Restarts the session under its pending rules; 409 if it cannot. |
| `POST /api/sessions/<id>/stop` | Stops it. `{"force": true}` adds SIGKILL after the wait. 409 if it cannot. |
| `POST /api/sessions/<id>/remove` | Deletes that finished session's record. 409 if it is still running; 404 if unknown. |
| `GET /api/system` | Aggregated machine figures for the header chip and its Details popup: memory, swap, CPU, CPU temperature, load, uptime and each relevant disk's used/free/reserved/size, percent, plain name and roles. No paths or process details, and it takes no input. |
| `GET /api/viewers` | Whether a tab has polled recently. |
| `POST /api/dashboard/stop` | Stops this dashboard server: answers `{"ok": true}`, then closes the server and removes its record as `vajra ui --stop` does. Running sessions keep running. |

An unknown session is 404. Request bodies are JSON, 8 KiB at most.

The `control` calls go to a private Unix socket each interactive session opens
(`<state>/control/<pid>.sock`, in a `0700` directory the shell cannot see). The
dashboard contacts it only after verifying the session's process, and forwards
only the routes above: each request is parsed and only its known fields, with
checked types and bounded sizes, are sent; each answer is rebuilt field by
field and its error text is sanitized, bounded at 1 MiB. The session remains
the authority — the confirmation text for a mode switch, which hosts may be
allowed from the denial list, and the rights rules are all judged there. An
unknown sub-route or a wrong method is 404 and forwards nothing.

## Source and tests

Code: [`server.ts`](../packages/vajra/src/ui/server.ts),
[`data.ts`](../packages/vajra/src/ui/data.ts),
[`page.ts`](../packages/vajra/src/ui/page.ts),
[`control-render.ts`](../packages/vajra/src/panel/control-render.ts) (the rights tree and network rendering the dashboard reuses),
[`control-server.ts`](../packages/vajra/src/panel/control-server.ts) (the session's control socket),
[`settings.ts`](../packages/vajra/src/panel/settings.ts) and [`registry.ts`](../packages/vajra/src/settings/registry.ts) (the Settings tab's answer and the settings table),
[`autostart.ts`](../packages/vajra/src/ui/autostart.ts),
[`browser.ts`](../packages/vajra/src/ui/browser.ts),
[`cli/ui.ts`](../packages/vajra/src/cli/ui.ts).

Tests: [`ui`](../packages/vajra/test/ui.test.mjs),
[`ui-login`](../packages/vajra/test/ui-login.test.mjs),
[`ui-server`](../packages/vajra/test/ui-server.test.mjs),
[`ui-autostart`](../packages/vajra/test/ui-autostart.test.mjs),
[`ui-control`](../packages/vajra/test/ui-control.test.mjs),
[`ui-control-forward`](../packages/vajra/test/ui-control-forward.test.mjs),
[`ui-single`](../packages/vajra/test/ui-single.test.mjs),
[`ui-timeline`](../packages/vajra/test/ui-timeline.test.mjs),
[`page-runtime`](../packages/vajra/test/page-runtime.test.mjs),
[`page-token-reload`](../packages/vajra/test/page-token-reload.test.mjs),
[`control-server`](../packages/vajra/test/control-server.test.mjs),
[`control-live`](../packages/vajra/test/control-live.test.mjs),
[`settings-control`](../packages/vajra/test/settings-control.test.mjs),
[`settings-session`](../packages/vajra/test/settings-session.test.mjs),
[`panel-rights`](../packages/vajra/test/panel-rights.test.mjs),
[`panel-network`](../packages/vajra/test/panel-network.test.mjs),
[`panel-network-page`](../packages/vajra/test/panel-network-page.test.mjs),
[`panel-activity`](../packages/vajra/test/panel-activity.test.mjs).
