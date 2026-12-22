# Command rules

An agent in a Vajra session runs commands freely. A short list of rules refuses
the ones you did not intend, and says why.

**On this page:** [What is refused](#what-is-refused-at-first) ·
[Writing a rule](#writing-a-rule) · [Where rules come from](#where-rules-come-from) ·
[What a rule is worth](#what-a-rule-is-worth) · [Checking a command](#checking-a-command)

## What is refused at first

Commands whose effect leaves your machine and cannot be taken back:

| Kind | Commands |
|------|----------|
| Publishing | `npm publish`, `npm unpublish`, `npm deprecate`, `pnpm publish`, `yarn publish`, `yarn npm publish`, `bun publish`, `cargo publish`, `cargo yank`, `gem push`, `gem yank`, `twine upload`, `uv publish`, `poetry publish`, `docker push` |
| Infrastructure | `terraform apply`, `terraform destroy`, `tofu apply`, `tofu destroy`, `pulumi up`, `pulumi destroy`, `kubectl delete`, `helm uninstall` |
| GitHub | `gh repo delete`, `gh release delete` |

`npm publish --dry-run`, `pnpm publish --dry-run` and `cargo publish --dry-run`
run, unless another word on the line could turn the dry run off (`false`,
`--no-dry-run`, `--dry-run=...`); then the command is refused. An npm dry run
still runs the package's own scripts, such as `prepublishOnly` and `publish`.
Git is not in the list, because [Git access](git-access.md) and the
[network policy](network-policy.md) already decide what a push can do.

The agent is told the rules when it starts, and that it may run everything else
without asking. A refused command does not start, exits 1 and prints the rule,
where it came from and how to allow it.

## Writing a rule

A rule is a program, or a program and its first words:

| Rule | Refuses | Does not refuse |
|------|---------|-----------------|
| `terraform` | Every use of `terraform` | `terraform-docs` |
| `npm publish` | `npm publish --tag beta`, `npm --registry <url> publish` | `npm run publish` |
| `git push --force` | `git push origin main --force` | `git push --force-with-lease`, `git commit -m push` |

- An option in a rule may be anywhere among the arguments. Write `git push -f`
  as well if you want the short form; `-fu` is not taken apart.
- When several rules match, the one with more words decides, so you can block
  `terraform` and allow `terraform plan`. A block wins between rules of the same
  length.
- An option in an `allow` rule must be typed exactly, with no value.
- Programs differ in which options take a value. When Vajra does not know, it
  refuses: `npm --some-option run publish` is stopped by `npm publish`, although
  it may be a script. Put the option after the command to avoid this.
- A command built into the shell (`kill`, `echo`, `test`) cannot be named: the
  shell runs it without starting a program.
- Rules are plain words: no wildcards, quotes or paths. `sh`, `bash`, `node`,
  `cat` and `env` cannot be named, because the session needs them.

## Where rules come from

Each layer adds to the one before it, and the last one to name a rule decides
it. To undo a rule, allow the same words. Blocking a program also ends what an
earlier layer allowed within it: `npm` blocked in your configuration does not
keep the built-in `npm publish --dry-run`.

1. The built-in list.
2. [Your configuration](user-config.md), the default section and then the agent's:

   ```bash
   vajra config set default commands.block "docker push"
   vajra config set claude commands.allow "npm publish"
   ```

3. A policy file you name with `--policy`: `"commands": { "block": [...], "allow": [...] }`.
4. `--block-command <rule>` and `--allow-command <rule>`, for one session.

A `.vajra.json` in a checkout has no say unless you name it with `--policy`. The
rules in force are kept in the session's permission record
(`vajra session permissions`). A change reaches a running session at its next
restart.

## What a rule is worth

The two kinds of rule are not equally strong.

- **A program alone** (`terraform`) is refused by name and by the full path of
  each copy your `PATH` leads to when the session starts: the refusal is mounted read-only over the installed
  file, and the shell cannot remove it. It covers those files, not the program's
  abilities. Only files that can be run are covered. A copy somewhere else, inside the project, or a hard link under
  another name still runs. If the file is shared with a program you did not
  block (`halt` is `systemctl`), only the name is refused, and Vajra says so at
  the start.
- **A program with words** (`npm publish`), or a program with an allowed use, is
  checked by a script found first on `PATH`. It stops mistakes, not an agent that
  means to get round it: the full path, another tool or a few lines of code do
  the same thing. Unusual spellings, such as an option that takes a value
  followed directly by another option, can also get past it. A program that is installed during the session is not checked.

What holds against a determined agent is what the command would need: files, the
[network policy](network-policy.md), [Git access](git-access.md) and which
credentials are visible. Keep a registry off the allowlist, or its token out of
the session, if publishing must be impossible.

`sudo`, `su`, `mount`, `unshare` and similar are always refused with a message
(`mount` may still list the mounts, unless you block it).
The kernel layers are what stop them, also when they are started by full path.

## Checking a command

```bash
vajra why --command "npm publish --tag beta"
```

says whether a rule refuses it, which one, and how to allow it; exit 0 is allowed
and 1 is refused. It judges one plain command. A pipe, a variable or a wildcard
is a usage error, because its result is only known when it runs, and a command
that starts another (`xargs`, `make`) is judged by its own name. Without
`--session`, the answer uses the `PATH` of the terminal you ask from.

An allowed command that has rules appears twice in the
[activity record](activity.md): once for the check and once for the program.
