#!/usr/bin/env bash
# SOURCE only with the selfhost deploy lock held. A speculative probe has no
# publication rights. No reusable disk ticket, inherited environment proof or
# asynchronous writer: only this shell can wait for its own child.
TURN_WARM_PID=''
TURN_WARM_INPUT=''
TURN_WARM_OK=''
TURN_WARM_FAILURE=''

# No user home, network, credentials, shared state, or gateway listener in the probe.
selfhost_turn_probe() {
  local image="$1" release="$2" receipt="${3:-}"
  timeout -k 2s 55s "${OC_DOCKER_BIN:-docker}" run --rm --pull=never --network none --read-only \
    --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
    --memory 768m --pids-limit 96 --cpus 1 --tmpfs /tmp:rw,nosuid,nodev,size=32m \
    -e HOME=/tmp -v "$release:/opt/openclaude:ro" --workdir /opt/openclaude \
    --entrypoint /usr/local/bin/node "$image" --conditions=openclaude-precompiled \
    --input-type=module -e '
      const started = performance.now()
      let phase = "cli"
      const timeout = setTimeout(() => {
        console.error("[turn-rollout] candidate deadline", phase, Math.round(performance.now()-started))
        process.exit(3)
      }, 45000)
      await import("./packages/cli/dist/commands/gateway.js")
      phase = "gateway"
      // The command now selects a role at runtime. Resolve the worker and
      // its application graph, without opening listeners or reading a user DB.
      const {prepareGateway} = await import("./packages/gateway/dist/launch.js")
      const {gatewayRuntime} = await import("./packages/gateway/dist/worker.js")
      if (typeof await prepareGateway(gatewayRuntime) !== "function") throw new Error("worker factory missing")
      // Importing the gateway does not load native bindings. Exercise the
      // actual image ABI on an isolated, ephemeral DB before retiring a writer.
      phase = "sqlite"
      const {createRequire} = await import("node:module")
      const require = createRequire("/opt/openclaude/packages/gateway/package.json")
      const Database = require("better-sqlite3")
      const db = new Database(":memory:")
      if (db.prepare("select 42 as n").get().n !== 42) process.exit(4)
      db.close()
      phase = "turn-core"
      const m = await import("./packages/gateway/dist/turn-core.mjs")
      const {isTurnCore, TurnGenerations} = await import("./packages/gateway/dist/session/turnGeneration.js")
      if (!isTurnCore(m)) process.exit(2)
      const raw = process.argv[1]
      if (raw) {
        // A ready image is NOT hot-load permission. Exercise the shipped
        // loader on this very receipt before making it visible to writers.
        const {readFile} = await import("node:fs/promises")
        const {createHash} = await import("node:crypto")
        const code = await readFile("./packages/gateway/dist/turn-core.mjs")
        const abi = (await readFile("./packages/gateway/dist/turn-core.abi", "utf8")).trim()
        const next = JSON.parse(raw)
        if (next.abi !== abi || next.sha256 !== createHash("sha256").update(code).digest("hex")) process.exit(5)
        if (m.turnHostBindings) {
          const {reclaimableTurnFactory} = await import("./packages/gateway/dist/session/turnFactory.js")
          const factory = reclaimableTurnFactory(code, next.sha256, async () => m)
          if (!factory || !isTurnCore(await factory.instantiate())) process.exit(8)
        }
        if (code.includes("\n// oc-engine-driver-v1 ")) {
          phase = "engine-driver"
          const {driverVerifier} = await import("./packages/gateway/dist/session/turnDriverReceipt.js")
          const {runDriver, dispatchDriver} = await import("./packages/gateway/dist/session/turnDriverPort.js")
          const receipt = await driverVerifier(async () => code)(abi, abi, next.sha256)
          if (!receipt) process.exit(9)
          let done, calls = 0, finalized = 0
          const fail = () => { throw new Error("engine driver preflight failed") }
          await runDriver(receipt.driver, {
            plan: async () => ({ transient: false, phantom: false }),
            execute: async () => {
              dispatchDriver(receipt.driver, {
                submit() { calls++; return { submitted: Promise.resolve(), summary: Promise.resolve(42) } },
                rejected: fail, failed: fail, track: p => { done = p },
                finalize: async value => { if (value !== 42) fail(); finalized++ },
              })
              await done
              return "return"
            },
          })
          if (calls !== 1 || finalized !== 1 || receipt.requests !== 1 || receipt.starts !== 1) process.exit(9)
        }
        const base = next.release === "rel-000000000000" ? "rel-111111111111" : "rel-000000000000"
        const other = (abi[0] === "0" ? "1" : "0") + abi.slice(1)
        let imports = 0
        const source = { pointer: async () => raw, load: async () => { imports++; return m } }
        const lane = a => new TurnGenerations({ ...next, release: base, abi: a }, source, m.peekProjection)
        const cold = lane(other)
        await cold.refresh()
        if (imports !== 0 || cold.health().active !== base || cold.health().state !== "incompatible") process.exit(6)
        const hot = lane(abi)
        await hot.refresh()
        if (imports !== 1 || !hot.serves(next.release)) process.exit(7)
      }
      clearTimeout(timeout)
      console.log("[turn-rollout] probe ready ms=" + Math.round(performance.now()-started))
      process.exit(0)
    ' "$receipt"
}

selfhost_turn_pointer() {
  local dir="$1" payload="$2" tmp
  tmp="$(mktemp "$dir/.next.XXXXXXXX")" || return 1
  if printf '%s\n' "$payload" >"$tmp" && chmod 0444 "$tmp" && mv -Tf "$tmp" "$dir/current.json"; then
    return 0
  fi
  rm -f -- "$tmp"
  return 1
}

# This is a pure planner, never a second user gateway. The release labels
# protect the read-only code against oc_hotcfg_gc; no managed/user labels.
selfhost_turn_plan_ready() {
  local dir="$1" nonce="$2" image="$3" sha="$4" release="$5" ipc="$1/$2" info
  [[ "$nonce" =~ ^[0-9a-f]{24}$ && -d "$ipc" && ! -L "$ipc" &&
     -S "$ipc/turn.sock" && ! -L "$ipc/turn.sock" && -f "$ipc/ready" && ! -L "$ipc/ready" ]] || return 1
  printf '%s' "$nonce" | timeout -k 1s 1s cmp -s - "$ipc/ready" || return 1
  # A killed worker can leave both files behind. Bind liveness to this
  # generation, not just an image tag, a reused name or the presence of a socket.
  info="$(timeout -k 1s 2s "${OC_DOCKER_BIN:-docker}" inspect "oc-v5-turn-plan-$nonce" 2>/dev/null)" || return 1
  [[ -n "$info" ]] && jq -e --arg i "$image" --arg r "$release" --arg s "$sha" --arg n "$nonce" --arg d "$dir" '
    length == 1 and (.[0] |
      .State.Running and (.State.Paused | not) and .Image == $i and
      .Config.Cmd == ["/opt/openclaude/packages/gateway/dist/session/turnPlanServer.js", $n, $s] and
      ([.Mounts[] | [.Source, .Destination, .RW]] | sort) ==
        ([[$r, "/opt/openclaude", false], [$d, "/receipts", false], [$d + "/" + $n, "/ipc", true]] | sort))
  ' <<<"$info" >/dev/null
}

selfhost_turn_plan_start() {
  local dir="$1" image="$2" release="$3" sha="$4" nonce ipc i
  local server=/opt/openclaude/packages/gateway/dist/session/turnPlanServer.js
  [[ -f "$release${server#/opt/openclaude}" && "$(realpath -e "$release${server#/opt/openclaude}")" == "$release${server#/opt/openclaude}" &&
     "$dir" != *,* && "$release" != *,* ]] || return 1
  nonce="$(openssl rand -hex 12)" && [[ "$nonce" =~ ^[0-9a-f]{24}$ ]] || return 1
  ipc="$dir/$nonce"
  mkdir -m 0700 "$ipc" && chown 1000:1000 "$ipc" || return 1
  # Worker watches the atomic receipt. Unpublished workers expire on their
  # own, including ambiguous Docker timeouts or a failed pointer rename.
  timeout -k 1s 6s "${OC_DOCKER_BIN:-docker}" run -d --rm --pull=never --network none --read-only \
    --name "oc-v5-turn-plan-$nonce" --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
    --label com.openclaude.runtime_channel=v5 --label "com.openclaude.runtime.release=${release##*/}" \
    --memory 128m --pids-limit 32 --cpus 0.5 \
    --mount "type=bind,src=$release,dst=/opt/openclaude,readonly" \
    --mount "type=bind,src=$dir,dst=/receipts,readonly" --mount "type=bind,src=$ipc,dst=/ipc" \
    --entrypoint /usr/local/bin/node "$image" "$server" "$nonce" "$sha" >/dev/null || return 1
  for ((i=0; i<60; i++)); do
    if [[ -s "$ipc/ready" && -S "$ipc/turn.sock" ]]; then
      selfhost_turn_plan_ready "$dir" "$nonce" "$image" "$sha" "$release" || return 1
      printf '%s' "$nonce"
      return 0
    fi
    sleep 0.05
  done
  return 1
}

selfhost_turn_plan_gc() {
  local dir="$1" keep="$2" names d nonce
  # --rm does not remove host bind paths. Never stop a worker or walk a
  # worker-writable directory. Unknown names, contents or Docker state: keep.
  while IFS= read -r -d '' d; do
    nonce="${d##*/}"
    [[ "$nonce" =~ ^[0-9a-f]{24}$ && "$nonce" != "$keep" && ! -L "$d" ]] || continue
    if [[ ! -v names ]]; then
      names="$(timeout -k 1s 2s "${OC_DOCKER_BIN:-docker}" ps -a --format '{{.Names}}' 2>/dev/null)" || return 0
    fi
    grep -Fxq "oc-v5-turn-plan-$nonce" <<<"$names" && continue
    rm -f -- "$d/turn.sock" "$d/ready" 2>/dev/null || continue
    rmdir -- "$d" 2>/dev/null || :
  done < <(find "$dir" -mindepth 1 -maxdepth 1 -type d -mtime +2 -print0)
}

selfhost_turn_receipt() {
  local release="$1" bundle="$2" image="$3"
  local name="${release##*/}" dist="$release/packages/gateway/dist" abi boot sha base_abi_file base_abi file
  [[ "$name" =~ ^rel-[0-9a-f]{12}$ && "$image" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  [[ "$release" == "$OC_HOTCFG_RELEASES_ROOT/$name" && "$(realpath -e "$release")" == "$release" ]] || return 1
  [[ "$bundle" == "$OC_HOTCFG_PLATFORM_ROOT"/bundles/* && "$(realpath -e "$bundle")" == "$bundle" ]] || return 1
  [[ -f "$bundle/MANIFEST.json" && ! -L "$bundle/MANIFEST.json" ]] || return 1
  for file in "$dist/turn-core.mjs" "$dist/turn-core.abi"; do
    [[ -f "$file" && ! -L "$file" && "$(realpath -e "$file")" == "$file" ]] || return 1
  done
  [[ "$(stat -c %s "$dist/turn-core.abi")" -le 128 &&
     "$(stat -c %s "$dist/turn-core.mjs")" -le 2097152 ]] || return 1
  abi="$(cat "$dist/turn-core.abi")" || return 1
  # One host publishes a candidate for many different boot generations.
  # /opt/openclaude/... is a per-container bind, NOT the deployer's ABI.
  # TurnGenerations compares its own sealed boot ABI before import; a
  # mismatched writer still needs this receipt for the fenced cold handoff.
  # Preserve an explicit operator pin as an additional restriction only.
  base_abi_file="${OC_HOTCFG_TURN_BASE_ABI:-}"
  if [[ -n "$base_abi_file" ]]; then
    [[ -f "$base_abi_file" && ! -L "$base_abi_file" ]] || return 1
    base_abi="$(cat "$base_abi_file")" || return 1
    [[ "$abi" == "$base_abi" ]] || return 1
  fi
  boot="$(jq -er .bootHash "$bundle/MANIFEST.json")" || return 1
  [[ "$abi" =~ ^[0-9a-f]{64}$ && "$boot" =~ ^[0-9a-f]{12}$ ]] || return 1
  sha="$(sha256sum "$dist/turn-core.mjs")" || return 1
  sha="${sha%% *}"
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || return 1
  [[ "${bundle##*/}" =~ ^[0-9a-f]{12}$ ]] || return 1
  printf '{"version":1,"release":"%s","image":"%s","boot":"%s","abi":"%s","sha256":"%s","imageReady":true,"bundle":"%s"}' \
    "$name" "$image" "$boot" "$abi" "$sha" "${bundle##*/}"
}

selfhost_turn_warm() {
  local release="$1" bundle="$2" image="$3" json
  local pointer="$OC_HOTCFG_PLATFORM_ROOT/turn-generations/current.json"
  [[ -z "$TURN_WARM_PID" ]] || return 1
  TURN_WARM_OK='' TURN_WARM_FAILURE=''
  json="$(selfhost_turn_receipt "$release" "$bundle" "$image")" || return 1
  # A Web-only train normally reuses the active tuple. This is just a hint
  # to avoid speculative work. The committed path still checks the code
  # digest, exact mounts and running planner before deciding to reuse it.
  if [[ -f "$pointer" && ! -L "$pointer" &&
        "$(jq -c 'del(.planner)' "$pointer" 2>/dev/null)" == "$json" ]]; then
    return 0
  fi
  TURN_WARM_INPUT="$json"
  ( trap - EXIT HUP INT TERM; selfhost_turn_probe "$image" "$release" "$json" ) </dev/null >&2 &
  TURN_WARM_PID=$!
}

selfhost_turn_collect() {
  local rc=0
  [[ -n "$TURN_WARM_PID" ]] || return 0
  wait "$TURN_WARM_PID" || rc=$?
  TURN_WARM_PID=''
  if [[ "$rc" == 0 ]]; then
    TURN_WARM_OK="$TURN_WARM_INPUT"
  else
    TURN_WARM_FAILURE="$TURN_WARM_INPUT"
    printf '[turn-rollout] preflight rejected rc=%s\n' "$rc" >&2
  fi
  TURN_WARM_INPUT=''
}

selfhost_turn_stage() {
  local dir="$1" release="$2" bundle="$3" image="$4"
  local name="${release##*/}" dist="$release/packages/gateway/dist" sha tmp json rc=0
  local current planner='' server="$release/packages/gateway/dist/session/turnPlanServer.js"
  # Recompute after the survivor commit. A superseding release or changed
  # image, boot, bundle, ABI or code can NEVER spend a prior warmup result.
  [[ "$(realpath -e "$OC_HOTCFG_PLATFORM_ROOT/current" 2>/dev/null)" == "$bundle" ]] || return 1
  json="$(selfhost_turn_receipt "$release" "$bundle" "$image")" || return 1
  sha="$(jq -er .sha256 <<<"$json")" || return 1
  if [[ -f "$dir/current.json" && ! -L "$dir/current.json" && -f "$dir/$sha.mjs" && ! -L "$dir/$sha.mjs" ]] &&
    [[ "$(sha256sum "$dir/$sha.mjs" | cut -d' ' -f1)" == "$sha" ]]; then
    current="$(<"$dir/current.json")"
    if [[ ! -f "$server" && "$current" == "$json" ]]; then return 0; fi
    planner="$(jq -er '.planner // empty' <<<"$current" 2>/dev/null)" || planner=''
    if [[ -f "$server" && "$planner" =~ ^[0-9a-f]{24}$ && "$(jq -c 'del(.planner)' <<<"$current")" == "$json" ]] &&
      selfhost_turn_plan_ready "$dir" "$planner" "$image" "$sha" "$release"; then return 0; fi
  fi
  if [[ "$TURN_WARM_OK" == "$json" ]]; then
    printf '[turn-rollout] verified preflight for %s\n' "$name"
  elif [[ "$TURN_WARM_FAILURE" == "$json" ]]; then
    return 1
  else
    selfhost_turn_probe "$image" "$release" "$json" || rc=$?
    if [[ "$rc" != 0 ]]; then
      printf '[turn-rollout] candidate probe failed for %s rc=%s; no receipt published\n' "$name" "$rc" >&2
      return 1
    fi
  fi
  tmp="$(mktemp "$dir/.code.XXXXXXXX")" || return 1
  if ! install -m 0444 "$dist/turn-core.mjs" "$tmp" ||
     [[ "$(sha256sum "$tmp" | cut -d' ' -f1)" != "$sha" ]] ||
     ! mv -Tf "$tmp" "$dir/$sha.mjs"; then
    rm -f -- "$tmp"; return 1
  fi
  if [[ -f "$server" ]]; then
    if planner="$(selfhost_turn_plan_start "$dir" "$image" "$release" "$sha")"; then
      json="$(jq -c --arg n "$planner" '.planner=$n' <<<"$json")" || return 1
    else
      printf '[turn-rollout] planner unavailable for %s; keeping local planning\n' "$name" >&2
    fi
  fi
  # A rollback may have superseded us while starting the worker. An
  # unadvertised worker will exit on its own; never point callers at it.
  [[ "$(realpath -e "$OC_HOTCFG_PLATFORM_ROOT/current" 2>/dev/null)" == "$bundle" ]] || return 1
  selfhost_turn_pointer "$dir" "$json" || return 1
  if [[ -f "$server" ]]; then selfhost_turn_plan_gc "$dir" "$planner"; fi
  # Imports are fully linked before activation; no late relative reads from here.
  find "$dir" -maxdepth 1 -type f -name '*.mjs' ! -name "$sha.mjs" -mtime +2 -delete || :
  printf '[turn-rollout] candidate=%s core=%s imageReady=true (activation per writer)\n' "$name" "${sha:0:12}"
}

selfhost_turn_publish() {
  local env_file="$1" dir="$OC_HOTCFG_PLATFORM_ROOT/turn-generations" release image bundle
  [[ -d "$OC_HOTCFG_PLATFORM_ROOT" && ! -L "$dir" ]] || return 1
  if [[ ! -d "$dir" ]]; then mkdir -m 0755 "$dir" || return 1; fi
  [[ "$(stat -c '%u:%a' "$dir")" == "0:755" ]] || return 1
  release="$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_RELEASE)"
  image="$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_IMAGE_ID)"
  bundle="$(oc_hotcfg_env_get "$env_file" OC_PLATFORM_BUNDLE)"
  if [[ "$(oc_hotcfg_env_get "$env_file" OC_SELFHOST_TURN_ROLLOUT)" == 0 ||
        -z "$release" || ! -f "$release/packages/gateway/dist/turn-core.abi" ]]; then
    selfhost_turn_pointer "$dir" '{"disabled":true}'
    return $?
  fi
  if ! selfhost_turn_stage "$dir" "$release" "$bundle" "$image"; then
    # Do not leave a stale target advertised after rollback or failed verification.
    selfhost_turn_pointer "$dir" '{"disabled":true}' || return 1
    return 1
  fi
}
