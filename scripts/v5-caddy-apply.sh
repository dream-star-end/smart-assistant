#!/usr/bin/env bash
# v5-caddy-apply.sh — Caddy 生成器**状态机化**(RFC-v5-dual-master-cohort D1/§2)。
#
# 【从 P0 secret 闸 → P3 cohort 状态机】旧实现:v3(默认)+ v5(secret/cookie 闸)手工过渡态。
# v3 已彻底退役,全流量落 v5。P3 起 Caddy 配置由 **deploy_state**(PG 单一权威)派生:
#   - 默认 upstream    → active_slot 端口(A=18790 / B=18795)
#   - /assets/*        → 共享加法式资产池(union pool)**直服**(file_server),跨 lane / abort 后
#                        懒加载 chunk 仍可得(RFC §2:池是并集,GC 保护双在役+回滚代+14 天谱系)
#   - candidate matcher→ 仅 phase∈{canary,finalizing} 且 transition_step≥READY 且有 candidate 时生成:
#                        按当前 generation 的 lane cookie 命中 candidate 端口,active 兜底(RFC D1)
#
# 【基建版兼容 / 纯加法不变量】deploy_state=seed(phase=stable、无 candidate)时,输出 = 只有
# @v5pay + /assets + 默认(→active)三块,**不含任何 candidate 构造**;开 canary 只是**插入**
# 一个 @v5canary 块,seed 的三块逐字节不动 → `--self-check` 断言 diff(seed↔canary) 只有新增(`>`)
# 行、无删除(`<`)行,证明"开灰度不扰动基线路由"。
#
# 用法:
#   scripts/v5-caddy-apply.sh --self-check   # 离线双态渲染 + 纯加法/matcher 断言(不碰 PG/远端)
#   scripts/v5-caddy-apply.sh --render        # 读 deploy_state → 打印将生成的 Caddyfile(不安装)
#   scripts/v5-caddy-apply.sh                 # apply:读 deploy_state → 渲染 → 备份 → validate →
#                                             #        adapt diff → 安装 → reload(期间探活)→ 验证
#   scripts/v5-caddy-apply.sh --verify        # 仅探活(默认落 active;若有 candidate 附带 lane 探测)
#   scripts/v5-caddy-apply.sh --rollback      # 还原最近一次本脚本备份 + reload
#   scripts/v5-caddy-apply.sh --dry-run       # 只打印将执行的动作
#   CADDY_HTTP_PORT=18081 ...                 # 仅隔离预发；非 80 自动 bind 127.0.0.1
#
# deploy-v5.sh 的 canary/finalize/abort lane 在 CAS deploy_state 后调用本脚本(--apply)把状态
# 反映进 Caddy —— CAS 与 Caddy 渲染分离,权威恒在 PG。
set -euo pipefail

KL_HOST="${KL_HOST:-kl-mirror}"
V5_ENV="${V5_ENV:-/etc/openclaude/commercial-v5.env}"
CADDYFILE="/etc/caddy/Caddyfile"
CADDY_HTTP_PORT="${CADDY_HTTP_PORT:-80}"
BACKUP_TAG="pre-v5-p3"
# 共享资产池(union;deploy-v5.sh dist lane 加法式 rsync 各 release 的 dist/assets → 此处 assets/)。
ASSETS_POOL="${ASSETS_POOL:-/opt/openclaude/openclaude-v5-assets}"
UPSTREAM_ERRORS_IMPORT="/etc/caddy/openclaude-v5-upstream-errors.caddy"
PREVIEW_HOST_CADDY="${PREVIEW_HOST_CADDY:-/etc/caddy/openclaude-v5-preview-host.caddy}"
PREVIEW_HOST_INCLUDE="${PREVIEW_HOST_INCLUDE:-0}"
# /etc/caddy/openclaude-v5-preview-host.caddy 仅放行 ^ocp-[0-9a-f]{32}\.claudeai\.chat$，
# 默认探测 Host 必须匹配该模式，否则会被 preview-host 块返回 404 "preview host not found"。
PREVIEW_HOST_VERIFY_HOST="${PREVIEW_HOST_VERIFY_HOST:-ocp-00000000000000000000000000000000.claudeai.chat}"
CADDY_BACKUP_META="${CADDY_BACKUP_META:-/etc/caddy/.v5-caddy-last-backup}"
CADDY_APPLY_LOCK="${CADDY_APPLY_LOCK:-/run/openclaude-v5/caddy-apply.lock}"

# deploy_state 单一权威访问层(与 deploy-v5.sh 共用;lane_hash/CAS/read 同源)。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/v5-deploy-state-lib.sh
source "$SCRIPT_DIR/v5-deploy-state-lib.sh"

DRY=0; MODE="apply"
for a in "$@"; do case "$a" in
  --dry-run)    DRY=1 ;;
  --verify)     MODE="verify" ;;
  --rollback)   MODE="rollback" ;;
  --render)     MODE="render" ;;
  --self-check) MODE="self-check" ;;
  --apply)      MODE="apply" ;;
  *) echo "未知参数 $a" >&2; exit 2 ;;
esac; done
[[ "$CADDY_HTTP_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && (( CADDY_HTTP_PORT <= 65535 )) \
  || { echo "✗ CADDY_HTTP_PORT 必须是 1..65535 的规范十进制端口" >&2; exit 2; }
sshk() { if [[ "$DRY" == 1 ]]; then echo "  [dry-run] ssh $KL_HOST '$*'"; else ssh "$KL_HOST" "$@"; fi; }

slot_port() { case "$1" in A) echo 18790 ;; B) echo 18795 ;; *) echo "" ;; esac; }

# ── 预览宿主配置同步(A=18790 / B=18795):消除 /etc/caddy/openclaude-v5-preview-host.caddy 硬编码死指 A 槽 ──
# 仅替换 reverse_proxy 行中的本机回环双槽端口(localhost|127.0.0.1):(18790|18795)，保留站点域名/TLS/头配置。
sync_preview_host_caddy_local() { # <file> <target_slot>
  local file="$1" target_slot="$2" target_port tmp had_slot_port=0
  target_port="$(slot_port "$target_slot")"
  [[ -n "$target_port" ]] || { echo "✗ sync_preview_host_caddy_local: 非法 target_slot='$target_slot'" >&2; return 2; }
  if [[ ! -f "$file" ]]; then
    echo "  · 预览宿主配置不存在($file)，跳过同步"
    return 0
  fi
  if grep -Eq 'reverse_proxy.*(localhost|127\.0\.0\.1):(18790|18795)([^0-9]|$)' "$file"; then
    had_slot_port=1
  fi
  tmp="${file}.v5p3tmp.$$"
  sed -E "/reverse_proxy/s#((^|[[:space:]])(localhost|127\.0\.0\.1):)(18790|18795)([^0-9]|$)#\1${target_port}\5#g" "$file" > "$tmp"
  if [[ ! -s "$tmp" ]]; then
    rm -f "$tmp"
    echo "✗ 预览宿主配置渲染结果为空($file)" >&2
    return 1
  fi
  if [[ "$had_slot_port" == 1 ]] && ! grep -Eq "reverse_proxy.*(localhost|127\.0\.0\.1):${target_port}([^0-9]|$)" "$tmp"; then
    rm -f "$tmp"
    echo "✗ 预览宿主配置未能更新至目标端口 ${target_port}($file)" >&2
    return 1
  fi
  cp "$file" "${file}.${BACKUP_TAG}.bak"
  mv -f "$tmp" "$file"
  return 0
}

sync_preview_host_caddy_remote() { # <target_slot>
  local target_slot="$1" target_port
  target_port="$(slot_port "$target_slot")"
  [[ -n "$target_port" ]] || { echo "✗ sync_preview_host_caddy_remote: 非法 target_slot='$target_slot'" >&2; return 2; }
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 同步预览宿主配置 $PREVIEW_HOST_CADDY → slot=$target_slot(port=$target_port)"
    return 0
  fi
  echo "── 同步预览宿主配置 $PREVIEW_HOST_CADDY → slot=$target_slot(port=$target_port)──"
  sshk "set -e; f='$PREVIEW_HOST_CADDY'; if [ ! -f \"\$f\" ]; then echo \"  · 远端无预览宿主配置(\$f)，跳过\"; exit 0; fi; tmp=\"\${f}.v5p3tmp.\$\$\"; had=0; if grep -Eq 'reverse_proxy.*(localhost|127\\.0\\.0\\.1):(18790|18795)([^0-9]|$)' \"\$f\"; then had=1; fi; sed -E '/reverse_proxy/s#((^|[[:space:]])(localhost|127\\.0\\.0\\.1):)(18790|18795)([^0-9]|$)#\\1${target_port}\\5#g' \"\$f\" > \"\$tmp\"; test -s \"\$tmp\"; if [ \"\$had\" = 1 ]; then grep -Eq 'reverse_proxy.*(localhost|127\\.0\\.0\\.1):${target_port}([^0-9]|$)' \"\$tmp\"; fi; cp \"\$f\" \"\${f}.${BACKUP_TAG}.bak\"; mv -f \"\$tmp\" \"\$f\"; echo \"  ✓ 已原子更新 \$f → port=${target_port}\""
}

# 探测远端 preview-host.caddy 是否存在（B7: 严格区分 PRESENT=0 / ABSENT=1 / SSH失败=2 fail-closed）。
remote_preview_host_present() {
  [[ "$DRY" == 1 ]] && { [[ "${PREVIEW_HOST_INCLUDE:-0}" == 1 ]]; return $?; }
  local probe="" ssh_rc=0
  probe="$(ssh "$KL_HOST" "if [ -e '$PREVIEW_HOST_CADDY' ]; then printf YES; else printf NO; fi" 2>/dev/null)" || ssh_rc=$?
  if [[ "$ssh_rc" != 0 ]]; then
    echo "✗ remote_preview_host_present: SSH 探测 $PREVIEW_HOST_CADDY 失败(rc=$ssh_rc) — 禁止当作不存在而删除 import!" >&2
    return 2
  fi
  [[ "$probe" == "YES" ]]
}

# 本地不可变代次目录 + 单引用原子切换 + 按 op_tag 条件回滚(B7: 零混代窗口)。
apply_caddy_pair_local() { # <main_dst> <main_src> <preview_dst> <target_slot> <op_tag> <meta_file> [gen_root]
  local main_dst="$1" main_src="$2" preview_dst="$3" target_slot="$4" op_tag="$5" meta_file="$6"
  local gen_root="${7:-$(dirname "$main_dst")/.v5-caddy-generations}"
  local target_port has_preview=0 gen_dir prev_target="" main_in_gen preview_in_gen
  target_port="$(slot_port "$target_slot")"
  [[ -n "$target_port" ]] || { echo "✗ apply_caddy_pair_local: 非法 target_slot='$target_slot'" >&2; return 2; }
  [[ -f "$main_src" ]] || { echo "✗ apply_caddy_pair_local: 缺少 main_src=$main_src" >&2; return 2; }

  gen_dir="${gen_root}/${op_tag}"
  mkdir -p -m 755 "$gen_dir"
  main_in_gen="${gen_dir}/Caddyfile"
  preview_in_gen="${gen_dir}/preview-host.caddy"

  cp "$main_src" "$main_in_gen"
  chmod 644 "$main_in_gen"
  if [[ -n "$preview_dst" && -e "$preview_dst" ]]; then
    has_preview=1
    cp -L "$preview_dst" "$preview_in_gen"
    if ! sync_preview_host_caddy_local "$preview_in_gen" "$target_slot"; then
      rm -rf "$gen_dir"
      return 1
    fi
    rm -f "${preview_in_gen}.${BACKUP_TAG}.bak"
    sed -E "s|^import[[:space:]]+${preview_dst}$|import ${preview_in_gen}|" "$main_src" > "$main_in_gen"
    chmod 644 "$main_in_gen" "$preview_in_gen"
  fi

  if command -v caddy >/dev/null 2>&1; then
    if ! caddy validate --config "$main_in_gen" --adapter caddyfile >/dev/null 2>&1; then
      rm -rf "$gen_dir"
      echo "✗ apply_caddy_pair_local: combined caddy validate 失败" >&2
      return 1
    fi
  fi

  if [[ -L "${gen_root}/current" ]]; then
    prev_target="$(readlink -f "${gen_root}/current" 2>/dev/null || true)"
  elif [[ -e "$main_dst" ]]; then
    local base_dir="${gen_root}/pre-${op_tag}"
    mkdir -p -m 755 "$base_dir"
    cp -L "$main_dst" "${base_dir}/Caddyfile"
    chmod 644 "${base_dir}/Caddyfile"
    if [[ "$has_preview" == 1 && -e "$preview_dst" ]]; then
      cp -L "$preview_dst" "${base_dir}/preview-host.caddy"
      sed -E "s|^import[[:space:]]+${preview_dst}$|import ${base_dir}/preview-host.caddy|" "${base_dir}/Caddyfile" > "${base_dir}/Caddyfile.tmp"
      mv -f "${base_dir}/Caddyfile.tmp" "${base_dir}/Caddyfile"
      chmod 644 "${base_dir}/Caddyfile" "${base_dir}/preview-host.caddy"
    fi
    prev_target="$base_dir"
  fi

  if [[ ! -L "${gen_root}/current" && -n "$prev_target" ]]; then
    ln -sfnT "$prev_target" "${gen_root}/current"
  fi
  if [[ ! -L "$main_dst" || "$(readlink "$main_dst" 2>/dev/null || true)" != "${gen_root}/current/Caddyfile" ]]; then
    ln -sfnT "${gen_root}/current/Caddyfile" "${main_dst}.link.$$"
    mv -Tf "${main_dst}.link.$$" "$main_dst"
  fi
  if [[ "$has_preview" == 1 ]]; then
    if [[ ! -L "$preview_dst" || "$(readlink "$preview_dst" 2>/dev/null || true)" != "${gen_root}/current/preview-host.caddy" ]]; then
      ln -sfnT "${gen_root}/current/preview-host.caddy" "${preview_dst}.link.$$"
      mv -Tf "${preview_dst}.link.$$" "$preview_dst"
    fi
  fi

  # 单引用原子切换：一次 mv -Tf 同时翻转 main + preview！
  ln -sfnT "$gen_dir" "${gen_root}/.current.${op_tag}"
  mv -Tf "${gen_root}/.current.${op_tag}" "${gen_root}/current"

  printf 'op_tag=%s\nhas_preview=%s\ngen_root=%s\ncurrent_dir=%s\nprev_dir=%s\n' \
    "$op_tag" "$has_preview" "$gen_root" "$gen_dir" "$prev_target" > "${meta_file}.tmp.$$"
  mv -f "${meta_file}.tmp.$$" "$meta_file"
  return 0
}

rollback_caddy_pair_local() { # <main_dst> <preview_dst> <meta_file> [expected_op_tag]
  local main_dst="$1" preview_dst="$2" meta_file="$3" expected_op="${4:-}"
  local op_tag="" has_preview=0 gen_root="" prev_dir=""
  [[ -f "$meta_file" ]] || { echo "✗ rollback_caddy_pair_local: 缺配对快照元数据 $meta_file" >&2; return 1; }
  op_tag="$(sed -n 's/^op_tag=//p' "$meta_file" | head -n1)"
  has_preview="$(sed -n 's/^has_preview=//p' "$meta_file" | head -n1)"
  gen_root="$(sed -n 's/^gen_root=//p' "$meta_file" | head -n1)"
  prev_dir="$(sed -n 's/^prev_dir=//p' "$meta_file" | head -n1)"
  [[ -n "$op_tag" ]] || { echo "✗ rollback_caddy_pair_local: op_tag 为空" >&2; return 1; }
  if [[ -n "$expected_op" && "$op_tag" != "$expected_op" ]]; then
    echo "· rollback_caddy_pair_local: 跳过过期 op=$expected_op(当前权威 op=$op_tag)" >&2
    return 0
  fi
  if [[ -n "$gen_root" && -n "$prev_dir" ]]; then
    [[ -f "${prev_dir}/Caddyfile" ]] || { echo "✗ rollback_caddy_pair_local: 缺前代目录 Caddyfile: $prev_dir" >&2; return 1; }
    if [[ "$has_preview" == 1 && ! -f "${prev_dir}/preview-host.caddy" ]]; then
      echo "✗ rollback_caddy_pair_local: 缺前代目录成对 preview-host.caddy: $prev_dir(拒绝半回滚)" >&2
      return 1
    fi
    chmod 755 "$prev_dir"
    chmod 644 "${prev_dir}/Caddyfile"
    [[ "$has_preview" == 1 ]] && chmod 644 "${prev_dir}/preview-host.caddy"
    if command -v caddy >/dev/null 2>&1; then
      caddy validate --config "${prev_dir}/Caddyfile" --adapter caddyfile >/dev/null 2>&1 || {
        echo "✗ rollback_caddy_pair_local: 前代配置 validate 失败: $prev_dir" >&2
        return 1
      }
    fi
    ln -sfnT "$prev_dir" "${gen_root}/.rb.${op_tag}"
    mv -Tf "${gen_root}/.rb.${op_tag}" "${gen_root}/current"
    return 0
  fi
  local main_bak="${main_dst}.${op_tag}.bak"
  [[ -f "$main_bak" ]] || { echo "✗ rollback_caddy_pair_local: 缺主文件备份 $main_bak" >&2; return 1; }
  if [[ "$has_preview" == 1 ]]; then
    local preview_bak="${preview_dst}.${op_tag}.bak"
    [[ -f "$preview_bak" ]] || { echo "✗ rollback_caddy_pair_local: 缺成对 preview 备份 $preview_bak(拒绝半回滚)" >&2; return 1; }
    cp "$preview_bak" "${preview_dst}.rb.${op_tag}"
    chmod 644 "${preview_dst}.rb.${op_tag}"
    mv -f "${preview_dst}.rb.${op_tag}" "$preview_dst"
  fi
  cp "$main_bak" "${main_dst}.rb.${op_tag}"
  chmod 644 "${main_dst}.rb.${op_tag}"
  mv -f "${main_dst}.rb.${op_tag}" "$main_dst"
  return 0
}

# ── 通用 reverse_proxy 尾块(header_up + 超时;ws 版带 stream_close_delay)──
# 用函数收口,保证 @v5pay / 默认 / candidate 各块的转发参数**同一套**,避免复制漂移。
_rp_ws_body() { cat <<'BODY'
			header_up Host {host}
			header_up X-Real-IP {remote_host}
			header_up X-Forwarded-For {remote_host}
			header_up X-Forwarded-Proto {scheme}
			stream_close_delay 5m
BODY
}
_rp_http_body() { cat <<'BODY'
			header_up Host {host}
			header_up X-Real-IP {remote_host}
			header_up X-Forwarded-For {remote_host}
			header_up X-Forwarded-Proto {scheme}
			transport http {
				read_timeout 300s
				write_timeout 300s
			}
BODY
}

# ── 核心生成器(纯函数;所有输入显式传参 → --self-check 可离线驱动任意状态)──
# 参数:generation phase transition_step active_slot candidate_slot
gen_caddyfile() {
  local generation="$1" phase="$2" step="$3" active_slot="$4" candidate_slot="$5"
  local active_port candidate_port default_slot="$4" default_port emit_canary=0
  local site_address="http://claudeai.chat"
  [[ "$CADDY_HTTP_PORT" == 80 ]] || site_address="${site_address}:${CADDY_HTTP_PORT}"
  active_port="$(slot_port "$active_slot")"
  [[ -n "$active_port" ]] || { echo "gen_caddyfile: 非法 active_slot='$active_slot'" >&2; return 2; }
  # ── 相位感知的 matcher / 默认 upstream 决策(transition_step 是 phase 内步序,须按 phase 解释)──
  case "$phase" in
    canary)
      # 准备期(step<READY)对流量**不可见**,不产 matcher(即使 candidate unit 已起)。
      if [[ -n "$candidate_slot" && "$step" -ge "$DS_STEP_CANARY_READY" ]]; then emit_canary=1; fi
      # 默认恒 → active(cohort 用户经 lane cookie 命中 candidate,非 cohort 落 active)。
      ;;
    finalizing)
      # candidate 已 READY 并 100% 放量:matcher 恒可见;§D5 step②(step≥2)默认 upstream 亦切 candidate。
      if [[ -n "$candidate_slot" ]]; then
        emit_canary=1
        [[ "$step" -ge 2 ]] && default_slot="$candidate_slot"
      fi
      ;;
    aborting|stable|*)
      : # 摘 candidate matcher;默认恒 → active_slot(旧;active_slot 直到 finalize step7 才翻转)
      ;;
  esac
  default_port="$(slot_port "$default_slot")"
  [[ -n "$default_port" ]] || { echo "gen_caddyfile: 非法 default_slot='$default_slot'" >&2; return 2; }
  if [[ "$emit_canary" == 1 ]]; then
    candidate_port="$(slot_port "$candidate_slot")"
    [[ -n "$candidate_port" ]] || { echo "gen_caddyfile: 非法 candidate_slot='$candidate_slot'" >&2; return 2; }
  fi

  cat <<CADDY
# OpenClaude v5 reverse proxy —— 由 scripts/v5-caddy-apply.sh 从 deploy_state 生成(勿手改)。
# generation=$generation phase=$phase transition_step=$step active_slot=$active_slot candidate_slot=${candidate_slot:-<none>} default_slot=$default_slot
{
	auto_https off
}

${site_address} {
CADDY
  # 非默认端口仅服务隔离预发，强制 loopback bind；生产默认 80 不输出此行，保持 golden 不变。
  [[ "$CADDY_HTTP_PORT" == 80 ]] || printf '\tbind 127.0.0.1\n'
  cat <<CADDY
	log {
		output file /var/log/caddy/claudeai-access.log {
			roll_size 100mb
			roll_keep 5
			roll_keep_for 168h
		}
		format json
	}

	encode gzip zstd

	@websocket {
		header Connection *Upgrade*
		header Upgrade websocket
	}
	# v5 支付回调:虎皮椒服务器回调不带 lane cookie,按 path 定向 active slot(计费权威在 PG,
	# active 处理正确;放最前,先于 candidate matcher,确保回调恒落 active)。
	@v5pay path /api/payment/hupi/callback-v5
CADDY

  # candidate matcher(仅 canary READY;RFC D1 cookie 编码 g<generation>.<slot>,只匹配当前代次)
  if [[ "$emit_canary" == 1 ]]; then
    cat <<CADDY
	# cohort 灰度:仅**当前 generation** 的 lane cookie 命中 candidate(陈旧代次 cookie 不命中→落 active)。
	@v5canary header_regexp oc_v5lane Cookie "(^|; )oc_v5lane=g${generation}\\.${candidate_slot}"
CADDY
  fi

  # ── @v5pay → active ──
  cat <<CADDY

	handle @v5pay {
		reverse_proxy localhost:${active_port} {
			header_up Host {host}
			header_up X-Real-IP {remote_host}
			header_up X-Forwarded-For {remote_host}
			header_up X-Forwarded-Proto {scheme}
		}
	}

	# Versioned desktop releases are independent of Web's 14-day asset GC.
	# Serve attachment bytes directly (including Range), never a 302 or SPA.
	handle /desktop-downloads/* {
		root * /opt/openclaude/openclaude-v5-desktop
		@installer path *.exe *.dmg
		header @installer Content-Disposition "attachment"
		header X-Content-Type-Options "nosniff"
		file_server
	}

	# ── /assets/* → 共享 union 资产池直服(lane 无关;跨 lane/abort 懒加载 chunk 仍可得,RFC §2)──
	#
	# 安全:sourcemap 绝不出公网。2026-07-26 实测 /assets/main-*.js.map 公网 200、901KB、
	# 含全量 sourcesContent(= 源码泄漏)。
	#
	# 【必读,踩过的坑】首版把 @sourcemap 匹配器写成**独立的、排在本块之前的**
	# handle,想当然以为"handle 按书写顺序互斥求值"。**错了** —— Caddyfile adapter 会按
	# 路径**特异性**给同组 handle 重排,编译出来的实际顺序是:
	#     /assets/*   ← 更具体,排前面
	#     *.map       ← 排后面,永不命中
	# 文本顺序断言与 self-check 全部因此失效,只有部署活体门(smoke_sourcemap_sealed 真去
	# GET 一次)抓住了它。教训:**Caddyfile 的书写顺序不等于匹配顺序**。
	#
	# 现在把守卫**嵌进** /assets 处理块内,并用 route 包住 —— route 的语义就是"保持写法
	# 顺序、不重排",这是唯一不依赖 adapter 内部排序规则的写法。
	# 与 vite 的 sourcemap:hidden(不写 sourceMappingURL)、deploy-v5.sh 的 rsync --exclude
	# (不进池)构成纵深防御:即使池里残留历史 .map(存量 7312 个),这一层也让它不可达。
	# 注意:本 heredoc 是非引号形式(要插值资产池路径),注释里严禁出现反引号或
	# 美元加圆括号的命令替换写法 —— 会被 shell 真的当命令执行掉(本块首版就踩过)。
	handle /assets/* {
		root * ${ASSETS_POOL}
		route {
			@sourcemap path *.map
			respond @sourcemap 404
			file_server
		}
	}
CADDY

  # ── @v5canary → candidate(first[candidate,active];active health + passive;仅连接失败重试 2s)──
  if [[ "$emit_canary" == 1 ]]; then
    cat <<CADDY

	handle @v5canary {
		reverse_proxy @websocket localhost:${candidate_port} localhost:${active_port} {
			lb_policy first
			lb_try_duration 2s
			health_uri /healthz
			health_interval 3s
			health_timeout 2s
			health_status 200
			max_fails 2
			fail_duration 10s
$(_rp_ws_body)
		}
		reverse_proxy localhost:${candidate_port} localhost:${active_port} {
			lb_policy first
			lb_try_duration 2s
			health_uri /healthz
			health_interval 3s
			health_timeout 2s
			health_status 200
			max_fails 2
			fail_duration 10s
$(_rp_http_body)
		}
	}
CADDY
  fi

  # ── 默认(无 lane 标签)→ active slot ──
  cat <<CADDY

	handle {
		reverse_proxy @websocket localhost:${default_port} {
$(_rp_ws_body)
			lb_try_duration 15s
			lb_try_interval 250ms
		}
		reverse_proxy localhost:${default_port} {
$(_rp_http_body)
			lb_try_duration 15s
			lb_try_interval 250ms
		}
	}
	import ${UPSTREAM_ERRORS_IMPORT}
}
CADDY
  if [[ "${PREVIEW_HOST_INCLUDE:-0}" == 1 ]]; then
    printf '\nimport %s\n' "${PREVIEW_HOST_CADDY}"
  fi
}

# 读 deploy_state → 渲染当前应生效的 Caddyfile(apply/render/verify 用)。
render_from_state() {
  # dry-run:绝不碰 PG/远端;用占位(可经 DS_DRY_* 由调用方透传 lane 状态,预览将生成的 Caddyfile)。
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] render_from_state 用占位 deploy_state(gen=${DS_DRY_GEN:-42} phase=${DS_DRY_PHASE:-stable} step=${DS_DRY_STEP:-0} active=${DS_DRY_ACTIVE:-A} candidate=${DS_DRY_CAND:-<none>})" >&2
    gen_caddyfile "${DS_DRY_GEN:-42}" "${DS_DRY_PHASE:-stable}" "${DS_DRY_STEP:-0}" "${DS_DRY_ACTIVE:-A}" "${DS_DRY_CAND:-}"
    return 0
  fi
  ds_load || { echo "✗ 无法读取 deploy_state(未 seed / PG 不可达)" >&2; return 1; }
  # MAJOR 2:DS_RENDER_STEP_OVERRIDE 让 finalize 能"先按 step2 语义渲染默认→candidate + reload + 硬验证,
  # 成功后才 CAS transition_step=2"——避免"记录 step2 但 Caddy 未真正切/未验证"的状态-现实撕裂。
  local step="$DS_transition_step"
  [[ -n "${DS_RENDER_STEP_OVERRIDE:-}" ]] && step="$DS_RENDER_STEP_OVERRIDE"
  echo "  · deploy_state: gen=$DS_generation phase=$DS_phase step=$step(db=$DS_transition_step) active=$DS_active_slot candidate=${DS_candidate_slot:-<none>}" >&2
  gen_caddyfile "$DS_generation" "$DS_phase" "$step" "$DS_active_slot" "$DS_candidate_slot"
}

# ── 离线双态自检(不碰 PG/远端):seed 纯加法不变量 + canary matcher 精确性 ──
self_check() {
  local seed canary canary_prep tmp; tmp="$(mktemp -d)"
  # seed:stable,无 candidate
  gen_caddyfile 41 stable 0 A ""            > "$tmp/seed"
  # canary 准备期:step<READY → 不应出现 matcher
  gen_caddyfile 42 canary 0 A B             > "$tmp/canary_prep"
  # canary READY:step≥READY → matcher 出现
  gen_caddyfile 42 canary "$DS_STEP_CANARY_READY" A B > "$tmp/canary"

  local ok=1
  # if-based:set -e 下 grep 未命中(rc=1)不得让 helper 以非零退出而中止 self_check。
  _need()  { if ! grep -q -- "$2" "$1"; then echo "  ✗ [$3] 缺: $2" >&2; ok=0; fi; }
  _deny()  { if   grep -q -- "$2" "$1"; then echo "  ✗ [$3] 不应出现: $2" >&2; ok=0; fi; }

  echo "── self-check ①:seed 态(现行/基建版)──"
  _deny "$tmp/seed"  '@v5canary'                'seed'   # seed 绝无 candidate 构造
  _deny "$tmp/seed"  'localhost:18795'          'seed'   # seed 绝不出现 B 端口
  _need "$tmp/seed"  'localhost:18790'          'seed'   # 默认 → active(A)
  _need "$tmp/seed"  'handle /desktop-downloads/\*' 'seed'
  _need "$tmp/seed"  'root \* /opt/openclaude/openclaude-v5-desktop' 'seed'
  _need "$tmp/seed"  'header @installer Content-Disposition "attachment"' 'seed'
  _need "$tmp/seed"  'handle /assets/\*'        'seed'   # /assets 直服
  _need "$tmp/seed"  'root \* /opt/openclaude/openclaude-v5-assets' 'seed'
  _need "$tmp/seed"  'import /etc/caddy/openclaude-v5-upstream-errors.caddy' 'seed'
  _need "$tmp/seed"  '@v5pay path /api/payment/hupi/callback-v5' 'seed'
  # sourcemap 拦截:两种形态都必须有,且必须**先于** /assets 直服(handle 按书写顺序互斥求值;
  # 排在后面等于永不命中 —— 这正是只断言"存在"会漏掉的那类静默失效)。
  # sourcemap 守卫必须**嵌在** /assets 处理块内、并被 route 包住。
  # 不再断言"文本上排在前面":Caddyfile adapter 会按路径特异性重排同组 handle,
  # 文本顺序 ≠ 匹配顺序(首版就是这么漏的,见模板里的坑注释)。route 的语义是
  # "保持写法顺序不重排",所以只要守卫在 route 内且位于 file_server 之前即成立。
  _sourcemap_guard() { # <file> <label>
    local block
    block="$(awk '/^\thandle \/assets\/\*/{f=1} f{print} f&&/^\t}/{exit}' "$1")"
    if [[ -z "$block" ]]; then
      echo "  ✗ [$2] 找不到 handle /assets/* 块" >&2; ok=0; return
    fi
    grep -q 'route {' <<<"$block" \
      || { echo "  ✗ [$2] /assets 块内缺 route(不用 route 就会被 adapter 重排)" >&2; ok=0; }
    grep -q '@sourcemap path \*\.map' <<<"$block" \
      || { echo "  ✗ [$2] /assets 块内缺 @sourcemap 匹配器" >&2; ok=0; }
    grep -q 'respond @sourcemap 404' <<<"$block" \
      || { echo "  ✗ [$2] /assets 块内缺 respond @sourcemap 404" >&2; ok=0; }
    local r f
    r="$(grep -n 'respond @sourcemap 404' <<<"$block" | head -1 | cut -d: -f1)"
    f="$(grep -n 'file_server'            <<<"$block" | head -1 | cut -d: -f1)"
    if [[ -z "$r" || -z "$f" || "$r" -ge "$f" ]]; then
      echo "  ✗ [$2] respond @sourcemap 404 必须在 route 内位于 file_server 之前(respond=${r:-<none>} file_server=${f:-<none>})" >&2; ok=0
    fi
  }
  _sourcemap_guard "$tmp/seed" 'seed'

  echo "── self-check ②:canary 准备期(step<READY)matcher 不可见 ──"
  _deny "$tmp/canary_prep" '@v5canary'          'canary-prep'

  echo "── self-check ③:canary READY matcher 精确性(RFC D1)──"
  _need "$tmp/canary" '@v5canary header_regexp oc_v5lane Cookie "(^|; )oc_v5lane=g42\\.B"' 'canary'
  _need "$tmp/canary" 'localhost:18795 localhost:18790' 'canary'   # first[candidate,active]
  _need "$tmp/canary" 'lb_policy first'         'canary'
  _need "$tmp/canary" 'lb_try_duration 2s'      'canary'
  _need "$tmp/canary" 'health_uri /healthz'     'canary'
  _need "$tmp/canary" 'health_interval 3s'      'canary'
  _need "$tmp/canary" 'health_timeout 2s'       'canary'
  _need "$tmp/canary" 'max_fails 2'             'canary'
  _need "$tmp/canary" 'fail_duration 10s'       'canary'
  # canary 形态同样必须拦死 sourcemap(灰度用户也不得拿到源码)。
  _sourcemap_guard "$tmp/canary" 'canary'

  echo "── self-check ④:finalizing/aborting 相位(相位感知 step 解释)──"
  local fin1 fin2 abo; fin1="$tmp/fin1"; fin2="$tmp/fin2"; abo="$tmp/abo"
  gen_caddyfile 42 finalizing 1 A B > "$fin1"   # step1:matcher 可见,默认仍 → active
  gen_caddyfile 42 finalizing 2 A B > "$fin2"   # step2:matcher 可见,默认切 → candidate
  gen_caddyfile 42 aborting   0 A B > "$abo"    # aborting:摘 matcher,默认回 active
  _need "$fin1" '@v5canary'                'finalizing-1'
  _need "$fin1" 'handle {'                 'finalizing-1'
  # finalizing step1 默认块仍 → active(18790):默认 handle 内应含 localhost:18790
  grep -A6 'handle {' "$fin1" | grep -q 'localhost:18790' || { echo "  ✗ [finalizing-1] 默认应仍→active(18790)" >&2; ok=0; }
  _need "$fin2" '@v5canary'                'finalizing-2'
  # finalizing step2 默认块 → candidate(18795)
  grep -A6 'handle {' "$fin2" | grep -q 'localhost:18795' || { echo "  ✗ [finalizing-2] 默认应→candidate(18795)" >&2; ok=0; }
  # 支付回调是无 lane cookie 的外部请求，finalizing 默认切 candidate 后仍必须钉 active。
  grep -A2 'handle @v5pay' "$fin2" | grep -q 'localhost:18790' || { echo "  ✗ [finalizing-2] 支付回调必须恒→active(18790)" >&2; ok=0; }
  # P2-B 优雅排空对齐断言:finalizing step2 默认块必须保留 WS stream_close_delay、HTTP read/write_timeout 与 lb_try_duration,
  # 确保 reload 后旧槽已有长连接自然完成、新连接瞬间切往 candidate 无 503 空窗。
  local fin2_default_block
  fin2_default_block="$(awk '/^\thandle \{$/{f=1} f{print} f&&/^\t\}$/{exit}' "$fin2")"
  grep -q 'stream_close_delay 5m' <<<"$fin2_default_block" || { echo "  ✗ [finalizing-2] 默认 WS 块缺 stream_close_delay 5m" >&2; ok=0; }
  grep -q 'read_timeout 300s'     <<<"$fin2_default_block" || { echo "  ✗ [finalizing-2] 默认 HTTP 块缺 read_timeout 300s" >&2; ok=0; }
  grep -q 'write_timeout 300s'    <<<"$fin2_default_block" || { echo "  ✗ [finalizing-2] 默认 HTTP 块缺 write_timeout 300s" >&2; ok=0; }
  grep -q 'lb_try_duration 15s'   <<<"$fin2_default_block" || { echo "  ✗ [finalizing-2] 默认块缺 lb_try_duration 15s" >&2; ok=0; }
  grep -q 'lb_try_interval 250ms' <<<"$fin2_default_block" || { echo "  ✗ [finalizing-2] 默认块缺 lb_try_interval 250ms" >&2; ok=0; }
  _deny "$abo" '@v5canary'                 'aborting'
  grep -A6 'handle {' "$abo" | grep -q 'localhost:18790' || { echo "  ✗ [aborting] 默认应回 active(18790)" >&2; ok=0; }
  echo "  ✓ finalizing step1 默认→active、step2 默认→candidate、aborting 摘 matcher 默认回 active"

  echo "── self-check ⑤:seed↔canary 纯加法(seed 三块逐字节不动,只插入 @v5canary)──"
  # 归一化首部状态注释整行(seed/canary 的 gen/phase/step/candidate 本就不同,与路由无关),
  # 再比对:删除(`<`)行必须为 0 → 证明基线三块逐字节不动。
  local seed_n canary_n; seed_n="$tmp/seed.n"; canary_n="$tmp/canary.n"
  sed -E 's/^# generation=.*/# HDR/' "$tmp/seed"   > "$seed_n"
  sed -E 's/^# generation=.*/# HDR/' "$tmp/canary" > "$canary_n"
  local removed; removed="$(diff "$seed_n" "$canary_n" | grep -c '^<' || true)"
  if [[ "$removed" != 0 ]]; then
    echo "  ✗ canary 相对 seed 有 $removed 处删除行(应为纯加法):" >&2
    diff "$seed_n" "$canary_n" | grep '^<' >&2
    ok=0
  else
    echo "  ✓ 纯加法:canary 相对 seed 无删除行(基线路由零扰动)"
  fi
  local added; added="$(diff "$seed_n" "$canary_n" | grep -c '^>' || true)"
  echo "  · 新增行数(@v5canary matcher+handle)= $added"

  echo "── self-check ⑥:preview-host.caddy A/B 切槽端口同步 + 默认探测 Host 正则 ──"
  if [[ "$PREVIEW_HOST_VERIFY_HOST" =~ ^ocp-[0-9a-f]{32}\.claudeai\.chat$ ]]; then
    echo "  ✓ [preview-verify-host] PREVIEW_HOST_VERIFY_HOST=${PREVIEW_HOST_VERIFY_HOST} 匹配预览 Host 正则"
  else
    echo "  ✗ [preview-verify-host] PREVIEW_HOST_VERIFY_HOST=${PREVIEW_HOST_VERIFY_HOST} 不匹配 ^ocp-[0-9a-f]{32}\.claudeai\.chat$" >&2
    ok=0
  fi
  local preview_file="$tmp/preview-host.caddy"
  cat > "$preview_file" <<'PREVIEW'
http://preview.claudeai.chat {
	reverse_proxy localhost:18790 {
		header_up Host {host}
	}
	handle /ws/* {
		reverse_proxy 127.0.0.1:18790 {
			header_up Host {host}
		}
	}
}
PREVIEW
  if sync_preview_host_caddy_local "$preview_file" B; then
    _need "$preview_file" 'localhost:18795' 'preview-slot-B'
    _need "$preview_file" '127.0.0.1:18795' 'preview-slot-B'
    _deny "$preview_file" ':18790'          'preview-slot-B'
  else
    echo "  ✗ [preview-slot-B] sync_preview_host_caddy_local 失败" >&2
    ok=0
  fi
  if command -v caddy >/dev/null 2>&1; then
    caddy validate --config "$preview_file" --adapter caddyfile >/dev/null 2>&1 \
      && echo "  ✓ caddy validate preview-host(B=18795) 通过" \
      || { echo "  ✗ caddy validate preview-host(B=18795) 失败" >&2; ok=0; }
  fi
  if sync_preview_host_caddy_local "$preview_file" A; then
    _need "$preview_file" 'localhost:18790' 'preview-slot-A'
    _need "$preview_file" '127.0.0.1:18790' 'preview-slot-A'
    _deny "$preview_file" ':18795'          'preview-slot-A'
  else
    echo "  ✗ [preview-slot-A] sync_preview_host_caddy_local 失败" >&2
    ok=0
  fi
  if command -v caddy >/dev/null 2>&1; then
    caddy validate --config "$preview_file" --adapter caddyfile >/dev/null 2>&1 \
      && echo "  ✓ caddy validate preview-host(A=18790) 通过" \
      || { echo "  ✗ caddy validate preview-host(A=18790) 失败" >&2; ok=0; }
  fi
  echo "  ✓ preview-host.caddy A(18790)↔B(18795) 原子同步断言通过"

  echo "── self-check ⑦:主配置 import preview-host 完整配置树 + 成对事务切换/回滚 ──"
  local main_cur="$tmp/Caddyfile.cur" main_new="$tmp/Caddyfile.new" pair_meta="$tmp/pair.meta"
  PREVIEW_HOST_INCLUDE=1 PREVIEW_HOST_CADDY="$preview_file" gen_caddyfile 41 stable 0 A "" > "$main_cur"
  PREVIEW_HOST_INCLUDE=1 PREVIEW_HOST_CADDY="$preview_file" gen_caddyfile 42 finalizing 2 A B > "$main_new"
  _need "$main_cur" "^import ${preview_file}$" 'preview-import-seed'
  _need "$main_new" "^import ${preview_file}$" 'preview-import-fin2'
  if apply_caddy_pair_local "$main_cur" "$main_new" "$preview_file" B "op-selfcheck" "$pair_meta"; then
    _need "$main_cur" 'localhost:18795' 'pair-apply-main'
    _need "$preview_file" 'localhost:18795' 'pair-apply-preview'
    if rollback_caddy_pair_local "$main_cur" "$preview_file" "$pair_meta"; then
      _need "$main_cur" 'localhost:18790' 'pair-rollback-main'
      _need "$preview_file" 'localhost:18790' 'pair-rollback-preview'
    else
      echo "  ✗ [pair-rollback] rollback_caddy_pair_local 失败" >&2; ok=0
    fi
  else
    echo "  ✗ [pair-apply] apply_caddy_pair_local 失败" >&2; ok=0
  fi
  echo "  ✓ 主配置顶层 import preview-host + 成对快照事务切换/回滚断言通过"

  echo "── 渲染样例(供人工核对)──"
  echo "  [seed]  默认→active(A/18790)、/assets 直服、无 matcher"
  echo "  [canary] 追加 @v5canary → candidate(B/18795) first-fallback active"
  # 若本机装了 caddy,顺带 validate 两态(非必需,缺失则跳过)
  if command -v caddy >/dev/null 2>&1; then
    caddy validate --config "$tmp/seed"   --adapter caddyfile >/dev/null 2>&1 && echo "  ✓ caddy validate seed 通过"   || echo "  ⚠ caddy validate seed 失败(见上)"
    caddy validate --config "$tmp/canary" --adapter caddyfile >/dev/null 2>&1 && echo "  ✓ caddy validate canary 通过" || echo "  ⚠ caddy validate canary 失败(见上)"
  else
    echo "  (本机无 caddy 二进制,跳过 validate;远端 apply 时会 validate)"
  fi
  rm -rf "$tmp"
  [[ "$ok" == 1 ]] || { echo "✗ self-check 失败" >&2; return 1; }
  echo "✓ self-check 通过(seed 纯加法不变量 + canary matcher 精确)"
}

verify_routing() {
  echo "── 验证分流(默认 → active;canary READY 时附带 lane cookie 探测)──"
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] 探默认 /healthz(应 active);canary READY 时带 lane cookie 探 candidate"; return 0; }
  ds_load || { echo "✗ 读 deploy_state 失败" >&2; return 1; }
  local step="$DS_transition_step"
  [[ -n "${DS_RENDER_STEP_OVERRIDE:-}" ]] && step="$DS_RENDER_STEP_OVERRIDE"
  # 期望默认 slot(与 gen_caddyfile 同逻辑):finalizing ∧ step>=2 → candidate;否则 active。
  local exp_default="$DS_active_slot"
  if [[ "$DS_phase" == "finalizing" && -n "$DS_candidate_slot" && "$step" -ge 2 ]]; then exp_default="$DS_candidate_slot"; fi
  local exp_default_port; exp_default_port="$(slot_port "$exp_default")"
  # 默认(无 lane cookie):经 Caddy 回源应命中 exp_default,healthz ok
  local dresp; dresp="$(ssh "$KL_HOST" "curl -fsS -H 'Host: claudeai.chat' http://127.0.0.1:${CADDY_HTTP_PORT}/healthz" 2>/dev/null || true)"
  echo "  默认 /healthz(应 slot=$exp_default:$exp_default_port): $dresp"
  [[ -z "$dresp" ]] && { echo "✗ 默认请求无响应(受影响!)" >&2; return 1; }
  echo "$dresp" | grep -q '"ok":true' || { echo "✗ 默认 /healthz ok!=true" >&2; return 1; }
  # BLOCKER 5②:断言响应**确实来自期望 slot**(healthz 顶层/leadership 的 slot 字段),而非只看 ok:true。
  echo "$dresp" | grep -q "\"slot\":\"$exp_default\"" || {
    echo "✗ 默认路由响应 slot != $exp_default(路由未生效或落错 slot;healthz 缺 slot 字段=master 过旧)。拒绝。" >&2
    return 1
  }
  # B7:当 preview-host 配置存在时，同时验证 preview 域命中同一期望槽；探测 SSH 错误必 fail-closed!
  local verify_prev="${VERIFY_PREVIEW_HOST:-0}"
  if [[ "$verify_prev" != 1 ]]; then
    local prev_rc=0
    remote_preview_host_present || prev_rc=$?
    if [[ "$prev_rc" == 0 ]]; then
      verify_prev=1
    elif [[ "$prev_rc" == 2 ]]; then
      echo "✗ verify_routing: 无法确认 preview-host 是否存在(SSH 失败)，fail-closed 拒绝" >&2
      return 1
    fi
  fi
  if [[ "$verify_prev" == 1 ]]; then
    local presp
    presp="$(ssh "$KL_HOST" "curl -fsS -H 'Host: ${PREVIEW_HOST_VERIFY_HOST}' http://127.0.0.1:${CADDY_HTTP_PORT}/healthz" 2>/dev/null || true)"
    echo "  preview(${PREVIEW_HOST_VERIFY_HOST}) /healthz(应 slot=$exp_default:$exp_default_port): $presp"
    [[ -n "${presp//[[:space:]]/}" ]] || { echo "✗ preview 域无响应" >&2; return 1; }
    echo "$presp" | grep -q '"ok":true' || { echo "✗ preview 域 /healthz ok!=true" >&2; return 1; }
    echo "$presp" | grep -q "\"slot\":\"$exp_default\"" || {
      echo "✗ preview 域响应 slot != $exp_default(preview-host 未加载或未同步端口)。拒绝。" >&2
      return 1
    }
  fi
  # canary/finalizing READY:带当前代次 lane cookie 应命中 candidate 且响应 slot=candidate
  if [[ "$DS_phase" == "canary" || "$DS_phase" == "finalizing" ]] && [[ -n "$DS_candidate_slot" ]] && [[ "$step" -ge "$DS_STEP_CANARY_READY" ]]; then
    local cport cookie cresp; cport="$(slot_port "$DS_candidate_slot")"
    cookie="oc_v5lane=g${DS_generation}.${DS_candidate_slot}"
    cresp="$(ssh "$KL_HOST" "curl -fsS -H 'Host: claudeai.chat' -H 'Cookie: $cookie' http://127.0.0.1:${CADDY_HTTP_PORT}/healthz" 2>/dev/null || true)"
    echo "  lane cookie=$cookie /healthz(应 candidate=$DS_candidate_slot:$cport): $cresp"
    echo "$cresp" | grep -q '"ok":true' || { echo "✗ lane cookie 未命中健康 candidate" >&2; return 1; }
    echo "$cresp" | grep -q "\"slot\":\"$DS_candidate_slot\"" || {
      echo "✗ lane cookie 响应 slot != candidate($DS_candidate_slot)(matcher 未生效/落错 slot)。拒绝。" >&2
      return 1
    }
  fi
  echo "✓ 分流验证通过(默认 slot=$exp_default 已核实)"
}

# main guard:被 source(如单测 gen_caddyfile)时只定义函数,不执行任何 mode。
[[ "${BASH_SOURCE[0]}" == "${0}" ]] || return 0

case "$MODE" in
  self-check) self_check ;;
  render)
    render_from_state
    ;;
  verify) verify_routing ;;
  rollback)
    echo "══ Caddy paired rollback ← $CADDY_BACKUP_META (fallback $BACKUP_TAG) ══"
    CADDY_GEN_ROOT="${CADDY_GEN_ROOT:-$(dirname "$CADDYFILE")/v5-generations}"
    sshk "set -euo pipefail
mkdir -p -m 700 '$(dirname "$CADDY_APPLY_LOCK")' 2>/dev/null || true
exec 9>'$CADDY_APPLY_LOCK'; flock -w 30 9
op_tag='$BACKUP_TAG'; has_preview=0; prev_dir=''; gen_root='$CADDY_GEN_ROOT'
if [ -f '$CADDY_BACKUP_META' ]; then
  op_tag=\$(sed -n 's/^op_tag=//p' '$CADDY_BACKUP_META' | head -n1)
  has_preview=\$(sed -n 's/^has_preview=//p' '$CADDY_BACKUP_META' | head -n1)
  prev_dir=\$(sed -n 's/^prev_dir=//p' '$CADDY_BACKUP_META' | head -n1)
  meta_root=\$(sed -n 's/^gen_root=//p' '$CADDY_BACKUP_META' | head -n1)
  [ -n \"\$meta_root\" ] && gen_root=\"\$meta_root\"
fi
if [ -n \"\$prev_dir\" ] && [ -f \"\$prev_dir/Caddyfile\" ]; then
  if [ \"\$has_preview\" = 1 ] && [ ! -f \"\$prev_dir/preview-host.caddy\" ]; then
    echo \"✗ 缺前代成对 preview 配置:\$prev_dir/preview-host.caddy(拒绝半回滚)\" >&2; exit 1
  fi
  chmod 755 \"\$gen_root\" \"\$prev_dir\"
  chmod 644 \"\$prev_dir/Caddyfile\"
  [ \"\$has_preview\" = 1 ] && chmod 644 \"\$prev_dir/preview-host.caddy\"
  if id caddy >/dev/null 2>&1; then
    su -s /bin/sh caddy -c \"test -r '\$prev_dir/Caddyfile'\" || { echo \"✗ caddy 用户不可读回滚配置:\$prev_dir/Caddyfile\" >&2; exit 1; }
    if [ \"\$has_preview\" = 1 ]; then
      su -s /bin/sh caddy -c \"test -r '\$prev_dir/preview-host.caddy'\" || { echo \"✗ caddy 用户不可读回滚 preview 配置:\$prev_dir/preview-host.caddy\" >&2; exit 1; }
    fi
  fi
  caddy validate --config \"\$prev_dir/Caddyfile\" --adapter caddyfile
  ln -sfnT \"\$prev_dir\" \"\$gen_root/.rb.\$\$\"
  mv -Tf \"\$gen_root/.rb.\$\$\" \"\$gen_root/current\"
else
  main_bak='$CADDYFILE.'\"\${op_tag}\"'.bak'
  [ -f \"\$main_bak\" ] || { echo \"✗ 无主 Caddy 备份:\$main_bak\" >&2; exit 1; }
  if [ \"\$has_preview\" = 1 ]; then
    prev_bak='$PREVIEW_HOST_CADDY.'\"\${op_tag}\"'.bak'
    [ -f \"\$prev_bak\" ] || { echo \"✗ 缺成对 preview 备份:\$prev_bak(拒绝半回滚)\" >&2; exit 1; }
  fi
  caddy validate --config \"\$main_bak\" --adapter caddyfile
  if [ \"\$has_preview\" = 1 ]; then
    cp \"\$prev_bak\" '${PREVIEW_HOST_CADDY}.rb.tmp.\$\$'
    chmod 644 '${PREVIEW_HOST_CADDY}.rb.tmp.\$\$'
    mv -f '${PREVIEW_HOST_CADDY}.rb.tmp.\$\$' '$PREVIEW_HOST_CADDY'
  fi
  cp \"\$main_bak\" '${CADDYFILE}.rb.tmp.\$\$'
  chmod 644 '${CADDYFILE}.rb.tmp.\$\$'
  mv -f '${CADDYFILE}.rb.tmp.\$\$' '$CADDYFILE'
fi
systemctl reload caddy"
    verify_routing || { echo "✗ rollback 后主域/preview 域验证未过" >&2; exit 1; }
    echo "✓ 已成对还原 Caddy(含 preview-host 如适用)、reload 并完成双域验证。"
    ;;
  apply)
    echo "══ Caddy 状态机 apply(不可变代次目录单引用原子切换 + 锁内双域验证与按 op 条件回滚)══"
    HAS_PREVIEW=0
    prev_probe_rc=0
    remote_preview_host_present || prev_probe_rc=$?
    if [[ "$prev_probe_rc" == 0 ]]; then
      HAS_PREVIEW=1
      PREVIEW_HOST_INCLUDE=1
    elif [[ "$prev_probe_rc" == 2 ]]; then
      echo "✗ Caddy apply 中止:无法探测 $PREVIEW_HOST_CADDY(SSH 失败)，fail-closed 绝不删除既有 import" >&2
      exit 1
    fi
    TMP_LOCAL="$(mktemp)"
    if ! render_from_state > "$TMP_LOCAL"; then rm -f "$TMP_LOCAL"; exit 1; fi
    TARGET_DEFAULT_SLOT="$(sed -nE 's/^# generation=.* default_slot=([AB]).*/\1/p' "$TMP_LOCAL" | head -n1)"
    TARGET_DEFAULT_PORT="$(slot_port "${TARGET_DEFAULT_SLOT:-A}")"
    if [[ "$DRY" == 1 ]]; then
      echo "  [dry-run] 新 Caddyfile 预览:"
      sed 's/^/    /' "$TMP_LOCAL"
      [[ -n "$TARGET_DEFAULT_SLOT" ]] && sync_preview_host_caddy_remote "$TARGET_DEFAULT_SLOT"
      rm -f "$TMP_LOCAL"
      exit 0
    fi
    OP_TAG="v5p3-$(date -u +%Y%m%dT%H%M%SZ)-$$"
    CADDY_GEN_ROOT="${CADDY_GEN_ROOT:-$(dirname "$CADDYFILE")/v5-generations}"
    scp -q "$TMP_LOCAL" "$KL_HOST:/tmp/Caddyfile.${OP_TAG}.new"; rm -f "$TMP_LOCAL"
    # B7: 同一 flock 内完成不可变代次目录 stage → 合并 validate → 单引用 mv -Tf 原子切换 → reload → 主域+preview 双域校验 → 失败仅当 current==OP_TAG 时条件回滚！
    sshk "set -euo pipefail
mkdir -p -m 700 '$(dirname "$CADDY_APPLY_LOCK")' 2>/dev/null || true
mkdir -p -m 755 '$CADDY_GEN_ROOT'
exec 9>'$CADDY_APPLY_LOCK'; flock -w 30 9
new_main='/tmp/Caddyfile.${OP_TAG}.new'
gen_dir='${CADDY_GEN_ROOT}/${OP_TAG}'
mkdir -p -m 755 \"\$gen_dir\"
has_preview='$HAS_PREVIEW'
cp \"\$new_main\" \"\$gen_dir/Caddyfile\"
chmod 644 \"\$gen_dir/Caddyfile\"
if [ \"\$has_preview\" = 1 ] && [ -e '$PREVIEW_HOST_CADDY' ]; then
  had=0
  if grep -Eq 'reverse_proxy.*(localhost|127\\.0\\.0\\.1):(18790|18795)([^0-9]|$)' '$PREVIEW_HOST_CADDY'; then had=1; fi
  sed -E '/reverse_proxy/s#((^|[[:space:]])(localhost|127\\.0\\.0\\.1):)(18790|18795)([^0-9]|$)#\\1${TARGET_DEFAULT_PORT}\\5#g' '$PREVIEW_HOST_CADDY' > \"\$gen_dir/preview-host.caddy\"
  test -s \"\$gen_dir/preview-host.caddy\"
  if [ \"\$had\" = 1 ]; then grep -Eq 'reverse_proxy.*(localhost|127\\.0\\.0\\.1):${TARGET_DEFAULT_PORT}([^0-9]|$)' \"\$gen_dir/preview-host.caddy\"; fi
  sed -E \"s|^import[[:space:]]+$PREVIEW_HOST_CADDY$|import \$gen_dir/preview-host.caddy|\" \"\$new_main\" > \"\$gen_dir/Caddyfile\"
  chmod 644 \"\$gen_dir/Caddyfile\" \"\$gen_dir/preview-host.caddy\"
fi
if id caddy >/dev/null 2>&1; then
  su -s /bin/sh caddy -c \"test -r '\$gen_dir/Caddyfile'\" || { echo \"✗ caddy 用户不可读新配置:\$gen_dir/Caddyfile\" >&2; exit 1; }
  if [ \"\$has_preview\" = 1 ] && [ -f \"\$gen_dir/preview-host.caddy\" ]; then
    su -s /bin/sh caddy -c \"test -r '\$gen_dir/preview-host.caddy'\" || { echo \"✗ caddy 用户不可读新 preview 配置:\$gen_dir/preview-host.caddy\" >&2; exit 1; }
  fi
fi
caddy validate --config \"\$gen_dir/Caddyfile\" --adapter caddyfile
diff <(caddy adapt --config '$CADDYFILE' --adapter caddyfile 2>/dev/null | jq -S .) <(caddy adapt --config \"\$gen_dir/Caddyfile\" --adapter caddyfile 2>/dev/null | jq -S .) || true
prev_dir=''
if [ -L '${CADDY_GEN_ROOT}/current' ]; then
  prev_dir=\$(readlink -f '${CADDY_GEN_ROOT}/current' 2>/dev/null || true)
  if [ -n \"\$prev_dir\" ] && [ -d \"\$prev_dir\" ]; then
    chmod 755 \"\$prev_dir\"
    [ -f \"\$prev_dir/Caddyfile\" ] && chmod 644 \"\$prev_dir/Caddyfile\"
    [ -f \"\$prev_dir/preview-host.caddy\" ] && chmod 644 \"\$prev_dir/preview-host.caddy\"
  fi
elif [ -e '$CADDYFILE' ]; then
  prev_dir='${CADDY_GEN_ROOT}/pre-${OP_TAG}'
  mkdir -p -m 755 \"\$prev_dir\"
  cp -L '$CADDYFILE' \"\$prev_dir/Caddyfile\"
  chmod 644 \"\$prev_dir/Caddyfile\"
  cp -L '$CADDYFILE' '${CADDYFILE}.${OP_TAG}.bak'
  cp -L '$CADDYFILE' '${CADDYFILE}.${BACKUP_TAG}.bak'
  if [ \"\$has_preview\" = 1 ] && [ -e '$PREVIEW_HOST_CADDY' ]; then
    cp -L '$PREVIEW_HOST_CADDY' \"\$prev_dir/preview-host.caddy\"
    cp -L '$PREVIEW_HOST_CADDY' '${PREVIEW_HOST_CADDY}.${OP_TAG}.bak'
    cp -L '$PREVIEW_HOST_CADDY' '${PREVIEW_HOST_CADDY}.${BACKUP_TAG}.bak'
    sed -E \"s|^import[[:space:]]+$PREVIEW_HOST_CADDY$|import \$prev_dir/preview-host.caddy|\" \"\$prev_dir/Caddyfile\" > \"\$prev_dir/Caddyfile.tmp\"
    mv -f \"\$prev_dir/Caddyfile.tmp\" \"\$prev_dir/Caddyfile\"
    chmod 644 \"\$prev_dir/Caddyfile\" \"\$prev_dir/preview-host.caddy\"
  fi
  ln -sfnT \"\$prev_dir\" '${CADDY_GEN_ROOT}/current'
fi
if [ ! -L '$CADDYFILE' ] || [ \"\$(readlink '$CADDYFILE' 2>/dev/null || true)\" != '${CADDY_GEN_ROOT}/current/Caddyfile' ]; then
  ln -sfnT '${CADDY_GEN_ROOT}/current/Caddyfile' '${CADDYFILE}.link.\$\$'
  mv -Tf '${CADDYFILE}.link.\$\$' '$CADDYFILE'
fi
if [ \"\$has_preview\" = 1 ]; then
  if [ ! -L '$PREVIEW_HOST_CADDY' ] || [ \"\$(readlink '$PREVIEW_HOST_CADDY' 2>/dev/null || true)\" != '${CADDY_GEN_ROOT}/current/preview-host.caddy' ]; then
    ln -sfnT '${CADDY_GEN_ROOT}/current/preview-host.caddy' '${PREVIEW_HOST_CADDY}.link.\$\$'
    mv -Tf '${PREVIEW_HOST_CADDY}.link.\$\$' '$PREVIEW_HOST_CADDY'
  fi
fi
printf 'op_tag=%s\nhas_preview=%s\ngen_root=%s\ncurrent_dir=%s\nprev_dir=%s\n' '${OP_TAG}' \"\$has_preview\" '$CADDY_GEN_ROOT' \"\$gen_dir\" \"\$prev_dir\" > '${CADDY_BACKUP_META}.tmp.\$\$'
mv -f '${CADDY_BACKUP_META}.tmp.\$\$' '$CADDY_BACKUP_META'
( for i in \$(seq 1 30); do curl -fsS -H 'Host: claudeai.chat' http://127.0.0.1:${CADDY_HTTP_PORT}/healthz >/dev/null 2>&1 || echo \"  [probe] 默认 miss @\$i\"; sleep 0.3; done ) & PROBE=\$!
ln -sfnT \"\$gen_dir\" '${CADDY_GEN_ROOT}/.current.${OP_TAG}'
mv -Tf '${CADDY_GEN_ROOT}/.current.${OP_TAG}' '${CADDY_GEN_ROOT}/current'
reload_rc=0
systemctl reload caddy || reload_rc=\$?
wait \$PROBE || true
rm -f \"\$new_main\"
verify_ok=1
if [ \"\$reload_rc\" != 0 ]; then
  verify_ok=0
else
  dresp=\$(curl -fsS -H 'Host: claudeai.chat' http://127.0.0.1:${CADDY_HTTP_PORT}/healthz 2>/dev/null || true)
  if ! printf '%s' \"\$dresp\" | jq -e -s --arg slot '${TARGET_DEFAULT_SLOT}' 'length == 1 and (.[0] | type == \"object\" and .ok == true and .slot == \$slot)' >/dev/null 2>&1; then
    echo \"✗ 锁内主域验证失败(期望 slot=${TARGET_DEFAULT_SLOT}):\$dresp\" >&2
    verify_ok=0
  fi
  if [ \"\$verify_ok\" = 1 ] && [ \"\$has_preview\" = 1 ]; then
    presp=\$(curl -fsS -H 'Host: ${PREVIEW_HOST_VERIFY_HOST}' http://127.0.0.1:${CADDY_HTTP_PORT}/healthz 2>/dev/null || true)
    if ! printf '%s' \"\$presp\" | jq -e -s --arg slot '${TARGET_DEFAULT_SLOT}' 'length == 1 and (.[0] | type == \"object\" and .ok == true and .slot == \$slot)' >/dev/null 2>&1; then
      echo \"✗ 锁内 preview 域验证失败(期望 slot=${TARGET_DEFAULT_SLOT}):\$presp\" >&2
      verify_ok=0
    fi
  fi
fi
if [ \"\$verify_ok\" != 1 ]; then
  echo \"✗ reload/双域验证失败(reload_rc=\$reload_rc)→ 在同一锁内按 op_tag=${OP_TAG} 条件回滚\" >&2
  cur_real=\$(readlink -f '${CADDY_GEN_ROOT}/current' 2>/dev/null || true)
  if [ \"\$cur_real\" = \"\$gen_dir\" ] && [ -n \"\$prev_dir\" ] && [ -f \"\$prev_dir/Caddyfile\" ]; then
    chmod 755 \"\$prev_dir\"
    chmod 644 \"\$prev_dir/Caddyfile\"
    [ -f \"\$prev_dir/preview-host.caddy\" ] && chmod 644 \"\$prev_dir/preview-host.caddy\"
    ln -sfnT \"\$prev_dir\" '${CADDY_GEN_ROOT}/.rb.${OP_TAG}'
    mv -Tf '${CADDY_GEN_ROOT}/.rb.${OP_TAG}' '${CADDY_GEN_ROOT}/current'
    rb_rc=0
    systemctl reload caddy || rb_rc=\$?
    if [ \"\$rb_rc\" != 0 ]; then
      echo \"✗ 自动回滚后 systemctl reload caddy 失败(rc=\$rb_rc)! 磁盘已指向 \$prev_dir 但运行态需人工核查\" >&2
    fi
  fi
  exit 1
fi
echo '  (锁内单引用原子切换 + reload + 双域验证全部通过)'"
    echo "✓ Caddy 已按不可变代次目录单引用原子安装并验证(op=${OP_TAG})。回滚:scripts/v5-caddy-apply.sh --rollback"
    ;;
esac
