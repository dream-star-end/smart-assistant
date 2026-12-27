export const FILE_BLOCKED_PATTERNS = [
  // ── Personal/legacy (predates v3 trusted backend). Kept verbatim. ──
  /openclaude\.json$/, // gateway config with tokens
  /\.env($|\.)/, // .env, .env.local, .env.production, .env.development, etc.
  // Platform/hidden credential dirs & root credential files (do not block user source dirs like src/components/credentials/*)
  /(^|\/)(?:\.(?:openclaude\/(?!workspace\/|repos\/)|(?:claude|codex|cursor|aws|config|docker|kube|gcp|azure)\/)(?:[^/]+\/)*credentials(\/|$)|\.credentials(\/|$)|credentials\.(?:json|ya?ml|toml|ini|env|txt|key|pem)$)/i,
  /\.ssh/, // SSH keys
  /\.key$/, // private keys
  /\.pem$/, // certificates
  /id_rsa/, // SSH private key
  /id_ed25519/, // SSH private key
  /\.gnupg/, // GPG keys
  /\.password/, // password files
  /shadow$/, // /etc/shadow
  // Single-filename auth token artifacts (never cross `/` into paths like oauth-demo/src/styles/design-tokens.css)
  /(^|\/)(?:[^/]*[-_.])?auth[-_.]?tokens?(?:\.(?:json|ya?ml|toml|txt|key|pem|env|cfg|conf|secret))?$/i,
  // Platform memory/persona files anchored to config dirs (excludes user workspaces/repos)
  /(^|\/)\.(?:openclaude\/(?!workspace\/|repos\/)|(?:claude|codex|cursor)\/)(?:[^/]+\/)*MEMORY\.md$/,
  /(^|\/)\.(?:openclaude\/(?!workspace\/|repos\/)|(?:claude|codex|cursor)\/)(?:[^/]+\/)*USER\.md$/,
  /(^|\/)\.(?:openclaude\/(?!workspace\/|repos\/)|(?:claude|codex|cursor)\/)(?:[^/]+\/)*user\.md$/,
  /(^|\/)\.(?:openclaude\/(?!workspace\/|repos\/)|(?:claude|codex|cursor)\/)(?:[^/]+\/)*CLAUDE\.md$/,
  /resume-map\.json$/, // session checkpoint data
  /\.npmrc$/, // npm registry tokens (top-level)
  /\.pypirc$/, // PyPI credentials
  /\.netrc$/, // FTP/HTTP credentials
  /\.aws\//, // AWS credentials & config directory
  /\.kube\//, // Kubernetes config directory
  /\.docker\/config\.json$/, // Docker registry credentials

  // ── v1.0.193 — trusted backend inventory (Codex review v4: closed-world for v3 container). ──

  // Codex auth + runtime state. `~/.codex/auth.json` is a symlink to
  // `/run/oc/codex-auth/auth.json` (master-injected RO). `~/.codex/` also
  // accumulates sessions/memories/sqlite state — all sensitive.
  // Codex/platform auth.json (kept filename-bound so CAS alias/uploads/auth.json stays 403)
  /(^|\/)auth\.json$/i,
  /\/\.codex\/sessions\//, // turn-by-turn rollout transcripts
  /\/\.codex\/memories\//, // codex persistent memory
  /\/\.codex\/logs_[^/]*\.sqlite(-wal|-shm)?$/,
  /\/\.codex\/state_[^/]*\.sqlite(-wal|-shm)?$/,
  /\/\.codex\/config\.toml$/, // model/profile + api keys

  // Task-only fixed-command attempt, receipt and proof state (persistent data volume).
  /(^|\/)\.cc5-t1555u(\/|$)/,

  // Gateway state files (SQLite + WAL/SHM, JSONL outbox, tasks store).
  /\/sessions\.db(-wal|-shm)?$/,
  /\/msg-outbox\.jsonl$/,
  // taskStore atomically writes `tasks.json` (with `.tmp` swap); fields include
  // prompt + lastOutput + execution output/error → same sensitivity class as
  // session JSONL and outbox.
  /\/tasks\.json(\.tmp)?$/,

  // Gateway YAML configs (agents/cron/webhooks). Webhook secrets are HMAC keys.
  /\/agents\.yaml$/,
  /\/cron\.yaml$/,
  /\/webhooks\.ya?ml$/,

  // Gateway retry queues — server-authored sink payloads (assistant text + tool args).
  /\/v3-master-retry\.d\//,
  /\/v3-wechat-retry\.d\//,

  // Cursor CLI cold-start diagnostics (oc-cursor.sh OPENCLAUDE_CURSOR_AGENT_DEBUG):
  // raw CLI stderr/debug logs may carry prompts, tool args and auth diagnostics.
  /\/logs\/cursor-cli\//,

  // Per-agent session JSONL subtree (thinking + tool args, may embed tokens).
  /\/\.openclaude\/agents\/[^/]+\/sessions\//,

  // Git credentials (git store helper at HOME root + dedicated subdir).
  /\/\.openclaude\/git-creds\//,
  /\/\.git-credentials$/,

  // ScanSci PDF persistent state. PDFs under `papers/` are user work products
  // and remain allowed in v3 trusted mode; config/cookies/browser state are
  // credential-bearing runtime state and must never be served as files.
  /\/\.local\/share\/scansci-pdf\/config\.json$/,
  /\/\.local\/share\/scansci-pdf\/cache\/browser_state\.json$/,
  /\/\.local\/share\/scansci-pdf\/(?:cache\/)?[^/]*(cookie|cookies|token|secret|key)[^/]*\.(json|txt|db|sqlite)$/i,

  // Persistent XDG user config volume (mounted by v3supervisor V3_USER_CONFIG_MOUNT).
  // Carries credential-bearing config for gh / git scoped / npm / pip /
  // vscode-server / arbitrary user dotfiles — see v3supervisor.ts comment on
  // `V3_USER_CONFIG_MOUNT`. **Deny the whole subtree** rather than chasing
  // per-tool XDG paths: false-positives here are config files (not work
  // products), and per-tool allowlist would force this blocklist to track the
  // entire CLI ecosystem forever.
  /\/\.config(\/|$)/,

  // Shell history (may include accidentally-pasted credentials).
  /\.bash_history$/,
  /\.zsh_history$/,

  // Kernel + runtime tmpfs. `/run/oc/*` (master-injected token/auth/sockets)
  // is the primary target; `/proc` + `/sys` + `/var/run` are kept for parity.
  /^\/(proc|sys|run|var\/run)\//,

  // System /etc — agent has no write access inside container; read is 99%
  // attack pattern (e.g. `/etc/shadow`, `/etc/sudoers`, `/etc/hostname`).
  // Note: the trusted branch already scopes to `/home/agent/**` + temp, so
  // this is **belt-and-suspenders** for personal/legacy + direct `/api/file`
  // misuse. Personal/legacy already denies `/etc/*` via missing allowlist;
  // this regex makes the intent explicit and survives any future allowlist
  // change.
  /^\/etc(\/|$)/,
]

/** Returns true if the resolved path matches any sensitive-file pattern. */
export function isFileBlocked(resolvedPath: string): boolean {
  return FILE_BLOCKED_PATTERNS.some((p) => p.test(resolvedPath))
}
