# Vajra desktop app

Confined agent terminals and the dashboard in one window, on Linux. It is a
window around the `vajra` command: every session is an ordinary `vajra`
session with the same confinement, and the command line keeps working on its
own, over SSH too.

Experimental.

## Install it

Needs Node 22.13 or later and `vajra` 0.0.3 or later installed
(`npm install -g @codekalakaars/vajra`; `vajra doctor` checks the machine).

The app is one file for x86_64, an AppImage. None is published yet;
[build it](#build-the-package). Put it in a folder of your own that no agent works
in, such as `~/Applications`, and start it:

```bash
chmod +x Vajra-Desktop-*-x86_64.AppImage
./Vajra-Desktop-*-x86_64.AppImage
```

**Settings → This app** adds it to the applications menu, and takes it off again. To
remove the app, take it off the menu and delete the file.

**On Ubuntu 24.04 and later** the first start asks for one permission. Those systems
let only programs with an AppArmor profile sandbox their windows, and an AppImage
cannot bring its own. The app shows the profile, and **Allow** adds it with your
password. Without it the app does not start: it never runs with that sandbox off. The
profile names the place AppImages open in, so another program you run could imitate
that place and make user namespaces too, as any program may on most other systems.
Sessions confined by Vajra cannot. To take it back:

```bash
sudo apparmor_parser -R /etc/apparmor.d/vajra-desktop-appimage
sudo rm /etc/apparmor.d/vajra-desktop-appimage
```

### Updates

The AppImage updates itself. Shortly after it starts and every six hours it asks
`vajra.sh` which version is newest, sending nothing about you or your projects,
downloads a newer one from GitHub and puts it in place of its own file. Your sessions
keep running; the next start, or **Restart to update** on the bar, uses the new
version. An update is only taken when it is newer than what you have, comes from Vajra's
own releases on GitHub, and has the SHA-512 checksum `vajra.sh` lists for it. Updates are
not signed yet: the checksum catches a damaged or swapped download, but not someone who
controls both Vajra's website and its GitHub account. The file must be in a folder you can
write.

Turn it off with **Update automatically** in **Settings → This app**. The app then only
says when there is a newer version, and you choose when to download it.

A Debian package can be built too. It does not update itself.

## Run it from a checkout

```bash
cd desktop
npm ci --ignore-scripts
node node_modules/electron/install.js   # fetches Electron, checked against its checksums
npm start
```

The app finds `vajra` on your `PATH`, or on your login shell's `PATH`. To use
another one: `VAJRA_DESKTOP_VAJRA=$(command -v vajra-local) npm start`.

To work on the app or on Vajra itself, use `npm run dev` instead of `npm start`, after
`pnpm install` at the top of the checkout. It needs Rust, builds this checkout's
Vajra, runs the app with it, and follows the source of both:

| Saved | What happens |
|---|---|
| `desktop/src/views` | Loaded into the open window. Sessions keep running, with their screens cleared. |
| the rest of `desktop/src` | The app starts again, asking first if a session is running. |
| `packages/*/src` | Vajra is built again and the app's dashboard restarts. New sessions use it; a running one does once you restart it. |

Code that does not compile leaves the last good build in use. The checkout's Vajra
shares its settings and history with an installed one. With `VAJRA_DESKTOP_VAJRA`
set, that Vajra is used and not followed.

## Use it

**Open project** and pick a folder. The first time, its setup page opens; it stays in
the sidebar, and the app opens on the last one next time. On the project's page, start
**Shell**, **Claude Code**, **OpenCode** or **Codex**: the terminal runs
`vajra --stop-with-parent <agent>` there. The tabs are the current project's terminals.

Under the project are its sessions, those still running first, including the ones
started from a terminal. Click the project again for its page with the whole history,
or a past session to see in the dashboard what it did. The history is Vajra's own
record: the app sees the 100 newest sessions of all projects together, and Vajra
deletes old records (`vajra activity prune`). **×** takes a project off the list; its
files and history stay, and its setup is forgotten. Folders where Vajra only ran from
a terminal are folded at the end of the list.

The setup page covers what agents may change, ports and the project's own settings.
Each file and folder can be **Read only**, **Edit** or **Hidden**; a folder further
inside can be picked too, and files Vajra takes for secrets are always hidden. Ports
work in both directions: servers agents run that open in your browser, and servers on
this machine that agents may reach. The project's settings are saved by Vajra and
count on the command line too.

Vajra keeps rights on files for one session only, so the app remembers the setup and
passes it as flags (`--allow-edit`, `--deny-read`, `--publish`, `--allow-loopback`) at
each start. A session started from a terminal does not get them. A running session
keeps what it started with. After the first time, **Configure** on the project's page
opens the setup page again. Where the project has Git, the project's page also has a
box to let the next session commit to Git; it is ticked for one session at a time,
because Vajra never keeps it on.

The dashboard on the right shows the selected session. It is served by the app's own
`vajra ui --new`, which saves its sign-in token nowhere. The app hides its list of
sessions, and with it the search and **Remove all**; those are in `vajra ui`. Closing
a tab or the app ends its sessions. If the app is killed, that dashboard closes itself
after ten idle minutes.

A project whose folder has since become a link to another place is not started,
because an agent in a folder above it could have done that.

A folder that overlaps the app, or the Vajra it runs, is refused, because an agent
there could change what runs outside the sandbox.

| Key | Does |
|---|---|
| `Ctrl+Shift+C` | Copy the selection |
| `Ctrl+Shift+V`, `Shift+Insert` | Paste; several lines are confirmed first |
| `Ctrl+V` | Goes to the program, which is how agents read a copied image, in a session with clipboard images on |

Middle-click paste is turned off.

These are the app's start options: file rights, ports, the project's own settings and
the Git commit box. For other flags, such as `--delegate` with a file, start that
session from a terminal. It appears in the app's dashboard like any other.

## Settings

**Settings** on the bar covers what the app works with:

- **Vajra and agents**: the version of `vajra`, Claude Code, Codex and OpenCode on this
  machine, whether npm lists a newer one, and buttons to install, update and sign in.
  Each button shows its command and the program behind it first. A program inside a
  folder that agents work in, or may write by your configuration, is never used, and counts as not installed. Installing and updating run outside the
  sandbox, with their progress and result beside the tool. **Show details** shows
  what the command printed, and **Try again** retries a failure. Signing in runs in a
  tab of its own. A copy npm, pnpm, bun, yarn, Volta, Homebrew or mise installed is
  updated with that manager; other copies use their own updater; Nix and places only
  an administrator can write show the command instead. **Update all** asks once for
  every command, and leaves Vajra out while a session is running. For OpenCode
  it names the connected providers. The arrow on a row shows the rest, one line for each
  thing, with how it stands and what it is for: **Your own sign-in**, used when you start
  that agent yourself (for OpenCode, **AI providers**), **Show in projects**, which
  leaves the agent out of the start buttons when it is off, and where the tool is
  installed. Codex also has **Sign-in for Codex helpers**. Each row has a sign: green is
  fine, yellow needs you, red failed, and grey is not set up or cannot be told.
  The Settings button shows how many tools are outdated.
- **Helpers**: which agents may help Claude Code, OpenCode and Codex, with what, and how
  much a day. It is the dashboard's own Helpers page, shown here. With a ChatGPT
  account, all Codex helpers share one sign-in, apart from your own. It is only needed
  when other agents hand tasks to Codex: open the arrow on the Codex row above and choose
  **Set up Codex helpers**.
- **Defaults for new sessions**: the same as `vajra settings set … --global`, for
  every project and the command line too. A value that loosens sessions is asked
  about first, and stays marked yellow with what it gives up.

The app checks for newer versions once shortly after it starts, and opening the
settings asks `registry.npmjs.org`, at most once an hour, by package name only.

## What separates the parts

Each terminal is its own sandboxed web view that can only send keys, receive
output and report its size. It has no Node, no network and no way to the
dashboard view, where rules are changed and requests approved. What a program
prints cannot write the clipboard, open a link or name a tab. Should such a view be
taken over by a flaw in the terminal library, it could still send keys to its own
session and replace what is on the clipboard after you press a key in it. A flaw in
the window engine as well could open more, network connections included.

The app keeps your projects and what you allowed in them beside Vajra's records
(`~/.local/state/vajra/desktop`), which no session can reach. A session starts in the
folder that was checked, even if its path leads elsewhere a moment later.

As with the dashboard in a browser, other programs running as you, outside
Vajra, can still act as you.

The app will not work in a folder that holds its own file or its entry in the
applications menu. Before each session it starts, it asks Vajra whether any agent could
change one of them, and starts nothing if so. A session you start from a terminal is not
checked for this.

## Build the package

```bash
npm run package
```

It writes `dist-packages/Vajra-Desktop-<version>-x86_64.AppImage`, and
`npm run package -- deb` a Debian package. The build sets every file's mode itself and
refuses to leave a package with a file in it that others could change, because a checkout
on a drive without Unix permissions would otherwise install one. On such a drive the
package itself stays open to others, and the build says so: copy it to your home folder
before you use it. It needs `unsquashfs` (`squashfs-tools`).

The AppImage starts through `assets/AppRun`, not electron-builder's own launcher, which
turns the window engine's sandbox off where it is restricted.

## Release an update

For each release:

1. Raise `version` in `package.json` and `package-lock.json`, run `npm test` and `npm run smoke`, then `npm run package`.
2. Check that very file with `test/smoke/packaged.mjs` (below), and start it once by hand.
3. `node scripts/release-update.mjs checksum dist-packages/Vajra-Desktop-X.Y.Z-x86_64.AppImage` writes `latest.json` beside it. It looks inside the file, and refuses one of another version.
4. Put the AppImage on a GitHub release tagged `desktop-vX.Y.Z`, not marked as the latest release: that is the command line's.
5. Copy `latest.json` to `site/public/desktop/latest.json` and merge it to `main`. Installed copies then find it, so do this last.

The website only ever holds `latest.json`; the AppImage is too large for it.

### Sign updates, later

With a key in `update.json`, a build takes only signed updates. Copies from before it
still take the first signed version, so nobody has to install again. Each one insists on
signatures from the moment it is restarted into that version.

Make two pairs: one for every release, and one kept offline that replaces it if it is
lost or stolen. Each has its own passphrase, made by a password manager. Keep the private
files away from any folder an agent can read: whoever has one and its passphrase, and can
change `latest.json`, can give every user of the app a new version.

```bash
node scripts/release-update.mjs key <file for the private half>   # adds the public half to update.json; commit that
```

From then on step 3 is `node scripts/release-update.mjs sign <AppImage> <private file>`,
and `checksum` refuses. If the everyday key is stolen: secure the website and GitHub, make
a new pair, take the stolen key out of `update.json`, and release a new version signed
with the offline key. Without an offline key every copy has to be installed again by hand
once the only key is lost.

## Test it

```bash
npm test                                             # no window
VAJRA_DESKTOP_VAJRA=$(command -v vajra) npm run smoke  # real window and sandbox, no display needed
VAJRA_DESKTOP_VAJRA=$(command -v vajra) node test/smoke/packaged.mjs dist-packages/Vajra-Desktop-X.Y.Z-x86_64.AppImage   # the built package; a .deb too, not installed
```
