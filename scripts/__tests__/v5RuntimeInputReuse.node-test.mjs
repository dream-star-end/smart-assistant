import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const q = (s) => `'${String(s).replaceAll("'", "'\\''")}'`

function createFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-runtime-reuse-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    LC_ALL: 'C.UTF-8',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim()
  const put = (rel, text, mode) => {
    const abs = join(repo, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, text)
    if (mode !== undefined) chmodSync(abs, mode)
  }

  put(
    'packages/commercial/agent-sandbox/runtime-src-excludes.txt',
    readFileSync(join(repoRoot, 'packages/commercial/agent-sandbox/runtime-src-excludes.txt')),
  )
  put(
    'deploy/v5/release-metadata.json',
    `${JSON.stringify({ runtimeCapabilities: ['model_authority_v1'] })}\n`,
  )
  put('package.json', '{"name":"fixture","workspaces":[]}\n')
  put('package-lock.json', '{"name":"fixture","lockfileVersion":3}\n')
  put('packages/gateway/src/server.ts', 'export const gatewayVersion = "v1"\n')
  put('packages/web-react/package.json', '{"name":"@openclaude/web-react"}\n')
  put('packages/web-react/src/App.tsx', 'export const App = () => "v1"\n')
  put('packages/commercial/src/index.ts', 'export const master = "v1"\n')
  put('docs/README.md', '# docs v1\n')
  put('claude-code-best/index.ts', 'export const ccb = "v1"\n')
  put(
    'packages/cli/scripts/build-container-gateway.sh',
    '#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p packages/cli/dist\ncat packages/gateway/src/server.ts > packages/cli/dist/index.js\ntouch packages/cli/dist/.precompiled-ok\n',
    0o755,
  )
  put(
    'packages/mcp-memory/scripts/build-oc-memory-cli.sh',
    '#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p packages/mcp-memory/dist\necho "cli-bundle" > packages/mcp-memory/dist/oc-memory.cjs\n',
    0o755,
  )
  put(
    'packages/mcp-memory/scripts/build-oc-memory-mcp.sh',
    '#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p packages/mcp-memory/dist\necho "mcp-bundle" > packages/mcp-memory/dist/oc-memory-mcp.cjs\n',
    0o755,
  )

  git('init', '-q')
  git('config', 'user.name', 'test')
  git('config', 'user.email', 'test@example.invalid')
  git('add', '.')
  git('commit', '-qm', 'initial runtime')
  const shaA = git('rev-parse', 'HEAD')

  // Fake host bun + docker stubs.
  const bunBin = join(dir, 'bun')
  writeFileSync(
    bunBin,
    `#!/usr/bin/env bash
case "$1" in
  --version) echo "1.3.14" ;;
  install) mkdir -p node_modules ;;
  run) mkdir -p dist; echo "console.log('ccb-cli')" > dist/cli.js ;;
esac
`,
  )
  chmodSync(bunBin, 0o755)

  const dockerBin = join(dir, 'docker')
  writeFileSync(
    dockerBin,
    `#!/usr/bin/env bash
if [[ "$1" == "image" && "$2" == "inspect" ]]; then
  echo "\${TEST_IMAGE_ID:-sha256:${'a'.repeat(64)}}"
  exit 0
fi
if [[ "$1" == "run" ]]; then
  # Parse -v <staging>:/build and create root node_modules
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == "-v" ]]; then
      staging="\${2%%:/build}"
      mkdir -p "$staging/node_modules"
      echo "module.exports = 1" > "$staging/node_modules/dep.js"
      shift 2
      continue
    fi
    shift
  done
  exit 0
fi
exit 1
`,
  )
  chmodSync(dockerBin, 0o755)

  return { dir, repo, env, git, put, shaA, bunBin, dockerBin }
}

function runShell(f, body) {
  const result = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
      SCRIPT_DIR=${q(join(repoRoot, 'scripts'))}
      REPO_ROOT=${q(f.repo)}
      T=${q(f.dir)}
      source "$SCRIPT_DIR/v5-runtime-release-lib.sh"
      source "$SCRIPT_DIR/lib/v5-selfhost-runtime-build.sh"
      export OC_HOTCFG_RELEASES_ROOT="$T/releases"
      export OC_BUN_BIN=${q(f.bunBin)}
      export OC_DOCKER_BIN=${q(f.dockerBin)}
      export PATH="$T:$PATH"
      V5_ENV="$T/v5.env"
      touch "$V5_ENV"
      RUNTIME_IMAGE="openclaude-runtime:test"
      DRY=0
      EXCLUDES="$REPO_ROOT/packages/commercial/agent-sandbox/runtime-src-excludes.txt"
      log() { echo "$*" >&2; }
      die() { echo "DIE: $*" >&2; exit 73; }
      prewarm_runtime_donor() { return 1; }
      write_flavor_manifest() {
        local dest="$1" flavor="$2" commit="$3"
        jq -n --arg flavor "$flavor" --arg commit "$commit" \
          '{schema:1,flavor:$flavor,sourceCommit:$commit,builder:"deploy-v5-selfhost.sh",expectedHosts:["v3-dev-sg"],expectedRoots:["/opt/openclaude/openclaude-v5-selfhost"],expectedDbNames:["openclaude_v5_selfhost"],guardGeneration:1}' \
          > "$dest/flavor.manifest.json"
        chmod 0644 "$dest/flavor.manifest.json"
      }
      ${body}
      `,
    ],
    { env: f.env, encoding: 'utf8', timeout: 30_000 },
  )
  assert.equal(result.status, 0, `rc=${result.status}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`)
  return result
}

test('pure frontend/master/docs commit reuses exact OC_RUNTIME_RELEASE path and passes full digest verification', (t) => {
  const f = createFixture(t)
  f.put('packages/web-react/src/App.tsx', 'export const App = () => "v2-frontend-only"\n')
  f.put('packages/commercial/src/index.ts', 'export const master = "v2-master-only"\n')
  f.put('docs/README.md', '# docs v2\n')
  f.git('add', '.')
  f.git('commit', '-qm', 'frontend + master + docs only')
  const shaB = f.git('rev-parse', 'HEAD')

  const res = runShell(
    f,
    `
    build_runtime_release ${q(f.shaA)}
    relA="$BUILT_RUNTIME_RELEASE"
    echo "OC_RUNTIME_RELEASE=$relA" > "$V5_ENV"

    # Second deploy on pure frontend/master/docs commit must reuse relA without calling finalize
    # and must win over a speculative prewarm candidate with a different rel-* name.
    prewarm_runtime_donor() { echo "$OC_HOTCFG_RELEASES_ROOT/rel-ffffffffffff"; }
    oc_hotcfg_finalize_release() { echo "UNEXPECTED_FINALIZE" >&2; return 99; }
    build_runtime_release ${q(shaB)}
    relB="$BUILT_RUNTIME_RELEASE"

    test "$relB" = "$relA"
    # Verify full digest (v5-selfhost-digest.py) and sampled manifest still pass after sourceCommit alignment.
    python3 "$SCRIPT_DIR/lib/v5-selfhost-digest.py" verify "$relB" >/dev/null
    oc_hotcfg_verify_manifest_sampled "$relB" 64
    printf '%s\n' "$relB"
    `,
  )

  const relPath = res.stdout.trim()
  const manifest = JSON.parse(readFileSync(join(relPath, 'MANIFEST.json'), 'utf8'))
  const flavor = JSON.parse(readFileSync(join(relPath, 'flavor.manifest.json'), 'utf8'))
  assert.equal(manifest.sourceCommit, shaB)
  assert.equal(manifest.createdSourceCommit, f.shaA)
  assert.match(manifest.runtimeInputDigest, /^[0-9a-f]{64}$/)
  assert.equal(flavor.sourceCommit, f.shaA)
  assert.equal(flavor.flavor, 'selfhost')
})

test('gateway test-only edits reuse the runtime, but nearby probes still invalidate it', (t) => {
  const f = createFixture(t)
  const commit = (label) => {
    f.git('add', '.')
    f.git('commit', '-qm', label)
    return f.git('rev-parse', 'HEAD')
  }
  const root = 'packages/gateway/src/__tests__'
  f.put(`${root}/helper.probe.mjs`, 'export const version = 1')
  f.put('packages/gateway/src/keep.test.ts', 'outside the excluded directory')
  const base = commit('probe and adjoining source')
  f.put(`${root}/unit.test.ts`, 'unit test')
  f.put(`${root}/fixtures/nested.test.ts`, 'nested test')
  const tests = commit('test-only change')
  f.put(`${root}/helper.probe.mjs`, 'export const version = 2')
  const probe = commit('real probe change')

  const result = runShell(f, `
    build_runtime_release ${q(base)}
    first="$BUILT_RUNTIME_RELEASE"
    echo "OC_RUNTIME_RELEASE=$first" > "$V5_ENV"
    build_runtime_release ${q(tests)}
    test "$BUILT_RUNTIME_RELEASE" = "$first"
    python3 "$SCRIPT_DIR/lib/v5-selfhost-digest.py" verify "$first" >/dev/null
    build_runtime_release ${q(probe)}
    test "$BUILT_RUNTIME_RELEASE" != "$first"
    test -f "$BUILT_RUNTIME_RELEASE/packages/gateway/src/keep.test.ts"
    test ! -e "$BUILT_RUNTIME_RELEASE/${root}/unit.test.ts"
    test ! -e "$BUILT_RUNTIME_RELEASE/${root}/fixtures/nested.test.ts"
    grep -q 'version = 2' "$BUILT_RUNTIME_RELEASE/${root}/helper.probe.mjs"
  `)
  assert.match(result.stderr, /runtime release reused \(runtimeInputDigest unchanged\)/)
})

test('selfhost prunes the ops command before sealing, not its neighbors or dependency inputs', t => {
  const f = createFixture(t)
  // Reproduce the real archive: rsync currently retains these traversal roots
  // even though their contents are not runtime consumers. The prune must not
  // depend on those directories having disappeared first.
  f.put('.github/workflows/v5-ci.yml', 'name: fixture-ci\n')
  f.put('scripts/__tests__/placeholder.test.ts', 'export const fixtureTest = true\n')
  const manifest = {
    name: 'fixture', workspaces: [],
    scripts: { gateway: 'start-v1', 'test:v5:ops': 'test A', 'test:v5:ops:probe': 'keep' },
  }
  const commit = label => {
    f.put('package.json', JSON.stringify(manifest, null, 2) + '\n')
    f.git('add', '.')
    f.git('commit', '-qm', label)
    return f.git('rev-parse', 'HEAD')
  }
  const base = commit('baseline with ops')
  manifest.scripts['test:v5:ops'] = 'test B'
  const ops = commit('change only ops')
  manifest.scripts.gateway = 'start-v2'
  const gateway = commit('change gateway')
  f.put('package-lock.json', '{"name":"fixture","lockfileVersion":3,"version":"2"}\n')
  const lock = commit('change lock')
  const result = runShell(f, `
    build_runtime_release ${q(base)}
    base="$BUILT_RUNTIME_RELEASE"
    echo "OC_RUNTIME_RELEASE=$base" > "$V5_ENV"
    build_runtime_release ${q(ops)}
    test "$BUILT_RUNTIME_RELEASE" = "$base"
    python3 "$SCRIPT_DIR/lib/v5-selfhost-digest.py" verify "$base" >/dev/null
    jq -e '.scripts == {"gateway":"start-v1","test:v5:ops:probe":"keep"}' "$base/package.json"
    PREWARM_RUNTIME_BUILD=1 OC_HOTCFG_RELEASES_ROOT="$T/warm" build_runtime_release ${q(ops)}
    cmp "$base/package.json" "$BUILT_RUNTIME_RELEASE/package.json"
    test "$BUILT_RUNTIME_RELEASE" != "$base"
    build_runtime_release ${q(gateway)}
    changed="$BUILT_RUNTIME_RELEASE"
    test "$changed" != "$base"
    jq -e '.scripts.gateway == "start-v2"' "$changed/package.json"
    echo "OC_RUNTIME_RELEASE=$changed" > "$V5_ENV"
    build_runtime_release ${q(lock)}
    test "$BUILT_RUNTIME_RELEASE" != "$changed"
    cmp "$BUILT_RUNTIME_RELEASE/package-lock.json" "$REPO_ROOT/package-lock.json"
  `)
  assert.match(result.stderr, /runtime release reused \(runtimeInputDigest unchanged\)/)
  assert.deepEqual(JSON.parse(readFileSync(join(f.repo, 'package.json'), 'utf8')), manifest)
})

test('train summary recognizes verified runtime reuse, not a rejected candidate', (t) => {
  const f = createFixture(t)
  const summarize = (line) => {
    const result = runShell(f, `
      source "$SCRIPT_DIR/lib/v5-selfhost-train-summary.sh"
      OC_V5_TRAIN_SUMMARY_DIR="$T"
      LEASE_TRAIN_ID=tr-reuse
      printf '%s\\n' ${q(line)} > "$T/tr-reuse.log"
      tsum_init
      tsum_mark P.runtime-wait
      tsum_finish 0
      jq -r '.cache | [.runtimeRelease, .runtimeDeps, .runtimeCcbDist] | join("/")' "$T/tr-reuse.summary.json"
    `)
    return result.stdout.trim()
  }
  assert.equal(summarize('  ✓ runtime release reused (runtimeInputDigest unchanged): /r/rel-0123456789ab'), 'hit/unknown/unknown')
  assert.equal(summarize('  ✓ runtime prewarm hit (full digest reverified): /r/rel-0123456789ab'), 'hit/unknown/unknown')
  assert.equal(summarize('runtimeInputDigest 候选 /r/rel-0123456789ab 全量 MANIFEST 校验失败 → 跳过复用'), 'miss/miss/miss')
})

test('real runtime change, image change, capability change, and escape hatch all trigger fresh rebuild', (t) => {
  const f = createFixture(t)
  f.put('packages/gateway/src/server.ts', 'export const gatewayVersion = "v2-runtime-change"\n')
  f.git('add', '.')
  f.git('commit', '-qm', 'real gateway change')
  const shaRuntime = f.git('rev-parse', 'HEAD')

  f.put('packages/web-react/src/App.tsx', 'export const App = () => "v3-frontend"\n')
  f.git('add', '.')
  f.git('commit', '-qm', 'frontend after gateway change')
  const shaFrontendAfter = f.git('rev-parse', 'HEAD')
  f.put('deploy/v5/release-metadata.json', JSON.stringify({ runtimeCapabilities: ['model_authority_v1', 'test_cap_v2'] }))
  f.git('add', '.')
  f.git('commit', '-qm', 'capability-only change')
  const shaCapability = f.git('rev-parse', 'HEAD')

  runShell(
    f,
    `
    build_runtime_release ${q(f.shaA)}
    relA="$BUILT_RUNTIME_RELEASE"
    echo "OC_RUNTIME_RELEASE=$relA" > "$V5_ENV"

    # Real runtime change must produce a brand new release directory.
    build_runtime_release ${q(shaRuntime)}
    relRuntime="$BUILT_RUNTIME_RELEASE"
    test "$relRuntime" != "$relA"
    echo "OC_RUNTIME_RELEASE=$relRuntime" > "$V5_ENV"

    # Escape hatch OC_RUNTIME_DISABLE_INPUT_REUSE=1 must bypass reuse and build a new rel-* for shaFrontendAfter.
    OC_RUNTIME_DISABLE_INPUT_REUSE=1 build_runtime_release ${q(shaFrontendAfter)}
    relForced="$BUILT_RUNTIME_RELEASE"
    test "$relForced" != "$relRuntime"

    # Changing base runtime image ID must invalidate runtimeInputDigest and rebuild.
    echo "OC_RUNTIME_RELEASE=$relRuntime" > "$V5_ENV"
    TEST_IMAGE_ID="sha256:${'b'.repeat(64)}" build_runtime_release ${q(shaFrontendAfter)}
    relNewImg="$BUILT_RUNTIME_RELEASE"
    test "$relNewImg" != "$relRuntime"

    # Same source and image as relRuntime except for a new runtime capability.
    echo "OC_RUNTIME_RELEASE=$relRuntime" > "$V5_ENV"
    build_runtime_release ${q(shaCapability)}
    test "$BUILT_RUNTIME_RELEASE" != "$relRuntime"
    test "$(jq -r .runtimeInputDigest "$BUILT_RUNTIME_RELEASE/MANIFEST.json")" != "$(jq -r .runtimeInputDigest "$relRuntime/MANIFEST.json")"
    `,
  )
})

test('cross-flavor isolation and tampered release fail-closed without reusing unsafe candidate', (t) => {
  const f = createFixture(t)
  f.put('docs/README.md', '# docs v2\n')
  f.git('add', '.')
  f.git('commit', '-qm', 'docs only')
  const shaB = f.git('rev-parse', 'HEAD')

  runShell(
    f,
    `
    build_runtime_release ${q(f.shaA)}
    relA="$BUILT_RUNTIME_RELEASE"
    echo "OC_RUNTIME_RELEASE=$relA" > "$V5_ENV"

    # Cross-flavor: commercial flavor.manifest.json must NEVER match selfhost release.
    stg_comm="$T/stg-comm"
    mkdir -p "$stg_comm"
    git -c safe.directory='*' -C "$REPO_ROOT" archive --format=tar ${q(shaB)} | tar -x -C "$stg_comm"
    rsync -a --exclude-from="$EXCLUDES" "$stg_comm/" "$T/stg-comm-pruned/"
    write_flavor_manifest "$T/stg-comm-pruned" commercial ${q(shaB)}
    if OC_HOTCFG_ONNXRUNTIME_INSTALL_CUDA=skip oc_hotcfg_try_reuse_runtime_release "$T/stg-comm-pruned" "sha256:${'a'.repeat(64)}" ${q(shaB)} "$relA" "model_authority_v1" >/dev/null; then
      echo "ERROR: commercial reused selfhost release" >&2
      exit 1
    fi

    # Tampered candidate (missing .precompiled-ok): must fail-closed and rebuild cleanly.
    rm -f "$relA/packages/cli/dist/.precompiled-ok"
    build_runtime_release ${q(shaB)}
    relRebuilt="$BUILT_RUNTIME_RELEASE"
    test "$relRebuilt" != "$relA"
    test -f "$relRebuilt/packages/cli/dist/.precompiled-ok"
    `,
  )
})

test('prewarm mode never reuses or mutates an official release', (t) => {
  const f = createFixture(t)
  f.put('docs/README.md', '# docs prewarm\n')
  f.git('add', '.')
  f.git('commit', '-qm', 'docs for prewarm')
  const shaB = f.git('rev-parse', 'HEAD')

  runShell(
    f,
    `
    build_runtime_release ${q(f.shaA)}
    relOfficial="$BUILT_RUNTIME_RELEASE"
    echo "OC_RUNTIME_RELEASE=$relOfficial" > "$V5_ENV"
    beforeCommit="$(jq -r .sourceCommit "$relOfficial/MANIFEST.json")"
    test "$beforeCommit" = ${q(f.shaA)}

    # Prewarm uses private OC_HOTCFG_RELEASES_ROOT and PREWARM_RUNTIME_BUILD=1.
    PREWARM_RUNTIME_BUILD=1 OC_HOTCFG_RELEASES_ROOT="$T/prewarm-cache/runtime" build_runtime_release ${q(shaB)}
    case "$BUILT_RUNTIME_RELEASE" in
      "$T/prewarm-cache/runtime"/rel-*) ;;
      *) echo "ERROR: prewarm escaped private root: $BUILT_RUNTIME_RELEASE" >&2; exit 1 ;;
    esac
    afterCommit="$(jq -r .sourceCommit "$relOfficial/MANIFEST.json")"
    test "$afterCommit" = ${q(f.shaA)}
    `,
  )
})
