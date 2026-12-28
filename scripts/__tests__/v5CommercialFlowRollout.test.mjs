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

test('Studio: OCV5-1607 seals a single tool commit and every other Git object', () => {
  const result = spawnSync('python3', ['-I', '-B', '-c', String.raw`
import contextlib, hashlib, io, os, runpy, subprocess, tempfile
from pathlib import Path

m = runpy.run_path("scripts/lib/v5-commercial-flow-scope.py")
check = m["verify_release"]
g = check.__globals__
assert m["SNAPSHOT"] == "5cfecac28a195ce30e4d024ea5f50198d8412009"
assert m["SNAPSHOT_TREE"] == "e4eea737b97f88bfd9ca504e3342be3802571cf3"
assert m["SNAPSHOT_DIGEST"] == "b1e9d34d6a36ba675cd1e037a8322b149d5682e6d8a5d8ab5b336f15abdebe7f"
allowed = {"scripts/lib/v5-commercial-migration-prepare.py",
           "scripts/__tests__/v5-commercial-migration-prepare.test.sh",
           "docs/V5_DEV_PLAYBOOK.md", "scripts/lib/v5-commercial-flow-scope.py",
           "scripts/__tests__/v5CommercialFlowRollout.test.mjs"}
assert m["SCOPE_FILES"] == allowed
assert m["LEGACY_COMMITS"] == {"88944170f91a597829c5fe20492fb9f1f2de37e7",
                               "bdb132f563ce4d6366e69e6aa08edea7b0734f7d"}
legacy = []
g["verify"] = legacy.append
for sha in sorted(m["LEGACY_COMMITS"]):
    check(sha)
assert legacy == sorted(m["LEGACY_COMMITS"])

def reject(sha):
    try:
        check(sha)
    except ValueError:
        return
    raise AssertionError("accepted unexpected release " + sha)

def git(*args, data=None):
    return subprocess.check_output(["git", "--no-replace-objects", *args], input=data).strip().decode()

with tempfile.TemporaryDirectory() as tmp:
    os.chdir(tmp)
    git("init", "-q")
    git("config", "user.name", "Isolated fixture")
    git("config", "user.email", "fixture@example.invalid")
    git("config", "commit.gpgsign", "false")
    old = git("hash-object", "-w", "--stdin", data=b"original")
    new = git("hash-object", "-w", "--stdin", data=b"revision")
    business = {"package.json", "packages/commercial/src/flow/hub.ts",
                "scripts/lib/v5-commercial-flow-fence.py", "packages/web-react/src/AppShellGate.tsx"}
    def stage(name, oid, mode="100644"):
        git("update-index", "--add", "--cacheinfo", mode, oid, name)
    def commit(tree, *parents):
        flags = [v for sha in parents for v in ("-p", sha)]
        return git("commit-tree", tree, *flags, "-m", "offline")
    for name in sorted(allowed | business):
        stage(name, old)
    original = git("write-tree")
    base = commit(original)
    g["SNAPSHOT"], g["SNAPSHOT_TREE"] = base, original
    frozen = b"".join(name.encode()+b"\0"+b"100644 blob "+old.encode()+b"\0" for name in sorted(business))
    g["SNAPSHOT_DIGEST"] = hashlib.sha256(frozen).hexdigest()
    for name in allowed:
        stage(name, new)
    tree = git("write-tree")
    good = commit(tree, base)
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        check(good)
    assert out.getvalue() == f"studio scope: base={base} head={good} paths=5 unchanged-manifest={g['SNAPSHOT_DIGEST']}\n"
    git("tag", "-a", "not-a-commit", "-m", "fixture", good)
    reject(git("rev-parse", "not-a-commit"))
    reject(base)
    reject(commit(original, base))
    reject(commit(tree, good))
    reject(commit(tree, base, good))
    reject(commit(tree))
    for name in sorted(business | {"new\nfile", "packages/commercial/flow-bridge/flow_bridge.py"}):
        git("read-tree", tree)
        stage(name, new)
        reject(commit(git("write-tree"), base))
    for name in sorted(allowed):
        for mode in ("120000", "100755"):
            git("read-tree", tree)
            stage(name, new, mode)
            reject(commit(git("write-tree"), base))
        git("read-tree", tree)
        git("update-index", "--force-remove", "--", name)
        reject(commit(git("write-tree"), base))
        git("read-tree", tree)
        stage(name, old)
        reject(commit(git("write-tree"), base))
    for key in ("SNAPSHOT_TREE", "SNAPSHOT_DIGEST"):
        saved = g[key]
        g[key] = "0" * len(saved)
        reject(good)
        g[key] = saved
    assert legacy == sorted(m["LEGACY_COMMITS"])
`], {cwd:root, env, encoding:'utf8', timeout:30000})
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

test('OCV5-1705: distinct direct child, fixed bridge pair, unchanged SQL and every non-tool object', () => {
  ok(spawnSync('python3', ['-I','-B','-c',String.raw`
import hashlib, os, runpy, subprocess, tempfile
m = runpy.run_path("scripts/lib/v5-commercial-flow-scope.py")
check = m["verify_release"]
g = check.__globals__
assert m["JOINT"] == "26f3f942993741a4b8494a06d0aff35f6368fc64"
assert m["JOINT_TREE"] == "c8784f130f0ad35cffec9dce1a751f296e1c9d65"
assert m["JOINT_DIGEST"] == "6b8e9f336905ae3f6b86be53dcfa62696a81ae5cd650e5827a632cb242d73276"
assert m["JOINT_PREVIOUS"] == "39bec9f0916edf1cec6478b2508f9301fa9dab86"
assert m["JOINT_OLD_BRIDGE"] == "92b2d3b58c94097c382dd346f652fcca856dc806712a5fdee42181ecdb7b1759"
assert m["JOINT_NEW_BRIDGE"] == "0596547c5e51e0cc139385b0694499b937c27274ad845036cd931103041317ae"
files = {"scripts/lib/v5-commercial-flow-scope.py", "scripts/lib/v5-commercial-flow-rollout.sh",
         "scripts/lib/commercial_flow_bridge.py", "scripts/lib/v5-commercial-strict-egress.sh",
         "scripts/lib/v5-commercial-migration-prepare.sh", "docs/V5_DEV_PLAYBOOK.md",
         "scripts/__tests__/v5CommercialFlowRollout.test.mjs", "scripts/__tests__/test_commercial_flow_bridge.py",
         "scripts/__tests__/v5-commercial-migration-prepare.test.sh", "scripts/__tests__/v5CommercialStrictEgress.test.mjs"}
assert files == m["JOINT_FILES"]
def git(*args, data=None):
    return subprocess.check_output(["git", *args], input=data).decode().strip()
def put(path, oid, mode="100644"):
    git("update-index", "--add", "--cacheinfo", mode, oid, path)
def commit(*parents):
    return git("commit-tree", git("write-tree"), *(s for p in parents for s in ("-p",p)), "-m", "fixture")
def deny(sha):
    try: check(sha, report=False)
    except ValueError: return
    raise AssertionError("accepted " + sha)
def bridge(value):
    return hashlib.sha256(b"".join(f.encode()+b"\0"+hashlib.sha256(value).digest() for f in m["FILES"])).hexdigest()
with tempfile.TemporaryDirectory() as tmp:
    os.chdir(tmp)
    git("init", "-q")
    git("config", "user.name", "Offline")
    git("config", "user.email", "fixture@example.invalid")
    git("config", "commit.gpgsign", "false")
    old, new = [git("hash-object", "-w", "--stdin", data=b) for b in (b"old", b"new")]
    sql = "packages/commercial/src/db/migrations/example.sql"
    meta = "deploy/v5/release-metadata.json"
    programs = {"packages/commercial/flow-bridge/" + f for f in m["FILES"]}
    for p in files | programs | {sql,meta,"package.json"}: put(p, old)
    prev = commit()
    g["JOINT_PREVIOUS"] = prev
    for p in programs: put(p, new)
    g["JOINT_OLD_BRIDGE"],g["JOINT_NEW_BRIDGE"] = bridge(b"old"),bridge(b"new")
    base = commit(prev)
    g["JOINT"],g["JOINT_TREE"] = base,git("write-tree")
    entries = m["manifest"](base)
    g["JOINT_DIGEST"] = hashlib.sha256(b"".join(k.encode()+b"\0"+entries[k]+b"\0"
        for k in sorted(entries) if k not in files)).hexdigest()
    for p in files: put(p,new)
    candidate = git("write-tree")
    good = commit(base)
    assert check(good,report=False) == "1705"
    for sha in [base,commit(prev),commit(good),commit(base,good),commit()]: deny(sha)
    for key in ("JOINT_TREE","JOINT_DIGEST","JOINT_NEW_BRIDGE","JOINT_OLD_BRIDGE"):
        saved = g[key]
        g[key] = "0" * len(saved)
        deny(good)
        g[key] = saved
    for path in (sql,meta,"package.json","extra\nbusiness"):
        git("read-tree",candidate)
        put(path,new)
        deny(commit(base))
    for mode in ("100755","120000","100644"):
        git("read-tree",candidate)
        put("docs/V5_DEV_PLAYBOOK.md",old,mode)
        deny(commit(base))
    for path in (sql,meta):
        git("read-tree",prev)
        put(path,new)
        g["JOINT_PREVIOUS"] = commit()
        deny(good)
`],{cwd:root,env,encoding:'utf8',timeout:30000}))
})
