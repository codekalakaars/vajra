# Vajra desktop app

Confined agent terminals and the dashboard in one window, on Linux. It is a
window around the `vajra` command: every session is an ordinary `vajra`
session with the same confinement, and the command line keeps working on its
own, over SSH too.

Experimental.

## Install it

Needs Node 22.13 or later and `vajra` 0.0.2 or later installed
(`npm install -g @codekalakaars/vajra`; `vajra doctor` checks the machine).

There is a Debian package for x86_64, made for Ubuntu 24.04 and what is based on
it. None is published yet; [build it](#build-the-package), then:

```bash
sudo apt install ./dist-packages/vajra-desktop_*_amd64.deb   # remove: sudo apt remove vajra-desktop
```

**Vajra** then appears in the applications menu. The package does not update
itself: install a newer one over it.

## Run it from a checkout

```bash
cd desktop
npm ci --ignore-scripts
node node_modules/electron/install.js   # fetches Electron, checked against its checksums
npm start
```

The app finds `vajra` on your `PATH`, or on your login shell's `PATH`. To use
another one: `VAJRA_DESKTOP_VAJRA=$(command -v vajra-local) npm start`.

While working on the app, use `npm run dev` instead of `npm start`. Saving a file in
`src/views` loads it into the open window and sessions keep running, with their
screens cleared. Saving anything else in `src` starts the app again, asking first
if a session is running. Code that does not compile leaves the app as it was.

## Use it

Pick **Shell**, **Claude Code**, **OpenCode** or **Codex**, then the folder the
agent may work in. The terminal runs `vajra --stop-with-parent <agent>` there,
and the dashboard on the right is served by the app's own `vajra ui --new`,
which saves its sign-in token nowhere. Closing a tab or the app ends its
sessions. If the app is killed, that dashboard closes itself after ten idle
minutes.

A folder that overlaps the app, or the Vajra it runs, is refused, because an agent
there could change what runs outside the sandbox.

| Key | Does |
|---|---|
| `Ctrl+Shift+C` | Copy the selection |
| `Ctrl+Shift+V`, `Shift+Insert` | Paste; several lines are confirmed first |
| `Ctrl+V` | Goes to the program, which is how agents read a copied image, in a session with clipboard images on |

Middle-click paste is turned off. With `vajra` 0.0.2, sessions the app starts have
clipboard images off, because there they would be on without asking.

The app has no start options yet: for flags such as `--allow-edit` or
`--delegate`, start that session from a terminal. It appears in the app's
dashboard like any other.

## What separates the parts

Each terminal is its own sandboxed web view that can only send keys, receive
output and report its size. It has no Node, no network and no way to the
dashboard view, where rules are changed and requests approved. What a program
prints cannot write the clipboard, open a link or name a tab. Should such a view be
taken over by a flaw in the terminal library, it could still send keys to its own
session and replace what is on the clipboard after you press a key in it. A flaw in
the window engine as well could open more, network connections included.

As with the dashboard in a browser, other programs running as you, outside
Vajra, can still act as you.

## Build the package

```bash
npm run package
```

It writes `dist-packages/vajra-desktop_<version>_amd64.deb`. The build sets every
file's mode itself and refuses to leave a package with a file others could change,
because a checkout on a drive without Unix permissions would otherwise install one.
There is no AppImage: on Ubuntu 24.04 and later one fails to start or runs without
the window engine's sandbox.

## Test it

```bash
npm test                                             # no window
VAJRA_DESKTOP_VAJRA=$(command -v vajra) npm run smoke  # real window and sandbox, no display needed
VAJRA_DESKTOP_VAJRA=$(command -v vajra) node test/smoke/packaged.mjs dist-packages/*.deb   # the built package, not installed
```
