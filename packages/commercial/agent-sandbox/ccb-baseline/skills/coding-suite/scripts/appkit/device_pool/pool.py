"""One operator, one isolated pool directory. No network daemon or cloud credentials."""
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import threading
import time

from ledger import Ledger


class Invalid(Exception):
    pass


def require(ok, message='设备池配置或输入不符合要求'):
    if not ok:
        raise Invalid(message)


DEFAULT = {'schema':'clarvy.slots/1', 'capacity':2,
           'slots':[dict(id=profile,kind='web',profile=profile) for profile in ('phone','tablet','desktop')]}
PHYSICAL = ('android-device','harmony-device')
LABEL = re.compile('[a-z0-9_-]{1,32}')
CODE = re.compile('[a-z][a-z0-9_]{0,39}')
CHECK = re.compile('[a-z][a-z0-9_-]{0,39}')


def inventory(config):
    require(type(config) is dict and set(config)=={'schema','capacity','slots'}
            and config['schema']=='clarvy.slots/1' and type(config['capacity']) is int
            and 1<=config['capacity']<=4 and type(config['slots']) is list and 1<=len(config['slots'])<=12)
    ids, ports, templates, devices = {}, set(), set(), set()
    for s in config['slots']:
        require(type(s) is dict and all(type(s.get(k)) is str for k in ('id','kind')))
        name, kind = s['id'], s['kind']
        require(LABEL.fullmatch(name) and name not in ids)
        if kind=='web':
            require(set(s)=={'id','kind','profile'} and s['profile'] in ('phone','tablet','desktop'))
        elif kind=='android-avd':
            require(set(s)=={'id','kind','avd','port','accel'} and s['accel'] in ('auto','off','kvm')
                    and type(s['avd']) is str and re.fullmatch('[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}',s['avd'])
                    and type(s['port']) is int and s['port'] in range(5554,5586,2)
                    and s['port'] not in ports and s['avd'] not in templates)
            ports.add(s['port'])
            templates.add(s['avd'])
        elif kind in PHYSICAL:
            require(set(s)=={'id','kind','serial'} and type(s['serial']) is str
                    and re.fullmatch('[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}',s['serial'])
                    and not s['serial'].startswith('emulator-') and '_adb-tls-' not in s['serial']
                    and s['serial']!=name and s['serial'] not in devices)
            devices.add(s['serial'])
        else:
            raise Invalid('未支持的设备类型')
        ids[name]=s
    return ids


def encoded(obj):
    return (json.dumps(obj,sort_keys=True,ensure_ascii=False,indent=2)+'\n').encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read_config(path):
    meta=path.lstat()
    require(stat.S_ISREG(meta.st_mode) and meta.st_nlink==1 and meta.st_size<=32768
            and path.absolute()==path.resolve(),'配置文件无效')
    return json.loads(path.read_bytes())


def registry(path,config=None):
    require(path.absolute()==path.resolve(),'设备池只能使用本机非链接目录')
    file=path/'slots.json'
    if config is not None:
        inventory(config)
        require(not os.path.lexists(path),'设备池已存在，不能覆盖')
        path.mkdir(mode=0o700,parents=True)
        with file.open('xb') as out:
            out.write(encoded(config))
        file.chmod(0o600)
    info=path.lstat()
    require(stat.S_ISDIR(info.st_mode) and (os.name!='posix' or
            (info.st_uid==os.getuid() and not info.st_mode & 0o077)), '设备池目录须私有')
    config=read_config(file)
    slots=inventory(config)
    db=Ledger(path/'leases.sqlite',config['capacity'])
    db.configure({name:digest(encoded(slot)) for name,slot in slots.items()})
    return db,slots


def blocked(code):
    return dict(state='blocked',code=code,checks=[])


def checked(data):
    # Positive allowlist: raw tool output, identifiers and credentials never go in reports.
    require(type(data) is dict and data.get('state') in ('passed','failed','blocked')
            and type(data.get('code')) is str and CODE.fullmatch(data['code']))
    rows=data['checks']
    require(type(rows) is list and len(rows)<=32)
    seen=set()
    for item in rows:
        require(type(item) is dict and set(item)=={'id','passed'} and type(item['id']) is str
                and CHECK.fullmatch(item['id']) and item['id'] not in seen and type(item['passed']) is bool)
        seen.add(item['id'])
    if data['state']!='blocked':
        require(rows and (data['state']=='passed')==all(r['passed'] for r in rows))
    report={k:data[k] for k in ('state','code','checks')}
    if data.get('lateLaunchVerified') is True and any(c['id']=='launch' and c['passed'] for c in rows):
        report['lateLaunchVerified']=True
    issue=data.get('cleanupIssue')
    if (data['state']=='blocked' and rows and rows[-1]==dict(id='cleanup',passed=False)
            and issue in ('adb_command','adb_server_exit','avd_exit','private_listeners',
                          'focus_process','sdk_reader','stream_reader','scratch')):
        report['cleanupIssue']=issue
    frame=data.get('firstFrame')
    if frame is not None:
        require(type(frame) is dict and any(c['id']=='capture' for c in rows)
                and all(type(frame.get(k)) is int and 0<=frame[k]<=6 for k in ('attempts','blanks','waits'))
                and frame['blanks']<=frame['attempts'] and frame.get('source') in ('none','png','raw')
                and frame.get('window') in ('unknown','pending','drawn','display_off'))
        report['firstFrame']={k:frame[k] for k in ('attempts','blanks','waits','source','window')}
    return report


def perform(db,slot,run,*,wait,stop,timeout):
    start=time.monotonic()
    name=slot['id']
    def finish(data,clean):
        if clean or slot['kind']!='android-avd':
            data.pop('cleanupIssue',None)
        return dict(data,slot=name,kind=slot['kind'],clean=clean,
                    elapsedMs=round((time.monotonic()-start)*1000))
    job=secrets.token_hex(10)
    while True:
        if stop.is_set():
            return finish(blocked('cancelled'),True)
        token=db.claim(name,job,45)
        if token:
            break
        remaining=start+wait-time.monotonic()
        if remaining<=0:
            return finish(blocked('not_available'),True)
        stop.wait(min(remaining,.4))

    cancel,done=threading.Event(),threading.Event()
    expired=time.monotonic()+timeout
    reason=[]
    def monitor():
        renewal=time.monotonic()+12
        while not done.wait(.2):
            now=time.monotonic()
            if now>=renewal:
                try:
                    renewed=db.renew(name,token,45)
                except Exception:
                    renewed=False
                if not renewed:
                    reason.append('lease_lost')
                    cancel.set()
                    return
                renewal=now+12
            if not reason and (stop.is_set() or now>=expired):
                reason.append('cancelled' if stop.is_set() else 'timed_out')
                cancel.set()
    watch=threading.Thread(target=monitor,daemon=True)
    watch.start()
    clean=False
    try:
        result, confirmed=run(cancel)
        result=checked(result)
        clean=confirmed is True
    except Exception:
        result=blocked('worker_error')
    finally:
        done.set()
        watch.join()
        try:
            if not db.release(name,token,clean):
                clean=False
        except Exception:
            clean=False
    if not clean:
        if result['state']=='passed':
            result=blocked('cleanup_unconfirmed')
        else:
            result['cleanupCode']='cleanup_unconfirmed'
    elif reason or time.monotonic()>=expired or stop.is_set():
        # Keep the last confirmed stage (e.g. ADB ready, OS boot incomplete)
        # without promoting a late result to success.
        result.update(state='blocked',code=reason[0] if reason else ('cancelled' if stop.is_set() else 'timed_out'))
    return finish(result,clean)


def batch(db,slots,parallel,timeout,wait,handler):
    require(1<=len(slots)<=12 and 1<=parallel<=min(4,db.capacity) and
            5<=timeout<=900 and 0<=wait<=120,'并发上限、超时或等待时间无效')
    start=time.monotonic()
    stop=threading.Event()
    results={}
    with ThreadPoolExecutor(max_workers=parallel) as executor:
        def submit(slot):
            def run(cancel):
                return handler(slot,cancel)
            return executor.submit(perform,db,slot,run,wait=wait,stop=stop,timeout=timeout)
        pending={submit(s):s for s in slots}
        try:
            for future in as_completed(pending):
                results[pending[future]['id']]=future.result()
        except (KeyboardInterrupt, Exception):
            stop.set()
            for future,slot in pending.items():
                try:
                    results[slot['id']]=future.result()
                except Exception:
                    results[slot['id']]=dict(blocked('ledger_error'),slot=slot['id'],
                                              kind=slot['kind'],clean=False,elapsedMs=0)
    ordered=[results[s['id']] for s in slots]
    states={r['state'] for r in ordered}
    state='failed' if 'failed' in states else 'blocked' if 'blocked' in states else 'passed'
    return dict(schema='clarvy.pool/1',state=state,parallel=parallel,
                elapsedMs=round((time.monotonic()-start)*1000),results=ordered)
