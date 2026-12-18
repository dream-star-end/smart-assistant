"""A fresh Playwright process and private home per Web slot. No external URL input."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile

from pool import blocked, require

VIEWPORTS = {'phone':(390,844,True),'tablet':(820,1180,True),'desktop':(1440,900,False)}


def run_web(kit,profile,project,cases,work,cancel,capture):
    node=shutil.which('node')
    if os.name!='posix' or not node or not Path(node).is_absolute() or Path(node).resolve().is_relative_to(project):
        return blocked('node_unavailable'),True
    # Unix-domain sockets created by Chrome live below TMPDIR, not the report
    # directory. A deep project path can exceed the kernel's socket path limit.
    parent=tempfile.gettempdir()
    if len(os.fsencode(parent))>42:
        parent='/tmp'
    with tempfile.TemporaryDirectory(prefix='clv-',dir=parent) as temp:
        root=Path(temp).resolve()
        env={k:v for k,v in os.environ.items() if k in
             ('PATH','LANG','PLAYWRIGHT_CORE_PATH','CHROMIUM_PATH','PLAYWRIGHT_BROWSERS_PATH')}
        env.update(HOME=temp,TMPDIR=temp)
        argv=[node,str(kit/'checkloop/web.cjs'),str(project),str(cases),profile]
        if capture:
            argv.append('capture')
        if cancel.is_set():
            return blocked('cancelled'),True
        try:
            proc=subprocess.Popen(argv,cwd=root,env=env,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                                  stdin=subprocess.DEVNULL,start_new_session=True,umask=0o077)
        except OSError:
            return blocked('browser_launch_failed'),True
        with proc:
            while True:
                try:
                    raw=proc.communicate(timeout=.25)[0]
                    break
                except subprocess.TimeoutExpired:
                    if cancel.is_set():
                        # On a forced shutdown, do not assume every Chromium child exited.
                        try:
                            os.killpg(proc.pid,signal.SIGTERM)
                            proc.wait(timeout=4)
                        except subprocess.TimeoutExpired:
                            os.killpg(proc.pid,signal.SIGKILL)
                            proc.wait()
                        except ProcessLookupError:
                            pass
                        return blocked('cancelled'),False
            try:
                require(0<len(raw)<=65536)
                proof=json.loads(raw)
                state=proof['state']
                require({'passed':0,'failed':1,'blocked':2}[state]==proc.returncode)
                if state=='blocked':
                    return blocked(proof['code']),proof.get('closed') is True
                expected=[c['id'] for c in json.loads(cases.read_bytes())['cases']]
                require(expected and [r['id'] for r in proof['checks']]==expected)
                require(proof['profile']==profile and proof['closed'] is True)
                checks=[dict(id=r['id'],passed=r['passed']) for r in proof['checks']]
                if capture and state=='passed':
                    png=root/'first-case.png'
                    require(png.is_file() and not png.is_symlink() and 0<png.stat().st_size<=16*1024**2)
                    with png.open('rb') as frame, (work/'first-case.png').open('xb') as out:
                        shutil.copyfileobj(frame,out)
                return dict(state=state,code=proof['code'],checks=checks),True
            except (ValueError,KeyError,OSError,TypeError,AttributeError):
                return blocked('browser_evidence_unconfirmed'),False
