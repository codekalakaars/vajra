# Agent hostnames, measured

This document records which hostnames the installed agent CLIs actually tried to reach when they started and when they attempted their first model request. It is a measurement, not a guess: each agent ran inside `vajra` in restricted network mode with an empty allowlist, so every outbound connection it attempted was refused by Vajra's egress proxy and printed as a denial line. A throwaway `HOME` was used, no credentials were present, and no request was sent to any host except the model-API host(s) explicitly allowed in the second pass.

Read [network-policy.md](network-policy.md) for the proxy and namespace design, and [agents.md](agents.md) for the state each profile grants.

## What was measured

- **Machine:** Linux `6.8.0-136-generic`, Landlock ABI 4, bubblewrap working, network reachable.
- **Vajra:** commit `e668a4c` (`dev-workflow`), built with `pnpm --filter @codekalakaars/vajra-sandbox build && pnpm --filter @codekalakaars/vajra build`.
- **Isolation for every run:** a fresh `mktemp -d` with an empty `HOME`, an empty project directory, and `.vajra.json` = `{"version":1,"network":{"mode":"restricted"}}` (no `allow`, no `presets`). The process ran as `timeout 60 node packages/vajra/dist/cli/index.js --no-browser <agent> ...`. The environment was scrubbed with `env -i` (only `PATH`, the throwaway `HOME`, `USER`, `LOGNAME`, `TERM`, `LANG` and `TMPDIR`), so no API key, token or developer config from the host was visible.
- **Steps per agent:** `<agent> --version` (startup only), then the cheapest non-interactive request (`claude -p "say hi"`, `codex exec --skip-git-repo-check "say hi"`, `opencode run "say hi"`) with `stdin` set to `/dev/null`.
- **Second pass:** the same request with only the model-API host(s) found in the first pass temporarily allowed, under a 30 s timeout. No credentials were set; the provider answers with an auth or usage error, which is expected. No file content, token or other secret was sent.

Every denied host prints once per session as:

```text
vajra: network denied <host>:443 (not in the allowlist)
```

The denial log is therefore a precise list of the hosts the agent asked for. A denial line appeared only on the model-request runs; none of the three `--version` runs attempted a connection.

## Summary

| Agent | Version | Hosts observed (in order) | Model API host | Allowlist measured to reach the model API (or preset, where not reached) |
|-------|---------|---------------------------|----------------|-----------------------------------------------|
| Claude Code | 2.1.341 | `api.anthropic.com` | `api.anthropic.com:443` | `api.anthropic.com:443` (`anthropic` preset, which also carries the documented `platform.claude.com:443` token endpoint) |
| Codex CLI | 0.175.0 | `github.com`, `api.openai.com`, `api.github.com`, `chatgpt.com` | `api.openai.com:443` for an API-key login; `chatgpt.com:443` for a ChatGPT login (signed-in measurement below) | `api.openai.com:443` (`openai` preset) for an API-key login; the `chatgpt` preset for a ChatGPT login |
| OpenCode | 2.5.1 | `models.opencode.ai`, `opencode.ai` | `opencode.ai:443` | `models.opencode.ai:443`, `opencode.ai:443` (`opencode-go` preset) |
| Antigravity (`agy`) | 1.5.28 | `play.googleapis.com` | not reached (see below) | `play.googleapis.com:443` (measured startup host) and `oauth2.googleapis.com:443` (documented token endpoint for the pasted-code sign-in); the `antigravity` preset |

All three agents in that first pass (Claude, Codex, OpenCode) honoured `HTTPS_PROXY`; none ignored the proxy variables. Antigravity's measured startup host below was likewise reached only through the proxy and denied by it. None of the hosts below is a *wrong* preset entry, but not every preset entry was contacted in a measured run: each preset names the host(s) the agent actually contacted, plus — where the per-agent text and `guard/network-policy.ts` label it `documented` — a token endpoint named in the installed binary that a short credential-free run could not reach (`platform.claude.com` for Claude, `auth.openai.com` for Codex, `oauth2.googleapis.com` for Antigravity). Those three are documented, not measured; do not read them as observed denials. The `opencode-go` preset now includes both hosts measured for OpenCode — the model-API host `opencode.ai` and the catalog host `models.opencode.ai` — so the earlier omission is resolved; that omission did not stop the model request, but it printed a denial line at startup (see OpenCode).

In the per-agent tables the **host** and the fact that it was contacted are observed; the **classification** is inferred from the strings of the installed binary, and the next paragraphs repeat that split.

## Claude Code 2.1.341

Measured with `claude --version` and `claude -p "say hi"`.

| Host | Step | Classification | Behaviour when denied |
|------|------|----------------|-----------------------|
| `api.anthropic.com:443` | model request | model API | The request was denied once. The process still exited quickly (exit 1) with `Not logged in · Please run /login`; it did **not** hang. Because no credential was present, that message is the same with or without the host allowed, so a logged-in connection error could not be observed. |

Second pass: with `api.anthropic.com:443` allowed, no further host was attempted and the denial disappeared. The process printed the same `Not logged in` message; no request outcome was visible without credentials.

**Observed:** only `api.anthropic.com:443`, once, on the model request. Nothing on `--version`.

**Inferred, not observed here:** `claude.ai` and `platform.claude.com` are sign-in and account hosts, and `downloads.claude.ai` is the auto-update host; the installed binary contains those URLs and the static evidence in the old table named them. `*.ingest.us.sentry.io` appears in the binary as an allowed URL pattern; no Sentry, Statsig or other telemetry connection was attempted during these credential-free runs. These hosts are expected to matter only after an interactive login, an update check, or feedback submission; none was exercised.

**Recommendation:** `api.anthropic.com:443`. The `anthropic` preset has it and, since the signed-in measurement below, `platform.claude.com:443` for token refresh. If a developer needs the login or update flow inside the sandbox, they must add the host Vajra reports; those flows were not measurable without credentials.

## Codex CLI 0.175.0

Measured with `codex --version` and `codex exec --skip-git-repo-check "say hi"`.

| Host | Step | Classification | Behaviour when denied |
|------|------|----------------|-----------------------|
| `github.com:443` | startup, before the request | plugin marketplace (Git) | Denied once. The model request still reached the provider, so this is not required for the request. |
| `api.openai.com:443` | model request | model API | Denied once; the agent retried the Responses WebSocket (`failed to connect to Responses WebSocket`), then `Reconnecting... waiting for network` until the 60 s timeout (exit 124). No user-facing auth or network error appeared before the timeout. |
| `api.github.com:443` | startup, around the request | update check and/or plugin export | Denied once. The model request still reached the provider, so this is not required for the request. |
| `chatgpt.com:443` | startup, around the request | plugin export, account and usage services | Denied once. The model request still reached the provider, so this is not required for the request. |

Second pass: with only `api.openai.com:443` allowed, the run finished in under 30 s (exit 1). `github.com`, `api.github.com` and `chatgpt.com` were still denied, yet the model request reached `api.openai.com`: after five WebSocket failures it fell back to HTTPS and the provider answered `401 Unauthorized: Missing bearer or basic authentication in header` for `https://api.openai.com/v1/responses`. That 401 is the expected credential-free answer and proves the model-API host.

**Observed:** `github.com`, `api.openai.com`, `api.github.com`, `chatgpt.com`, each once, on the model-request run. Nothing on `--version`.

**Inferred, not observed here:** the binary contains `https://github.com/openai/plugins.git` (curated plugin marketplace Git sync), `https://api.github.com/repos/openai/codex/releases/latest` (update check), `https://chatgpt.com/backend-api/plugins/export/curated` (curated plugin catalog), and `https://auth.openai.com` (OAuth/login and token refresh). `auth.openai.com` was **not** contacted in these runs. The binary also carries a Sentry DSN (`o33249.ingest.us.sentry.io`) used for explicit `/feedback` uploads; no Sentry connection was attempted. Which of `api.github.com` and `chatgpt.com` belongs to the update check versus the plugin catalog is an inference from strings; both were clearly not needed for the model request.

**Recommendation:** `api.openai.com:443`, exactly the `openai` preset, for an API-key login. A ChatGPT login uses `chatgpt.com:443` for its requests (the `chatgpt` preset; see the last section). The plugin/update hosts can stay denied without blocking a model request. Note the poor failure mode: with the model host denied, `codex exec` retries until the caller's timeout rather than returning a network error. Add the update or plugin hosts only if the developer wants those features inside the sandbox.

## OpenCode 2.5.1

Measured with `opencode --version` and `opencode run "say hi"`. The default agent was `build` and the default model was `big-pickle`.

| Host | Step | Classification | Behaviour when denied |
|------|------|----------------|-----------------------|
| `models.opencode.ai:443` | startup, before the request | model catalog | Denied once. The model request still reached `opencode.ai`, so the catalog refresh is non-fatal; opencode used its bundled/cached catalog. |
| `opencode.ai:443` | model request | model API (OpenCode Go / free tier) | Denied once; the agent retried (`retrying (attempt 2..8): ERR_PROXY_TUNNEL: Proxy refused to open a tunnel: 403 Forbidden`) until the 60 s timeout (exit 124). No user-facing network error appeared before the timeout. |

Second pass: with both hosts allowed, the run finished quickly (exit 1) with `Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.` and no further denials. A third pass with **only** `opencode.ai:443` allowed denied `models.opencode.ai` once and still reached the model API with the same usage-limit message, confirming the catalog host is not required for the request.

**Observed:** `models.opencode.ai` then `opencode.ai`, once each, on the model-request run. Nothing on `--version`.

**Inferred, not observed here:** the binary's catalog URL is `https://models.opencode.ai/experimental/v2.0/api.json`; `opencode.ai` serves the console, OAuth metadata and the Go/free API. Other provider hosts (`api.anthropic.com`, `api.openai.com`, `api.x.ai`, `generativelanguage.googleapis.com`, and others) are present in the binary but are only used when the developer configures that provider. `models.dev` appears as a fallback catalog name, but the observed fetch went to `models.opencode.ai`. A login-only host such as `opencode.ai/oauth/...` uses the same `opencode.ai` host; no separate auth host was contacted.

**Recommendation:** `models.opencode.ai:443` and `opencode.ai:443`, exactly the `opencode-go` preset. The catalog host is safe to omit for a model request, but the denial line will appear at startup in every session and the catalog will not refresh; the preset includes it so a session using the preset has neither. If the developer writes their own `allow` list with only `opencode.ai:443`, add `models.opencode.ai:443` if they want an up-to-date catalog without the noise. If the developer selects a provider other than OpenCode Go, add that provider's API host as the agent reports it.

## Antigravity (`agy`) 1.5.28

Measured later, at Vajra `aee10af` plus the Antigravity profile this document's preset landed with, on the same machine class (Linux `6.8.0-136-generic`). Antigravity could not be measured the same way as the three above, and the difference matters: its sign-in on this machine lives in the OS keyring, which the view deliberately does not contain (no session bus), so a confined run stops at `Authentication required` before any model request. The runs below therefore measure startup in a signed-out state, not a model call.

Measured with `agy --version` (no host attempted) and a cheapest print prompt (`agy -p "Reply with the single word ok" --print-timeout 25s`) under `vajra run --no-browser --headless --agent antigravity`, in restricted mode with an empty allowlist, then a second pass with the one denied host allowed. The ACP startup path (`agy acp --gemini-dir <fake profile> --app-data-dir antigravity-acp`, with `GEMINI_HOME` at a throwaway profile holding no credential) was measured the same way.

| Host | Step | Classification | Behaviour when denied |
|------|------|----------------|-----------------------|
| `play.googleapis.com:443` | startup, before sign-in | product service for startup configuration/experiments (inferred; see below) | Denied once. The run then reached the sign-in-required stop. With only this host allowed, no further host was attempted before the same stop. |

**Observed:** `play.googleapis.com:443`, once, on both the `-p` run and ACP `session/new`. Nothing on `--version`. In the same confined ACP run, `initialize` answered normally and `session/new` returned `-32000 Authentication required` — the same signed-out answer as outside, so the denial did not change the outcome. The model API host was **not** reached in any of these runs: without a credential the agent stops at sign-in first. A direct run outside Vajra reaches the sign-in via the host keyring, which is exactly what the view excludes; no model request was made for this measurement either way.

**Inferred, not observed here:** the binary's strings name `aicode.googleapis.com` and `cloudcode-pa.googleapis.com` (the likely model-API services), `oauth2.googleapis.com` (token exchange/refresh), `accounts.google.com` (the sign-in page the agent prints for a browser, not a host it connects to itself), and an auto-updater host under `*.run.app`. None of these was contacted in the measured runs. Since then Vajra signs `agy` in with file token storage (a URL, then a pasted code), and that exchange needs the token endpoint before any measurement can happen, so `oauth2.googleapis.com:443` is in the preset as `documented` (named in the binary), like Claude's `platform.claude.com`. The model-API hosts stay out until measured. The updater also cannot replace the binary inside the sandbox (its install directory is read-only), so its host was not pursued.

**Recommendation:** `play.googleapis.com:443` (measured) and `oauth2.googleapis.com:443` (documented), exactly the `antigravity` preset, with the limit stated plainly: it is the measured startup host, not a proven sufficient allowlist for a signed-in model request. A signed-in `agy` (file-token sign-in in its granted state, e.g. through T3's profile) will attempt more hosts; Vajra prints each denial, and that host belongs in an `allow` list until it has been measured the same way.

## What this does not prove

- **No credentials were used.** Hosts reached only after login (OAuth, account, subscription, usage and remote-control hosts) were not exercised. The inferred entries above are from local binary strings and are labelled as such.
- **Only the first model request was made.** Later requests, model switching, tool use, web search, image generation, MCP servers, plugins and feedback uploads may touch other hosts.
- **The provider requests in the second pass were allowed on purpose.** They carried no credential and no user data beyond the literal prompt `say hi`; the provider's 401 (Codex) and usage-limit (OpenCode) answers were expected.
- **Denial behaviour is a UX observation, not a guarantee.** Codex and OpenCode retry a denied model request until the caller's timeout. That is their own retry policy, not Vajra hanging: the denial itself is printed immediately.
- **Install layout can matter.** With a throwaway `HOME`, Codex's `~/.local/bin/codex` symlink resolves through `~/.codex/packages/standalone/current`, and `current` is a symlink that Vajra's view did not mount, so the launcher reported "codex was not found on PATH". The measurement put the real release `bin` directory on `PATH`. Likewise OpenCode needs `~/.config/opencode` to exist before it starts; an empty throwaway home without it failed with `EROFS: read-only file system, mkdir '.../.config'`. Both are artefacts of the throwaway home, not network findings, but they change the command a developer must use to repeat this.

## How to measure this yourself

Run from a Vajra checkout that is built: `pnpm --filter @codekalakaars/vajra-sandbox build && pnpm --filter @codekalakaars/vajra build`. Use a scratch directory; never point `HOME` at your real home.

```bash
REPO=/path/to/vajra
SCRATCH=$(mktemp -d)
mkdir -p "$SCRATCH/home" "$SCRATCH/project" "$SCRATCH/tmp"
# Empty allowlist: every attempted host is denied and printed.
printf '%s\n' '{"version":1,"network":{"mode":"restricted"}}' > "$SCRATCH/project/.vajra.json"
cd "$SCRATCH/project"

# Run one command confined, with a scrubbed environment and a hard timeout.
run() {
  env -i PATH="$PATH" HOME="$SCRATCH/home" USER="$(id -un)" LOGNAME="$(id -un)" \
    TERM=dumb LANG=C.UTF-8 TMPDIR="$SCRATCH/tmp" \
    timeout 60 node "$REPO/packages/vajra/dist/cli/index.js" --no-browser "$@"
}
```

Then, per agent, run the version command and the request and read the `vajra: network denied` lines from stderr:

```bash
# Claude Code
run claude --version
run claude -p "say hi" </dev/null

# Codex CLI — put the real release bin first on PATH, because the "current"
# symlink under a throwaway home is not mounted. `readlink -f` follows it.
CODEX_REAL=$(readlink -f "$(command -v codex)")
(
  PATH="$(dirname "$CODEX_REAL"):$PATH"
  run codex --version
  run codex exec --skip-git-repo-check "say hi" </dev/null
)

# OpenCode — create the read-only config directory the profile expects.
mkdir -p "$SCRATCH/home/.config/opencode"
run opencode --version
run opencode run "say hi" </dev/null

# Antigravity — signed-out startup only (its keyring sign-in is not in the view, so
# the run stops at "Authentication required"; that stop is the measured boundary).
run agy --version
run agy -p "Reply with the single word ok" --print-timeout 25s </dev/null
```

For the second pass, change the policy file to allow only the model-API host(s) you found, then repeat the request. Use a fresh `SCRATCH`/`HOME` so the run starts clean:

```bash
printf '%s\n' '{"version":1,"network":{"mode":"restricted","allow":["api.anthropic.com:443"]}}' \
  > "$SCRATCH/project/.vajra.json"
run claude -p "say hi" </dev/null
```

Replace the `allow` entry with `api.openai.com:443` for Codex or `opencode.ai:443` for OpenCode (add `models.opencode.ai:443` if you want to silence the catalog denial; the `opencode-go` preset now includes both hosts). Keep the second-pass request to one attempt per agent, do not set credentials, and do not allow any host you did not first see denied. To classify a host beyond the denial log, inspect the installed binary locally, for example `strings -n 8 "$(readlink -f "$(command -v codex)")" | grep -i <host>`, and treat that as inference, not observation.

## Signed-in measurements and token endpoints (2026-12-11)

- **Claude Code 2.1.341**, signed in, one confined `claude -p` with `--learn-network`: `api.anthropic.com:443` (the answer), `mcp-proxy.anthropic.com:443` (connectors) and `http-intake.logs.us5.datadoghq.com:443` (telemetry). Under the restricted default only the first is allowed and the call succeeds; the other two are refused without effect on the answer. The token endpoint `https://platform.claude.com/v1/oauth/token` is named in the installed binary, so `platform.claude.com:443` is in the `anthropic` preset (status `documented`): a refresh is not reached by a short run, and refusing it would end a long session.
- **Codex 0.175.0**, signed in with ChatGPT, one confined `codex exec` with `--learn-network`: `chatgpt.com:443` only (that account had reached its usage limit, so the request was answered with an error, but the host is the one it uses). The binary names `https://auth.openai.com/oauth/token` for refresh. Both are the `chatgpt` preset; Codex gets `openai` and `chatgpt`, so either login works restricted.
- **OpenCode 2.5.1**, signed in, one confined `opencode run -m opencode/muse-ember-1.1-free` with `--learn-network`: `opencode.ai:443` only. Under the restricted default (no flags) the same call answered `ok`. A provider other than OpenCode's own (Anthropic, OpenAI, Google through OpenCode) uses that provider's API host, which is not in the `opencode-go` preset: allow it with `vajra config set opencode network.allow <host>:443`, which adds the host to the restricted default (the `opencode-go` preset is already in that default).
