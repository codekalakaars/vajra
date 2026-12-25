# Vajra desktop app

Confined agent terminals and the dashboard in one window, on Linux. It is a
window around the `vajra` command: every session is an ordinary `vajra`
session with the same confinement, and the command line keeps working on its
own, over SSH too.

Experimental. It is not packaged yet; run it from a checkout.

## Run it

Needs Node 22.13 or later and `vajra` 0.0.2 or later installed
(`npm install -g @codekalakaars/vajra`; `vajra doctor` checks the machine).

```bash
cd desktop
npm ci --ignore-scripts
node node_modules/electron/install.js   # fetches Electron, checked against its checksums
npm start
```

The app finds `vajra` on your `PATH`, or on your login shell's `PATH`. To use
another one: `VAJRA_DESKTOP_VAJRA=$(command -v vajra-local) npm start`.

## Use it

Pick **Shell**, **Claude Code**, **OpenCode** or **Codex**, then the folder the
agent may work in. The terminal runs `vajra --stop-with-parent <agent>` there,
and the dashboard on the right is served by the app's own `vajra ui --new`,
which saves its sign-in token nowhere. Closing a tab or the app ends its
sessions. If the app is killed, that dashboard closes itself after ten idle
minutes.

A folder that overlaps the app itself is refused, because an agent there could
change what the app runs.

| Key | Does |
|---|---|
| `Ctrl+Shift+C` | Copy the selection |
| `Ctrl+Shift+V`, `Shift+Insert` | Paste; several lines are confirmed first |
| `Ctrl+V` | Goes to the program, which is how agents read a copied image |

Middle-click paste is turned off.

The app has no start options yet: for flags such as `--allow-edit` or
`--delegate`, start that session from a terminal. It appears in the app's
dashboard like any other.

## What separates the parts

Each terminal is its own sandboxed web view that can only send keys, receive
output and report its size. It has no Node, no network and no way to the
dashboard view, where rules are changed and requests approved. What a program
prints cannot write the clipboard, open a link or name a tab.

As with the dashboard in a browser, other programs running as you, outside
Vajra, can still act as you.

## Test it

```bash
npm test                                             # no window
VAJRA_DESKTOP_VAJRA=$(command -v vajra) npm run smoke  # real window and sandbox, no display needed
```
