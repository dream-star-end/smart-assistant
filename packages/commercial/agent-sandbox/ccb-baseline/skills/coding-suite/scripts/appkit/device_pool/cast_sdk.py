"""Optional authenticated, loopback-only SDK frame reader. Never proxy the RPC."""
from collections import deque
import json
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import time

from avd import _owns, _owns_all, _require, _terminate, _Stop, _has_content, _unclean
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


def guarded(ident,clocked=False):
    # Validate before interpolating this one package literal into the guest command.
    command(ident)
    if not clocked:
        pkg=ident.replace('.','[.]')
        return ("while dumpsys input | grep -E 'name=.Window[{][0-9A-Fa-f]+ u0 "+pkg+
                "/[A-Za-z0-9_.$]+[}]., displayId=0, .*hasFocus=true,' >/dev/null; "
                "do printf Y; sleep 0.08; done")
    # One dumpsys per ACK. Keep the snapshot in the guest, parse it with
    # shell builtins, and check the dumpsys exit code (not just a pipe's
    # last command). Split only on LF, never expand glob characters.
    return """set -f
export LC_ALL=C
start="'Window{"
end="}', displayId=0,"
IFS='
'
while :; do
    dump=$(dumpsys input) || exit 1
    [ "${#dump}" -le 262144 ] || exit 1
    hit=
    for row in $dump; do
        case "$row" in *name=*", displayId=0,"*' hasFocus=true,'*) ;; *) continue;; esac
        [ -z "$hit" ] || exit 1
        text=${row#*name=}
        case "$text" in "$start"*"$end"*' hasFocus=true,'*) ;; *) exit 1;; esac
        win=${text#"$start"}
        win=${win%%"$end"*}
        id=${win%% *}
        case "$id" in ''|*[!A-Fa-f0-9]*) exit 1;; esac
        case "$win" in "$id u0 @APP@/"*) ;; *) exit 1;; esac
        act=${win#*/}
        case "$act" in ''|*[!A-Za-z0-9_.$]*) exit 1;; esac
        hit=Y
    done
    [ "$hit" = Y ] || exit 1
    echo -n Y
    IFS= read -r ack && [ -z "$ack" ] || exit 1
done""".replace('@APP@',ident)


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


def manual_gesture(job,op,points,authorize):
    """One operation in the established KVM viewer. Never retry on an ambiguous result."""
    _require(job.live.fast_manual and job.live.sdk_gesture is True and job.accel=='kvm',
             'sdk_control')
    _require(op in ('tap','swipe','back') and len(points)=={'tap':2,'swipe':4,'back':0}[op]
             and all(type(n) is int and 0<=n<(720,1560)[i%2] for i,n in enumerate(points)),
             'stream_bounds')
    port,token=connect_info(job)
    binary=shutil.which('node',path='/usr/local/bin:/usr/bin:/bin')
    helper=Path(__file__).resolve().with_name('sdk_gesture.cjs')
    _require(binary and helper.is_file() and helper.resolve()==helper,'sdk_control')
    packet=json.dumps(dict(port=port,token=token,op=op,points=points)).encode()+b'\n'

    def owner():
        job.check_time()
        _require(_owns_all((job.emu,(*job.ports,port)),(job.server,(job.private,))),'sdk_owner')
    owner()
    if not authorize():
        return False
    try:
        proc=subprocess.run([binary,helper],cwd=job.home,env=job.env,input=packet,
                            stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                            start_new_session=True,timeout=4,umask=0o077)
    except (OSError,subprocess.TimeoutExpired):
        raise _Stop('sdk_input_unconfirmed') from None
    owner()
    _require(proc.returncode==0 and proc.stdout==b'ok\n','sdk_input_unconfirmed')
    # RPC admission is NOT a device ACK. Live still checks foreground, drops
    # all outstanding frames and waits for a new post-action delivery.
    return True


def motion_session(job):
    live=job.live
    return (live is not None and live.sdk is True and type(live.fps) is int
            and 4<=live.fps<=24 and job.accel=='kvm')


def capture_png(job,timeout):
    """One full-size SDK PNG, before starting the video feed. No guest screencap."""
    _require(motion_session(job) and job.capture is not None,'sdk_capture')
    port,token=connect_info(job)
    def verify():
        job.check_time()
        _require(_owns(job.server,(job.private,)) and _owns(job.emu,job.ports)
                 and _owns(job.emu,(port,)),'sdk_owner')
    verify()
    binary=shutil.which('node',path='/usr/local/bin:/usr/bin:/bin')
    _require(binary,'sdk_node')
    helper=Path(__file__).resolve().with_name('cast_sdk.cjs')
    request=json.dumps(dict(port=port,token=token,fps=0)).encode()+b'\nframe\n'
    try:
        proc=subprocess.run([binary,helper],cwd=job.home,env=job.env,input=request,
                            stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                            start_new_session=True,timeout=min(10,timeout))
    except subprocess.TimeoutExpired:
        raise _Stop('sdk_capture_timeout') from None
    verify()
    _require(proc.returncode==0 and proc.stdout.endswith(b'CLV1') and
             4<len(proc.stdout)<=4*1024**2+4,'sdk_capture')
    return proc.stdout[:-4]


def pump(job,stop,publish,*,on_error=None):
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
        # The focus clock and the SDK transport are independent. A manual
        # pull session still sends fps=0 and requests exactly one real PNG.
        clocked=bool(fps) or job.live.fast_manual
        batch=Buffer(fps or 1)
        config=json.dumps(dict(port=port,token=token,fps=fps)).encode()+b'\n'
        target=[job.adb_bin,'-H','127.0.0.1','-P',str(job.private),'-s',job.serial]
        if clocked:
            job.check_time()
            probe=guarded(job.app,True)
            guard=subprocess.Popen([*target,'shell','-T',probe],bufsize=0,
                env=job.env,cwd=job.home,stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,start_new_session=True,umask=0o077)
        else:
            guard=job.spawn([*target,'exec-out',guarded(job.app)],subprocess.PIPE)
        decoder=Decoder()
        with selectors.DefaultSelector() as reader:
            reader.register(guard.stdout,selectors.EVENT_READ)
            reader.register(node.stdout,selectors.EVENT_READ)
            waiting=visible=False
            deadline=time.monotonic()+15
            next_probe=time.monotonic()+.08
            ack=False
            while not stop.is_set():
                job.check_time()
                _require(time.monotonic()<deadline,'sdk_stalled')
                # Pace on the host instead of starting toybox sleep each time.
                # Continue draining the SDK pipe while the guard cools down.
                now=time.monotonic()
                if ack and now>=next_probe:
                    try:
                        _require(guard.stdin.write(b'\n')==1,'stream_focus_lost')
                    except OSError:
                        raise _Stop('stream_focus_lost') from None
                    next_probe=now+.08
                    ack=False
                for key,_ in reader.select(max(0,next_probe-now) if ack else .2):
                    if key.fileobj is guard.stdout:
                        # Only an independent, subsequent focus check releases a frame.
                        pulse=os.read(guard.stdout.fileno(),1024)
                        ok=(not ack and pulse==b'Y') if clocked else pulse and not pulse.strip(b'Y')
                        _require(ok,'stream_focus_lost')
                        ack=clocked
                        _require(_owns_all((job.emu,(*job.ports,port)),
                                           (job.server,(job.private,))),'sdk_owner')
                        if not batch.armed:
                            # Do not subscribe or let a buffered SDK observation
                            # cross the very first positive foreground check.
                            node.stdin.write(config)
                            node.stdin.flush()
                        for png,size,arrived in batch.confirm(time.monotonic()):
                            if visible or _has_content(png):
                                visible=True
                                publish(png,size,arrived=arrived)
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
                            arrived=time.monotonic()
                            batch.add((*frame,arrived),arrived)
                            waiting=False
    except Exception as exc:
        if on_error is not None:
            on_error(exc)
        raise
    finally:
        if guard is not None:
            if guard.stdin is not None:
                try:
                    guard.stdin.close()  # EOF stops the single-flight probe loop.
                except OSError:
                    pass
            guard.stdout.close()
            if not _terminate(guard):
                _unclean(job,'focus_process')
        if not _terminate(node):
            _unclean(job,'sdk_reader')
        node.stdout.close()
        node.stdin.close()
