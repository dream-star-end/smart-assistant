#!/usr/bin/env bash
# v3 Phase 3A: openclaude-runtime container entrypoint (PID 2 under tini)
#
# 职责(本脚本极薄,核心逻辑在 entrypoint.ts):
#   1. 确认 supervisor 注入的 3 个 anthropic env 已就位(否则 fail closed)
#   2. 确保 CLAUDE_CONFIG_DIR 目标目录存在(supervisor --tmpfs 挂)
#   3. exec 到 entrypoint.ts —— 由它做 env scrubbing + spawn npm run gateway

set -euo pipefail

# Node >= 20.6.0 支持原生 `--import <module>` 单进程加载 tsx(跳过 npx + tsx 包装进程)。
node_supports_import_flag() {
  command -v node >/dev/null 2>&1 || return 1
  local ver major minor
  ver="$(node -v 2>/dev/null || true)"
  ver="${ver#v}"
  IFS='.' read -r major minor _ <<<"$ver"
  [[ "${major:-}" =~ ^[0-9]+$ ]] && [[ "${minor:-}" =~ ^[0-9]+$ ]] || return 1
  if (( major > 20 || (major == 20 && minor >= 6) )); then
    return 0
  fi
  return 1
}

# 安全直启 entrypoint(消除 `npx --no tsx` 两层冗余进程,保留无损回退):
#   1. 若存在可校验的预编译 JS 副本 `${EP%.ts}.js` → 直接 `exec node "$EP_JS"`(零转译)
#   2. 若本地 tsx loader 模块存在且 Node >= 20.6 → `exec node --import tsx "$EP"`(单进程直启)
#   3. 若本地 `.bin/tsx` 可执行存在 → `exec "$OC_ROOT/node_modules/.bin/tsx" "$EP"`(绕过 npx)
#   4. 否则无损回退原 `exec npx --no tsx "$EP"`
exec_entrypoint() {
  local EP="$1"
  local OC_ROOT="${2:-/opt/openclaude}"
  if [ -n "$OC_ROOT" ] && [ -d "$OC_ROOT" ]; then
    cd "$OC_ROOT"
  fi
  local EP_JS="${EP%.ts}.js"
  if [ "$EP_JS" != "$EP" ] && [ -f "$EP_JS" ] && [ -s "$EP_JS" ] && command -v node >/dev/null 2>&1 && node --check "$EP_JS" >/dev/null 2>&1; then
    exec node "$EP_JS"
  fi
  if [ -f "$OC_ROOT/node_modules/tsx/package.json" ] && [ -f "$OC_ROOT/node_modules/tsx/dist/loader.mjs" ] && node_supports_import_flag; then
    exec node --import tsx "$EP"
  fi
  if [ -x "$OC_ROOT/node_modules/.bin/tsx" ]; then
    exec "$OC_ROOT/node_modules/.bin/tsx" "$EP"
  fi
  exec npx --no tsx "$EP"
}

main() {
  # ---- 1. 必要的 supervisor 注入校验 (fail closed) ----
  for v in ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST; do
    if [ -z "${!v:-}" ]; then
      echo "[entrypoint] FATAL: env $v not set by supervisor (3 anthropic vars must be injected)" >&2
      exit 1
    fi
  done

  # ---- 2. CLAUDE_CONFIG_DIR 目录就绪 ----
  # 生产: supervisor 已用 --tmpfs /run/oc/claude-config,本目录在 entrypoint 起跑前就在
  # 本地 build smoke: 没有 tmpfs 时 fallback 到镜像里 root fs 的同路径
  mkdir -p /run/oc/claude-config

  # ---- 2.5. OPENCLAUDE_TRUST_BRIDGE_IP 必须由 v3 supervisor 显式注入 ----
  # 该 env 触发 personal-version /ws 的 IP-based trust 旁路(/opt/openclaude/openclaude
  # packages/gateway/src/server.ts 内 isFromBridge 分支)。如果在 entrypoint 这层兜默认值,
  # 等于"任何能从 172.30.0.1 触达本容器 18789 的进程都免 token",镜像层面破坏 fail-closed。
  # 因此:不兜默认。supervisor 没注入 = 旁路 noop = 桥接走不通(行为可观测、报错明确)。
  # 见 v3supervisor.provisionV3Container 里 env 数组。
  #
  # 仅做诊断 echo,不 fail closed —— supervisor 即使忘了注,镜像仍能起到回退到普通 token 路径,
  # 用户体验是"4503 starting"持续(bridge dial 拿不到授权),log 里有这条提示。
  if [ -z "${OPENCLAUDE_TRUST_BRIDGE_IP:-}" ]; then
    echo "[entrypoint] notice: OPENCLAUDE_TRUST_BRIDGE_IP not set — bridge IP trust bypass disabled (token auth only)" >&2
  fi

  # ---- 3. 交棒 entrypoint.ts ----
  # 用 tsx (个人版 devDep,npm ci 已装) 跑 .ts 入口,避免维护两份 isProviderManagedEnvVar 列表。
  #
  # 三级分流(runtime hotcfg §2 / M2 消 current 翻转 TOCTOU):
  #   ① supervisor 注入 OC_PLATFORM_BUNDLE_REV(=12hex,与容器 label bundle_rev 同 rev)且对应
  #      rev-pinned entrypoint 存在 → exec 之。**钉死单一 rev**:此刻 current 可能正被 deploy 原子
  #      翻转,直接读 current 会与容器 label 声明的 rev 分叉(TOCTOU);读 bundles/<REV>/ 恒一致。
  #   ② REV 未注入 / 格式非法 / rev 路径不存在(过渡期或 dev)→ current(原子翻转,兼容旧行为)。
  #   ③ 都无 → 镜像内 COPY 副本(裸镜像 / dev fallback)。
  # REV 严格 [0-9a-f]{12} 校验:拒绝任何注入串拼进路径(防 `../` / 绝对路径 / 命令注入)。
  # entrypoint.ts 自身用 realpath(import.meta.url) 自钉所在 bundle —— exec 的就是 rev 路径,
  # 读相对 seed 恒为同一 rev 整套。
  REV="${OC_PLATFORM_BUNDLE_REV:-}"
  EP=""
  if [[ "$REV" =~ ^[0-9a-f]{12}$ ]] && [ -f "/run/oc/platform/bundles/$REV/entrypoint/entrypoint.ts" ]; then
    EP="/run/oc/platform/bundles/$REV/entrypoint/entrypoint.ts"
  fi
  # ② current(原子翻转)
  [ -n "$EP" ] || EP=/run/oc/platform/current/entrypoint/entrypoint.ts
  # ③ 镜像内 COPY 副本
  [ -f "$EP" ] || EP=/usr/local/lib/openclaude/entrypoint.ts
  cd /opt/openclaude
  exec_entrypoint "$EP" "/opt/openclaude"
}

if [[ "${BASH_SOURCE[0]:-}" == "${0}" ]]; then
  main "$@"
fi
