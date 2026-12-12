# Build output folders and deletion

## Result

With `"dist/": {"write": true, "delete": true}` a tool can remove everything
**inside** `dist`, but not `dist` itself.

| Tool behaviour | Works? |
|----------------|--------|
| Empties the folder and keeps it | Yes |
| Removes the folder and recreates it | No |

Removing `dist` needs delete rights on the project root, which is refused because
it would also allow deleting `.vajra.json`. In the full shell, `dist` is also a
mount point, which cannot be removed.

**What to do:** have your build clear the folder's contents
(`rm -rf dist/.[!.]* dist/*`), or move outputs under a disposable parent such as
`build/dist/` and grant that parent.

## Experiments

Linux `6.8.0-136-generic`, Node `v24.16.0`, bubblewrap `0.9.0`, Landlock ABI 4,
with the `dist/` rule above. "Guard only" runs Landlock and seccomp without
bubblewrap.

| Command | Guard only | Full `vajra` shell |
|---------|------------|--------------------|
| `rm -rf dist` | `Permission denied` | `Read-only file system` |
| `rm -rf dist/*` | Works; dot files remain | Same |
| `rm -rf dist/.[!.]* dist/*` | Works; folder left empty | Same |
| `node -e "fs.rmSync('dist',{recursive:true})"` | `EACCES` | `Unknown error: Read-only file system` |
| `mkdir dist` (missing, no root `create`) | `Permission denied` | `Read-only file system` |
| `mkdir dist` (root `create`) | Refuses to run without the view | Works; `.vajra.json` still read-only |
| `rm -rf target` (what `cargo clean` does) | `Permission denied` | `Read-only file system` (measured before a `target/` rule was accepted) |
| `npx --offline rimraf dist` | Not run: not cached | Skipped |

A rule naming a `dist/` that does not exist is refused at start.

These runs predate the removal right of `create` folders. With
`"default": { "create": true }` and a rule lacking `delete` (such as one for
`package.json`), removing a nested folder inside `dist/` was found to fail.

<details>
<summary>Commands used</summary>

```sh
pnpm --filter @codekalakaars/vajra build
bwrap --version
node packages/vajra/dist/cli/index.js doctor
# guard only:
node packages/vajra/test/support/guard-cli.mjs guard -q -d "$project" -- sh -c 'rm -rf dist'
# full shell, with SHELL=/bin/bash, the command piped in, then `echo RESULT:$?; exit`:
node packages/vajra/dist/cli/index.js --no-browser
```

</details>

## Options and security costs

| Option | Keeps the policy file safe | Lets tools remove `dist` | Cost |
|--------|---------------------------|--------------------------|------|
| **A.** Clear contents instead | Yes | No | Change build scripts; a generic wrapper would be brittle |
| **B.** Root `create` plus delete of named folders | **No** | Yes | Landlock cannot grant deletion of one named child, so it would cover the whole root. Not recommended |
| **C.** Pre-create declared output folders | Yes | No | Tools must empty, not remove |
| **D.** Put outputs under a disposable parent | Yes | Yes | Deletion covers everything in that parent |

## Recommendation

**C is the supported contract:** a declared output folder stays, and tools clear
its contents. It keeps the root boundary using rights that already exist. Where a
tool cannot be changed, use D with a parent that holds nothing else.

`vajra init --create-output-dirs` already creates the missing folders. The rest
of C is **not built**:

1. Declare output folders separately from ordinary rules in
   `guard/project-policy.ts`, without giving root delete.
2. In `cli/shell.ts`, create a missing one before planning the view, rejecting
   links and escaping paths.
3. In `view/plan.ts`, give it the same mount and rights as an existing one.
4. Say in the notice and docs that the folder stays; add tests.
