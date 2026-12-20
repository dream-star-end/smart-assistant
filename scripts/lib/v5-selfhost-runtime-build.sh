#!/usr/bin/env bash
# shellcheck disable=SC2034 # Outputs are read by the sourcing deploy/prewarm caller.
# Selfhost runtime builder shared by ordinary trains and speculative prewarming.

runtime_caps_from_metadata() {
  local sha="$1"
  git -c safe.directory='*' -C "$REPO_ROOT" show "${sha}:deploy/v5/release-metadata.json" \
    | jq -er '.runtimeCapabilities | join(" ")'
}

# The selfhost archive excludes both the ops tests and their GitHub runner.
# Prune their npm command in the private tree too: hashing it into the boot
# ABI would require draining every active turn for a CI-only list change.
# Do this *before* input hashing, npm ci and sealing, never on a donor.
selfhost_prune_ops_script() {
  local stage="$1" path="$1/package.json"
  [[ -f "$path" && ! -L "$path" ]] || return 1
  [[ ! -e "$stage/.github" && ! -L "$stage/.github" &&
     ! -e "$stage/scripts/__tests__" && ! -L "$stage/scripts/__tests__" ]] || return 0
  node - "$path" <<'NODE'
const fs = require('node:fs')
const path = process.argv[2]
const raw = fs.readFileSync(path)
const pkg = JSON.parse(raw.toString('utf8'))
const encode = () => Buffer.from(JSON.stringify(pkg, null, 2) + '\n')
// A byte-exact round trip rules out lossy numbers, duplicate keys and
// formatting changes. Otherwise keep the full original build input.
if (typeof pkg?.scripts?.['test:v5:ops'] === 'string' && encode().equals(raw)) {
  delete pkg.scripts['test:v5:ops']
  fs.writeFileSync(path, encode())
}
NODE
}

build_runtime_release() {
  local sha="$1" caps nonce raw staging prev image_id warm reused="" can_try_reuse=0
  log "── build runtime release(git archive + prune + finalize) ──"
  caps="$(runtime_caps_from_metadata "$sha")" \
    || die "读 release-metadata.json runtimeCapabilities 失败"
  image_id="$(docker image inspect --format '{{.Id}}' "$RUNTIME_IMAGE")" \
    || die "inspect runtime 镜像失败"
  RUNTIME_IMAGE_ID="$image_id"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] git archive $sha → prune --exclude-from=$EXCLUDES → oc_hotcfg_finalize_release"
    BUILT_RUNTIME_RELEASE="$OC_HOTCFG_RELEASES_ROOT/rel-dryrunrelease"
    return 0
  fi
  prev="$(oc_hotcfg_env_get "$V5_ENV" OC_RUNTIME_RELEASE || true)"
  # Check input-fingerprint reuse against existing official releases BEFORE adopting
  # speculative prewarm output so pure frontend/master/docs trains keep OC_RUNTIME_RELEASE
  # unchanged instead of churning user containers via a new flavor.manifest.json sourceCommit.
  if [[ "${PREWARM_RUNTIME_BUILD:-0}" != 1 ]] \
     && [[ "${OC_RUNTIME_DISABLE_INPUT_REUSE:-0}" != 1 ]] \
     && [[ "${OC_V5_FORCE_RUNTIME_REBUILD:-0}" != 1 ]] \
     && [[ "${FORCE_NPM_CI:-0}" != 1 ]] \
     && oc_hotcfg_has_reusable_runtime_candidate "$OC_HOTCFG_RELEASES_ROOT" "${prev:-}"; then
    can_try_reuse=1
  fi
  if [[ "${PREWARM_RUNTIME_BUILD:-0}" != 1 && "$can_try_reuse" != 1 ]]; then
    warm="$(prewarm_runtime_donor "$sha" "$image_id" "$caps" 2>/dev/null || true)"
    if [[ -n "$warm" ]]; then
      BUILT_RUNTIME_RELEASE="$warm"
      log "  ✓ runtime prewarm hit (full digest reverified): $warm"
      return 0
    fi
  fi
  nonce="$(openssl rand -hex 8)"
  raw="$OC_HOTCFG_RELEASES_ROOT/.raw-$nonce"
  staging="$OC_HOTCFG_RELEASES_ROOT/.staging-$nonce"
  mkdir -p "$OC_HOTCFG_RELEASES_ROOT"
  rm -rf "$raw" "$staging"
  mkdir -p "$raw" "$staging"
  git -c safe.directory='*' -C "$REPO_ROOT" archive --format=tar "$sha" | tar -x -C "$raw" \
    || { rm -rf "$raw" "$staging"; die "git archive 失败"; }
  rsync -a --exclude-from="$raw/packages/commercial/agent-sandbox/runtime-src-excludes.txt" "$raw/" "$staging/" \
    || { rm -rf "$raw" "$staging"; die "rsync prune 失败"; }
  rm -rf "$raw"
  selfhost_prune_ops_script "$staging" \
    || { rm -rf "$staging"; die "裁剪 runtime 测试入口失败"; }
  write_flavor_manifest "$staging" selfhost "$sha" \
    || { rm -rf "$staging"; die "写 runtime flavor.manifest.json 失败"; }
  if [[ "$can_try_reuse" == 1 ]]; then
    if reused="$(OC_HOTCFG_ONNXRUNTIME_INSTALL_CUDA=skip oc_hotcfg_try_reuse_runtime_release "$staging" "$image_id" "$sha" "${prev:-}" "$caps")"; then
      reused="$(printf '%s' "$reused" | tr -d '[:space:]')"
      if [[ "$reused" == "$OC_HOTCFG_RELEASES_ROOT"/rel-* ]]; then
        rm -rf "$staging"
        BUILT_RUNTIME_RELEASE="$reused"
        log "  ✓ runtime release reused (runtimeInputDigest unchanged): $reused"
        return 0
      fi
    fi
    warm="$(prewarm_runtime_donor "$sha" "$image_id" "$caps" 2>/dev/null || true)"
    if [[ -n "$warm" ]]; then
      rm -rf "$staging"
      BUILT_RUNTIME_RELEASE="$warm"
      log "  ✓ runtime prewarm hit (full digest reverified): $warm"
      return 0
    fi
  fi
  BUILT_RUNTIME_RELEASE="$(OC_HOTCFG_ONNXRUNTIME_INSTALL_CUDA=skip oc_hotcfg_finalize_release "$staging" "$image_id" "$sha" "${prev:-}" "$caps")" \
    || { rm -rf "$staging"; die "release finalize 失败(npm ci / ccb bun build / MANIFEST)"; }
  BUILT_RUNTIME_RELEASE="$(printf '%s' "$BUILT_RUNTIME_RELEASE" | tr -d '[:space:]')"
  [[ "$BUILT_RUNTIME_RELEASE" == "$OC_HOTCFG_RELEASES_ROOT"/rel-* ]] \
    || die "release 目录非法: $BUILT_RUNTIME_RELEASE"
  log "  ✓ runtime release=$BUILT_RUNTIME_RELEASE"
}
