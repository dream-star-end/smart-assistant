#!/usr/bin/env python3
"""Real commercial data adapter and source-bound outer blocks. No production I/O."""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.dont_write_bytecode = True
REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'scripts/lib'))
from deployV5Source import read_deploy_v5_source
spec = importlib.util.spec_from_file_location('commercial_policy', REPO / 'scripts/lib/v5-commercial-release-policy.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

class CommercialPolicyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='ocv5-521-commercial-')
        self.root = Path(self.tmp.name)
        self.policy = self.root / 'policy'; self.policy.mkdir(mode=0o700)
        self.old = self.root / 'old'; self.new = self.root / 'new'
        for directory, sha in [(self.old, '1'*40), (self.new, '2'*40)]:
            directory.mkdir(); (directory / '.complete').write_text(json.dumps({'sourceCommit':sha}))
        self.env = self.root / 'env'; self.env.write_text('OC_RUNTIME_IMAGE=old\nOC_RUNTIME_IMAGE_ID=old-id\nOC_RUNTIME_RELEASE=/old\nOC_PLATFORM_BUNDLE=\n')
        self.platform = self.root / 'platform'; self.platform.mkdir()
        self.hist = self.root / 'history'; self.hist.write_text('')
        self.snap = self.root / 'snapshot'; self.snap.write_text(self.env.read_text())
        self.live = self.root / 'live'; self.live.symlink_to(self.old)
        self.marker = self.root / 'recovery'; self.port = self.free_port()
        self.options = dict(sha='2'*40, slot='B', port=self.port, withDist=True, restartEgress=True, egressBefore=str(self.old), egressTargetSlot='A', queueId='rq-test', bundleDigest='a'*64,
                            authority=dict(lockVersion=1, activeSlot='B', activeRelease=str(self.old), previousRelease=''))
        self.env_patch = patch.dict(os.environ, CP_DEPLOY_ID='deploy-test', CP_LANE_NONCE='nonce-test')
        self.env_patch.start()
        self.module_patch = patch.multiple(m, ROOT=self.policy, ACTIVE=self.policy/'active.json', MARKER=self.marker)
        self.module_patch.start()
        self.owner_patch = patch.object(m, 'owner', return_value=None); self.owner_patch.start()

    def tearDown(self):
        self.owner_patch.stop(); self.module_patch.stop(); self.env_patch.stop(); self.tmp.cleanup()

    def free_port(self):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); return sock.getsockname()[1]

    def action(self, name, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out): m.main(name, list(args))
        return out.getvalue().strip()

    def prepare(self,bundle=""):
        self.action('prepare',json.dumps(self.options),str(self.snap),'',str(self.env),str(self.platform),str(self.hist),
                    'new','new-id','/new',bundle,str(self.new),str(self.old),'joint')
        self.action('arm')
        self.live.unlink(); self.live.symlink_to(self.new)
        self.env.write_text('OC_RUNTIME_IMAGE=new\nOC_RUNTIME_IMAGE_ID=new-id\nOC_RUNTIME_RELEASE=/new\nOC_PLATFORM_BUNDLE='+bundle+'\n')

    def scoped_profile(self):
        self.options['queueId'] = 'rq-20261103T000000Z-0123456789ab'
        return m.validation.make_profile('skip-grok', 'user-approved:uid4-batch',
            self.options['queueId'], self.options['sha'], 'deploy-test')

    def test_legacy_descriptor_omits_profile_and_retains_its_original_digest(self):
        self.prepare(); c, d = m.context()
        self.assertEqual(set(d['options']), {'withDist', 'restartEgress', 'egressBefore',
            'egressTargetSlot', 'queueId', 'bundleDigest', 'authority'})
        frozen = (self.policy/(c['operationId']+'.json')).read_bytes()
        legacy_body = {k:v for k,v in d.items() if k != 'operationId'}
        self.assertEqual(c['operationId'], 'c-'+hashlib.sha256(
            json.dumps(legacy_body, sort_keys=True, separators=(',', ':')).encode()).hexdigest())
        with patch.dict(os.environ, VALIDATION_PROFILE='skip-grok', VALIDATION_SCOPE_JSON='{"alien":true}'):
            self.assertEqual(self.action('validation-profile'), 'null')
        self.assertEqual((self.policy/(c['operationId']+'.json')).read_bytes(), frozen)

    def test_scoped_descriptor_restores_exact_profile_under_a_new_recovery_owner(self):
        scope = self.scoped_profile(); self.options['validationProfile'] = scope
        self.prepare(); c, d = m.context()
        self.assertEqual(d['options']['validationProfile'], scope)
        without = {k:v for k,v in d.items() if k != 'operationId'}
        without['options'] = {k:v for k,v in d['options'].items() if k != 'validationProfile'}
        self.assertNotEqual(c['operationId'], 'c-'+hashlib.sha256(m.canonical(without)).hexdigest())
        with patch.dict(os.environ, CP_DEPLOY_ID='new-recovery-holder', VALIDATION_PROFILE='normal',
                        VALIDATION_SCOPE_JSON='null', VALIDATION_AUTHORIZATION_REF='caller-override'):
            self.assertEqual(json.loads(self.action('validation-profile')), scope)

    def test_invalid_scope_binding_is_rejected_before_any_intent_or_marker(self):
        scope = self.scoped_profile()
        for field, value in [('sourceSha', '3'*40), ('queueId', 'rq-20261103T000000Z-fedcba987654'),
                             ('operationId', 'another-deployment')]:
            with self.subTest(field=field):
                self.options['validationProfile'] = {**scope, field:value}
                with self.assertRaises(m.p.PolicyError): self.prepare()
                self.assertFalse(m.ACTIVE.exists()); self.assertFalse(self.marker.exists())
                self.assertEqual(list(self.policy.glob('*.json')), [])

    def test_profile_is_digest_sealed_and_semantic_binding_cannot_be_rehashed_away(self):
        scope = self.scoped_profile(); self.options['validationProfile'] = scope
        self.prepare(); c, d = m.context(); filename = self.policy/(c['operationId']+'.json')
        original = filename.read_bytes()
        bad = json.loads(json.dumps(d)); bad['options']['validationProfile']['authorizationRef'] = 'changed'
        filename.write_text(json.dumps(bad))
        with self.assertRaises(m.p.PolicyError): m.descriptor(c['operationId'])
        filename.write_bytes(original)
        bad = json.loads(json.dumps(d)); bad['options']['validationProfile']['sourceSha'] = '3'*40
        bad.pop('operationId'); operation = 'c-'+hashlib.sha256(m.canonical(bad)).hexdigest()
        bad['operationId'] = operation
        m.p.atomic_write(self.policy/(operation+'.json'), bad, create=True)
        with self.assertRaises(m.p.PolicyError): m.descriptor(operation)

    def test_configure_adds_only_non_normal_profile_after_binding(self):
        script = r'''set -eu
source "$1/scripts/lib/v5-commercial-release-policy.sh"
COMMERCIAL_FAILURE_POLICY=user-impact-only; DRY=0; RESTART_EGRESS=0; WITH_DIST=1
BUILT_RELEASE_SOURCE_COMMIT=$(printf '%040d' 2); ACTIVE_SLOT=B; ACTIVE_PORT=18795
OC_V5_RELEASE_QUEUE_ID=rq-20261103T000000Z-0123456789ab; CP_CODE_DIGEST=$(printf '%064d' 1)
ACTIVE_STATE_LOCK_VERSION=1; ACTIVE_STATE_RELEASE=old; ACTIVE_STATE_PREVIOUS_RELEASE=''
commercial_policy_ship(){ :; }
validation_scope_bind(){ VALIDATION_SCOPE_JSON=$(cat "$SCOPE_FILE"); }
commercial_policy_configure
printf '%s\n' "$CP_CONFIG"
'''
        scope = self.scoped_profile(); file = self.root/'saved-scope'
        for value in [None, scope]:
            with self.subTest(profile=value):
                file.write_text(json.dumps(value)); env=os.environ.copy(); env['SCOPE_FILE']=str(file)
                r=subprocess.run(['bash','-s','--',str(REPO)],input=script,text=True,capture_output=True,env=env)
                self.assertEqual(r.returncode,0,r.stdout+r.stderr)
                config=json.loads(r.stdout)
                if value is None: self.assertNotIn('validationProfile',config)
                else: self.assertEqual(config['validationProfile'],value)

    def test_required_gates_inherit_original_scope_even_for_predecessor_validation(self):
        script = r'''set -eu
source "$1/scripts/lib/v5-commercial-release-policy.sh"
ACTIVE_PORT=18795; VALIDATION_PROFILE=normal; VALIDATION_SCOPE_JSON=null
commercial_policy_rmt(){
  case "$*" in
    'commercial_policy_py validation-profile') cat "$SCOPE_FILE" ;;
    'commercial_policy_py source-for-release old') echo 1111111111111111111111111111111111111111 ;;
    'commercial_policy_py field options.withDist') echo false ;;
    *) return 79 ;;
  esac
}
validation_scope_restore(){ VALIDATION_SCOPE_JSON="$1"; printf 'RESTORE %s\n' "$1"; }
smoke(){ echo SMOKE; }
minimum_functional_core(){ printf 'CORE %s %s\n' "$BUILT_RELEASE_SOURCE_COMMIT" "$VALIDATION_SCOPE_JSON"; return "$CORE_RC"; }
verify_public_surface(){ echo PUBLIC; }
knowledge_planet_plugin_advisory_gate(){ KP_PLUGIN_PROMOTE=0; }
weibo_plugin_advisory_gate(){ WB_PLUGIN_PROMOTE=0; }
end_planned_maintenance(){ echo END; }
smoke_sourcemap_sealed(){ echo SOURCEMAP; }
commercial_policy_required_gates old
'''
        scope = self.scoped_profile(); file=self.root/'saved-scope'; file.write_text(json.dumps(scope))
        for core_rc in [0,1]:
            env=os.environ.copy(); env.update(SCOPE_FILE=str(file),CORE_RC=str(core_rc))
            r=subprocess.run(['bash','-s','--',str(REPO)],input=script,text=True,capture_output=True,env=env)
            self.assertEqual(r.returncode,0 if core_rc == 0 else 79,r.stdout+r.stderr)
            lines=r.stdout.splitlines()
            self.assertEqual(json.loads(lines[0].removeprefix('RESTORE ')),scope)
            self.assertEqual(lines[1],'SMOKE')
            prefix='CORE '+'1'*40+' '
            self.assertTrue(lines[2].startswith(prefix)); self.assertEqual(json.loads(lines[2][len(prefix):]),scope)
            self.assertEqual(lines[3:],['PUBLIC','END','SOURCEMAP'] if core_rc == 0 else [])

    def failure(self, authority='applied'):
        return self.action('failure','state',authority,str(self.env),str(self.platform),str(self.live),'test.service')

    def test_actual_required_gates_bracket_plugin_promotion_and_restore_service(self):
        # Source the real gate chain, substituting only external facts/commands.
        script = r'''set -eu
source "$1"
FIXTURE="$2"; ACTIVE_PORT=18795; KL_HOST=fixture; DRY=0; fence_count=0
COMMERCIAL_FAILURE_POLICY=user-impact-only
printf active > "$FIXTURE/knowledge_planet.state"
printf active > "$FIXTURE/weibo.state"
printf 'held original operation' > "$FIXTURE/marker"
event(){ printf '%s\n' "$*" >> "$FIXTURE/calls"; }
commercial_policy_rmt(){
  case "$*" in
    'commercial_policy_py validation-profile') echo null ;;
    'commercial_policy_py source-for-release new') printf '%040d\n' 2 ;;
    'commercial_policy_py field options.withDist') echo true ;;
    *) return 79 ;;
  esac
}
validation_scope_restore(){ [[ "$1" == null ]]; }
ssh(){ echo abcdef123456; }
smoke(){ event SMOKE; }
minimum_functional_core(){ event REAL_TURN_E2E; }
dist_handshake_smoke(){ event DIST; }
verify_public_surface(){ event PUBLIC; }
knowledge_planet_plugin_advisory_gate(){ event KP_ADVISORY; KP_PLUGIN_PROMOTE="${PROMOTE_KP:-1}"; }
weibo_plugin_advisory_gate(){ event WB_ADVISORY; WB_PLUGIN_PROMOTE="${PROMOTE_WB:-1}"; }
assert_mutation_lease_alive(){
  fence_count=$((fence_count+1)); event "FENCE $1"
  [[ "$fence_count" != "${FENCE_LOST:-0}" ]]
}
close_plugin(){
  event "CLOSE $1"; printf official-gate > "$FIXTURE/$1.state"
  [[ "${FAULT:-}" != "$1-close" ]]
}
seed_plugin(){
  event "SEED $1"
  if [[ "$(cat "$FIXTURE/$1.state")" != official-gate ]]; then
    event LISTING_TRUST_MISMATCH; return 1
  fi
  [[ "${FAULT:-}" != "$1-seed" ]] || return 1
  event "BIND_AND_VERIFIED_OPEN $1"; printf active > "$FIXTURE/$1.state"
}
open_current(){
  event "RESTORE_CURRENT $1"
  [[ "${RESTORE_FAIL:-0}" != 1 ]] || return 1
  printf active > "$FIXTURE/$1.state"
}
knowledge_planet_plugin_close_gate(){ close_plugin knowledge_planet; }
knowledge_planet_plugin_seed(){ seed_plugin knowledge_planet; }
knowledge_planet_plugin_open_gate_current(){ open_current knowledge_planet; }
weibo_plugin_close_gate(){ close_plugin weibo; }
weibo_plugin_seed(){ seed_plugin weibo; }
weibo_plugin_open_gate_current(){ open_current weibo; }
end_planned_maintenance(){ event END_MAINTENANCE; }
smoke_sourcemap_sealed(){ event SOURCEMAP; }
rc=0; commercial_policy_required_gates new || rc=$?
if [[ "$rc" == 0 ]]; then event ACCEPTANCE_CAN_CONTINUE; fi
exit "$rc"
'''
        lib = REPO / 'scripts/lib/v5-commercial-release-policy.sh'
        old = self.root/'missing-close-policy.sh'
        source = lib.read_text()
        source = source.replace('commercial_policy_promote_plugin knowledge_planet "$rel" || return $?',
                                'knowledge_planet_plugin_seed "$rel" || return 79')
        source = source.replace('commercial_policy_promote_plugin weibo "$rel" || return $?',
                                'weibo_plugin_seed "$rel" || return 79')
        old.write_text(source)
        cases = [
            ('promote', {}, 0, None),
            ('noop', {'PROMOTE_KP':'0','PROMOTE_WB':'0'}, 0, None),
            ('kp-close', {'FAULT':'knowledge_planet-close'}, 79, 'knowledge_planet'),
            ('kp-seed', {'FAULT':'knowledge_planet-seed'}, 79, 'knowledge_planet'),
            ('wb-close', {'FAULT':'weibo-close'}, 79, 'weibo'),
            ('wb-seed', {'FAULT':'weibo-seed'}, 79, 'weibo'),
            ('restore-failed', {'FAULT':'knowledge_planet-seed','RESTORE_FAIL':'1'}, 79, None),
            ('lost-before-close', {'FENCE_LOST':'1'}, 86, None),
            ('lost-before-seed', {'FENCE_LOST':'2'}, 86, None),
            ('lost-before-restore', {'FAULT':'knowledge_planet-seed','FENCE_LOST':'3'}, 86, None),
            ('old-missing-close-red', {}, 79, None),
        ]
        for name, extra, expected, restored in cases:
            with self.subTest(name=name):
                folder = self.root/name; folder.mkdir()
                env=os.environ.copy();env.update(extra)
                r=subprocess.run(['bash','-s','--',str(old if name.endswith('-red') else lib),str(folder)],
                                 input=script,text=True,capture_output=True,env=env)
                self.assertEqual(r.returncode, expected, r.stdout+r.stderr)
                calls=(folder/'calls').read_text().splitlines()
                self.assertEqual((folder/'marker').read_text(),'held original operation')
                self.assertEqual(calls[:6], ['SMOKE','REAL_TURN_E2E','DIST','PUBLIC','KP_ADVISORY','WB_ADVISORY'])
                if name == 'promote':
                    for plugin in ['knowledge_planet','weibo']:
                        self.assertLess(calls.index('CLOSE '+plugin),calls.index('SEED '+plugin))
                        self.assertIn('BIND_AND_VERIFIED_OPEN '+plugin,calls)
                        self.assertEqual((folder/(plugin+'.state')).read_text(),'active')
                    self.assertEqual(calls[-3:],['END_MAINTENANCE','SOURCEMAP','ACCEPTANCE_CAN_CONTINUE'])
                elif name == 'noop':
                    self.assertFalse(any(x.startswith(('CLOSE ','SEED ','RESTORE_CURRENT ','FENCE ')) for x in calls))
                    self.assertEqual(calls[-3:],['END_MAINTENANCE','SOURCEMAP','ACCEPTANCE_CAN_CONTINUE'])
                else:
                    self.assertNotIn('ACCEPTANCE_CAN_CONTINUE',calls)
                    self.assertNotIn('END_MAINTENANCE',calls)
                    self.assertNotIn('SOURCEMAP',calls)
                    if restored:
                        self.assertIn('RESTORE_CURRENT '+restored,calls)
                        self.assertEqual((folder/(restored+'.state')).read_text(),'active')
                    if name == 'restore-failed':
                        self.assertIn('RESTORE_CURRENT knowledge_planet',calls)
                        self.assertEqual((folder/'knowledge_planet.state').read_text(),'official-gate')
                    if name.startswith('lost-'):
                        self.assertTrue(calls[-1].startswith('FENCE '))
                        self.assertNotIn('RESTORE_CURRENT knowledge_planet',calls)
                    if name.endswith('-red'):
                        self.assertIn('LISTING_TRUST_MISMATCH',calls)
                        self.assertNotIn('CLOSE knowledge_planet',calls)

    def test_healthy_history_or_external_gate_failure_keeps_service(self):
        self.prepare()
        with patch.object(m,'unit_info',return_value=('active','123',str(self.new))), patch.object(m,'health',return_value=True):
            self.assertEqual(self.failure(),'KEEP_FAILED')
        self.assertEqual(self.live.resolve(), self.new)
        self.assertTrue(m.ACTIVE.exists()); self.assertTrue(self.marker.exists())
        self.assertEqual(m.context()[0]['failure']['decision'],'KEEP_FAILED')

    def test_unknown_identity_never_authorizes_compensation(self):
        self.prepare(); self.env.write_text('OC_RUNTIME_IMAGE=alien\n')
        with patch.object(m,'unit_info',return_value=('failed','0','')):
            self.assertEqual(self.failure(),'HOLD_UNKNOWN')
        self.assertTrue(m.ACTIVE.exists())

    def test_actual_failed_candidate_refused_port_allows_original_guarded_compensation(self):
        self.prepare()
        with patch.object(m,'unit_info',return_value=('failed','0','')):
            self.assertEqual(self.failure(),'COMPENSATE_USER_IMPAIRMENT')

    def test_operation_bound_attempt_can_use_fresh_alternate_slot(self):
        self.prepare()
        self.action('egress-attempt','B')
        self.assertEqual(self.action('egress-slot'),'B')
        c,d=m.context();receipt=self.policy/(c['operationId']+'.egress.json')
        receipt.write_text(json.dumps(dict(operationId='alien',slot='B')))
        with self.assertRaises(m.p.PolicyError):self.action('egress-slot')

    def test_exact_operator_evidence_can_recover_degraded_healthy_process(self):
        self.prepare()
        with patch.object(m,'unit_info',return_value=('active','123',str(self.new))),patch.object(m,'health',return_value=True):
            args=['operator','applied',str(self.env),str(self.platform),str(self.live),'test.service','a'*64]
            self.assertEqual(self.action('failure',*args),'COMPENSATE_USER_IMPAIRMENT')
            self.env.write_text('OC_RUNTIME_IMAGE=alien\n')
            self.assertEqual(self.action('failure',*args),'HOLD_UNKNOWN')

    def test_before_history_must_match_actual_frozen_tuple(self):
        self.prepare()
        row=dict(image='old',image_id='old-id',release='/old',bundle='')
        self.action('rollback-before-check',json.dumps(row))
        row['release']='/earlier-unrelated-history'
        with self.assertRaises(m.p.PolicyError):self.action('rollback-before-check',json.dumps(row))

    def test_verify_identity_allows_dead_exact_master_but_not_alien_tuple(self):
        self.prepare()
        self.action('verify-identity','target',str(self.env),str(self.platform),str(self.live))
        self.env.write_text('OC_RUNTIME_IMAGE=alien\n')
        with self.assertRaises(m.p.PolicyError):self.action('verify-identity','target',str(self.env),str(self.platform),str(self.live))

    def test_actual_policy_rollback_preserves_context_and_calls_original_guards(self):
        # Run the real controller, replacing only external facts/old publisher entrypoint.
        script=r'''set -eu
source "$1/scripts/lib/v5-commercial-release-policy.sh"
DRY=0; CP_ROOT="$2"; DEPLOY_RECOVERY_MARKER="$2/manual"; KL_HOST=fixture
V5_ENV=env; OC_HOTCFG_PLATFORM_ROOT=platform; ACTIVE_SRC=live; ACTIVE_UNIT=unit
commercial_policy_ship(){ :; }
# Dispatcher for the real shell verification function.
function commercial_policy_rmt() {
  local fn="$1"; shift
  if [[ "$fn" == commercial_policy_verified_history ]]; then echo missing; return; fi
  case "${2:-}" in
    target.masterRelease) echo new ;;
    history.path) echo history ;;
    operationId) echo op ;;
    *) case "$1" in failure) echo "${DECISION:-COMPENSATE_USER_IMPAIRMENT}" ;; verify-identity|rollback-marker) return "${IDENTITY_RC:-0}" ;; rollback-before-check) return "${N1_RC:-0}" ;; esac ;;
  esac
}
commercial_policy_authority_status(){ echo applied; }
hotcfg_rmt(){ echo '{}'; }
commercial_policy_reconcile_metadata(){ echo RECONCILE >> "$CP_ROOT/calls"; }
rollback(){
  [[ "$COMMERCIAL_FAILURE_POLICY" == '' && "$DEPLOY_RECOVERY_MARKER" == "$CP_ROOT/op.rollback-recovery" && "$ROLLBACK_N" == 1 ]]
  [[ -f "$CP_ROOT/manual" && -f "$CP_ROOT/active.json" ]]
  echo ORIGINAL_ROLLBACK >> "$CP_ROOT/calls"
}
ssh(){ shift; bash -c "$*"; }
commercial_policy_complete_compensation(){ echo FULL_OLD_GATES >> "$CP_ROOT/calls"; }
commercial_policy_rollback
'''
        self.marker.write_text('original typed evidence')
        (self.policy/'manual').write_text('original typed evidence')
        (self.policy/'active.json').write_text('original context')
        for env_add,expected,calls in [({},0,['RECONCILE','ORIGINAL_ROLLBACK','FULL_OLD_GATES']),({'DECISION':'KEEP_FAILED'},79,[]),({'IDENTITY_RC':'86'},86,[]),({'N1_RC':'79'},79,[])]:
            journal=self.policy/'calls'
            if journal.exists():journal.unlink()
            env=os.environ.copy();env.update(env_add)
            result=subprocess.run(['bash','-s','--',str(REPO),str(self.policy)],input=script,text=True,capture_output=True,env=env)
            self.assertEqual(result.returncode,expected,result.stdout+result.stderr)
            self.assertEqual(journal.read_text().splitlines() if journal.exists() else [],calls)
            self.assertEqual((self.policy/'manual').read_text(),'original typed evidence')

    def test_disabled_predecessor_current_has_exact_repair_plan(self):
        bundle=self.platform/'bundles/new';bundle.mkdir(parents=True)
        self.prepare(str(bundle))
        self.live.unlink();self.live.symlink_to(self.old)
        self.env.write_text(self.snap.read_text())
        current=self.platform/'current';current.symlink_to('bundles/new')
        with patch.object(m,'unit_info',return_value=('active','123',str(self.old))),patch.object(m,'health',return_value=True):
            plan=self.action('before-current-plan',str(self.env),str(self.platform),str(self.live),'unit')
            self.assertEqual(json.loads(plan),dict(needed=True,target=''))
            current.unlink();current.symlink_to('bundles/unrelated')
            with self.assertRaises(m.p.PolicyError):self.action('before-current-plan',str(self.env),str(self.platform),str(self.live),'unit')
            current.unlink();current.symlink_to('bundles/new')
        planfile=self.root/'verified-plan';planfile.write_text(plan)
        script='''set -eu
source "$1/scripts/v5-runtime-release-lib.sh"
source "$1/scripts/lib/v5-commercial-release-policy.sh"
OC_HOTCFG_PLATFORM_ROOT="$2"; OC_HOTCFG_ENV_FILE=env; CP_LIVE=live; CP_UNIT=unit
commercial_policy_remote_owner(){ :; }
commercial_policy_py(){ cat "$PLANFILE"; }
commercial_policy_restore_disabled_current
'''
        env=os.environ.copy();env['PLANFILE']=str(planfile)
        result=subprocess.run(['bash','-s','--',str(REPO),str(self.platform)],input=script,text=True,capture_output=True,env=env)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        self.assertFalse(current.is_symlink())
        self.assertEqual(m.stack(self.live,self.env,self.platform,'B',self.port),m.context()[0]['before'])

    def test_source_binding_uses_frozen_direction_without_head_fallback(self):
        self.prepare()
        self.assertEqual(self.action('source-for-release',str(self.new)),'2'*40)
        self.assertEqual(self.action('source-for-release',str(self.old)),'1'*40)
        with self.assertRaises(m.p.PolicyError):self.action('source-for-release','/another/release')

    def test_health_observer_uses_actual_commercial_deps_schema(self):
        from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
        from threading import Thread
        response=dict(ok=True,channel='v5',deps=dict(sessionsDb='ok',pg='ok',redis='ok'))
        class Handler(BaseHTTPRequestHandler):
            def do_GET(inner):
                inner.send_response(200);inner.end_headers();inner.wfile.write(json.dumps(response).encode())
            def log_message(inner,*args):pass
        server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
        thread=Thread(target=server.serve_forever,daemon=True);thread.start()
        try:
            self.assertTrue(m.health(server.server_port))
            response['deps']['sessionsDb']='unavailable';response['sessionsDb']='ok'
            self.assertFalse(m.health(server.server_port))
        finally:server.shutdown();thread.join();server.server_close()

    def test_actual_automatic_saga_compensation_closes_original_lineage(self):
        script=r'''set -eu
source "$1/scripts/lib/v5-commercial-release-policy.sh"
CP_ROOT="$2"; KL_HOST=fixture; V5_ENV=env; OC_HOTCFG_PLATFORM_ROOT=platform; ACTIVE_SRC=live; ACTIVE_UNIT=unit
commercial_policy_authority_status(){
  if [[ "$STATE" == original ]]; then echo original
  elif [[ "${1:-}" == before && "$STATE" == reverted ]]; then echo applied
  else echo unknown; fi
}
commercial_policy_rmt(){
  local fn="$1"; shift
  case "$fn" in
    commercial_policy_verified_history) echo missing ;;
    commercial_policy_compensated_history) echo VERIFIED_REVERSE_HISTORY >> "$CP_ROOT/calls" ;;
    commercial_policy_restore_disabled_current) : ;;
    commercial_policy_py) case "$1" in
      field) case "$2" in before.masterRelease) echo old ;; target.masterRelease) echo new ;; options.restartEgress) echo false ;; operationId) echo op ;; esac ;;
      verify) : ;;
      archive-direction) echo '' ;;
      resolve) printf 'RESOLVE %s %s\n' "$2" "$3" >> "$CP_ROOT/calls" ;;
      *) return 79 ;;
    esac ;;
    *) return 79 ;;
  esac
}
ssh(){ shift; bash -c "$*"; }
commercial_policy_required_gates(){ echo "ALL_OLD_GATES $1" >> "$CP_ROOT/calls"; }
commercial_policy_complete_compensation
'''
        for state,expected in [('original',['ALL_OLD_GATES old','RESOLVE before original']),('reverted',['VERIFIED_REVERSE_HISTORY','ALL_OLD_GATES old','RESOLVE before reverted'])]:
            journal=self.policy/'calls'
            if journal.exists():journal.unlink()
            env=os.environ.copy();env['STATE']=state
            result=subprocess.run(['bash','-s','--',str(REPO),str(self.policy)],input=script,text=True,capture_output=True,env=env)
            self.assertEqual(result.returncode,0,result.stdout+result.stderr)
            self.assertEqual(journal.read_text().splitlines(),expected)

    def test_actual_forward_retry_failure_restores_service_and_keeps_failed_context(self):
        script=r'''set -eu
source "$1/scripts/lib/v5-commercial-release-policy.sh"
CP_ROOT="$2"; EGRESS_SLOT_PREDRAIN_SEC=0
commercial_policy_rmt(){
  case "$1" in
    commercial_policy_py) echo old ;;
    commercial_policy_reverse_unavailable) echo PROVED_OUTAGE >> "$CP_ROOT/calls" ;;
    *) return 79 ;;
  esac
}
egress_slots_remote(){
  case "$1" in
    policy-state) echo unavailable ;;
    restore) echo FORWARD_FREE_SLOT >> "$CP_ROOT/calls"; return "$FAULT" ;;
    converge) echo UNEXPECTED_ACCEPT >> "$CP_ROOT/calls" ;;
  esac
}
commercial_policy_reverse_dead_egress(){ echo "RESTORE_OLD $1" >> "$CP_ROOT/calls"; }
commercial_policy_resume_egress new
'''
        for fault,code,expected in [('1',78,['FORWARD_FREE_SLOT','PROVED_OUTAGE','RESTORE_OLD old']),('86',86,['FORWARD_FREE_SLOT'])]:
            journal=self.policy/'calls'
            if journal.exists():journal.unlink()
            env=os.environ.copy();env['FAULT']=fault
            result=subprocess.run(['bash','-s','--',str(REPO),str(self.policy)],input=script,text=True,capture_output=True,env=env)
            self.assertEqual(result.returncode,code,result.stdout+result.stderr)
            self.assertEqual(journal.read_text().splitlines(),expected)

    def test_unknown_authority_is_not_a_rollback_trigger(self):
        self.prepare()
        with patch.object(m,'unit_info',return_value=('active','123',str(self.new))), patch.object(m,'health',return_value=True):
            self.assertEqual(self.failure('unknown'),'HOLD_UNKNOWN')

    def test_exact_descriptor_rejects_same_sha_or_options_tampering(self):
        self.prepare(); c,d=m.context(); path=self.policy/(c['operationId']+'.json')
        d['options']['withDist']=False; path.write_text(json.dumps(d))
        with self.assertRaises(m.p.PolicyError):m.context()

    def test_history_prefix_and_target_are_exact(self):
        self.prepare(); self.assertEqual(self.action('history-status'),'missing')
        c,d=m.context();t=c['target']['tuple']
        row=dict(image=t['OC_RUNTIME_IMAGE'],image_id=t['OC_RUNTIME_IMAGE_ID'],release=t['OC_RUNTIME_RELEASE'],bundle=t['OC_PLATFORM_BUNDLE'],masterRelease=str(self.new),previousMasterRelease=str(self.old),transitionKind='joint')
        self.hist.write_text(json.dumps(row)+'\n');self.assertEqual(self.action('history-status'),'applied')
        row['masterRelease']=str(self.old);self.hist.write_text(json.dumps(row)+'\n')
        with self.assertRaises(m.p.PolicyError):self.action('history-status')

    @contextlib.contextmanager
    def actual_owner_environment(self):
        import time
        lock=self.root/'history-mutation.lock';pidfile=self.root/'history-holder.pid'
        holder=subprocess.Popen(['bash','-c','exec 9>"$1"; flock 9; printf "%s" "$$" >"$2"; read -r _','holder',str(lock),str(pidfile)],stdin=subprocess.PIPE)
        try:
            deadline=time.monotonic()+5
            while not pidfile.exists() and time.monotonic()<deadline:time.sleep(.01)
            pid=int(pidfile.read_text())
            Path(str(lock)+'.meta').write_text(json.dumps(dict(deploy_id='history-holder',remote_pid=pid,started_at=int(time.time()),ttl=60)))
            Path(str(lock)+'.admission-nonce').write_text('history-admission'+chr(10))
            lane=self.root/'history-lane';lane.write_text(json.dumps(dict(nonce='history-lane')))
            env=os.environ.copy();env.update(CP_ROOT=str(self.policy),CP_BUNDLE=str(REPO/'scripts'),CP_LOCK=str(lock),CP_DEPLOY_ID='history-holder',CP_ADMISSION='history-admission',CP_LANE_MARKER=str(lane),CP_LANE_NONCE='history-lane')
            yield env
        finally:
            holder.stdin.close();holder.wait(timeout=5)

    def test_real_history_checksum_rejects_forged_target_tail(self):
        self.prepare();c,d=m.context();t=c['target']['tuple']
        row=dict(schemaVer=3,seq=1,ts='2026-10-19T00:00:00Z',checksum='0'*64,image=t['OC_RUNTIME_IMAGE'],image_id=t['OC_RUNTIME_IMAGE_ID'],release=t['OC_RUNTIME_RELEASE'],bundle=t['OC_PLATFORM_BUNDLE'],masterRelease=str(self.new),previousMasterRelease=str(self.old),transitionKind='joint')
        self.hist.write_text(json.dumps(row)+'\n')
        script='''set -eu
source "$1/scripts/v5-runtime-release-lib.sh"
source "$1/scripts/lib/v5-commercial-release-policy.sh"
commercial_policy_remote_owner(){ :; }
commercial_policy_verified_history
'''
        env=os.environ.copy();env.update(CP_ROOT=str(self.policy),CP_BUNDLE=str(REPO/'scripts'))
        with self.actual_owner_environment() as env:
            result=subprocess.run(['bash','-s','--',str(REPO)],input=script,text=True,capture_output=True,env=env)
        self.assertEqual(result.returncode,79,result.stdout+result.stderr)

    def test_real_history_accepts_exact_next_sequence_after_predecessor(self):
        seed='source "$1/scripts/v5-runtime-release-lib.sh"; oc_hotcfg_history_append "$2" old old-id /old "" "$3" prestate prestate ""'
        result=subprocess.run(['bash','-c',seed,'seed',str(REPO),str(self.hist),str(self.old)],text=True,capture_output=True)
        self.assertEqual(result.returncode,0,result.stderr)
        self.prepare()
        append='source "$1/scripts/v5-runtime-release-lib.sh"; oc_hotcfg_history_append "$2" new new-id /new "" "$3" "" joint "$4"'
        result=subprocess.run(['bash','-c',append,'append',str(REPO),str(self.hist),str(self.new),str(self.old)],text=True,capture_output=True)
        self.assertEqual(result.returncode,0,result.stderr)
        script='source "$1/scripts/v5-runtime-release-lib.sh"; source "$1/scripts/lib/v5-commercial-release-policy.sh"; commercial_policy_verified_history'
        with self.actual_owner_environment() as env:
            result=subprocess.run(['bash','-c',script,'verify',str(REPO)],text=True,capture_output=True,env=env)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        self.assertEqual(result.stdout.strip(),'applied')

    def test_owner_loss_inside_prepare_is_fence_error(self):
        with patch.object(m,'assert_owner',side_effect=m.p.PolicyError('lost')):
            self.owner_patch.stop()
            with self.assertRaises(m.FenceError):m.owner()
            self.owner_patch.start()

    def test_exact_archive_cleanup_does_not_repeat_gates(self):
        self.prepare();c,d=m.context()
        with patch.object(m,'unit_info',return_value=('active','123',str(self.new))),patch.object(m,'health',return_value=True),patch.object(m,'clear_marker',side_effect=OSError('unlink ACK')):
            with self.assertRaises(OSError):self.action('resolve','target','applied',str(self.env),str(self.platform),str(self.live),'test.service')
        self.assertFalse(m.ACTIVE.exists());self.assertTrue(self.marker.exists())
        self.assertEqual(self.action('archived'),'true')
        with patch.object(m,'unit_info',return_value=('active','123',str(self.new))),patch.object(m,'health',return_value=True):
            self.action('clear-accepted-marker',str(self.env),str(self.platform),str(self.live),'test.service')
        self.assertFalse(self.marker.exists())

    def test_actual_keep_failed_reopens_only_weibo_gate_closed_by_this_deploy(self):
        script = r'''set -euo pipefail
source "$1/scripts/lib/v5-commercial-release-policy.sh"
CALLS="$2"; V5_ENV=env; OC_HOTCFG_PLATFORM_ROOT=platform; ACTIVE_SRC=live; ACTIVE_UNIT=unit
BUILT_RELEASE=/target; WB_PIN_ALIGNED=1
assert_mutation_lease_alive(){ printf 'OWNER %s\n' "$1" >> "$CALLS"; }
commercial_policy_rmt(){ printf 'VERIFY %s\n' "$*" >> "$CALLS"; }
knowledge_planet_plugin_open_gate_to_release(){ printf 'KP %s\n' "$*" >> "$CALLS"; }
weibo_plugin_advisory_gate(){
  printf 'ADVISORY %s\n' "$*" >> "$CALLS"
  WB_PIN_ALIGNED=0
  [[ "$ADVISORY" != failed ]] || return 1
  if [[ "$ADVISORY" == noop ]]; then WB_PIN_ALIGNED=1; fi
}
weibo_plugin_open_gate_to_release(){
  printf 'WB_OPEN %s\n' "$*" >> "$CALLS"
  [[ "$WEIBO_DEPLOY_BRACKET" == 1 && "$ADVISORY" != open-failed ]]
}
weibo_plugin_close_gate(){ echo WB_CLOSE >> "$CALLS"; }
weibo_plugin_seed_candidate(){ echo WB_SEED >> "$CALLS"; }
commercial_policy_keep_failed "$ORIGINAL_RC"
'''
        cases = [('0', 'noop', 78, 78, 'ADVISORY /target'),
                 ('0', 'noop', 79, 79, 'ADVISORY /target'),
                 ('1', 'noop', 78, 78, 'WB_OPEN /target /target'),
                 ('1', 'open-failed', 78, 79, 'WB_OPEN /target /target'),
                 ('0', 'promote', 78, 79, 'ADVISORY /target'),
                 ('0', 'failed', 78, 79, 'ADVISORY /target'),
                 ('unknown', 'noop', 78, 79, None)]
        for bracket, advisory, original, expected, last in cases:
            with self.subTest(bracket=bracket, advisory=advisory, original=original):
                calls = self.root / 'keep-failed-calls'
                if calls.exists(): calls.unlink()
                env = os.environ.copy()
                env.update(WEIBO_DEPLOY_BRACKET=bracket, ADVISORY=advisory, ORIGINAL_RC=str(original))
                result = subprocess.run(['bash', '-s', '--', str(REPO), str(calls)], input=script,
                                        text=True, capture_output=True, env=env)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
                wanted = ['OWNER policy-keep-service', 'VERIFY commercial_policy_py verify target env platform live unit',
                          'KP /target /target', 'OWNER policy-keep-weibo']
                if last is not None: wanted.append(last)
                self.assertEqual(calls.read_text().splitlines(), wanted)

    def test_actual_outer_propagates_typed_saga_rc_without_old_plugin_reopen(self):
        source=read_deploy_v5_source(REPO)
        begin=source.index('  if [[ "$hc_any" == 1 ]]; then\n    if activate_runtime_tuple;')
        end=source.index('  local egress_switched=',begin)
        block=source[begin:end]
        for rc in [78,79,86]:
            script='''set -eu
hc_any=1
activate_runtime_tuple(){ return RC; }
commercial_policy_keep_failed(){ return \"$1\"; }
require_mutation_lease_for_compensation(){ echo UNEXPECTED_OLD_PLUGIN; return 0; }
'''.replace('RC',str(rc))+'\nactual_outer(){\n'+block+'\n}\nactual_outer\n'
            result=subprocess.run(['bash','-s'],input=script,text=True,capture_output=True)
            self.assertEqual(result.returncode,rc,result.stdout+result.stderr)
            self.assertNotIn('UNEXPECTED_OLD_PLUGIN',result.stdout)

    def test_actual_outer_validation_does_not_enter_legacy_compensation(self):
        source=read_deploy_v5_source(REPO);begin=source.index('  if [[ -n "$validation_failure" ]]; then\n    commercial_policy_failure')
        end=source.index('  if [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then\n    echo "  ✓ setup-first',begin)
        block=source[begin:end]
        for rc in [78,79,86]:
            script='''set -eu
validation_failure='external G1/cache/metadata failure'
commercial_policy_failure(){ return RC; }
require_mutation_lease_for_compensation(){ echo UNEXPECTED_ROLLBACK; return 0; }
'''.replace('RC',str(rc))+'\nactual_outer(){\n'+block+'\n}\nactual_outer\n'
            result=subprocess.run(['bash','-s'],input=script,text=True,capture_output=True)
            self.assertEqual(result.returncode,rc,result.stdout+result.stderr)
            self.assertNotIn('UNEXPECTED_ROLLBACK',result.stdout)


    def test_real_holder_flock_nonce_and_marker_fence(self):
        self.owner_patch.stop()
        lock=self.root/'mutation.lock'; pidfile=self.root/'holder.pid'
        command='exec 9>"$1"; flock 9; printf "%s" "$$" >"$2"; read -r _'
        holder=subprocess.Popen(['bash','-c',command,'holder',str(lock),str(pidfile)],stdin=subprocess.PIPE)
        try:
            import time
            deadline=time.monotonic()+5
            while not pidfile.exists() and time.monotonic()<deadline:time.sleep(.01)
            pid=int(pidfile.read_text())
            Path(str(lock)+'.meta').write_text(json.dumps(dict(deploy_id='actual-holder',remote_pid=pid,started_at=int(time.time()),ttl=60)))
            Path(str(lock)+'.admission-nonce').write_text('actual-admission' + chr(10))
            marker=self.root/'lane';marker.write_text(json.dumps(dict(nonce='actual-lane')))
            with patch.dict(os.environ,CP_LOCK=str(lock),CP_DEPLOY_ID='actual-holder',CP_ADMISSION='actual-admission',CP_LANE_MARKER=str(marker),CP_LANE_NONCE='actual-lane'):
                m.owner()
                marker.write_text(json.dumps(dict(nonce='alien-lane')))
                with self.assertRaises(m.FenceError):m.owner()
        finally:
            holder.stdin.close();holder.wait(timeout=5);self.owner_patch.start()

    def test_actual_shipping_verifies_complete_content_addressed_closure(self):
        script=r'''set -euo pipefail
source "$1/scripts/lib/v5-commercial-release-policy.sh"
SCRIPT_DIR="$1/scripts"; RUNTIME_LIB="$SCRIPT_DIR/v5-runtime-release-lib.sh"
DRY=0; MUTATION_LEASE_BYPASSED=0; COMMERCIAL_FAILURE_POLICY=user-impact-only
CP_ROOT="$2"; KL_HOST=fixture
assert_mutation_lease_alive(){ return 0; }
ssh(){ shift; bash -c "$*"; }
commercial_policy_ship
for f in v5-runtime-release-lib.sh v5-egress-slots.sh lib/v5-commercial-release-policy.sh lib/v5-commercial-release-policy.py lib/v5-release-policy.py lib/v5-validation-profile.py; do
  cmp "$SCRIPT_DIR/$f" "$CP_BUNDLE/$f"
done
commercial_policy_ship
printf 'CLOSURE_OK\n'
'''
        result=subprocess.run(['bash','-s','--',str(REPO),str(self.root/'closure')],input=script,text=True,capture_output=True)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        self.assertIn('CLOSURE_OK',result.stdout)

if __name__=='__main__':unittest.main(verbosity=2)
