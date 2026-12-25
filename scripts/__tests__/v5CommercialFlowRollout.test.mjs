import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'

const root = process.cwd()
const entry = join(root, 'scripts/deploy-v5.sh')
const lib = join(root, 'scripts/lib/v5-commercial-flow-rollout.sh')
const env = { PATH:process.env.PATH, HOME:process.env.HOME, V5_DEPLOY_SOURCE_ONLY:'1', ALLOW_ANY_BRANCH:'1' }
const run = (args, extra={}) => spawnSync('/bin/bash', args, {
  cwd:root, env:{...env, ...extra}, encoding:'utf8',timeout:30000,
})
function ok(result) {
  assert.ifError(result.error)
  assert.equal(result.status,0,result.stdout + result.stderr)
}

test('Studio: explicit joint lane only, no inherited enable or proof overrides', () => {
  const invoke = (args, extra) => run(['-euc','entry="$1";shift;source "$entry";echo "enabled=$STUDIO_FLOW_ROLLOUT"',
    '_',entry,...args],extra)
  const flags = ['--studio-flow-rollout','--require-dual-slot','--with-dist','--egress']
  const valid = invoke(flags)
  ok(valid)
  assert.match(valid.stdout,/enabled=1/)
  const inherited = invoke(flags.slice(1), { STUDIO_FLOW_ROLLOUT: '1' })
  ok(inherited)
  assert.match(inherited.stdout,/enabled=0/)
  for (const args of [...[1,2,3].map(i=>flags.filter((_,j)=>i!==j)),
    ...['--dry-run','--canary','--rollback','--single-slot-idle','--hot-config','--allow-unverified-ci',
      '--stage=prewarm','--drain-ws','--failure-policy=user-impact-only'].map(a=>[...flags,a])]) {
    const result=invoke(args)
    assert.equal(result.status,2,args.join(' ') + ': ' + result.stderr)
  }
  assert.equal(invoke(flags,{OC_V5_SKIP_MUTATION_LEASE:'1'}).status,2)
})

test('Studio: frozen Git path, type and package script boundary; no business file may drift', () => {
  const result=spawnSync('python3',['-I','-B','-c',String.raw`
import runpy
from pathlib import Path
m=runpy.run_path("scripts/lib/v5-commercial-flow-scope.py")
verify=m["verify"]
g=verify.__globals__
package=Path("package.json").read_bytes()
assert package.count(m["ADDED_TESTS"])==1
old=package.replace(m["ADDED_TESTS"],b"")
application="packages/commercial/src/flow/hub.ts"
orig={application:b"100644 blob 123","package.json":b"100644 blob old"}
desired={p:b"100644 blob new" for p in m["TOOLS"]}
desired[application]=orig[application]
candidate=desired.copy()
def fake_git(*args):
    if args[0]=='merge-base':return b''
    if args[0]=='ls-tree':
        data=orig if args[-1]==m["BASE"] else candidate
        return b"".join(v+b"\t"+name.encode()+b"\0" for name,v in data.items())
    assert args[0]=='show'
    return old if args[-1].startswith(m["BASE"]) else package
g['git']=fake_git
verify('b'*40)
def rejected():
    try:verify('b'*40)
    except (ValueError,KeyError):return
    raise AssertionError("accepted widened source tree")
for p in [application,'web/extra.ts','scripts/other.sh','extra\nfile','docs/extra.md']:
    candidate=dict(desired)
    candidate[p]=b'100644 blob other'
    rejected()
candidate=dict(desired)
candidate['scripts/deploy-v5.sh']=b'120000 blob link'
rejected()
candidate=dict(desired)
del candidate['scripts/lib/commercial_flow_bridge.py']
rejected()
candidate=dict(desired)
package+=b' '
rejected()
`],{cwd:root,env,encoding:'utf8'})
  ok(result)
})

test('Studio: construction and backup gate precede activation; loss of ownership is not generic failure', () => {
  const result=run(['-euc',String.raw`
source "$1"
source "$2"
MODE=deploy;DRY=0;HOT_CONFIG=0;RESTART_EGRESS=1;STUDIO_FLOW_ROLLOUT=1
KL_HOST=isolated.invalid;ACTIVE_SRC=/old;ACTIVE_SLOT=A
CAPTURED_EGRESS_PREDECESSOR=old;BUILT_RELEASE_SOURCE_COMMIT=source
for fn in assert_overrides_no_remove_keys assert_no_rollout_in_progress resolve_active_lane \
  assert_bluegreen_layout assert_target_runtime_image_ready assert_release_marker assert_runtime_channel_column;do
  eval "$fn() { :; }"
done
bg_current_release(){ echo old; }
egress_running_cwd(){ echo old; }
build_release(){ echo build; BUILT_RELEASE=sealed; }
studio_flow_assert_scope(){ echo scope; }
_v5_image_verify_pin(){ echo pinned; }
_v5_image_verify_source(){ [[ "$1:$2" == sealed:source ]] || return 1; echo artifact; }
ds_snapshot(){ DS_active_release=old; DS_active_slot=A; }
studio_flow_transition(){ [[ "$*" == "preflight A old" ]] || return 1; echo bridge; }
v5_image_migration_apply(){ [[ "$1" == sealed ]] || return 1; echo migration; return 86; }
prepare_live_baseline_safety(){ echo forbidden; exit 90; }
deploy
`,'_',lib,join(root,'scripts/lib/deploy-v5/10-deploy-and-rollback.sh')])
  assert.equal(result.status,86,result.stdout+result.stderr)
  assert.match(result.stdout,/build\nscope\npinned\nartifact\nbridge\nmigration/)
  assert.doesNotMatch(result.stdout,/forbidden/)
})

test('Studio: no acknowledgement by exit code alone, untouched nonce and exact generation', () => {
  const probe=String.raw`
source "$1"
KL_HOST=isolated.invalid; DS_generation=7; REPO_ROOT=.
MUTATION_ADMISSION_NONCE=$(printf '%032d' 9)
_studio_flow_product_scope(){ printf '%064d\n' 4; }
git(){ [[ "$*" == *"show "* ]] || return 1; echo '# inert test blob'; }
ssh(){
  [[ "$*" != *"$MUTATION_ADMISSION_NONCE"* ]] || exit 99
  read -r first
  [[ "$first" == "FLOW_ADMISSION_NONCE = \"$MUTATION_ADMISSION_NONCE\"" ]] || exit 98
  cat >/dev/null
  printf '%s\n' "$RECEIPT"
}
_studio_flow_worker refresh B /slot "$(printf '%040d' 3)" "$(printf '%040d' 3)"
`
  const receipt = {action:'refresh',slot:'B',generation:7,sourceCommit:'3'.padStart(40,'0'),
    digest:'4'.padStart(64,'0'),pid:1234,invocation:'f'.repeat(32),bridgeVersion:'1.2-flow-pool',outcome:'verified'}
  const check=txt=>run(['-euc',probe,'_',lib],{RECEIPT:txt})
  ok(check(JSON.stringify(receipt)))
  for (const input of ['', '{}', JSON.stringify(receipt).repeat(2),
    ...[{generation:6},{pid:0},{slot:'A'},{digest:'x'},{invocation:null},{sourceCommit:'bad'},{outcome:'original-worker'}]
      .map(change=>JSON.stringify({...receipt,...change}))]) {
    assert.equal(check(input).status,1,input)
  }
})
