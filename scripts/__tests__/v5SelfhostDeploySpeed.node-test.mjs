import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync,mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,symlinkSync,chmodSync,existsSync,statSync,lstatSync,linkSync,readlinkSync,utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
// 2026-10-08 devflow-opt: web dist reuse + runtime release built in parallel.
// Same style as selfhostSourcePin: never source deploy top-level; run extracted production functions.
const root=process.env.OC_SOURCE_PIN_TEST_ROOT||fileURLToPath(new URL('../../',import.meta.url));
import { readDeploySelfhostSourceSync } from '../lib/deploySelfhostSource.mjs';
import { readMasterReleaseLibSourceSync } from '../lib/masterReleaseLibSource.mjs';
const d=readDeploySelfhostSourceSync(root),m=readMasterReleaseLibSourceSync(root);
function fn(s,n){const match=s.match(new RegExp('^'+n+'\\(\\) \\{[^\\n]*\\n[\\s\\S]*?^\\}','m'));assert.ok(match,n);return match[0];}
function block(s,startRe,endRe){const a=s.search(startRe);assert.ok(a>=0,String(startRe));const rest=s.slice(a);const b=rest.search(endRe);assert.ok(b>0,String(endRe));return rest.slice(0,b);}
const hostPolicy=readFileSync(join(root,'scripts/lib/v5-selfhost-host-log-policy.sh'),'utf8');
const hostPolicyFiles=['scripts/v5-selfhost-host-log-policy.py','deploy/v5-selfhost/host-log-policy.json','deploy/v5-selfhost/logrotate.d/openclaude-v5-selfhost','deploy/v5-selfhost/logrotate.d/openclaude-v5-selfhost-egress-watch'];
const modelPolicyFiles=['deploy/v5-selfhost/model-availability.json','scripts/lib/selfhost-model-policy.mjs','packages/commercial/src/billing/modelAvailability.ts'];
const q=s=>"'"+String(s).replaceAll("'","'\\''")+"'";
const webLib=['MASTER_RELEASE_COMPLETE_SCHEMA_VERSION=2',`source ${q(join(root,'scripts/lib/v5-selfhost-model-policy.sh'))}`,block(m,/^WEB_DIST_REUSE_RECORD=/m,/^master_web_dist_key\(\)/m),fn(m,'master_web_dist_key'),fn(m,'web_dist_digest'),fn(m,'web_dist_donor_sealed'),fn(m,'copy_verified_web_dist'),fn(m,'find_web_dist_donor'),fn(m,'write_web_dist_reuse_record'),fn(m,'master_seed_frontend_buildinfo'),fn(m,'master_save_frontend_buildinfo'),fn(m,'harden_unique_release_tree'),fn(m,'release_dir_is_poisoned'),fn(m,'release_artifact_digest'),fn(hostPolicy,'host_log_policy_files'),fn(hostPolicy,'host_log_policy_require_bundle'),fn(m,'write_strong_release_marker_local')].join('\n');
const asRoot=typeof process.getuid==='function'&&process.getuid()===0;
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'oc-deploy-speed-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const repo=join(dir,'repo');
 const env={PATH:process.env.PATH,HOME:dir,TMPDIR:dir,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C.UTF-8'};
 const git=(...a)=>execFileSync('git',['-C',repo,...a],{env,encoding:'utf8'}).trim();
 for(const p of['packages/web-react/src','packages/protocol/src','packages/mcp-memory/src','packages/gateway/src','scripts/lib/master-release'])mkdirSync(join(repo,p),{recursive:true});
 const files={'packages/web-react/src/App.tsx':'app-1\n','packages/protocol/src/frames.ts':'p-1\n','packages/mcp-memory/src/toolNames.ts':'t-1\n','packages/gateway/src/x.ts':'g-1\n','package-lock.json':'{"l":1}\n','package.json':'{}\n','scripts/v5-selfhost-master-release-lib.sh':'# lib-1\n','scripts/lib/master-release/02-preflight-and-frontend.sh':'# master-lib-02\n','scripts/lib/v5-selfhost-prewarm.sh':'# prewarm-1\n'};
 mkdirSync(join(repo,'packages/client-core/src/chat/socketCore'),{recursive:true});
 files['packages/client-core/src/chat/socketCore/connectionTransport.ts']='export const transport = "original"\n';
 execFileSync('git',['init','-q',repo],{env});git('config','user.name','t');git('config','user.email','t@example.invalid');
 for(const[k,v]of Object.entries(files))writeFileSync(join(repo,k),v);git('add','.');git('commit','-qm','base');
 const commit=(path,content)=>{writeFileSync(join(repo,path),content);git('commit','-qam','c '+path);return git('rev-parse','HEAD');};
 return{dir,repo,env,git,commit,base:git('rev-parse','HEAD')};
}
function bash(f,src,body){return spawnSync('bash',['-eu','-o','pipefail','-c',['REPO_ROOT='+q(f.repo),`SCRIPT_DIR=${q(join(root,'scripts'))}`,'TEST_ROOT='+q(f.dir),'log() { echo "$*"; }; mlog() { echo "$*" >&2; }; die() { echo "$*" >&2; exit 73; }','MASTER_RELEASES_ROOT="$TEST_ROOT/releases"; MASTER_LIVE_LINK="$TEST_ROOT/live"',src,body].join('\n')],{env:f.env,cwd:f.dir,encoding:'utf8',timeout:20000});}
function ok(o){assert.equal(o.status,0,o.stdout+'\n'+o.stderr);return o.stdout.trim();}
const key=(f,sha)=>ok(bash(f,webLib,'master_web_dist_key '+q(sha)));

test('web dist key also changes with build-time env that Vite inlines (VITE_*, NODE_ENV, BROWSERSLIST*)',t=>{
 const f=fixture(t);const k0=key(f,f.base);
 for(const env of[{VITE_TASKBOARD_ENABLED:'1'},{VITE_OC_FILECARD_SNIFF:'0'},{NODE_ENV:'development'},{BROWSERSLIST:'defaults'}]){
  const o=spawnSync('bash',['-eu','-o','pipefail','-c',['REPO_ROOT='+q(f.repo),'mlog() { :; }; die() { exit 73; }',webLib,'master_web_dist_key '+q(f.base)].join('\n')],{env:{...f.env,...env},encoding:'utf8'});
  assert.equal(o.status,0,o.stderr);assert.notEqual(o.stdout.trim(),k0,JSON.stringify(env));
 }
 const unrelated=spawnSync('bash',['-eu','-o','pipefail','-c',['REPO_ROOT='+q(f.repo),'mlog() { :; }; die() { exit 73; }',webLib,'master_web_dist_key '+q(f.base)].join('\n')],{env:{...f.env,SOME_OTHER_VAR:'x'},encoding:'utf8'});
 assert.equal(unrelated.stdout.trim(),k0,'unrelated env must not change the key');
});

test('web dist key changes with every web build input and ignores unrelated backend changes',t=>{
 const f=fixture(t);const k0=key(f,f.base);assert.match(k0,/^[0-9a-f]{64}$/);
 const gw=f.commit('packages/gateway/src/x.ts','g-2\n');assert.equal(key(f,gw),k0,'gateway-only change must keep the key');
 let prev=k0;
 for(const p of['packages/web-react/src/App.tsx','packages/protocol/src/frames.ts','packages/mcp-memory/src/toolNames.ts','package-lock.json','package.json','scripts/v5-selfhost-master-release-lib.sh','scripts/lib/master-release/02-preflight-and-frontend.sh','scripts/lib/v5-selfhost-prewarm.sh']){
  const sha=f.commit(p,'changed '+p+'\n');const k=key(f,sha);assert.notEqual(k,prev,p+' must change the key');prev=k;
 }
 assert.equal(bash(f,webLib,'master_web_dist_key 0000000000000000000000000000000000000000').status===0,false,'unknown sha must not produce a key');
});

test('web dist key tracks client-core alone, not the working copy or an unrelated gateway change', t => {
 const f=fixture(t);
 const before=key(f,f.base);
 const input='packages/client-core/src/chat/socketCore/connectionTransport.ts';
 const changed=f.commit(input,'export const transport = "chat-renew-v1"\n');
 const after=key(f,changed);
 assert.notEqual(after,before,'Vite resolves the chat transport directly from client-core/src');
 assert.equal(key(f,f.base),before,'input is pinned to the requested commit');
 assert.equal(key(f,f.commit('packages/gateway/src/x.ts','g-2\n')),after);
 f.git('rm','-q',input); f.git('commit','-qm','remove client-core');
 assert.equal(bash(f,webLib,'master_web_dist_key HEAD').status,1,'missing input must not mint a reuse key');
});

test('a sealed live web donor must miss after a client-core-only chat upgrade',{skip:!asRoot&&'needs root (seal requires 0:0)'},t=>{
 const f=fixture(t);
 const before=key(f,f.base);
 const live=release(f,'rel-live',{key:before});symlinkSync(live,join(f.dir,'live'));
 assert.equal(ok(bash(f,webLib,'find_web_dist_donor '+q(before))),live);
 const changed=f.commit('packages/client-core/src/chat/socketCore/connectionTransport.ts','export const transport = "chat-renew-v1"\n');
 const lookup=bash(f,webLib,'find_web_dist_donor '+q(key(f,changed)));
 assert.equal(lookup.status,1,'a valid seal does not make a stale browser bundle usable');
 assert.equal(lookup.stdout,'');
});

// Builds a really sealed release with production code: reuse record first, then write_strong_release_marker_local.
function release(f,name,{key:k,html='<html><head><meta name="oc-build" content="0123456789abcdef"></head></html>',seal=true,record=true,poison=false}={}){
 const rel=join(f.dir,'releases',name),dist=join(rel,'packages/web-react/dist');mkdirSync(join(dist,'assets'),{recursive:true});
 writeFileSync(join(dist,'index.html'),html);writeFileSync(join(dist,'assets/main.js'),'console.log(1)\n');
 writeFileSync(join(rel,'packages/web-react/tsconfig.tsbuildinfo'),'fixture-buildinfo\n');
 mkdirSync(join(rel,'node_modules/tsx'),{recursive:true});mkdirSync(join(rel,'deploy/v5'),{recursive:true});
 writeFileSync(join(rel,'package.json'),'{}');writeFileSync(join(rel,'deploy/v5/release-metadata.json'),'{}');
 writeFileSync(join(rel,'VERSION.json'),JSON.stringify({commit:f.base.slice(0,9)}));
 for(const policyPath of [...hostPolicyFiles,...modelPolicyFiles]){const target=join(rel,policyPath);mkdirSync(join(target,'..'),{recursive:true});writeFileSync(target,readFileSync(join(root,policyPath)));}
 if(poison)writeFileSync(join(rel,'.poisoned'),'');
 if(record)ok(bash(f,webLib,'write_web_dist_reuse_record '+q(rel)+' '+q(k)+' built '+q(f.base)));
 if(seal)ok(bash(f,webLib,'write_strong_release_marker_local '+q(rel)+' '+q(f.base)+' '+q(f.base.slice(0,9))+' 20261008-000000 2'));
 return rel;
}

test('donor search prefers live, re-verifies dist digest AND the release seal, rejects poisoned/unsealed/mismatched',{skip:!asRoot&&'needs root (seal requires 0:0)'},t=>{
 const f=fixture(t);const k=key(f,f.base);
 const live=release(f,'rel-live',{key:k});symlinkSync(live,join(f.dir,'live'));
 assert.equal(ok(bash(f,webLib,'find_web_dist_donor '+q(k))),live);
 // dist tampered alone → dist digest mismatch → skipped; an older intact sealed release is used instead.
 const older=release(f,'rel-older',{key:k});
 chmodSync(join(live,'packages/web-react/dist/assets/main.js'),0o644);writeFileSync(join(live,'packages/web-react/dist/assets/main.js'),'tampered\n');
 assert.equal(ok(bash(f,webLib,'find_web_dist_donor '+q(k))),older);
 // dist AND reuse record tampered consistently → only the stale .complete seal can catch it.
 const forged=join(older,'packages/web-react/dist/assets/main.js');chmodSync(forged,0o644);writeFileSync(forged,'forged\n');
 chmodSync(join(older,'.web-dist-reuse.json'),0o644);
 ok(bash(f,webLib,'write_web_dist_reuse_record '+q(older)+' '+q(k)+' built '+q(f.base)));
 const forgedRun=bash(f,webLib,'find_web_dist_donor '+q(k));
 assert.equal(forgedRun.status,1,forgedRun.stdout+forgedRun.stderr);assert.match(forgedRun.stderr,/封存复核失败/);
 rmSync(join(f.dir,'releases'),{recursive:true,force:true});rmSync(join(f.dir,'live'),{force:true});
 release(f,'rel-poison',{key:k,poison:true});release(f,'rel-unsealed',{key:k,seal:false});release(f,'rel-norecord',{key:k,record:false});
 release(f,'rel-otherkey',{key:'f'.repeat(64)});
 const none=bash(f,webLib,'find_web_dist_donor '+q(k));assert.equal(none.status,1,none.stdout+none.stderr);assert.equal(none.stdout,'');
});

test('post-commit sync preserves the sealed release: actual imports, empty allowlist, no remote actions',{skip:!asRoot&&'seal requires 0:0'},t=>{
 const f=fixture(t), k=key(f,f.base);
 const rel=release(f,'rel-sync',{key:k,seal:false});
 cpSync(join(root,'scripts/agent-remote'),join(rel,'scripts/agent-remote'),{
  recursive:true,filter:path=>!path.includes('__pycache__')&&!path.endsWith('.pyc'),
 });
 const contract='packages/gateway/src/remotePool/driverContract.json';
 cpSync(join(root,contract),join(rel,contract));
 const cfg=join(f.dir,'nodes.json');
 writeFileSync(cfg,'{"nodes":[]}\n');
 const sync=block(d,/^  if \[\[ -f "\$rel\/scripts\/agent-remote\/sync-v4-nodes\.py"/m,/^  fi$/m)+'  fi';
 const setup='rel='+q(rel)+'; remote_v4_sync_cfg='+q(cfg)+'; cutover_clog() { exit 76; }\n'+
  'python3() { command python3 "$@" --state-file "$TEST_ROOT/test-state.json" --dry-run; }\n';
 ok(bash(f,webLib,'write_strong_release_marker_local '+q(rel)+' '+q(f.base)+' '+q(f.base.slice(0,9))+' 20261008-000000 2'));
 const out=ok(bash(f,'',setup+sync));
 assert.match(out,/ok=True bundleStamp=[a-f0-9]{64}/);
 ok(bash(f,webLib,'web_dist_donor_sealed '+q(rel)));
 // Control: the previous command really does spoil the same fixture.
 ok(bash(f,'',setup+'python3 "$rel/scripts/agent-remote/sync-v4-nodes.py" --config "$remote_v4_sync_cfg"'));
 assert.ok(existsSync(join(rel,'scripts/agent-remote/__pycache__')));
 assert.equal(bash(f,webLib,'web_dist_donor_sealed '+q(rel)).status,1);
});

test('integrated lookup and copy: one full seal, pre-copy fallback, post-copy corruption is fatal',{skip:!asRoot&&'seal requires 0:0'},t=>{
 const f=fixture(t), k=key(f,f.base);
 const live=release(f,'rel-live',{key:k});symlinkSync(live,join(f.dir,'live'));
 const stage='mkdir -p "$TEST_ROOT/next/packages/web-react"\n';
 const lookup='find_web_dist_donor '+q(k)+' "$TEST_ROOT/next"';
 const count='eval "$(declare -f release_artifact_digest | sed \'1s/^release_artifact_digest/original_digest/\')"\n'+
   'release_artifact_digest() { echo scan >>"$TEST_ROOT/scans"; original_digest "$@"; }\n';
 assert.equal(ok(bash(f,webLib,stage+count+lookup)),live);
 assert.equal(readFileSync(join(f.dir,'scans'),'utf8'),'scan\n');
 rmSync(join(f.dir,'next'),{recursive:true});
 const older=release(f,'rel-older',{key:k});
 writeFileSync(join(live,'unexpected.pyc'),'not sealed');
 assert.equal(ok(bash(f,webLib,stage+lookup)),older);
 rmSync(join(f.dir,'next'),{recursive:true});
 const corrupt='cp() { command cp "$@"; echo broken >>"$TEST_ROOT/next/packages/web-react/dist/index.html"; }\n';
 assert.equal(bash(f,webLib,stage+corrupt+lookup).status,2);
 assert.match(readFileSync(join(f.dir,'next/packages/web-react/dist/index.html'),'utf8'),/broken/);
});

test('slim train resets unused receipt state; explicit full gates still prepare receipts; both run governance',t=>{
 const f=fixture(t);
 const b=fn(m,'build_master_release');
 const section=block(b,/^  if \[\[ "\$\{V5_SELFHOST_FULL_GOVERNANCE_GATES:-0\}" == 1 \]\]; then/m,/^  # P3:/m);
 const body=[
   'source "$SCRIPT_DIR/lib/v5-selfhost-gate-receipts.sh"',
   'staging=fixture; full_sha=fixture; MASTER_GATE_RECEIPT_IDS=stale; MASTER_LOCAL_GATE_CACHE_READY=1',
   'master_gate_receipt_prepare() { echo receipts; master_gate_receipt_reset; }',
   'master_run_governance_fast_gates() { [[ -z "$MASTER_GATE_RECEIPT_IDS" && "$MASTER_LOCAL_GATE_CACHE_READY" == 0 ]] || exit 99; echo governance; }',
   section,
 ].join('\n');
 assert.equal(ok(bash(f,'',body)),'governance');
 assert.equal(ok(bash(f,'V5_SELFHOST_FULL_GOVERNANCE_GATES=1',body)),'receipts\ngovernance');
});

test('build_master_release reuses a matching dist instead of running the web build, and records itself as a future donor',{skip:!asRoot&&'needs root (seal requires 0:0)'},t=>{
 const f=fixture(t);const k=key(f,f.base);const live=release(f,'rel-live',{key:k});symlinkSync(live,join(f.dir,'live'));
 // Extract just the frontend section of build_master_release and run it against a staging dir.
 const bmr=fn(m,'build_master_release');
 // P3 moves the same reuse/build contract into the scheduled D worker.
 const section=block(bmr,/^  master_job_frontend\(\) \{/m,/^  local job\b/m);
 const body=['staging="$TEST_ROOT/staging"; full_sha='+q(f.base)+'; mkdir -p "$staging/packages/web-react"','cleanup_master_staging() { :; }',
  'npm() { echo NPM_BUILD_RAN >&2; return 99; }',
  'MASTER_GATE_TMPDIR="$TEST_ROOT"',section,'master_job_frontend || die frontend-failed','echo "mode=$MASTER_FRONTEND_MODE"; cat "$staging/.web-dist-reuse.json"'].join('\n');
 const out=bash(f,webLib,body);const s=ok(out);
 assert.match(s,/mode=reused/);assert.doesNotMatch(out.stderr,/NPM_BUILD_RAN/);
 const rec=JSON.parse(s.slice(s.indexOf('{')));assert.equal(rec.key,k);assert.equal(rec.mode,'reused');assert.equal(rec.donor,live);
 assert.equal(readFileSync(join(f.dir,'staging/packages/web-react/dist/assets/main.js'),'utf8'),'console.log(1)\n');
 const donorInfo=join(live,'packages/web-react/tsconfig.tsbuildinfo');
 const stagingInfo=join(f.dir,'staging/packages/web-react/tsconfig.tsbuildinfo');
 assert.equal(readFileSync(stagingInfo,'utf8'),readFileSync(donorInfo,'utf8'));
 assert.notEqual(statSync(stagingInfo).ino,statSync(donorInfo).ino,'a reused release must carry a private buildinfo for the next train');
 assert.equal(readFileSync(join(f.dir,'frontend.result'),'utf8').trim().split(' ')[2],'0','reused D has no tsc work');
 // OC_V5_FORCE_WEB_BUILD=1 → the real build path runs (our npm stub fails it → die 73).
 rmSync(join(f.dir,'staging'),{recursive:true,force:true});
 const forced=bash(f,webLib,'OC_V5_FORCE_WEB_BUILD=1\n'+body);assert.equal(forced.status,73,forced.stderr);assert.match(forced.stderr,/NPM_BUILD_RAN/);
});

test('slim train overlaps D with MCP → host, drains failures and retains only the FD3 coordinate',t=>{
 const f=fixture(t);
 const bmr=fn(m,'build_master_release');
 const worker=block(bmr,/^  master_job_bundles\(\) \{/m,/^  tsum_mark C\.parallel/m);
 const barrier=block(bmr,/^  # Slim: MCP/m,/^  # Only the parent writes/m);
 const full=block(bmr,/^  # Full governance keeps/m,/^  tsum_mark P\.seal/m);
 const src=['source "$SCRIPT_DIR/lib/v5-selfhost-build-jobs.sh"',worker,
  'master_gate_load1() { echo 0; }; master_gate_attempt_log() { echo "$TEST_ROOT/$1.log"; }',
  'master_gate_first_failure() { echo failed; }; master_gate_receipt_has() { return 1; }',
  'tsum_note() { echo "$1=$2" >>"$TEST_ROOT/summary"; }; tsum_mark() { :; }',
  'cleanup_master_staging() { reap_master_build_jobs; echo "import=$SELFHOST_HOST_IMPORT"; }',
  'MASTER_GATE_IDLE_TIMEOUT_S=3; MASTER_BOX_GATE_LOAD_MAX=8; MASTER_GATE_TMPDIR="$TEST_ROOT/jobs"; staging="$TEST_ROOT/stage"',
  'mkdir -p "$MASTER_GATE_TMPDIR" "$staging/scripts" "$staging/packages/mcp-memory/scripts"',
  'touch "$staging/scripts/build-v5-selfhost-bundles.mjs"',
  'wait_for() { for i in {1..100}; do [[ ! -f "$TEST_ROOT/$1" ]] || return 0; sleep .03; done; return 1; }',
  'web() { touch "$TEST_ROOT/web"; wait_for host || return 2; [[ "$FAIL" != D ]]; }',
  'node() { [[ -s packages/mcp-memory/dist/oc-memory-mcp.cjs && "$3" == --failure-fd3 ]] || return 2; touch "$TEST_ROOT/host"; wait_for web || return 3; echo packages/wrong.ts:8; if [[ "$FAIL" == host ]]; then printf packages/demo/src/bad.ts:4 >&3; return 41; fi; }',
 ].join('\n');
 for (const fail of ['','D','host','mcp','full']) {
  const one=join(f.dir,fail||'ok');mkdirSync(one);
  const body=['FAIL='+q(fail),'full_gates='+(fail==='full'?'1':'0'),
   'echo '+q(fail==='mcp'?'exit 0':'mkdir -p packages/mcp-memory/dist; echo ok >packages/mcp-memory/dist/oc-memory-mcp.cjs')+' >"$staging/packages/mcp-memory/scripts/build-oc-memory-mcp.sh"',
   'if [[ "$full_gates" == 1 ]]; then touch "$TEST_ROOT/web"; else master_build_job_start D web; fi',
   barrier, full, 'echo SEALED'].join('\n');
  const r=bash({...f,dir:one},src,body);
  if (!fail || fail==='full') {
   assert.equal(ok(r),'SEALED');
   const summary=readFileSync(join(one,'summary'),'utf8');
   assert.match(summary,/hostBundlesElapsedSec=\d+/);
   assert.equal(summary.includes('job.P.bundles.rc=0'),!fail);
  } else {
   assert.equal(r.status,73,r.stdout+r.stderr);
   assert.doesNotMatch(r.stdout,/SEALED/);
   assert.equal(r.stdout.trim(),'import='+(fail==='host'?'packages/demo/src/bad.ts:4':''));
   if(fail==='mcp')assert.equal(existsSync(join(one,'host')),false);
  }
 }
});

const bgSrc=()=>[fn(d,'start_runtime_release_bg'),fn(d,'await_runtime_release_bg'),fn(d,'collect_runtime_release_bg'),fn(d,'reap_runtime_release_bg')].join('\n');
const bgPrelude='DRY=0; RUNTIME_BG_PID=""; RUNTIME_BG_LOG=""; RUNTIME_BG_RESULT=""; RUNTIME_BG_RC=""; OC_HOTCFG_RELEASES_ROOT="$TEST_ROOT/rt"; mkdir -p "$OC_HOTCFG_RELEASES_ROOT"';

test('runtime release builds in the background while master builds, and its result reaches the parent shell',t=>{
 const f=fixture(t);
 const body=[bgPrelude,
  'build_runtime_release() { log "rt-start $1"; sleep 2; mkdir -p "$OC_HOTCFG_RELEASES_ROOT/rel-abc"; BUILT_RUNTIME_RELEASE="$OC_HOTCFG_RELEASES_ROOT/rel-abc"; RUNTIME_IMAGE_ID=sha256:feed; log "rt-done"; }',
  't0=$(date +%s%N); start_runtime_release_bg deadbeef; sleep 2; collect_runtime_release_bg deadbeef; t1=$(date +%s%N)',
  'echo "R=$BUILT_RUNTIME_RELEASE I=$RUNTIME_IMAGE_ID waited_ms=$(( (t1-t0)/1000000 ))"'].join('\n');
 const s=ok(bash(f,bgSrc(),body));
 assert.match(s,/R=.*\/rt\/rel-abc I=sha256:feed/);assert.match(s,/rt-start deadbeef/);assert.match(s,/rt-done/);
 // 2s bg build + 2s foreground master work: serial would take >=4s.
 const total=Number(/waited_ms=(\d+)/.exec(s)[1]);assert.ok(total<3500,'bg build must overlap the foreground work, total '+total+'ms');
});

test('a failed background runtime build fails the deploy (die) with its log replayed, live untouched',t=>{
 const f=fixture(t);
 const o=bash(f,bgSrc(),[bgPrelude,'build_runtime_release() { log "rt-boom-log"; die "release finalize 失败"; }','start_runtime_release_bg x; collect_runtime_release_bg x; echo SHOULD_NOT_REACH'].join('\n'));
 assert.equal(o.status,73,o.stdout+o.stderr);assert.match(o.stdout,/rt-boom-log/);assert.match(o.stderr,/后台构建失败/);assert.doesNotMatch(o.stdout,/SHOULD_NOT_REACH/);
});

// OCV5-557: build_master_release waits for the bg build before the Box gates; collect still replays and fails.
test('await before the Box gates: the bg build has finished, collect then reads its result as before',t=>{
 const f=fixture(t);
 const s=ok(bash(f,bgSrc(),[bgPrelude,
  'build_runtime_release() { sleep 1; touch "$TEST_ROOT/bg-finished"; mkdir -p "$OC_HOTCFG_RELEASES_ROOT/rel-abc"; BUILT_RUNTIME_RELEASE="$OC_HOTCFG_RELEASES_ROOT/rel-abc"; RUNTIME_IMAGE_ID=sha256:feed; log "rt-done"; }',
  'start_runtime_release_bg x; await_runtime_release_bg; [[ -e "$TEST_ROOT/bg-finished" ]] && echo AWAITED; await_runtime_release_bg; collect_runtime_release_bg x',
  'echo "R=$BUILT_RUNTIME_RELEASE I=$RUNTIME_IMAGE_ID RC=[$RUNTIME_BG_RC]"'].join('\n')));
 assert.match(s,/AWAITED/);assert.match(s,/rt-done/);assert.match(s,/R=.*\/rt\/rel-abc I=sha256:feed RC=\[\]/);
});

test('await before the Box gates: a failed bg build still fails the deploy at collect, log replayed',t=>{
 const f=fixture(t);
 const o=bash(f,bgSrc(),[bgPrelude,'build_runtime_release() { log "rt-boom-log"; die "release finalize 失败"; }','start_runtime_release_bg x; await_runtime_release_bg; echo AWAITED; collect_runtime_release_bg x; echo SHOULD_NOT_REACH'].join('\n'));
 assert.equal(o.status,73,o.stdout+o.stderr);assert.match(o.stdout,/AWAITED/);assert.match(o.stdout,/rt-boom-log/);assert.match(o.stderr,/后台构建失败 rc=73/);assert.doesNotMatch(o.stdout,/SHOULD_NOT_REACH/);
});

test('await before the Box gates, then the parent dies: EXIT reap does not wait twice and replays the log',t=>{
 const f=fixture(t);
 const o=bash(f,bgSrc(),[bgPrelude,'build_runtime_release() { log "rt-bg-log"; BUILT_RUNTIME_RELEASE=x; RUNTIME_IMAGE_ID=y; }',
  'trap reap_runtime_release_bg EXIT','start_runtime_release_bg x; await_runtime_release_bg; die "box gate failed"'].join('\n'));
 assert.equal(o.status,73);assert.match(o.stderr,/rt-bg-log/);assert.doesNotMatch(o.stderr,/not a child/);
});

test('if the parent dies first, EXIT cleanup waits for the background build before releasing anything',t=>{
 const f=fixture(t);
 const o=bash(f,bgSrc(),[bgPrelude,'build_runtime_release() { sleep 1; touch "$TEST_ROOT/bg-finished"; BUILT_RUNTIME_RELEASE=x; RUNTIME_IMAGE_ID=y; }',
  'trap reap_runtime_release_bg EXIT','start_runtime_release_bg x; die "master build failed"'].join('\n'));
 assert.equal(o.status,73);assert.ok(existsSync(join(f.dir,'bg-finished')),'bg build must have completed before the shell exited');
});

test('dry-run and OC_V5_SERIAL_RUNTIME_BUILD=1 keep the serial in-place build',t=>{
 const f=fixture(t);
 const s=ok(bash(f,bgSrc(),[bgPrelude,'OC_V5_SERIAL_RUNTIME_BUILD=1','build_runtime_release() { echo "serial $$ $BASHPID"; BUILT_RUNTIME_RELEASE=x; }','start_runtime_release_bg x; [[ -z "$RUNTIME_BG_PID" ]]; collect_runtime_release_bg x'].join('\n')));
 const [, a, b]=/serial (\d+) (\d+)/.exec(s);assert.equal(a,b,'serial build must run in the parent shell');
});

test('cmd_deploy wires the bg runtime build around build_master_release and the EXIT trap reaps it',()=>{
 const cd=fn(d,'cmd_deploy');
 // OCV5-648 (P2): build_master_release starts the bg build right after admission; cmd_deploy only opts in.
 assert.doesNotMatch(cd,/^\s+start_runtime_release_bg /m,'cmd_deploy must not start the bg build before admission');
 const optIn=cd.indexOf('MASTER_RUNTIME_BG_AFTER_ADMISSION=1');
 assert.ok(optIn>=0&&optIn<cd.indexOf('build_master_release "$sha"'));
 assert.ok(cd.indexOf('collect_runtime_release_bg "$sha"')>cd.indexOf('build_master_release "$sha"')&&cd.indexOf('collect_runtime_release_bg "$sha"')<cd.indexOf('build_platform_bundle "$sha"'));
 assert.doesNotMatch(cd,/^\s+build_runtime_release "\$sha"/m);
 const cleanup=fn(d,'cleanup_selfhost_deploy');
 assert.ok(cleanup.indexOf('reap_master_build_jobs')<cleanup.indexOf('lease_train_on_exit'),'C/D drained before train/lock release');
 assert.ok(cleanup.indexOf('reap_runtime_release_bg')<cleanup.indexOf('lease_train_on_exit'),'reap before train/lock release');
});

test('if the parent is killed outright (no EXIT trap), the bg build keeps holding the deploy lock fd until it finishes',async t=>{
 const f=fixture(t);const lock=join(f.dir,'deploy.lock');writeFileSync(lock,'');
 const script=[bgSrc(),bgPrelude,'log() { :; }; die() { exit 73; }',
  'exec 8<>'+q(lock),'flock -n 8','build_runtime_release() { sleep 2; touch '+q(join(f.dir,'bg-done'))+'; BUILT_RUNTIME_RELEASE=x; RUNTIME_IMAGE_ID=y; }',
  'start_runtime_release_bg x','echo started','sleep 30'].join('\n');
 const {spawn}=await import('node:child_process');
 const child=spawn('bash',['-eu','-o','pipefail','-c','OC_HOTCFG_RELEASES_ROOT='+q(join(f.dir,'rt'))+'\nTEST_ROOT='+q(f.dir)+'\n'+script],{env:f.env,stdio:['ignore','pipe','pipe']});
 await new Promise(r=>child.stdout.on('data',d=>{if(String(d).includes('started'))r()}));
 child.kill('SIGKILL');await new Promise(r=>child.on('exit',r));
 const held=spawnSync('flock',['-n',lock,'true']);assert.notEqual(held.status,0,'lock must still be held by the orphaned bg build');
 for(let i=0;i<50&&!existsSync(join(f.dir,'bg-done'));i++)spawnSync('sleep',['0.1']);
 assert.ok(existsSync(join(f.dir,'bg-done')),'bg build must run to completion');
 spawnSync('sleep',['0.3']);
 const free=spawnSync('flock',['-n',lock,'true']);assert.equal(free.status,0,'lock is released once the bg build exits');
});

// OCV5-648 (P2): admission no longer waits on the train's own runtime build; the deterministic non-Box gates
// overlap the build; the Box gates (and the load-scaled ccb-mcp gate) still run only after it (OCV5-557).
test('P2: bg build starts after admission; non-Box gates overlap it; Box gates and ccb-mcp run after await',()=>{
 const b=fn(m,'build_master_release');
 const at=s=>{const i=b.indexOf(s);assert.ok(i>=0,s);assert.equal(b.indexOf(s,i+1),-1,`once: ${s}`);return i;};
 const admission=at('master_gate_wait_host_idle admission');
 const start=at('    start_runtime_release_bg "$full_sha"');
 assert.match(b.slice(start-120,start),/if \[\[ "\$\{MASTER_RUNTIME_BG_AFTER_ADMISSION:-0\}" == 1 \]\]; then\n$/,'only when cmd_deploy opts in');
 assert.ok(admission<start&&start<at('mkdir -p -- "$staging"'),'after admission, before the candidate is built');
 const wait=at('    await_runtime_release_bg\n');
 const idle=at('master_gate_wait_host_idle box-gates');
 const db=at('master_gate_db_create "$staging"');
 const drop=at('  master_gate_db_drop\n');
 assert.ok(wait<idle&&idle<db&&db<drop);
 const marks=[...b.matchAll(/^ {2}tsum_mark (C\.[a-z-]+) /gm)].map(x=>[x[1],x.index]);
 const after=new Set(['C.box-success-recovery','C.box-continuation','C.box-incident-proofs','C.box-longtask','C.master-incident-proofs','C.ccb-mcp','C.codex-late-stop']);
 // P3 + OCV5-823: aggregates overlapping non-DB jobs under C.parallel; each isolated gate has its own tsum_mark.
 assert.deepEqual(marks.map(x=>x[0]),['C.parallel',...after]);
 const queued=[...b.matchAll(/^ {4}(C\.[a-z-]+):master_job_/gm)].map(x=>x[1]);
 assert.deepEqual(queued,['C.session-rootfix','C.watch-gate','C.cursor-sand','C.delegate-billing','C.callback-ws','C.cron-submit','C.prompt-privacy','C.session-boundary','C.system-approval','C.system-executor','C.host-log-policy','C.model-policy','C.codex-chatgpt-ws','C.platform-tool-proofs','C.terminal-unproven','C.upload-retention','C.architecture']);
 assert.ok(at('  if ! master_build_jobs_wait;')<wait,'C/D drained before runtime/Box barrier');
 for(const g of after)assert.ok(marks.some(([n])=>n===g),g);
 // the first Box gate's mark opens its phase, then the await (OCV5-557 wait is counted inside that phase)
 const boxMark=at('  tsum_mark C.box-success-recovery ');assert.ok(boxMark<wait&&wait-boxMark<400);
 for(const[n,i]of marks){
  if(after.has(n))assert.ok(i>=boxMark,`${n} must run after the runtime build has finished`);
  else assert.ok(i<boxMark,`${n} overlaps the runtime build`);
 }
 // every Box gate and the ccb-mcp gate command is after the await; every DB gate is between create and drop
 for(const g of['check-v5-box-success-recovery.ts','check-v5-box-continuation.ts','check-v5-box-incident-proofs.ts','check-v5-box-longtask.ts','check-v5-ccb-mcp-availability.ts'])
  for(const x of b.matchAll(new RegExp(g.replaceAll('.','\\.'),'g')))assert.ok(x.index>idle,g);
 for(const x of b.matchAll(/TEST_DATABASE_URL="\$MASTER_GATE_DB_URL"/g))assert.ok(x.index>db&&x.index<drop);
 assert.ok(at('  tsum_mark C.ccb-mcp ')>drop&&at('  tsum_mark C.ccb-mcp ')<at('\n  cleanup_master_gate_tmpdir\n'));
});

test('OCV5-775: persistent .tsc-cache survives interrupted train and feeds master_seed_frontend_buildinfo when donor lacks tsbuildinfo',t=>{
 const parent=(asRoot&&existsSync('/root'))?'/root':tmpdir();
 const safeDir=mkdtempSync(join(parent,'oc-tsc-cache-'));
 chmodSync(safeDir,0o700);
 t.after(()=>rmSync(safeDir,{recursive:true,force:true}));
 const f=fixture(t);
 const cacheDir=join(safeDir,'releases/.tsc-cache');

 // 1) Extract staging via the ACTUAL production build_master_release git archive | tar pipeline
 // even under a permissive caller umask (0002) and under root (where bare `tar -x` preserves git archive's 0775 dirs!),
 // proving both master_seed_frontend_buildinfo and master_save_frontend_buildinfo accept the extracted staging tree!
 const bmr=fn(m,'build_master_release');
 const archiveSection=block(bmr,/^  mkdir -p -- "\$staging"/m,/^  \[\[ -f "\$staging\/package-lock\.json" \]\]/m);
 const st1Root=join(safeDir,'staging1');
 const st1=join(st1Root,'packages/web-react');
 const initDonor=join(safeDir,'init-donor/packages/web-react');mkdirSync(initDonor,{recursive:true});
 writeFileSync(join(initDonor,'tsconfig.tsbuildinfo'),'initial-donor-buildinfo\n');
 ok(bash(f,webLib,[
  'umask 0002',
  'cleanup_master_staging() { :; }',
  `staging=${q(st1Root)}; full_sha=${q(f.base)}`,
  archiveSection,
  `OC_V5_TSC_CACHE_DIR=${q(cacheDir)}`,
  `master_seed_frontend_buildinfo ${q(join(safeDir,'init-donor'))} "$staging" 1`,
  'test "$(cat "$staging/packages/web-react/tsconfig.tsbuildinfo")" = initial-donor-buildinfo',
  '( umask 022 && printf "fresh-cache-buildinfo\\n" >"$staging/packages/web-react/tsconfig.tsbuildinfo" )',
  'master_save_frontend_buildinfo "$staging"',
 ].join('\n')));
 assert.equal(statSync(st1).mode&0o022,0,'git archive | tar must strip 0775 group-write bits even as root');
 const cachedFile=join(cacheDir,'web-react.tsbuildinfo');
 assert.equal(readFileSync(cachedFile,'utf8'),'fresh-cache-buildinfo\n');

 // 2) Reused mode (prefer_freshest=0): when web_donor lacks tsconfig.tsbuildinfo (legacy prewarm bucket),
 // master_seed_frontend_buildinfo falls back to .tsc-cache, sets mtime=0, mode=0644, and never shares the inode!
 const bareDonor=join(safeDir,'bare-web-donor/packages/web-react/dist');mkdirSync(bareDonor,{recursive:true});
 const st2=join(safeDir,'staging2/packages/web-react');mkdirSync(st2,{recursive:true});
 ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(cacheDir)}; master_seed_frontend_buildinfo ${q(join(safeDir,'bare-web-donor'))} ${q(join(safeDir,'staging2'))}`));
 const seeded2=join(st2,'tsconfig.tsbuildinfo');
 assert.equal(readFileSync(seeded2,'utf8'),'fresh-cache-buildinfo\n');
 const seeded2St=statSync(seeded2);
 assert.notEqual(seeded2St.ino,statSync(cachedFile).ino,'seeded tsbuildinfo must not share the cache inode');
 assert.equal(Math.floor(seeded2St.mtimeMs),0,'mtime must be reset to @0 so tsc -b re-hashes all sources');
 assert.equal(seeded2St.mode&0o777,0o644);

 // 3) Built mode (prefer_freshest=1): fresher .tsc-cache wins over an older donor's tsconfig.tsbuildinfo!
 const oldDonor=join(safeDir,'old-donor/packages/web-react');mkdirSync(oldDonor,{recursive:true});
 const oldInfo=join(oldDonor,'tsconfig.tsbuildinfo');
 writeFileSync(oldInfo,'stale-donor-buildinfo\n');
 utimesSync(oldInfo,100,100);
 utimesSync(cachedFile,200,200);
 const st3=join(safeDir,'staging3/packages/web-react');mkdirSync(st3,{recursive:true});
 ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(cacheDir)}; master_seed_frontend_buildinfo ${q(join(safeDir,'old-donor'))} ${q(join(safeDir,'staging3'))} 1`));
 assert.equal(readFileSync(join(st3,'tsconfig.tsbuildinfo'),'utf8'),'fresh-cache-buildinfo\n');

 // 4) Trust boundaries: root rejects world-writable /tmp ancestor; non-root rejects production paths;
 // BOTH root and non-root reject symlinked ancestors (`private/link/parent/cache`) and group-writable (0777/0664) donors!
 const realTarget=join(safeDir,'real-target');mkdirSync(join(realTarget,'parent'),{recursive:true});chmodSync(realTarget,0o700);chmodSync(join(realTarget,'parent'),0o700);
 const symHolder=join(safeDir,'private');mkdirSync(symHolder,{recursive:true});chmodSync(symHolder,0o700);
 symlinkSync(realTarget,join(symHolder,'link'));
 const symCache=join(symHolder,'link/parent/cache');
 ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(symCache)}; master_save_frontend_buildinfo ${q(join(safeDir,'staging1'))}`));
 assert.equal(existsSync(join(realTarget,'parent/cache/web-react.tsbuildinfo')),false,'must refuse saving through ancestor symlink');
 mkdirSync(join(realTarget,'parent/cache'),{recursive:true});chmodSync(join(realTarget,'parent/cache'),0o700);
 writeFileSync(join(realTarget,'parent/cache/web-react.tsbuildinfo'),'evil-symlink-cache\n');chmodSync(join(realTarget,'parent/cache/web-react.tsbuildinfo'),0o600);
 const stSym=join(safeDir,'staging-sym/packages/web-react');mkdirSync(stSym,{recursive:true});
 ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(symCache)}; master_seed_frontend_buildinfo "" ${q(join(safeDir,'staging-sym'))}`));
 assert.equal(existsSync(join(stSym,'tsconfig.tsbuildinfo')),false,'must refuse seeding through ancestor symlink');

 const gwDonor=join(safeDir,'gw-donor/packages/web-react');mkdirSync(gwDonor,{recursive:true});
 writeFileSync(join(gwDonor,'tsconfig.tsbuildinfo'),'group-writable-donor\n');
 chmodSync(join(gwDonor,'tsconfig.tsbuildinfo'),0o664);
 const stGw1=join(safeDir,'staging-gw1/packages/web-react');mkdirSync(stGw1,{recursive:true});
 ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(join(safeDir,'empty-cache'))}; master_seed_frontend_buildinfo ${q(join(safeDir,'gw-donor'))} ${q(join(safeDir,'staging-gw1'))}`));
 assert.equal(existsSync(join(stGw1,'tsconfig.tsbuildinfo')),false,'must refuse 0664 group-writable donor buildinfo');
 chmodSync(join(gwDonor,'tsconfig.tsbuildinfo'),0o644);
 chmodSync(gwDonor,0o777);
 ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(join(safeDir,'empty-cache'))}; master_seed_frontend_buildinfo ${q(join(safeDir,'gw-donor'))} ${q(join(safeDir,'staging-gw1'))}`));
 assert.equal(existsSync(join(stGw1,'tsconfig.tsbuildinfo')),false,'must refuse 0777 writable donor directory');

 if(asRoot){
  // A runner's TMPDIR can itself be private (0700). Exercise a real
  // sticky, world-writable ancestor inside our 0700 fixture in either case.
  const publicTmp=join(f.dir,'public-tmp');
  mkdirSync(publicTmp);chmodSync(publicTmp,0o1777);
  assert.equal(statSync(publicTmp).mode&0o1777,0o1777);
  const badCache=join(publicTmp,'untrusted-tmp-cache');
  ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(badCache)}; master_save_frontend_buildinfo ${q(join(safeDir,'staging1'))}`));
  assert.equal(existsSync(join(badCache,'web-react.tsbuildinfo')),false,'root must refuse /tmp tsc cache');
 }else{
  const prodCache='/opt/openclaude/openclaude-v5-selfhost-releases/.tsc-cache';
  const r=bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(prodCache)}; master_save_frontend_buildinfo ${q(join(safeDir,'staging1'))}`);
  assert.equal(r.status,0);assert.match(r.stderr,/cache save skipped/);
 }
});

const tscBin=[
 process.env.OC_TEST_TSC_BIN,
 join(root,'node_modules/typescript/bin/tsc'),
 '/opt/openclaude/openclaude-v5-selfhost/node_modules/typescript/bin/tsc',
 '/home/agent/.openclaude/workspace/ocv5-t1667-muse-api/node_modules/typescript/bin/tsc',
].find(p=>p&&existsSync(p));

test('OCV5-775: real tsc -b compiler catches type errors across distinct staging paths despite @0 seeded or corrupted tsbuildinfo',{skip:!tscBin&&'typescript compiler binary unavailable'},t=>{
 const parent=(asRoot&&existsSync('/root'))?'/root':tmpdir();
 const safeDir=mkdtempSync(join(parent,'oc-real-tsc-'));
 chmodSync(safeDir,0o700);
 t.after(()=>rmSync(safeDir,{recursive:true,force:true}));
 const f=fixture(t);
 const cacheDir=join(safeDir,'releases/.tsc-cache');
 const tsconfig=JSON.stringify({
  compilerOptions:{target:'ES2022',module:'ESNext',moduleResolution:'Bundler',strict:true,noEmit:true,incremental:true,tsBuildInfoFile:'tsconfig.tsbuildinfo',skipLibCheck:true},
  include:['src'],
 })+'\n';
 const mkStage=(name,appSrc)=>{
  const pkg=join(safeDir,name,'packages/web-react');
  mkdirSync(join(pkg,'src'),{recursive:true});
  writeFileSync(join(pkg,'tsconfig.json'),tsconfig);
  writeFileSync(join(pkg,'src/App.ts'),appSrc);
  return join(safeDir,name);
 };
 const runTsc=stage=>spawnSync(process.execPath,[tscBin,'-b'],{cwd:join(stage,'packages/web-react'),env:f.env,encoding:'utf8',timeout:30000});

 // 1) Clean build in staging-a emits real compiler tsconfig.tsbuildinfo -> saved to .tsc-cache.
 const stA=mkStage('staging-a','export const value: number = 100;\n');
 const rA=runTsc(stA);
 assert.equal(rA.status,0,rA.stdout+rA.stderr);
 ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(cacheDir)}; master_save_frontend_buildinfo ${q(stA)}`));
 assert.ok(statSync(join(cacheDir,'web-react.tsbuildinfo')).size>50);

 // 2) New staging path staging-b introduces a same-byte-length type error ("bad" vs 100), seeds @0 buildinfo -> MUST FAIL TS2322!
 const stB=mkStage('staging-b','export const value: number = "x";\n');
 ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(cacheDir)}; master_seed_frontend_buildinfo "" ${q(stB)} 1`));
 assert.equal(Math.floor(statSync(join(stB,'packages/web-react/tsconfig.tsbuildinfo')).mtimeMs),0);
 const rB=runTsc(stB);
 assert.notEqual(rB.status,0,'seeded @0 tsbuildinfo must never suppress a real type error');
 assert.match(rB.stdout+rB.stderr,/TS2322/);

 // 3) Corrupted/garbage tsbuildinfo in .tsc-cache still fails broken code and recovers cleanly on valid code!
 writeFileSync(join(cacheDir,'web-react.tsbuildinfo'),'{corrupt-not-json\n');
 chmodSync(join(cacheDir,'web-react.tsbuildinfo'),asRoot?0o644:0o600);
 const stC=mkStage('staging-c','export const value: number = "y";\n');
 ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(cacheDir)}; master_seed_frontend_buildinfo "" ${q(stC)} 1`));
 const rC=runTsc(stC);
 assert.notEqual(rC.status,0);assert.match(rC.stdout+rC.stderr,/TS2322/);

 const stD=mkStage('staging-d','export const value: number = 200;\n');
 ok(bash(f,webLib,`OC_V5_TSC_CACHE_DIR=${q(cacheDir)}; master_seed_frontend_buildinfo "" ${q(stD)} 1`));
 const rD=runTsc(stD);
 assert.equal(rD.status,0,rD.stdout+rD.stderr);
});

test('OCV5-775: pipelined release_artifact_digest matches v2 reference byte-for-byte across multi-chunk/symlink trees, and single-pass harden_unique_release_tree preserves shared donor inodes',t=>{
 const f=fixture(t);
 const rel=join(f.dir,'digest-tree');
 mkdirSync(join(rel,'sub/nested'),{recursive:true});
 writeFileSync(join(rel,'empty.txt'),'');chmodSync(join(rel,'empty.txt'),0o644);
 writeFileSync(join(rel,'bin.sh'),'#!/bin/sh\necho hi\n');chmodSync(join(rel,'bin.sh'),0o755);
 // 2.6 MiB file spans multiple 1 MiB os.read chunks and >2 MiB BATCH_BYTES queue flushes.
 const big=Buffer.alloc(2_726_297);
 for(let i=0;i<big.length;i++)big[i]=(i*31+7)&0xff;
 writeFileSync(join(rel,'sub/nested/big.bin'),big);chmodSync(join(rel,'sub/nested/big.bin'),0o644);
 symlinkSync('../empty.txt',join(rel,'sub/link-empty'));
 // Shared hardlinked donor file (nlink == 2) outside rel.
 const donorFile=join(f.dir,'donor-shared.js');
 writeFileSync(donorFile,'shared\n');chmodSync(donorFile,0o644);
 linkSync(donorFile,join(rel,'sub/shared.js'));
 writeFileSync(join(rel,'.complete'),'{"ignored":true}\n');

 // Compute independent reference openclaude-release-artifact-v2\0 SHA-256 in Node.
 const h=createHash('sha256');h.update(Buffer.from('openclaude-release-artifact-v2\0','utf8'));
 const field=v=>{const b=Buffer.isBuffer(v)?v:Buffer.from(String(v),'utf8');const len=Buffer.alloc(8);len.writeBigUInt64BE(BigInt(b.length));h.update(len);h.update(b);};
 const rst=lstatSync(rel);
 field('D');field('');field(String(rst.mode&0o7777));field(String(rst.uid));field(String(rst.gid));
 const rows=[];
 const collect=(dir,prefix)=>{
  for(const name of execFileSync('ls',['-A1',dir],{encoding:'utf8'}).split('\n').filter(Boolean)){
   if(!prefix&&name==='.complete')continue;
   const r=prefix?`${prefix}/${name}`:name,abs=join(dir,name);
   rows.push([Buffer.from(r,'utf8'),abs]);
   const st=lstatSync(abs);
   if(st.isDirectory())collect(abs,r);
  }
 };
 collect(rel,'');
 rows.sort((a,b)=>Buffer.compare(a[0],b[0]));
 for(const[rBuf,abs]of rows){
  const st=lstatSync(abs),m=String(st.mode&0o7777),u=String(st.uid),g=String(st.gid);
  if(st.isFile()){field('F');field(rBuf);field(m);field(u);field(g);field(String(st.size));h.update(readFileSync(abs));}
  else if(st.isDirectory()){field('D');field(rBuf);field(m);field(u);field(g);}
  else if(st.isSymbolicLink()){field('L');field(rBuf);field(m);field(u);field(g);field(Buffer.from(readlinkSync(abs),'utf8'));}
 }
 const expected=h.digest('hex');
 const actual=ok(bash(f,webLib,`release_artifact_digest ${q(rel)}`));
 assert.equal(actual,expected,'pipelined release_artifact_digest must match v2 reference byte-for-byte');

 if(asRoot){
  ok(bash(f,webLib,`harden_unique_release_tree ${q(rel)}`));
  assert.equal(lstatSync(join(rel,'empty.txt')).mode&0o777,0o444);
  assert.equal(lstatSync(join(rel,'bin.sh')).mode&0o777,0o555);
  assert.equal(lstatSync(join(rel,'sub/nested')).mode&0o777,0o555);
  assert.equal(lstatSync(join(rel,'sub')).mode&0o777,0o555);
  assert.equal(lstatSync(donorFile).mode&0o777,0o644,'shared donor inode (nlink>1) must stay untouched');
  const expectedAfterHarden=ok(bash(f,webLib,`release_artifact_digest ${q(rel)}`));
  assert.match(expectedAfterHarden,/^[0-9a-f]{64}$/);
 }
});
