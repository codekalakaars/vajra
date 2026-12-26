// The one page list for the documentation: sidebar order, previous/next
// chain, search index and the generated Markdown/llms files all derive
// from this array (see src/layouts/DocsLayout.astro, src/lib/search-index.mjs
// and src/lib/markdown.mjs). Article bodies live in src/content/docs/<slug>.html;
// titles, descriptions and search keywords for each page live here.
export const DOCS_PAGES = [
  {
    slug: "overview",
    label: "Overview and concepts",
    title: "Overview and concepts — Vajra docs",
    description: "How Vajra confines a shell or agent to one project folder: the filesystem view, Landlock, seccomp, restricted network, limits and activity record, and what is hidden, read-only or writable.",
    keywords: "layers bubblewrap Landlock seccomp project folder hidden read-only writable view",
  },
  {
    slug: "quickstart",
    label: "Quickstart",
    title: "Quickstart — Vajra docs",
    description: "Install Vajra from npm or a checkout, run vajra doctor, take a first confined run of an agent, and read the startup lines.",
    keywords: "doctor install first run startup lines refused host init activity show last",
  },
  {
    slug: "commands",
    label: "Commands",
    title: "Commands — Vajra docs",
    description: "Every vajra command and its main flags: run, the agent shortcuts, shell, doctor, init, why, config, settings, activity, command rules, helpers, status, stop, restart, undo, trust, ui, bugreport, completion and the man page.",
    keywords: "run claude opencode codex doctor init why config settings command rules block-command allow-command delegate helper clipboard image paste activity status stop restart undo trust ui bugreport completion manpage headless cgroup",
  },
  {
    slug: "agents",
    label: "Agents",
    title: "Agents — Vajra docs",
    description: "The three known agents, Claude Code, OpenCode and Codex: state each is granted, network presets, environment variables, the sandbox notice, direct commands versus the plain shell, shared logins, first-run state creation and resume options.",
    keywords: "Claude Code Codex OpenCode profile state login resume continue agent shared login CLAUDE_CONFIG_DIR CODEX_HOME XDG anthropic openai chatgpt opencode-go",
  },
  {
    slug: "configuration",
    label: "Configuration",
    title: "Configuration — Vajra docs",
    description: "Session policy files passed with --policy, your user config.json, precedence and legacy trust, grants, environment scrubbing, Git mode, ecosystems and caches.",
    keywords: "config.json .vajra.json --policy policy file preset env grants git commit scrubbed legacy trust precedence XDG_CONFIG_HOME caches output folders ecosystems",
  },
  {
    slug: "network",
    label: "Network policy",
    title: "Network policy — Vajra docs",
    description: "The restricted-by-default network: exact host:443 allowlist through an egress proxy, presets and registries, live Allow, open mode, and loopback forwarding options.",
    keywords: "network allowlist preset host:443 proxy open restricted loopback learn-network registry ecosystems npm pypi crates",
  },
  {
    slug: "limits",
    label: "Resource limits and overload protection",
    title: "Resource limits and overload protection — Vajra docs",
    description: "Overload protection (warn, stop the heaviest branch, stop the session), the default-on disk cap, process limits, and kernel cgroup2 limits.",
    keywords: "overload cgroup max-memory max-cpu max-disk max-processes grace disk cap",
  },
  {
    slug: "activity",
    label: "Activity and tracing",
    title: "Activity and tracing — Vajra docs",
    description: "The private session record: files changed, hosts reached, commands and traced file operations with --trace, exports, and retention.",
    keywords: "activity trace trace-exec trace-reads prune export show suggest tail recording headless",
  },
  {
    slug: "learn",
    label: "Learn mode",
    title: "Learn mode — Vajra docs",
    description: "Learn mode: --learn and --learn-write propose file rights in the policy-file grammar from traced attempts without loosening anything; --learn-network records the hosts a program uses.",
    keywords: "learn learn-write learn-network tracing proposed rights policy file exit code",
  },
  {
    slug: "dashboard",
    label: "Dashboard",
    title: "Dashboard — Vajra docs",
    description: "The dashboard over every session: what you see, how the selected session\u2019s pending rules change on restart or live host change, permissions revisions, and how it is protected.",
    keywords: "dashboard ui Allow Apply restart stop token headless rules",
  },
  {
    slug: "threat-model",
    label: "Threat model and limits",
    title: "Threat model and limits — Vajra docs",
    description: "What Vajra stops, layer by layer, and honestly what it does not protect against: allowed hosts as data channels, shared agent logins, secrets in the project, commit mode, and polling overshoot.",
    keywords: "threat model attacker seccomp Landlock git commit allowed hosts data channel",
  },
  {
    slug: "troubleshooting",
    label: "Troubleshooting and FAQ",
    title: "Troubleshooting and FAQ — Vajra docs",
    description: "Requirements (kernel 6.2+, Landlock ABI 3, bubblewrap, Node 22.13), older-kernel refusal, AppArmor and user namespaces, bubblewrap resolution, common doctor findings, FAQ and the changelog.",
    keywords: "doctor requirements kernel Landlock bubblewrap VAJRA_BWRAP VAJRA_ALLOW_DEGRADED VAJRA_ALLOW_ROOT AppArmor user namespaces FAQ changelog exit code",
  },
  {
    slug: "reference",
    label: "Reference",
    title: "Reference — Vajra docs",
    description: "Short reference tables: exit codes and the commands they apply to, environment variables you can set (VAJRA_BWRAP, VAJRA_DASHBOARD, VAJRA_DASHBOARD_PORT, VAJRA_HEADLESS, VAJRA_ALLOW_DEGRADED, VAJRA_ALLOW_ROOT, XDG_CONFIG_HOME, XDG_STATE_HOME), files and directories Vajra reads or writes and who may change them, and an index of session flags.",
    keywords: "exit codes exit code VAJRA_BWRAP VAJRA_DASHBOARD VAJRA_DASHBOARD_PORT VAJRA_HEADLESS VAJRA_ALLOW_DEGRADED VAJRA_ALLOW_ROOT XDG_CONFIG_HOME XDG_STATE_HOME files directories config.json .vajra.json activity project-trust policy-history control socket flag index headless cgroup undo trust 124 125 126 127",
  },
];

// Site pages listed by llms.txt. The descriptions are the pages' meta
// descriptions, kept here so the generated llms files have one source too.
export const HOME_PAGE = { label: "Home", file: "index.html", description: "Vajra is a Linux command-line tool that confines a shell so an AI coding agent cannot act outside one project folder, using bubblewrap, Landlock, seccomp and a restricted network." };
export const DOWNLOAD_PAGE = { label: "Download", file: "download.html", title: "Download Vajra", description: "Install Vajra 0.0.3, an experimental release, from npm or from source, with its checksums and SBOM." };
export const CHANGELOG_PAGE = { label: "Changelog", file: "changelog.html", title: "Vajra changelog", description: "The main changes in each Vajra release: what is new, what behaves differently, security fixes and links to the full list." };
