import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const lib = join(root, 'scripts/lib/deploy-v5/02-lease-and-maintenance.sh')
const stage = join(root, 'scripts/lib/v5-commercial-bluegreen-stage.sh')

test('private preparation installs only the frozen Git tree, refuses a changed SHA, is single-use and cleans up', t => {
  const repo = mkdtempSync(join(tmpdir(), 'oc-prepare-'))
  t.after(() => rmSync(repo, {recursive:true,force:true}))
  const opts = { cwd:repo, encoding:'utf8', env:{ HOME:repo, PATH:process.env.PATH, npm_config_offline:'true', GIT_CONFIG_NOSYSTEM:'1' } }
  const git = (...args) => execFileSync('git', args, opts).trim()
  git('init', '-q')
  const spec = {name:'box-fixture',version:'1.0.0',scripts:{postinstall:'touch unexpected'}}
  writeFileSync(join(repo,'package.json'), JSON.stringify(spec))
  writeFileSync(join(repo,'package-lock.json'), JSON.stringify({...spec, lockfileVersion:3, packages:{'':spec}}))
  writeFileSync(join(repo,'pinned'), 'from-pin')
  git('add','.')
  git('-c','user.email=test@example.invalid','-c','user.name=Test','commit','-qm','fixture')
  const sha = git('rev-parse','HEAD')
  writeFileSync(join(repo,'pinned'), 'not-the-pin')
  mkdirSync(join(repo,'out'))
  const check=spawnSync('bash',['-euc',`
set -o pipefail
source "$1"
source "$2"
REPO_ROOT="$PWD"; CI_GREEN_PASSED_SHA="$3"; ALLOW_UNVERIFIED_CI=0
REQUIRE_DUAL_SLOT=1; DRY=0; MODE=deploy; OC_V5_RELEASE_QUEUE_ID=isolated
assert_ci_green_process_local() { [[ "$1" == "$CI_GREEN_PASSED_SHA" && "$2" == prebuild ]]; }
close_mutation_lane_inherited_locks() { exec 8>&- 9>&-; }
trap cleanup_private_box_preparation EXIT
start_private_box_preparation
[[ -n "$PRIVATE_BOX_PID" ]]
echo "$PRIVATE_BOX_WORK" > work
if consume_private_box_preparation 0000000000000000000000000000000000000000 out; then exit 88; fi
consume_private_box_preparation "$3" out
if consume_private_box_preparation "$3" out; then exit 89; fi
`, 'isolated', lib,join(root,'scripts/lib/v5-commercial-gate-cache.sh'),sha],{ ...opts,timeout:65000 })
  assert.equal(check.status,0,check.stderr || String(check.error))
  assert.equal(readFileSync(join(repo,'out/pinned'),'utf8'),'from-pin')
  assert.equal(existsSync(join(repo,'out/unexpected')),false)
  assert.equal(existsSync(readFileSync(join(repo,'work'),'utf8').trim()),false)
})

test('strict mode refuses implicit activation, bypass, single-slot, changed image, or a missing recovery record', () => {
  const cli = join(root,'scripts/deploy-v5.sh')
  const env = { PATH:process.env.PATH, HOME:process.env.HOME, V5_DEPLOY_SOURCE_ONLY:'1', ALLOW_ANY_BRANCH:'1' }
  const run = (...args) => spawnSync('bash',['-euc','entry="$1";shift;source "$entry"; [[ "$REQUIRE_DUAL_SLOT" == 1 ]]','_',
    cli,'--require-dual-slot',...args], {cwd:root,env,encoding:'utf8'})
  const valid=run('--with-dist','--egress')
  assert.equal(valid.status,0,valid.stderr)
  for (const args of [[],['--with-dist','--single-slot-idle'],['--with-dist','--allow-unverified-ci'],
    ['--with-dist','--stage=prewarm'],['--with-dist','--hot-config'],
    ['--with-dist','--disable-platform-bundle'],['--with-dist','--enable-runtime-release'],
    ['--with-dist','--drain-ws'],['--with-dist','--allow-legacy-manifest-missing'],
    ['--with-dist','--runtime-image=changed']]) {
    const r=run(...args)
    assert.notEqual(r.status,0)
    assert.match(r.stderr,/require-dual-slot/)
  }
  for (const [name, value] of Object.entries({V5_SMOKE_TURN:'0', V5_SMOKE_E2E:'0', V5_TURN_MODELS:'small',
      OC_V5_SKIP_MUTATION_LEASE:'1', OC_FINALIZE_SKIP_EGRESS_GATE:'1', V5_CANARY_REQUIRE_COST:'0'})) {
    env[name]=value
    const result=run('--with-dist','--egress')
    delete env[name]
    assert.equal(result.status,2,name)
    assert.match(result.stderr,/require-dual-slot/)
  }
  const fail=spawnSync('bash',['-euc',`
source "$1"
DRY=0; REQUIRE_DUAL_SLOT=1; WITH_DIST=1; OC_V5_RELEASE_QUEUE_ID=isolated; ALLOW_UNVERIFIED_CI=0
RUNTIME_IMAGE_REF=example.invalid/image; RUNTIME_IMAGE_ID=sha256:$(printf '%064d' 1)
BUILT_RUNTIME_RELEASE=/var/lib/openclaude-v5/runtime-releases/rel-123456789abc
RELEASE_QUEUE_SCRIPT=/bin/false
if commercial_assert_runtime_dual_slot_ready prev next /var/lib/openclaude-v5/runtime-releases/rel-0123456789ab wrong-image;then exit 90;fi
DS_operation_id=p3-deploy-bg-rt-example
_read_remote_dual_slot_bundle_transition() { echo ABSENT; }
if verify_pending_runtime_candidate A 17 any; then exit 91;fi
if apply_dual_slot_bundle_transition_if_pending A 17;then exit 92;fi
if _dual_slot_valid_transition '{"schemaVersion":1}';then exit 93;fi
`, 'isolated',stage],{cwd:root,env,encoding:'utf8'})
  assert.equal(fail.status,0,fail.stderr)
})

test('pre-Contract recovery is limited to existing bridge copies, never the pending candidate', () => {
  const result=spawnSync('bash',['-euc',`
set -o pipefail
source "$1"
REPO_ROOT=$PWD; DRY=0; ALLOW_UNVERIFIED_CI=0; MODE=recover
MUTATION_LEASE_ACTIVE=1; MUTATION_LEASE_BYPASSED=0; KL_HOST=isolated; V5_ENV=fixture
PIN=$(printf 'a%.0s' {1..40}); suffix=deploy/v5/release-metadata.json
fixture_row="81|aborting|A|B|/active|/candidate|A|A|0|salt|0|op|33|/previous"
ds_read_row() { echo "$fixture_row"; }
assert_mutation_lease_alive() { [[ "$1" == fleet-bridge-recovery && "$MUTATION_LEASE_ACTIVE" == 1 ]]; }
release_marker_probe() { printf 'strong\\t%s\\n' "$PIN"; }
assert_release_metadata_matches_commit() { [[ "$2" == "$PIN" && "$1" != /candidate ]]; }
node() { [[ "$*" == "scripts/lib/v5-desktop-fleet-bridge.mjs $PIN full" ]] && echo ledger; }
git() { [[ "$*" == "-C $PWD show $PIN:scripts/lib/v5-desktop-fleet-bridge.sql" ]] && echo proof; }
ssh() { [[ "$*" == "isolated bash -s -- fixture ledger "* ]] && echo "\${LEDGER_RESULT:-t}"; }
check() { assert_desktop_fleet_bridge "$1/$suffix" remote "\${2:-full}"; }
check /active
[[ -z "$FLEET_BRIDGE_PIN" ]]
if check /candidate || check /previous || check /active shortened; then exit 81; fi
if MUTATION_LEASE_BYPASSED=1 check /active || MUTATION_LEASE_ACTIVE=0 check /active; then exit 82; fi
if LEDGER_RESULT=f check /active || assert_desktop_fleet_bridge "/active/$suffix" local full; then exit 83; fi
fixture_row="81|stable|A||/active||A|A|0|salt|0|op|34|/previous"
check /active
MODE=rollback check /previous
if check /other || MODE=abort check /previous; then exit 84; fi
release_marker_probe() { if [[ "$1" == /previous ]]; then printf 'strong\\t%040d\\n' 1; else printf 'strong\\t%s\\n' "$PIN"; fi; }
if MODE=rollback check /previous; then exit 85; fi
`,'fixture',join(root,'scripts/lib/v5-desktop-fleet-bridge.sh')],{cwd:root,encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
})
