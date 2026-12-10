# Build output folders and deletion

## Result

A folder rule such as `"dist/": {"write": true, "delete": true}` lets a build tool remove entries inside `dist`, including nested entries, but it does not let the tool remove the `dist` directory itself. Removing a directory entry needs `REMOVE_DIR` on its parent (`.`), and project-root `delete` is refused because that would let the shell delete `.vajra.json` and every other root entry. A tool that clears the folder's contents and leaves the folder works. A tool that removes the output directory and recreates it does not.

In the full shell, bubblewrap adds a second obstacle: writable project directories are bind mounts. Removing the mount point from its parent fails at the VFS/mount layer. The same operation under the guard-only harness has no bubblewrap mounts, and Landlock denies removal because the project root does not have `REMOVE_DIR`.

## Experiments

Experiments ran on Linux `6.8.0-136-generic`, Node `v24.16.0`, bubblewrap `0.9.0`, Vajra's native Landlock ABI 4. Bubblewrap worked on this machine. The test projects and their output files were made under one `mktemp -d` directory. For the `dist` rows, the policy was:

```json
{"version":1,"paths":{"dist/":{"write":true,"delete":true}}}
```

The guard-only rows used `node packages/vajra/test/support/guard-cli.mjs guard -q -d "$project" -- sh -c '<command>'`; these apply Landlock and seccomp but do not invoke bubblewrap. Full-shell rows used `node packages/vajra/dist/cli/index.js --no-browser` with the command piped to its shell. Errors below are the exact command error text (shell prompt/control page text omitted).

| Command | Guard-only result / exact error | Full `vajra` shell result / exact error | Layer and reason |
|---|---|---|---|
| `rm -rf dist` | Exit 1; `rm: cannot remove 'dist': Permission denied` | Exit 1; `rm: cannot remove 'dist': Read-only file system` | Guard-only: Landlock denies `REMOVE_DIR` on project root. Full shell: VFS rejects unlinking the bubblewrap bind mount from its read-only parent; the root's Landlock denial also applies. |
| `rm -rf dist/*` | Exit 0; `dist` remains and `.dot` remains, because shell `*` omits dot names | Same | Children are removable under `dist`'s Landlock delete grant; no attempt to remove the directory. |
| `rm -rf dist/.[!.]* dist/*` | Exit 0; `dist` remains empty | Same | Landlock allows removal of direct children, hidden and visible. Folder remains. |
| `npx --offline rimraf dist` | Not run as a deletion experiment: `rimraf` is not cached. Probe error: `npm error code ENOTCACHED` and `npm error request to https://registry.npmjs.org/rimraf failed: cache mode is 'only-if-cached' but no cached response is available.` | Skipped | No evidence about `rimraf` itself on this machine. |
| `node -e "require('fs').rmSync('dist',{recursive:true})"` | Exit 1; Node reports `Error: EACCES, Permission denied: dist 'dist'` (`errno: 13`, `syscall: 'rm'`) | Exit 1; Node reports `Error: , Unknown error: Read-only file system 'dist'` (`errno: -4094`, `syscall: 'rm'`) | Guard-only: Landlock denial. Full shell: bubblewrap mount/VFS denial of mount-point removal, surfaced by Node as an unknown error. |
| `mkdir dist`, when `dist` is absent and root has no `create` | Exit 1; `mkdir: cannot create directory ‘dist’: Permission denied` | Exit 1; `mkdir: cannot create directory ‘dist’: Read-only file system` | Guard-only: Landlock denies `MAKE_DIR` on root. Full shell: root's read-only view denies it (and Landlock has no create grant). |
| `mkdir dist`, when `dist` is absent and `"default":{"create":true}` | Guard-only refuses before running: `vajra: .vajra.json has "create" rules, which need the shell's read-only view of the existing files, and this command is not running in it. Start it with \`vajra\`` | Exit 0; directory created | The guard-only refusal is an explicit safety check: root `create` needs bubblewrap to pin existing root names read-only. In the shell, root Landlock create is granted and bubblewrap's root view allows a new name. An attempted `echo hacked > .vajra.json` returned `/bin/bash: line 1: .vajra.json: Read-only file system`; the policy file stayed unchanged. |
| `rm -rf target` (the filesystem part of `cargo clean`) | Exit 1; `rm: cannot remove 'target/x': Permission denied` | Exit 1; `rm: cannot remove 'target/x': Read-only file system` | `target` is in `NOT_WALKED`: it gets no project per-path write/delete policy. The read-only guard/view mount prevents cargo-clean-like removal. Actual `cargo clean` was not run; this shell equivalent establishes the filesystem operation only. (Since this was measured, a rule on the `target/` folder itself is accepted, and with `write` and `delete` its contents can be removed.) |

Also, a policy path explicitly naming `dist/` cannot be loaded when `dist` is absent: named rules must match an existing path at startup. This is a policy validation refusal, before Landlock or bubblewrap. `default.create` is the tested way to create a new root entry while preserving existing root files via the shell view.

The exact build and runtime commands used were:

```sh
pnpm --filter @codekalakaars/vajra build
bwrap --version
bwrap --ro-bind / / -- true
node packages/vajra/dist/cli/index.js doctor
node packages/vajra/test/support/guard-cli.mjs guard -q -d "$project" -- sh -c 'rm -rf dist'
node packages/vajra/test/support/guard-cli.mjs guard -q -d "$project" -- sh -c 'rm -rf dist/*'
node packages/vajra/test/support/guard-cli.mjs guard -q -d "$project" -- sh -c 'rm -rf dist/.[!.]* dist/*'
node packages/vajra/test/support/guard-cli.mjs guard -q -d "$project" -- sh -c 'npx --offline rimraf dist'
node packages/vajra/test/support/guard-cli.mjs guard -q -d "$project" -- sh -c 'node -e "require('\''fs'\'').rmSync('\''dist'\'',{recursive:true})"'
node packages/vajra/test/support/guard-cli.mjs guard -q -d "$project" -- sh -c 'mkdir dist'
node packages/vajra/test/support/guard-cli.mjs guard -q -d "$project" -- sh -c 'rm -rf target'
```

For full-shell experiments, each project received its policy/files first, then the corresponding command was supplied as input to:

```sh
node packages/vajra/dist/cli/index.js --no-browser
```

with `SHELL=/bin/bash`, followed by `echo RESULT:$?; exit`. The full-shell run was performed for folder deletion, visible and hidden child clearing, `fs.rmSync`, root-create `mkdir` plus the policy-file write check, no-create `mkdir`, and the `target` removal equivalent. `rimraf` was not run in the full shell because the offline package was absent.

These runs predate the removal right of `create` folders. With `"default": { "create": true }` and a rule that lacks `delete`, such as one for `package.json`, removing a nested folder inside `dist/` fails today; see "Known bug" in [project-policy.md](project-policy.md#what-each-right-means).

## Options and security costs

### A. Clear contents without removing the output folder

Developers can configure build commands to clear children, for example `rm -rf dist/.[!.]* dist/*`, and keep the named directory. A project-specific wrapper/shim could translate a tool's cleanup operation into child removal, but intercepting every form is brittle: shell `rm`, Node `fs.rmSync`, `rimraf`, and native tools such as Cargo use different paths.

- **Policy protected:** Yes, with the existing folder rule; root delete remains denied.
- **What may be removed/replaced:** Entries under the granted output folder, as today. The folder itself, project root siblings, and `.vajra.json` remain protected.
- **Developer change:** Change build scripts or use a tool-specific cleanup setting/wrapper that empties contents and retains the directory. A generic reliable shim would need per-tool support.

### B. Grant root `create` and allow deletion of named output folders only

Landlock cannot express “allow `REMOVE_DIR` for this named child of the project root, but deny it for every other child.” A root `REMOVE_DIR` grant is inherited beneath root and would also allow removal of other root entries; it cannot encode a name allowlist. A read-write bind mount does not solve this: its directory mount point still cannot be unmounted or unlinked by the confined process, and the project parent is read-only. Pre-creating the output path as a new bind or tmpfs mount has the same mount-point property. Making the project root writable in the view would require separately protecting its existing names and would still not give Landlock a named-directory delete rule.

- **Policy protected:** Not with a root Landlock delete grant alone. It would allow deletion of `.vajra.json` unless the view separately pins that file read-only. Even with that view protection, the kernel right is broader than the declared output path.
- **What may be removed/replaced:** Root-level files and directories and descendants within the granted root subtree would be eligible for deletion under Landlock. Bubblewrap read-only mounts could protect the existing names, but newly created names could be removed and view complexity would grow. A root create grant itself is usable today only because the view pins every existing root entry read-only.
- **Developer change:** None if implemented in Vajra; Vajra would need a new view design and still could not claim the deletion grant is limited to named output paths. This is too broad to recommend.

### C. Pre-create declared output folders at shell start and require them to remain

Vajra could recognize declared output folders and ensure they exist before building the view. Tools must empty them rather than remove them. This makes a missing output folder usable at startup but does not make remove-and-recreate build tools work.

- **Policy protected:** Yes, if the folder stays writable/deletable while root `delete` remains false; the existing shell view keeps the policy file read-only.
- **What may be removed/replaced:** Only the folder's contents, according to the configured rights. The folder name and root siblings remain protected.
- **Developer change:** Set tool options/scripts to empty output contents in place. Vajra code would need to decide which missing output directories to create, create them before policy resolution/view planning, validate paths and symlinks, and document the retained-directory contract.

### D. Give the output a separate replaceable parent

A project can place generated artifacts under an already writable/deletable parent (for example `build/` with `dist/` inside it) and grant delete to that parent. This makes removing/recreating `dist/` possible because the directory entry is inside the granted parent rather than the project root. It is enforceable by current Landlock and bubblewrap behavior, but grants deletion over all direct children of that parent, not only `dist`.

- **Policy protected:** Yes if the parent is a project subdirectory and root delete stays denied; `.vajra.json` remains outside it.
- **What may be removed/replaced:** All direct entries in the granted parent, including unrelated files or directories placed there; any writable/deletable descendants too.
- **Developer change:** Relocate outputs beneath a dedicated, disposable parent and ensure no valuable files share it; grant that parent `write` and `delete`. Build tools can then remove/recreate the inner output directory without a Vajra exception.

## Recommendation

Use **C as Vajra's supported contract**, and document that a declared output folder remains present and build tools must clear its contents. It preserves the strong root boundary and policy-file protection, and the existing rights already enforce the intended contents-only operation. A wrapper that claims to transparently support every cleanup implementation would need to intercept shell, JavaScript, and native operations and would be difficult to make complete. For a project where changing the tool is impractical, option D is a viable project-level workaround if the disposable parent contains no unrelated data.

`vajra init --create-output-dirs` already implements the first part of C: it creates common missing output folders for the detected ecosystem before writing the policy, so a folder such as `dist/` can have a rule. It does not clean the folder automatically, and it does not make remove-and-recreate tools work. The remaining code changes for C, without implementing them here, are:

1. In `packages/vajra/src/guard/project-policy.ts`, represent and validate a declaration for output folders separately from ordinary existing-path policy rules, because an output folder may be absent at startup. Do not turn it into root delete.
2. In `packages/vajra/src/cli/shell.ts`, create an absent declared directory before loading the final policy and building the view, rejecting symlinks, non-directory collisions, and paths escaping the project. Existing output directories should be retained, not cleaned automatically.
3. In `packages/vajra/src/view/plan.ts`, ensure declared output directories receive the same writable bind and Landlock permissions as existing output folders after creation; keep project root and policy file protections unchanged.
4. In `packages/vajra/src/session/notice.ts` and the control/policy documentation, state plainly that the folder remains and tools must clear its contents. Add focused tests under `packages/vajra/test/` for a missing output directory, a pre-existing one, and rejection of a root/policy-file deletion attempt.

The existing implementation was inspected; no source or test files were changed. The proposed declarations, validation changes, and tests above are design recommendations, not verified behavior.
