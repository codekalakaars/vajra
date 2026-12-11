# Coding agents

Vajra supports Claude Code, OpenCode, Codex and Google's Antigravity CLI directly. Each profile names only the directories that agent keeps its login, settings and history in, never a shared parent such as `~/.local`, `~/.config` or `~/.cache`.

`pi` is not a supported agent in this build: there is no `pi` profile in `guard/agents.ts` and no `vajra pi` command. Support for it was removed.

The profiles are in [`packages/vajra/src/guard/agents.ts`](../packages/vajra/src/guard/agents.ts). The tests in [`guard-agents.test.mjs`](../packages/vajra/test/guard-agents.test.mjs) and [`run-command.test.mjs`](../packages/vajra/test/run-command.test.mjs) assert the paths and the isolation described here.

## Direct form and shell form

`vajra claude`, `vajra opencode`, `vajra codex` and `vajra antigravity` start one agent directly; Antigravity's binary is `agy`, so `vajra agy` is the same command and starts `agy`. They grant only that agent's state; the other agents' directories are absent from the view with `ENOENT`, so one agent cannot read another's login.

`vajra run --agent <name> -- ...` and `vajra run -- <name> ...` do the same. `--agent` also takes a comma-separated list, `--agent claude,codex`, on `vajra run` and on the plain shell: exactly those agents' state, environment variables, launcher shims and default network hosts are granted, and the others' directories are absent. See [cli.md](cli.md) for how a command is matched to a profile.

The plain `vajra` shell is opened before an agent is chosen, and a process cannot be given more rights later, so it needs its scope decided at startup. With `--agent <list>` that scope is the list. With no `--agent` it is the agents installed on this machine — a binary on `PATH` (never one supplied by the project), or a state directory that already exists, the same detection `vajra doctor` reports — and when none is detected it falls back to every agent, so a first login still works. One agent granted can read only its own login; two or more granted can read each other's, and the shell says so, naming who is granted, who is not, and the `--agent` flag that changes it. A command started with `vajra run` gets no agent state unless its own basename is one of the four agents (`agy` for Antigravity) or `--agent` names some; a shell command is a plain command there. Use `--agent all` when a command really needs every agent's existing state: it grants them, prints the cross-agent warning, and creates nothing.

## What each profile grants

| Agent | Writable | Read-only | Overrides |
|-------|----------|-----------|-----------|
| `claude` | `~/.claude`, `~/.claude.json`, `~/.cache/claude-cli-nodejs` | its install directory, through `PATH` or the command's own directory | `CLAUDE_CONFIG_DIR` moves the config and removes `~/.claude` and `~/.claude.json` from the grant |
| `opencode` | `~/.local/share/opencode`, `~/.local/state/opencode`, `~/.cache/opencode` | `~/.config/opencode` | `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME` |
| `codex` | `~/.codex` | its install directory | `CODEX_HOME` |
| `antigravity` | `~/.gemini/antigravity-cli`, `~/.gemini/config/projects` | `~/.gemini/config`, `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.agents/skills` | `GEMINI_HOME` (absolute) moves the write grant to that directory and drops the two standalone ones; the read grant then names only `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.gemini/config/skills.json`, `~/.gemini/config/mcp_config.json`, `~/.gemini/skills`, `~/.gemini/antigravity/global_skills` and `~/.agents/skills` |

Each profile also declares its own environment variables in the same file (`env`): claude `ANTHROPIC_*` and `CLAUDE_*`, codex `OPENAI_*` and `CODEX_*`, opencode `OPENCODE_*` and `XDG_*`, antigravity `ANTIGRAVITY_*`, `AGY_*`, `GEMINI_*` (which covers `GEMINI_HOME`), `GOOGLE_*`, and the variables T3 Code's Antigravity driver sets per session (`BROWSER`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `PYTHONUNBUFFERED`, `ELECTRON_RUN_AS_NODE`, `SSH_CONNECTION`, `T3CODE_THREAD_ID`, `T3_ACP_MCP_*`), so the balanced filtered default does not strip that launch. In filtered env mode only the granted agents' variables are kept (a list keeps their union, `--agent all` keeps all four, `--agent none` keeps none, and a plain shell with no choice keeps its installed agents'); see [project-policy.md](project-policy.md). `--agent agy` is accepted as an alias for `--agent antigravity`, because `agy` is the binary's name, including inside a list.

Only paths that exist are granted; a missing directory is skipped. Set an override to an absolute path. A relative value is ignored for every override, so the default is used, and Vajra prints one line saying which variable it ignored and what it used instead (`vajra: ignoring relative CLAUDE_CONFIG_DIR; using ~/.claude`).

The OpenCode config directory is read-only, so the agent cannot edit its own settings or add plugins. A Claude install directory is read-only, so it cannot rewrite itself. Codex applies a sandbox of its own, which stacks inside this one.

The profile notes in the source record one operational detail: Claude would put a lock file and a temporary file for `~/.claude.json` in the home directory, which stays closed, so it updates the file in place; run one Claude session at a time.

### Antigravity: how its grants were verified, and the login gap

The Antigravity grants were measured, not remembered: `agy` was run outside Vajra under `strace -f -e trace=%file` (`--version`, and a one-word `-p` prompt; only path names were looked at), and the distinct paths opened, created and renamed under the home directory were listed. The run's session-state writes were only inside `~/.gemini/antigravity-cli` (conversations, brain transcripts, cache tmp-file-plus-rename writes, logs, updater state — including renames at that directory's own root, which is why the directory itself is the grant), and it read `~/.gemini/config` (writing only `config/projects/*.json`, by tmp-file-plus-rename inside that subfolder). The one other write attempt was the self-updater staging a replacement binary beside the install directory, which the view keeps read-only and the profile note records. No run opened the files at the root of `~/.gemini` (`oauth_creds.json`, `google_accounts.json`, `trustedFolders.json` and the like), so `~/.gemini` is never granted; the two instruction files `AGENTS.md`/`GEMINI.md` there were stat'ed and read, so they are named read-only. One honest complication: the background updater replaced the installed binary during this research (1.0.10 became 1.5.28), so the traces cover both; the path sets agreed, and the grants above are the union.

`GEMINI_HOME` is the override a launcher uses per instance (T3 Code sets it to a profile directory it creates, and passes the same directory as `agy acp --gemini-dir`; see the T3 Antigravity note). An absolute value moves the write grant there and removes the standalone directories, modelled on Claude's `CLAUDE_CONFIG_DIR`; a launcher-created profile already exists, so Vajra does not create it. With the override, the agent's ACP startup was verified confined: `initialize` answers, and `session/new` reaches the same `-32000 Authentication required` an unsigned profile gets outside, instead of the `-32603 … mkdir …: permission denied` an ungranted profile produced.

The login needed its own answer. On this machine the standalone sign-in lives in the OS keyring, reached over the session bus, and the view deliberately contains no session bus socket (a test asserts the bus path does not exist in the view), so a sign-in made outside Vajra is not seen inside: a confined `agy -p …` stopped at `Authentication required` when this was measured. Handing the confined agent the session bus would hand it every service on it, so that is not done. Vajra makes `agy` keep its token in a file in its granted state directory instead, and you sign in once inside: see "Signing in to `agy` inside Vajra" below. T3's ACP launch uses file storage too (`AGY_ACP_FORCE_FILE_STORAGE=1`, token files inside the `GEMINI_HOME` profile). A signed-in confined `agy` has not been measured. `agy --sandbox` inside Vajra starts and reaches the same sign-in stage with no sandbox-specific failure; its terminal restrictions were not verified past that stage, and Vajra does not enable it.

## First run on a fresh home

A direct run creates the missing state directories only when it resolves exactly one agent: `vajra <agent>`, `--agent <name>`, or a command whose basename is one of the four. `--agent all`, `--agent none`, a shell command and any other command create nothing. The rules are:

- create only directories below the real `HOME`;
- mode 0700;
- every existing component must be a real directory owned by the current user;
- refuse a symbolic link or a path outside home;
- never create a file such as `~/.claude.json`;
- print one line naming what it made.

The plain shell creates no agent state, however it is scoped. It grants only directories that already exist, so log in or run a new agent once outside Vajra first, or use the direct form.

## The sandbox notice

The kernel's wording for a refused write, `Read-only file system` or `Permission denied`, says nothing about a policy. An agent that reads it as a broken disk may try to remount, use `sudo`, or copy the project to `/tmp`. Each session therefore carries a notice for the agent: what it can write, what is hidden, that a refusal is the policy, that it must not try to get around it, and that it should stop and name the path it needed.

The notice is handed over by a small launcher placed first on `PATH` inside the shell:

| Agent | Channel |
|-------|---------|
| `claude` | `--append-system-prompt` |
| `opencode` | its `instructions` config, through `OPENCODE_CONFIG_CONTENT` when the person has not set one |
| `codex` | `-c developer_instructions=...` |
| `antigravity` | none: no launcher is installed, so its argv is exactly what the caller passed. Its `--help` has no append-to-the-system-prompt flag, and it takes extra instructions from `AGENTS.md`/`GEMINI.md` files in the project and in `~/.gemini`; writing either per session would modify the project or your home state (verified by strace path names, see above), so no notice is delivered to it. That absence is deliberate and tested. |

In restricted network mode the notice also states the exact allowed `host:443` list, that there is no other route, that a failed connection is policy, that tunnelling or another proxy or DNS setting is not allowed, and that a tool ignoring `HTTPS_PROXY` fails closed.

The same directory holds blockers for commands an agent reaches for when a write is refused: `sudo`, `su`, `doas`, `mount` (except a read-only listing), `umount`, `fusermount`, `fusermount3`, `unshare`, `nsenter` and `chroot` answer with the notice and exit 1. A command run by its full path, such as `/usr/bin/sudo`, gets the kernel's own refusal instead.

This is advice to the agent, not enforcement. The view, Landlock and seccomp are the enforcement.

## Signing in to `agy` inside Vajra

`agy` keeps its sign-in in the desktop keyring when it can, and reaches the keyring over the session bus, which the sandbox hides on purpose. So Vajra runs `agy` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` (a setting found in the installed binary): the token is kept in `agy`'s own granted state directory instead, and `agy` signs in by printing a URL and taking the code you paste back. A login you made outside Vajra (in the keyring) is therefore not seen inside it: sign in once inside.

The first time, run it with network learning, so the hosts the sign-in and the first model call use are recorded and can be allowed for good:

```bash
vajra --learn-network agy          # sign in: open the URL, paste the code, then ask something small
vajra activity show last           # the hosts it used, and the vajra config commands to allow them
```

Measured so far (2026-12-11, `agy` 1.5.28, not signed in): only `play.googleapis.com:443` before the sign-in prompt. The `antigravity` preset also has `oauth2.googleapis.com:443`, the token endpoint the pasted code is exchanged at (named in the binary, not yet measured). Which model API a signed-in `agy` uses has not been measured: the binary names `cloudcode-pa.googleapis.com`, `aicode.googleapis.com` and `businessaicode.googleapis.com`, and the learning run above shows which one; allow it with `vajra config set antigravity network.preset antigravity` and then `vajra config set antigravity network.allow <host>:443`. Both are needed, because your own network setting replaces the default list.
