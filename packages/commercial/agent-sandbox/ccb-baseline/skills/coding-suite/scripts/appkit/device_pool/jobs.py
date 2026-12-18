"""Pinned input and worker selection, independent of the test project."""
from pathlib import Path
import os
import sys
import tempfile

from pool import PHYSICAL, blocked, batch, digest, encoded, require
from browser import run_web, VIEWPORTS
from summary import write_summary

KIT=Path(__file__).resolve().parent.parent
sys.path[:0]=[str(KIT/'device_lab'),str(KIT/'checkloop')]

import link
from session import snapshot as pin_apk, BUNDLE, Rejected
from android import _check_apk
from files import snapshot, read, Invalid as BadTree


def usable_app(value):
    return type(value) is str and len(value)<=200 and BUNDLE.fullmatch(value)


def dedicated(slot,app,cancel,review=False,duration=300):
    """An automated batch only reads the foreground. Input is exclusive to local interactive review."""
    if not usable_app(app):
        return blocked('app_required'),True
    system=slot['kind'].split('-')[0]
    try:
        opt=link.options(system,'usb',slot['serial'],app,'EntryAbility',True,duration)
        with link.open_device(opt) as session:
            if cancel.is_set():
                return blocked('cancelled'),True
            if review:
                from server import LabServer
                with LabServer(session) as server:
                    print('仅在本机浏览器打开，勿分享地址或画面。Ctrl+C 结束。',flush=True)
                    print(server.origin+'/#'+server.token,flush=True)
                    while not cancel.is_set() and session.active():
                        server.handle_request()
                return dict(state='passed',code='review_ended',
                            checks=[dict(id='session_closed',passed=True)]),True
            if not session.adapter.foreground():
                return blocked('foreground_unconfirmed'),True
            if cancel.wait(.4):
                return blocked('cancelled'),True
            if not session.adapter.foreground():
                return blocked('foreground_changed'),True
            return dict(state='passed',code='foreground_only',
                        checks=[dict(id='foreground_stable',passed=True)]),True
    except (Rejected,OSError,RuntimeError):
        return blocked('device_unavailable'),True


def run_job(options,db,slots,job):
    names=options.slot
    require(1<=len(names)<=12 and len(set(names))==len(names) and all(n in slots for n in names),
            '须指定 1–12 个已登记的不重复槽位')
    selected=[slots[n] for n in names]
    kinds={s['kind'] for s in selected}
    has_web='web' in kinds
    has_avd='android-avd' in kinds
    require(has_web or not (options.root or options.cases),'仅 Web 接收网页输入')
    if options.require_kvm:
        require(has_avd and all(s['accel']=='kvm' for s in selected if s['kind']=='android-avd'),
                '--require-kvm 需要已登记的 KVM 模拟器，不能改用自动或软件加速')
    require(not options.capture or has_web or has_avd,'实体设备禁止批次截屏')
    require(has_avd or not (options.allow_install or options.apk or options.digest),'实体设备禁用批次安装')
    require(options.isolated and 1<=options.parallel<=db.capacity and 5<=options.timeout<=900
            and 0<=options.wait<=120, '需已授权隔离节点和有效并发、超时参数')
    live=None
    if (any(getattr(options,k,None) is not None for k in ('live_dir','live_seconds','plan','plan_digest'))
            or getattr(options,'allow_control',False) or getattr(options,'sdk_stream',False)
            or getattr(options,'stream_fps',None) is not None or getattr(options,'explore',False)):
        require(sys.platform=='linux','实时串流需要已授权 Linux KVM 节点')
        from cast_session import configure, PlanError
        try:
            live=configure(options,selected)
        except (ValueError,PlanError,OSError):
            require(False,'请核对单一 KVM 槽、私有桥接目录、授权选项和计划摘要')
    state=options.state.resolve()
    require(not os.path.lexists(job) and not job.is_relative_to(state),'需要设备池目录外的新输出位置')
    if options.root:
        root=options.root.resolve()
        require(not any(p.is_relative_to(root) or root.is_relative_to(p) for p in (state,job,KIT)),
                '测试网页必须与设备池、输出目录、工具隔离')
    job.mkdir(mode=0o700,parents=True)
    inputs={'planSha256':live.digest} if live and live.digest else {}
    with tempfile.TemporaryDirectory(dir=job) as tmp:
        tmp=Path(tmp)
        project=tmp/'web'
        cases=tmp/'cases.json'
        apk=tmp/'verified-test.apk'
        web_issue=avd_issue=None
        if has_web:
            if not options.root or not options.cases or options.cases.resolve().is_relative_to(root):
                web_issue='independent_cases_required'
            else:
                try:
                    source=snapshot(options.root,project,initial=True)
                    data=read(options.cases,128*1024)
                    cases.write_bytes(data)
                    inputs.update(webSha256=source,suiteSha256=digest(data))
                except (BadTree,ValueError,OSError):
                    web_issue='web_inputs_invalid'
        if has_avd:
            if not options.allow_install or not options.apk or not options.digest or not usable_app(options.app):
                avd_issue='test_install_approval_required'
            else:
                try:
                    pin_apk(options.apk,options.digest,apk)
                    _check_apk(apk,options.app)
                    inputs['apkSha256']=options.digest
                except (Rejected,RuntimeError,ValueError,OSError):
                    avd_issue='apk_verification_blocked'

        def execute(slot,cancel):
            kind,name=slot['kind'],slot['id']
            if kind=='web':
                if web_issue:
                    return blocked(web_issue),True
                work=job/name
                work.mkdir(mode=0o700)
                return run_web(KIT,slot['profile'],project,cases,work,cancel,options.capture)
            if kind in PHYSICAL:
                return dedicated(slot,options.app,cancel)
            if avd_issue:
                return blocked(avd_issue),True
            if sys.platform!='linux':
                return blocked('linux_node_required'),True
            from avd import run_avd
            try:
                with link.lease('android','emulator-'+str(slot['port'])):
                    screen=None
                    if options.capture:
                        (job/name).mkdir(mode=0o700)
                        screen=job/name/'foreground.png'
                    with tempfile.TemporaryDirectory(prefix='av-') as scratch:
                        return run_avd(slot,apk,options.app,options.timeout,cancel,Path(scratch).resolve(),screen,live)
            except Rejected:
                return blocked('device_in_use'),True

        report=batch(db,selected,options.parallel,options.timeout,options.wait,execute)
        report.update(inputs)
        if live and hasattr(live.plan,'metrics'):
            report['exploration']=live.plan.metrics
        for row in report['results']:
            if row['kind']=='web':
                key=slots[row['slot']]['profile']
                w,h,touch=VIEWPORTS[key]
                row.update(profile=key,width=w,height=h,touch=touch)
            if options.capture and row['state']=='passed' and row['kind'] in ('web','android-avd'):
                png=job/row['slot']/('first-case.png' if row['kind']=='web' else 'foreground.png')
                row['captureSha256']=digest(read(png,16*1024**2))
    with (job/'.partial').open('xb') as f:
        f.write(encoded(report))
    (job/'.partial').replace(job/'report.json')
    write_summary(job,report)
    return report
