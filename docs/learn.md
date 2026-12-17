# Learning file rights (`--learn`)

A strict policy often fails on the first run: the build cannot write its output
folder. `--learn` runs your command, records the paths it **tried** to use
outside its rights, and proposes the rules that would allow them.

```bash
vajra run --learn -- make test
vajra --learn claude -p "fix the tests"      # flag goes before the agent name
vajra run --learn --learn-write --agent claude -- claude -p "fix the tests"
```

**On this page:** [It never loosens](#learning-never-loosens-the-run) ·
[The report](#what-the-report-contains) ·
[How rules are made](#how-attempts-become-rules) ·
[Secrets](#secrets-are-touched-never-proposed) · [Limits](#limitations)

## Learning never loosens the run

The run is confined **exactly** as without `--learn`. Refused operations stay
refused, and the output is not written. A warning says so at the start and in
the report.

A "permissive" learning pass was rejected: it would let the command reach things
it must not see during the very run meant to decide whether it should. So
proposals come from **attempts, not results**. That makes them noisier (a tool
may probe several places and need one), so the rules are conservative and nothing
is written unless you ask.

- Full tracing, reads included, is forced on, even headless or with
  `--no-trace`.
- Recording stops at 200,000 events, and the report says if it did.
- A path the run never touched is not listed.
- The exit code is the command's own.

## What the report contains

Printed on stderr:

| Section | What is in it |
|---------|---------------|
| **Proposed rights** | `paths` rules (and `default.create` for new root names), each with the paths, operations and counts. Each is checked by the real policy loader; one it refuses is moved below with the reason |
| **Touched, not proposed** | Secrets and other agents' state the command went near |
| **Outside the project** | Cannot be in a session policy file. Add a [grant](user-config.md#grants-outside-the-project) yourself if needed. System paths and `/tmp` are not listed |

**Writing them.** `--learn-write` writes a compatibility `.vajra.json` for
legacy export; a checkout `.vajra.json` is not read at launch, so pass the
written file with `--policy <path>` for one run (or move the rights into your
running session in the dashboard). Otherwise a terminal asks
`Write these rights to .vajra.json? [y/N]`, and a pipe never does. The old file
is kept, so `vajra undo` reverts it. With no file yet, the result starts from the
policy that ran, so nothing you relied on is lost.

## How attempts become rules

| Situation | Proposal |
|-----------|----------|
| Already allowed | Nothing |
| New file | `write` or `create` on its folder |
| Changed existing file | `write` on the file, or on the folder if two or more changed |
| Removed | `delete` on the folder |
| Renamed | Both sides |
| Inside a known output folder (`dist/`, `build/`, `node_modules/`, …) | The folder, so hundreds of files become one rule |
| Folder does not exist yet | The nearest existing parent (run again later to narrow it) |

**Never proposed:** write or delete on the root (only `create`), your home, `/`,
`.git/`, `.vajra.json`, and anything hidden with `read: false` (unhiding is a
deliberate hand edit). Rules must name real, existing paths, not links.

## Secrets are touched, never proposed

However often a command tries:

- **Outside the project:** `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`,
  `~/.docker`, `~/.password-store`, `~/.config/gcloud`, keyrings, browser
  profiles, other agents' state, and key files (`id_rsa`, `*.pem`, `*.key`,
  `.netrc`).
- **Inside the project:** `.env` files (not the `.example` ones), `secrets/`
  folders and `*.pem`/`*.key` files.

Your real secrets were never in the sandbox, so reporting the attempt is all that
happens.

Only the command line turns learning on. A `"learn"` key is not a policy
key, so a policy file passed with `--policy` that contains one refuses the start
(125); a checkout `.vajra.json` is not read at launch in any case.

## Limitations

- Probing behaviour can produce proposals you should trim; use the counts.
- A program found through `PATH` needs no rule; executions come from the traced
  arguments.
- Symlinks are reported, not proposed.
- Only top-level output folders collapse by name; workspace members use the
  smallest enclosing folder.

See [activity-trace.md](activity-trace.md) for how tracing works.
