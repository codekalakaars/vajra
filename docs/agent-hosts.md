# Agent hostnames, measured

Which hosts each agent actually tries to reach, measured inside Vajra. This is
where the agent presets come from.

**On this page:** [Summary](#summary) · [Signed-in runs](#signed-in-measurements-and-token-endpoints-2026-12-11) ·
[Per agent](#claude-code-21341) · [What it does not prove](#what-this-does-not-prove) ·
[Repeat it](#how-to-measure-this-yourself)

## Summary

| Agent | Version | Seen (in order) | Preset |
|-------|---------|-----------------|--------|
| Claude Code | 2.1.341 | `api.anthropic.com` | `anthropic`: `api.anthropic.com`, `platform.claude.com` |
| Codex CLI | 0.175.0 | `github.com`, `api.openai.com`, `api.github.com`, `chatgpt.com` | `openai` (API key): `api.openai.com`; `chatgpt` (login): `chatgpt.com`, `auth.openai.com` |
| OpenCode | 2.5.1 | `models.opencode.ai`, `opencode.ai` | `opencode-go`: both |

All on port 443. All three honoured `HTTPS_PROXY`. `platform.claude.com` and
`auth.openai.com` are **documented** (named in the binary), not observed: a short
run does not reach token refresh.

## Signed-in measurements and token endpoints (2026-12-11)

One confined request each, with `--learn-network`:

| Agent | Hosts used | Result under the restricted default |
|-------|------------|-------------------------------------|
| Claude Code | `api.anthropic.com`, `mcp-proxy.anthropic.com` (connectors), `http-intake.logs.us5.datadoghq.com` (telemetry) | Only the first is allowed, and the call succeeds |
| Codex (ChatGPT login) | `chatgpt.com` (account was over its limit) | Covered by the `chatgpt` preset; Codex gets `openai` too |
| OpenCode (`muse-ember-1.1-free`) | `opencode.ai` | Answered `ok` |

Another provider through OpenCode needs its own host:
`vajra config set opencode network.allow <host>:443`.

## How it was measured

Linux `6.8.0-136-generic`, Landlock ABI 4, Vajra commit `e668a4c`. Each agent ran
with an empty allowlist, a throwaway `HOME`, a scrubbed environment and **no
credentials**. It ran `--version`, then one request (`say hi`). A second pass
allowed only the model host. `--version` made no connection for any agent.

## Claude Code 2.1.341

| Host | When | What it is | If refused |
|------|------|-----------|------------|
| `api.anthropic.com` | Request | Model API | Exits at once with `Not logged in` |

Seen in the binary but not contacted: `claude.ai`, `platform.claude.com`
(sign-in), `downloads.claude.ai` (updates), Sentry. Add them only for login or
update flows inside the sandbox.

## Codex CLI 0.175.0

| Host | When | What it is | If refused |
|------|------|-----------|------------|
| `github.com` | Start | Plugin marketplace | Request still works |
| `api.openai.com` | Request | Model API | **Retries until the timeout**, with no clear error |
| `api.github.com` | Start | Update check or plugins | Request still works |
| `chatgpt.com` | Start | Plugins, account | Request still works |

With only `api.openai.com` allowed, the run ended with `401 Unauthorized`,
proving the model host. Which of the last two is the update check is inferred
from strings.

## OpenCode 2.5.1

| Host | When | What it is | If refused |
|------|------|-----------|------------|
| `models.opencode.ai` | Start | Model catalog | Uses its cached catalog |
| `opencode.ai` | Request | Model API | **Retries until the timeout** |

The catalog host is not needed for a request, but the preset includes it so
there is no refusal line at every start. Other providers' hosts are only used when
you configure that provider.

## What this does not prove

- Login, account and subscription hosts were not exercised.
- Only one request: tools, web search, MCP, plugins and feedback may use more.
- Retrying until timeout is the agents' own behaviour; the refusal prints at once.
- A throwaway home changes how to run them: Codex's `current` link is not mounted
  (put its real `bin` on `PATH`), and OpenCode needs `~/.config/opencode`.

## How to measure this yourself

Build first, and never point `HOME` at your real one.

```bash
REPO=/path/to/vajra
SCRATCH=$(mktemp -d)
mkdir -p "$SCRATCH/home" "$SCRATCH/project" "$SCRATCH/tmp"
printf '%s\n' '{"version":1,"network":{"mode":"restricted"}}' > "$SCRATCH/policy.json"
cd "$SCRATCH/project"

run() {
  env -i PATH="$PATH" HOME="$SCRATCH/home" USER="$(id -un)" LOGNAME="$(id -un)" \
    TERM=dumb LANG=C.UTF-8 TMPDIR="$SCRATCH/tmp" \
    timeout 60 node "$REPO/packages/vajra/dist/cli/index.js" --no-browser --policy "$SCRATCH/policy.json" "$@"
}

run claude --version
run claude -p "say hi" </dev/null

CODEX_REAL=$(readlink -f "$(command -v codex)")
( PATH="$(dirname "$CODEX_REAL"):$PATH"
  run codex --version
  run codex exec --skip-git-repo-check "say hi" </dev/null )

mkdir -p "$SCRATCH/home/.config/opencode"
run opencode --version
run opencode run "say hi" </dev/null
```

Read the `vajra: network denied <host>:443` lines. For the second pass, allow only
the model host you found, in a fresh `SCRATCH`:

```bash
printf '%s\n' '{"version":1,"network":{"mode":"restricted","allow":["api.anthropic.com:443"]}}' \
  > "$SCRATCH/policy.json"
run claude -p "say hi" </dev/null
```

Set no credentials, allow nothing you did not first see refused, and treat
`strings` on a binary as inference, not observation.
