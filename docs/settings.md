# Session settings and defaults

A few things about a session can be set in more than one place: the network
mode, Git access, the environment, recording, overload protection and clipboard
images. Each is one row of one table, and one
rule says which place wins. This page is the design: where each layer is kept,
the order, what applies live and what needs a restart, and why it is safe.

## The order

A new session starts from the weakest layer and each later layer replaces it:

1. **Built-in** — the value Vajra ships with.
2. **Global default** — your [configuration](user-config.md), the `default`
   section (and, over it, the agent's own section: `agents.claude`).
3. **Project default** — stored for one project, outside the checkout.
4. **Typed for this run** — a flag: `--network`, `--git commit`, `--trace`,
   `--trace-exec`, `--trace-reads`, `--no-trace`, `--no-overload-guard`.
5. **This session** — what you set in the dashboard's Settings tab for the one
   running session. It beats everything, flags included, and only that session
   sees it.

Clearing a layer's value (the Settings tab's **Clear**, or `vajra settings
clear`) makes the setting fall back to the layer below. The Settings tab shows,
for each setting, the value, which layer decided it, the value every layer holds
(`built-in read-only → global read-only → project read-only → this run commit`),
and what **Clear** would fall back to.

A setting that a handed-in policy states — `--policy <file>`, or the rights
edits a dashboard made earlier in the session — shows as coming from **the
session policy**: the policy states what it states, as it always has, and only a
choice made for this session in the Settings tab beats it.

## The settings

| Setting | Values | Built-in | Applies | Global default | Flag |
|---------|--------|----------|---------|----------------|------|
| `network` | `restricted`, `open` | `restricted` | restart | `default.network.mode` | `--network` |
| `git` | `read-only`, `commit` | `read-only` | restart | `default.git` (`read-only` only) | `--git commit` |
| `env` | `filtered`, `passthrough` | `filtered` (`passthrough` under `--preset review`) | restart | `default.env.mode` | none |
| `tracing` | `off`, `exec`, `full`, `reads` | `exec` (`off` when headless) | restart | `default.tracing` | `--trace`, `--trace-exec`, `--trace-reads`, `--no-trace` |
| `overloadGuard` | `on`, `off` | `on` | live when it can | `default.overload.enabled` | `--no-overload-guard` |
| `clipboardImages` | `on`, `off` | `off` | live when it can | `default.clipboardImages` | `--clipboard-images`, `--no-clipboard-images` |

The table lives in `packages/vajra/src/settings/registry.ts` and nothing else
lists the settings: the launch, the dashboard, `vajra settings`, `vajra config`
and the permissions record all read it. A new setting is a new row plus the code
that acts on it.

`tracing` says what a session records: `off` nothing, `exec` the commands it
ran, `full` also file writes and denied attempts, `reads` also reads. `vajra
config set default tracing off` and `--no-trace` are the same choice made in
different layers.

### Live or restart

Each row says whether a change reaches a running session with no restart. Two
settings can, **when the session is able to**; the rest are fixed as the shell
starts (File and Git rights are laid down once because Landlock cannot change for
a running process and mounts are fixed, the network mode needs a different
namespace, the environment is built at launch, and the recording filter is
installed at launch).

| Setting | Live | Waits for the restart |
|---------|------|-----------------------|
| `clipboardImages` | **Off**: the broker answers "turned off" from the next paste. **On** again while this session still has its broker | **On** in a session that started with images off (or headless): there is no broker or mounted folder to switch on, so a restart builds one |
| `overloadGuard` | **Off** and **on**: the polling guard stops or starts at once | A change that would leave a memory or CPU limit behind: limits given to the kernel as the session started (`--max-memory`, `--max-cpu`, in its cgroup) stay until a restart, and a guard that started off has no cgroup to give them to |

A handler (`SessionSettings.onLive`, in
`packages/vajra/src/session/settings-state.ts`) returns true only when the
running session now has the *whole* effect of the value; otherwise the change
waits as **pending**, so nothing is ever reported as applied that is not. A live
change is applied at once, noted in the activity record and recorded as a
permissions revision; the revision's `clipboard.images` says whether the session
can now be handed an image. Turning overload protection off live still needs its
confirmation sentence.

A change that waits shows `Waiting for a restart: the running shell has …` in the
Settings tab, the session reports a restart as needed with the reason (`recording
changed (exec to off)`), and **Apply and restart shell** uses the same restart
flow as every other rule change, with the same receipt message that ends when the
restart is over. A restart also applies any live-capable choice that could not be
taken live.

### `clipboardImages`

Whether the shell can be handed an image you copy (the clipboard broker, see
[cli.md](cli.md)). The broker is made as the launch is built and its folder is
mounted into the view. It is off unless `--clipboard-images`, a default or a
choice in the Settings tab turns it on, and turning it on in the tab needs its
confirmation sentence: while it is on the agent can read any image you copy, even
while you are away. `--no-clipboard-images` keeps it off for a run (a choice in
the tab beats either flag). A headless run never gets a broker, whatever the
setting says.

## Where each layer is kept

| Layer | Kept in | Written by |
|-------|---------|------------|
| Built-in | the registry | — |
| Global default | `~/.config/vajra/config.json` (`$XDG_CONFIG_HOME/vajra/config.json`), the keys in the table | `vajra config set`, `vajra settings set --global`, the Settings tab's **Global default** |
| Project default | `vajra.db` in the private state directory, table `project_settings`, keyed by the project's resolved path | `vajra settings set`, the Settings tab's **Project default** |
| Typed for this run | the command line | you |
| This session | the session's own memory (kept across its restarts, forgotten when it ends) | the Settings tab, through the session's private control socket |

There is no second configuration file: the global layer is the existing
`config.json`, which gained two keys (`tracing`, `clipboardImages`) beside the
ones it had. The project layer cannot be a file in the checkout (a checkout does
not configure a session), so it is a table in the database that already holds
the permission records.

`project_settings` is append-only like the permission revisions: a change adds a
row, a cleared default is a row with no value, and `vajra settings history`
lists them. A session's defaults are read when it starts and again at each
restart, so a default changed while a session runs shows up in that session's
Settings tab as pending, and is applied by its next restart. It never changes a
running shell. (Once a session's rights have been edited in the dashboard, or it
was started with `--policy`, its policy states its network, Git and environment
modes, so a changed default no longer reaches those three for that session; the
Tab then names them as coming from the session policy.)

## What the record says

Every permissions revision carries `settings`: each setting's value and the
layer that decided it (`built-in`, `global`, `project`, `cli`, `session`,
`policy`). `vajra session permissions` prints the ones that were not simply
built-in (`settings: tracing off (project default), env passthrough (global
default)`). A change that needs a restart is recorded when the restart applies
it, because a revision says what was *in force*; a change that applies live is
recorded when it is applied. Stored defaults themselves are not part of any
session's record, which holds the value they produced.

## Security

- **The stores are out of the shell's reach.** The state directory (`vajra.db`)
  and the configuration directory are not in the confined view and are refused as
  grants (`validateGrantsForSession`). `test/settings-session.test.mjs` runs a
  real shell that tries to read, write and delete both.
- **No new door into a session.** A change reaches a running session only
  through its existing private control socket (0600, in the 0700 state directory,
  no TCP listener) and the dashboard's loopback server, with every rule the
  [dashboard](dashboard.md#security) already has: signed cookie plus derived
  header secret, Host and Origin checks, bounded JSON bodies. The two new routes
  are `GET`/`POST …/control/settings` (forwarded) and `POST …/defaults` (handled
  by the dashboard process itself, which runs as you outside any session).
- **Closed vocabulary.** A setting name must be in the registry and a value must
  be one of its values, checked by the page, the dashboard, the session and the
  stores, each on its own. The dashboard rebuilds a session's answer from the
  registry's own labels and sentences, so a session cannot put words in the page.
  A project default is written for the project of the named session, never for a
  typed path.
- **Loosening needs a confirmation, every time.** `network open`, `git commit`,
  `env passthrough` and `overloadGuard off` carry a sentence, and the request is
  refused unless it carries exactly that sentence back, whether it sets the
  session's value or a default.
- **Git commit mode is never a default.** It can be chosen for one session or
  with `--git commit`, and is refused as a global or project default (as
  `vajra config` has always refused to set it): a default reaches sessions nobody
  is watching.
- **A defaults store that cannot be read refuses the start.** Running with
  settings that may differ from the ones you chose would be a silent fallback.
  A stored row the registry no longer accepts (a newer or hand-edited database)
  is ignored with a warning at the start, never applied.
- **A value the next start would refuse is refused now.** Git commit mode in a
  folder with no `.git` is rejected when you choose it, and the choice is not kept.
- **Startup says it.** A default that loosens something prints a warning at the
  start naming the layer it came from.
- **One control per setting.** While a session holds its own Git or network
  choice, the older Git and network-mode controls refuse to edit the same setting
  (`… is set for this session in the Settings tab`) instead of disagreeing.

## Decisions for the developer

These were made conservatively so the work could land; each is easy to change.

1. **Git commit mode cannot be a stored default** (global or project). It follows
   the existing "hand-written on purpose" rule for the configuration file.
2. **Overload protection can be turned off per session in the Settings tab**,
   behind a confirmation. Until now only `--no-overload-guard` or your own
   configuration could turn it off ("a policy file or dashboard edit cannot").
   The Settings tab is you choosing, not a policy, so it is allowed; say if you
   would rather keep it flag-and-configuration only.
3. **Defaults are re-read at each restart.** A running session picks up a changed
   default at its next restart, shown as pending. The alternative is to freeze
   defaults for a session's whole life.
4. **The session layer beats typed flags.** `--git commit` can be set back to
   `read-only` in the Settings tab (the older Git control refused that).
5. **A session's choices are not carried by `--permissions-from`**, which reuses
   only path grants.
6. **The clipboard broker's own flags** (`--clipboard-images` and `--no-clipboard-images`) are the `clipboardImages` setting's flags, so a default can turn the broker on for every new session.
7. **The public site** (`site/`) has not been updated for this page.
