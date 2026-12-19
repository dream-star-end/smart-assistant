import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const deploy = readFileSync(join(repo, 'scripts/deploy-v5-selfhost.sh'), 'utf8')
const build = deploy.match(/^build_platform_bundle\(\) \{[\s\S]*?^\}/m)?.[0]
assert.ok(build)

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'oc-seed-launch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sealed = join(root, 'sealed release')
  const platform = 'packages/commercial/agent-sandbox/platform-runtime'
  const source = join(root, 'platform')
  const cli = join(sealed, platform, 'entrypoint/validatePlatformSeedCli.ts')
  cpSync(join(repo, platform, 'entrypoint'), join(sealed, platform, 'entrypoint'), { recursive: true })
  cpSync(join(repo, platform, 'seed'), join(source, 'seed'), { recursive: true })
  mkdirSync(join(source, 'prompts'))
  symlinkSync(join(repo, 'node_modules'), join(sealed, 'node_modules'), 'dir')
  writeFileSync(join(sealed, 'package.json'), '{"type":"module"}')
  const marker = join(root, 'finalized')
  function run() {
    const script = [
      build, 'log() { :; }', 'die() { echo "$*" >&2; exit 73; }',
      'npx() { echo "unexpected workspace npx" >&2; return 97; }',
      'node() { [[ "$PWD" == "$BUILT_MASTER_RELEASE" && "$TSX_DISABLE_CACHE" == 1 ]] || return 98; command node "$@"; }',
      'oc_hotcfg_finalize_bundle() { touch "$MARKER"; echo 0123456789ab; }',
      'build_platform_bundle fake',
    ].join('\n')
    return spawnSync('bash', ['-eu', '-o', 'pipefail', '-c', script], {
      cwd: root, encoding: 'utf8', timeout: 30000,
      env: {
        PATH: process.env.PATH, HOME: root, TMPDIR: root, REPO_ROOT: root,
        BUILT_MASTER_RELEASE: sealed, SEED_CLI: cli, PLATFORM_SRC: source,
        PLATFORM_FROM_HEAD: '0', DRY: '0', MARKER: marker, OC_HOTCFG_PLATFORM_ROOT: join(root, 'platform-root'),
      },
    })
  }
  return { run, marker, cli, seed: join(source, 'seed/platform-seed.yaml') }
}

test('sealed validator runs against the staged seed using the release loader, not workspace npx', t => {
  const f = fixture(t)
  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /\[validate-platform-seed\] OK:/)
  assert.ok(existsSync(f.marker))
})

test('invalid staged seed still fails before finalization', t => {
  const f = fixture(t)
  writeFileSync(f.seed, 'schemaVersion: -1\n')
  const result = f.run()
  assert.equal(result.status, 73, result.stderr)
  assert.match(result.stderr, /platform-seed schema invalid/)
  assert.equal(existsSync(f.marker), false)
})

test('a missing pinned CLI never falls back to a workspace copy', t => {
  const f = fixture(t)
  rmSync(f.cli)
  const result = f.run()
  assert.equal(result.status, 73, result.stderr)
  assert.doesNotMatch(result.stderr, /unexpected workspace npx/)
  assert.equal(existsSync(f.marker), false)
})
