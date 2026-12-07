#!/usr/bin/env python3
"""Real durable claims + multiprocessing arbitration; systemd telemetry isolated from the host.
Node smoke separately verifies actual cgroups and a running CLI surviving refused admission.
"""
import importlib.util
import multiprocessing
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('resources',Path(__file__).with_name('remote-engine-resources.py'))
r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
M=r.MIB

class Resources(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.env=patch.dict(os.environ,{'OC_REMOTE_RESOURCE_ROOT':self.tmp.name,
            'OC_REMOTE_NODE_MEMORY_BUDGET':str(128*1024*M),'OC_REMOTE_CODEX_MEMORY_MAX':str(32*1024*M),'OC_REMOTE_CC_MEMORY_MAX':str(32*1024*M),
            'OC_REMOTE_CODEX_TASKS_MAX':'8192','OC_REMOTE_CC_TASKS_MAX':'8192'})
        self.env.start();self.addCleanup(self.env.stop)
        self.used={};self.free=64*1024*M
        for name,fn in [('ensure_slice',r.config),('memory_used',lambda u:self.used.get(u,0)),('available',lambda:self.free)]:
            p=patch.object(r,name,fn);p.start();self.addCleanup(p.stop)
    def admit(self,i,engine='codex',profile='one'):
        return r.admit(f'{engine}-{i}',engine,profile,{f'oc-{engine}-{i}.scope':512*M})
    def test_six_simultaneous_starters_five_claims_no_login_lock(self):
        ctx=multiprocessing.get_context('fork');start=ctx.Event();q=ctx.Queue()
        def worker(i):
            start.wait()
            try:self.admit(i);q.put('admitted')
            except RuntimeError:q.put('refused')
        workers=[ctx.Process(target=worker,args=(i,)) for i in range(6)]
        try:
            for p in workers:p.start()
            start.set();results=[q.get(timeout=5) for _ in workers]
            self.assertEqual(results.count('admitted'),5)
            self.assertEqual(results.count('refused'),1)
            self.assertEqual(len(r.records()),5)
            self.admit('other',profile='two');self.admit('other',engine='cc')
            self.assertEqual(len(r.records()),7)
        finally:
            start.set()
            for p in workers:
                p.join(5)
                if p.is_alive():p.terminate();p.join()
            q.close();q.join_thread()
    def test_ready_does_not_free_future_growth_budget_or_oom_siblings(self):
        with patch.dict(os.environ,{'OC_REMOTE_CODEX_MEMORY_MAX':str(1100*M)}):
            self.admit('a')
            self.used['oc-codex-a.scope']=10*M # ready, but still far below its growth ceiling
            with self.assertRaises(r.MemoryExhausted):self.admit('b')
            self.assertEqual(len(r.records()),1)
            self.used['oc-codex-a.scope']=500*M # existing lane safely grows within its own cap
            with self.assertRaises(r.MemoryExhausted):self.admit('b')
    def test_other_engine_still_reserves_same_physical_node_and_probe_budget(self):
        self.env.stop();self.env.start()
        os.environ['OC_REMOTE_NODE_MEMORY_BUDGET']=str(1100*M)
        self.free=1000*M
        self.admit('a','cc')
        with self.assertRaises(r.MemoryExhausted):self.admit('b')
        self.assertEqual(len(r.records()),1)
        # A probe is not a profile slot, but its memory is reserved until proven stopped.
        self.free=2000*M
        os.environ['OC_REMOTE_NODE_MEMORY_BUDGET']=str(2000*M)
        r.admit('probe','codex','one',{'oc-codex-probe.scope':512*M},kind='probe')
        self.assertEqual(len(r.records()),2)
    def test_tasks_exhaustion_keeps_old_claim_and_reports_tasks_not_memory(self):
        with patch.dict(os.environ,{'OC_REMOTE_CODEX_TASKS_MAX':'128'}):
            self.admit('a')
            with self.assertRaises(RuntimeError) as rejected:self.admit('b')
            self.assertEqual(str(rejected.exception),'REMOTE_NODE_TASKS_EXHAUSTED')
            self.assertEqual([row['key'] for row in r.records()],['codex-a'])
        with patch.dict(os.environ,{'OC_REMOTE_CODEX_TASKS_MAX':'256'}):
            self.admit('b')
            self.assertEqual(len(r.records()),2)
    def test_unknown_scope_stop_cannot_release_claim(self):
        self.admit('a')
        with patch.object(r,'state',return_value={'ActiveState':'active','ControlGroup':'/still-running'}):
            with self.assertRaises(RuntimeError):r.release('codex-a')
        self.assertEqual(len(r.records()),1)
        with patch.object(r,'state',return_value={'ActiveState':'inactive','ControlGroup':''}):r.release('codex-a')
        self.assertEqual(r.records(),[])
    def test_residency_telemetry_race_cannot_invent_node_capacity(self):
        with patch.dict(os.environ,{'OC_REMOTE_NODE_MEMORY_BUDGET':str(800*M)}):
            self.free=800*M
            row={'engine':'cc','kind':'lane','scopes':{'oc-cc-a.scope':480*M}}
            # Another engine can free/reallocate its 400 MiB between any kernel reads.
            with patch.object(r,'memory_used',side_effect=lambda u:400*M if u=='oc-cc-a.scope' else 0):
                self.assertFalse(r.snapshot('codex',{'oc-codex-new.scope':480*M},[row])['memoryOk'])
    def test_loaded_slice_config_mismatch_never_shrinks_running_slice(self):
        original=spec.loader
        fresh=importlib.util.module_from_spec(spec);original.exec_module(fresh)
        with patch.object(fresh,'state',return_value={'LoadState':'loaded','ActiveState':'active','MemoryMax':'1','TasksMax':'768'}),patch.object(fresh,'systemctl') as ctl:
            with self.assertRaises(RuntimeError):fresh.ensure_slice('codex')
            ctl.assert_not_called()
    def test_settings_ignores_untraversable_dir_but_fails_closed_on_unreadable_file(self):
        import stat as _stat
        class _LockedDirPath:
            def lstat(self): raise PermissionError(13,'Permission denied')
            def read_text(self): raise AssertionError('must not read')
        with patch.object(r,'SETTINGS_PATH',_LockedDirPath()):
            self.assertEqual(r.settings(),{})
        if os.geteuid()!=0:
            locked=Path(self.tmp.name)/'locked';locked.mkdir(mode=0o700);locked.chmod(0o000)
            try:
                with patch.object(r,'SETTINGS_PATH',locked/'remote-engine-resources.json'):
                    self.assertEqual(r.settings(),{})
            finally:
                locked.chmod(0o700)
        class _UnreadableFilePath:
            def lstat(self): return os.stat_result((_stat.S_IFREG|0o600,1,1,1,0,0,2,0,0,0))
            def read_text(self): raise PermissionError(13,'Permission denied')
        with patch.object(r,'SETTINGS_PATH',_UnreadableFilePath()):
            with self.assertRaises(PermissionError):r.settings()

if __name__=='__main__':unittest.main()
