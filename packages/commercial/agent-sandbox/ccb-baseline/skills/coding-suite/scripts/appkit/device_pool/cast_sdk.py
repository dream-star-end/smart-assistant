"""Optional authenticated, loopback-only SDK frame reader. Never proxy the RPC."""
from collections import deque
import json
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import time

from avd import _owns, _require, _terminate, _Stop, _has_content
from cast_frames import Decoder,command


def connect_info(job):
    # Only the running worker's private XDG_RUNTIME_DIR. Never scan other AVDs.
    base=Path(job.env['XDG_RUNTIME_DIR'])/'avd'/'running'
    # SDK 37.3 writes pid_N.ini even though -help-grpc-use-token describes pid_N_info.ini.
    prefix='pid_'+str(job.emu.pid)
    files=[base/(prefix+suffix) for suffix in ('.ini','_info.ini')
           if os.path.lexists(base/(prefix+suffix))]
    _require(len(files)==1,'sdk_discovery')
    path=files[0]
    _require(path.is_file() and path.resolve()==path and path.stat().st_size<65536,'sdk_discovery')
    config={}
    for row in path.read_text().splitlines():
        key,_,value=row.partition('=')
        if key.strip() in ('grpc.port','grpc.token'):
            config[key.strip()]=value.strip()
    port=config.get('grpc.port','')
    token=config.get('grpc.token','')
    _require(port.isdigit() and 1024<=int(port)<=65535 and int(port)==job.sdk_port and 16<=len(token)<=1024,'sdk_credentials')
    _require(_owns(job.emu,(int(port),)),'sdk_owner')
    return int(port),token


def guarded(ident):
    # Reuse package syntax validation, then check InputDispatcher's focused window.
    command(ident)
    pkg=ident.replace('.','[.]')
    return ("while dumpsys input | grep -E 'name=.Window[{][0-9A-Fa-f]+ u0 "+pkg+
            "/[A-Za-z0-9_.$]+[}]., displayId=0, .*hasFocus=true,' >/dev/null; "
            "do printf Y; sleep 0.08; done")


class Buffer:
    """Keep a small, time-limited batch until the next positive foreground probe."""
    def __init__(self, fps):
        self.frames=deque()
        self.fps=fps
        self.window=1 if fps>1 else 6
        self.bytes=0
        self.armed=False

    def add(self,frame,now):
        if not self.armed:
            return
        self.frames.append((frame,now))
        self.bytes+=len(frame[0])
        while self.bytes>12*1024**2 or len(self.frames)>self.fps or now-self.frames[0][1]>self.window:
            self.bytes-=len(self.frames.popleft()[0][0])

    def confirm(self,now):
        self.armed=True
        ready=[frame for frame,when in self.frames if 0<=now-when<=self.window]
        self.frames.clear()
        self.bytes=0
        return ready


def pump(job,stop,publish):
    port,token=connect_info(job)
    binary=shutil.which('node',path='/usr/local/bin:/usr/bin:/bin')
    _require(binary,'sdk_node')
    _require(_owns(job.server,(job.private,)) and _owns(job.emu,job.ports),'avd_owner_lost')
    helper=Path(__file__).resolve().with_name('cast_sdk.cjs')
    node=subprocess.Popen([binary,helper],cwd=job.home,env=job.env,stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,start_new_session=True,umask=0o077)
    guard=None
    try:
        fps=job.live.fps
        batch=Buffer(fps or 1)
        node.stdin.write(json.dumps(dict(port=port,token=token,fps=fps)).encode()+b'\n')
        node.stdin.flush()
        guard=job.spawn([job.adb_bin,'-H','127.0.0.1','-P',str(job.private),'-s',job.serial,
                         'exec-out',guarded(job.app)],subprocess.PIPE)
        decoder=Decoder()
        with selectors.DefaultSelector() as reader:
            reader.register(guard.stdout,selectors.EVENT_READ)
            reader.register(node.stdout,selectors.EVENT_READ)
            waiting=visible=False
            deadline=time.monotonic()+15
            while not stop.is_set():
                job.check_time()
                _require(time.monotonic()<deadline,'sdk_stalled')
                for key,_ in reader.select(.2):
                    if key.fileobj is guard.stdout:
                        # Only an independent, subsequent focus check releases a frame.
                        pulse=os.read(guard.stdout.fileno(),1024)
                        _require(pulse and not pulse.strip(b'Y'),'stream_focus_lost')
                        _require(_owns(job.emu,(port,)) and _owns(job.server,(job.private,))
                                 and _owns(job.emu,job.ports),'sdk_owner')
                        for png,size in batch.confirm(time.monotonic()):
                            if visible or _has_content(png):
                                visible=True
                                publish(png,size)
                                deadline=time.monotonic()+10
                        if not fps and not waiting:
                            node.stdin.write(b'frame\n')
                            node.stdin.flush()
                            waiting=True
                    else:
                        data=os.read(node.stdout.fileno(),65536)
                        _require(data,'sdk_no_frame')
                        for frame in decoder.feed(data):
                            _require(fps or waiting,'sdk_sequence')
                            batch.add(frame,time.monotonic())
                            waiting=False
    finally:
        if guard is not None:
            guard.stdout.close()
            if not _terminate(guard):
                job.clean=False
        if not _terminate(node):
            job.clean=False
        node.stdout.close()
        node.stdin.close()
