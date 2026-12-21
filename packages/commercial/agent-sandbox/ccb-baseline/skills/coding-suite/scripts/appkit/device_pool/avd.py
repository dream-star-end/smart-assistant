"""Linux, developer-owned AOSP templates only. Never attach to an existing AVD.

The dispatcher must pin and verify the APK (signature, package, digest), provide
an empty private work directory and hold the slot lease until cleanup finishes.
Use a dedicated, network-isolated node; this is not a security sandbox.
"""
import os
from pathlib import Path
import re
import selectors
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time


class _Stop(Exception):
    def __init__(self, code, state='blocked'):
        self.code, self.state = code, state


def _require(ok, code='avd_configuration'):
    if not ok:
        raise _Stop(code)


def _template(home, sdk, avds, name):
    # Reconstruct only a blank hardware profile. No source .ini paths, writable
    # disks, accounts, keys, snapshots, proxies or custom boot flags are copied.
    source = avds/(name+'.avd')/'config.ini'
    _require(source.is_file() and source.resolve()==source and source.stat().st_size<=65536,
             'avd_template_missing')
    params = {}
    for line in source.read_text(encoding='utf-8').splitlines():
        key, sep, value = line.partition('=')
        if sep:
            params[key.strip()] = value.strip()
    image = params.get('image.sysdir.1','').rstrip('/')
    match = re.fullmatch(r'system-images/(android-[0-9]{2})/default/(x86|x86_64)',image)
    _require(match and (sdk/image/'system.img').is_file()
             and (sdk/image).resolve()==sdk/image, 'avd_image_missing')
    target, abi = match.groups()
    dims = [int(params.get(k,d)) for k,d in (
        ('hw.lcd.width','480'),('hw.lcd.height','800'),('hw.lcd.density','240'))]
    w,h,dpi = dims
    _require(240<=w<=2160 and 240<=h<=3840 and 120<=dpi<=640)
    folder = home/'.android'/'avd'/(name+'.avd')
    folder.mkdir(parents=True,mode=0o700)
    (folder.parent/(name+'.ini')).write_text(
        f'avd.ini.encoding=UTF-8\npath={folder}\ntarget={target}\n',encoding='utf-8')
    (folder/'config.ini').write_text(f"""avd.ini.encoding=UTF-8
AvdId={name}
avd.ini.displayname={name}
target={target}
abi.type={abi}
image.sysdir.1={image}/
hw.cpu.arch={abi}
hw.cpu.ncore=2
hw.ramSize=1024
hw.gpu.enabled=yes
hw.gpu.mode=swiftshader
hw.lcd.density={dpi}
hw.lcd.width={w}
hw.lcd.height={h}
hw.initialOrientation=Portrait
hw.keyboard=yes
hw.audioInput=no
hw.audioOutput=no
hw.camera.back=none
hw.camera.front=none
hw.sdCard=no
hw.mainKeys=no
hw.dPad=no
disk.dataPartition.size=1024M
disk.cachePartition.size=64M
vm.heapSize=128
skin.dynamic=yes
skin.name={w}x{h}
skin.path=_no_skin
showDeviceFrame=no
tag.display=Default
tag.id=default
PlayStore.enabled=false
""",encoding='utf-8')
    return target.split('-')[1],abi


def _listeners(ports):
    # Linux kernel socket inode -> process ownership; do not send any probe to
    # an unknown listener, even if it uses the expected local serial.
    found = {}
    for file, loopback in [('tcp','0100007F'),('tcp6','00000000000000000000000001000000')]:
        path = Path('/proc/net')/file
        if file=='tcp6' and not path.exists():
            continue
        for row in path.read_text().splitlines()[1:]:
            fields = row.split()
            if fields[3] != '0A':
                continue
            addr, raw = fields[1].split(':')
            port = int(raw,16)
            if port in ports:
                _require(addr in (loopback,'0000000000000000FFFF00000100007F'),'avd_port_busy')
                found.setdefault(port,set()).add('socket:['+fields[9]+']')
    return found


def _check_kvm_api():
    # Linux KVM_GET_API_VERSION. A visible device node alone is not access.
    import fcntl
    try:
        fd=os.open('/dev/kvm',os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            _require(stat.S_ISCHR(os.fstat(fd).st_mode) and fcntl.ioctl(fd,0xAE00,0)==12,
                     'kvm_unavailable')
        finally:
            os.close(fd)
    except OSError:
        raise _Stop('kvm_unavailable') from None


def _owned_fds(proc):
    owned = set()
    for fd in Path('/proc',str(proc.pid),'fd').iterdir():
        try:
            owned.add(os.readlink(fd))
        except FileNotFoundError:
            pass
    return owned


def _check_kvm_active(proc):
    # A successful host probe does not prove that this instance is accelerated.
    _require(proc.poll() is None,'avd_process_exited')
    try:
        fds=_owned_fds(proc)
    except OSError:
        raise _Stop('kvm_unconfirmed') from None
    _require(any(fd in ('anon_inode:kvm-vm','anon_inode:[kvm-vm]') for fd in fds)
             and any(re.fullmatch(r'anon_inode:(?:kvm-vcpu(?::[0-9]+)?|\[kvm-vcpu(?::[0-9]+)?\])',fd)
                     for fd in fds), 'kvm_unconfirmed')


def _owns_all(*bindings):
    # Read the listener table once per probe, never cache between probes.
    # A socket belonging to the other process is still a mismatch.
    ports=tuple(p for _,group in bindings for p in group)
    for proc,_ in bindings:
        _require(proc.poll() is None,'avd_process_exited')
    listeners=_listeners(ports)
    if len(listeners)!=len(ports):
        return False
    for proc,group in bindings:
        owned=_owned_fds(proc)
        _require(all(listeners[p].issubset(owned) for p in group),'avd_port_busy')
    return True


def _owns(proc, ports):
    return _owns_all((proc,ports))


def _has_content(png):
    from frame_pixels import BadFrame, has_content
    try:
        return has_content(png)
    except BadFrame:
        raise _Stop('avd_capture_format') from None


def _unused_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        return sock.getsockname()[1]


def _unclean(job,stage):
    # Fixed, non-identifying check names only. Preserve the first failure.
    job.clean=False
    if not getattr(job,'cleanup_issue',None):
        job.cleanup_issue=stage


def _terminate(proc):
    # Only signal our still-owned process group. If the leader disappeared,
    # quarantine on any ambiguity instead of signalling a possibly reused pid.
    try:
        if proc.poll() is None:
            try:
                _require(os.getpgid(proc.pid)==proc.pid,'avd_cleanup')
                os.killpg(proc.pid,signal.SIGTERM)
                try:
                    proc.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid,signal.SIGKILL)
                    proc.wait(timeout=3)
            except ProcessLookupError:
                # EOF can end the leader between poll and getpgid/killpg.
                # Reap that exact child; the group still has to disappear.
                proc.wait(timeout=1)
        # A child may still be exiting when the group leader is reaped.
        # Observe briefly; never send a real signal after losing the leader.
        for _ in range(20):
            try:
                os.killpg(proc.pid,0)
            except ProcessLookupError:
                return True
            time.sleep(.05)
        return False
    except (OSError,subprocess.SubprocessError,_Stop):
        return False


class _Job:
    def __init__(self, slot, apk, app, timeout, cancel):
        self.name, self.port, self.accel = slot['avd'], slot['port'], slot['accel']
        _require(slot['kind']=='android-avd' and type(self.port) is int
                 and 5554<=self.port<=5584 and self.port%2==0
                 and self.accel in ('auto','off','kvm') and type(timeout) is int and 1<=timeout<=1800
                 and re.fullmatch(r'[A-Za-z0-9_][a-zA-Z0-9_.-]{0,63}',self.name)
                 and re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+',app)
                 and len(app)<=200 and apk.is_absolute() and apk.resolve()==apk
                 and apk.suffix=='.apk' and apk.is_file())
        self.apk, self.app = apk, app
        self.serial = 'emulator-'+str(self.port)
        self.ports = (self.port,self.port+1)
        self.deadline = time.monotonic()+timeout
        self.cancel = cancel
        self.children = []
        self.clean = True
        self.late_launch=False
        self.checks = []
        self.on_stage = None
        self.stage = 'preflight'

    def check_time(self):
        _require(not self.cancel.is_set(),'cancelled')
        _require(time.monotonic()<self.deadline,'timeout')

    def advance(self, stage):
        self.check_time()
        self.checks.append(dict(id=self.stage,passed=True))
        self.stage = stage
        if self.on_stage is not None:
            self.on_stage(stage)

    def spawn(self, args, output=subprocess.DEVNULL):
        self.check_time()
        return subprocess.Popen(args,env=self.env,cwd=self.home,stdin=subprocess.DEVNULL,
                                stdout=output,stderr=subprocess.DEVNULL,start_new_session=True,umask=0o077)

    def adb(self, args, timeout=20, optional=False, binary=False):
        _require(_owns_all((self.server,(self.private,)),(self.emu,self.ports)),'avd_owner_lost')
        cmd = [self.adb_bin,'-H','127.0.0.1','-P',str(self.private),'-s',self.serial,*args]
        proc = self.spawn(cmd,subprocess.PIPE)
        data = bytearray()
        stop = min(self.deadline,time.monotonic()+timeout)
        try:
            with selectors.DefaultSelector() as stream:
                stream.register(proc.stdout,selectors.EVENT_READ)
                while True:
                    self.check_time()
                    if time.monotonic()>=stop:
                        if optional:
                            return ''
                        raise _Stop('avd_command_timeout')
                    if not stream.select(.2):
                        continue
                    block = os.read(proc.stdout.fileno(),65536)
                    if not block:
                        break
                    data.extend(block)
                    _require(len(data)<=4*1024**2,'avd_response_limit')
            status = proc.wait(timeout=1)
            if status and optional:
                return ''
            _require(not status,'avd_command_failed')
            if binary:
                return bytes(data)
            return bytes(data).decode('utf-8','replace').strip()
        finally:
            proc.stdout.close()
            if proc.poll() is None and not _terminate(proc):
                _unclean(self,'adb_command')

    def wait_for(self, fn):
        while True:
            self.check_time()
            if fn():
                return
            self.cancel.wait(min(1,max(0,self.deadline-time.monotonic())))

    def assert_target(self):
        _require(self.adb(['emu','avd','name']).splitlines()==[self.name,'OK'],'avd_identity')
        _require(self.adb(['shell','getprop','sys.boot_completed'],timeout=20)=='1','avd_not_ready')
        _require(self.adb(['shell','am','get-current-user'])=='0','avd_user_mismatch')

    def wait_for_desktop(self):
        # boot_completed precedes the first usable window on a cold AOSP boot.
        # Observe only: never unlock, dismiss dialogs, or repeat the launch.
        stop=min(self.deadline,time.monotonic()+45)
        previous=None
        for _ in range(16):
            self.check_time()
            left=stop-time.monotonic()
            if left<=0:
                break
            windows=self.adb(['shell','dumpsys','window'],timeout=min(12,left),optional=True)
            focus=re.findall(r'^\s*mCurrentFocus=Window\{([a-fA-F0-9]+ u0 [A-Za-z0-9_.]+/[A-Za-z0-9_.$]+)\}\s*$',
                             windows,re.M)
            current=focus[0] if len(focus)==1 and 'mDisplayEnabled=false' not in windows else None
            self.check_time()
            if time.monotonic()>=stop:
                break
            if current and current==previous:
                return current.split(' ',2)[2].split('/',1)[0]
            previous=current
            self.cancel.wait(max(0,min(2,stop-time.monotonic())))
        self.check_time()
        raise _Stop('avd_window_not_ready')

    def verify_late_launch(self, comp):
        # ActivityManager's internal -W deadline can expire before the first
        # draw. Never launch again. Require an independent, stable OS proof.
        cls=comp.split('/',1)[1]
        if cls.startswith('.'):
            cls=self.app+cls
        component=re.escape(self.app)+'/('+re.escape(cls)
        if cls.startswith(self.app+'.'):
            component+='|'+re.escape(cls[len(self.app):])
        component+=')'
        resumed=re.compile(r'^\s*mResumedActivity[:=]\s*ActivityRecord\{[0-9a-fA-F]+ u0 '+component+r' t\d+[^}]*\}\s*$',re.M)
        focus=re.compile(r'^\s*mCurrentFocus=Window\{[0-9a-fA-F]+ u0 '+component+r'\}\s*$',re.M)
        stop=min(self.deadline,time.monotonic()+40)
        previous=None
        def observe(args):
            self.check_time()
            remaining=stop-time.monotonic()
            if remaining<=0:
                raise _Stop('launch_timeout','failed')
            return self.adb(['shell',*args],timeout=min(remaining,10),optional=True)
        for _ in range(10):
            activities=observe(['dumpsys','activity','activities'])
            current=None
            if (len(re.findall(r'^\s*mResumedActivity[:=]',activities,re.M))==1
                    and resumed.search(activities)):
                windows=observe(['dumpsys','window'])
                if len(re.findall(r'^\s*mCurrentFocus=',windows,re.M))==1 and focus.search(windows):
                    pid=observe(['pidof',self.app])
                    if re.fullmatch(r'[1-9]\d*',pid):
                        current=pid
            self.check_time()
            if time.monotonic()>=stop:
                break
            if current and current==previous:
                self.late_launch=True
                return
            previous=current
            self.cancel.wait(min(1,max(0,stop-time.monotonic())))
        self.check_time()
        raise _Stop('launch_timeout','failed')

    def start(self, home):
        self.home = home
        sdk = Path(os.environ.get('ANDROID_HOME',''))
        avds = Path(os.environ.get('ANDROID_AVD_HOME',''))
        emulator = sdk/'emulator'/'emulator'
        self.adb_bin = sdk/'platform-tools'/'adb'
        _require(not any(c in str(home) for c in ('\r','\n')), 'avd_configuration')
        _require(sdk.is_absolute() and avds.is_absolute() and sdk.resolve()==sdk and avds.resolve()==avds
                 and all(p.is_file() and os.access(p,os.X_OK) for p in (emulator,self.adb_bin)),
                 'avd_sdk_missing')
        api,abi=_template(home,sdk,avds,self.name)
        self.api=int(api)
        tmp=home/'tmp'
        tmp.mkdir(mode=0o700)
        self.private = _unused_port()
        _require(self.private not in self.ports and not _listeners((*self.ports,self.private)),
                 'avd_port_busy')
        self.env = dict(HOME=str(home),ANDROID_HOME=str(sdk),ANDROID_SDK_ROOT=str(sdk),
                        ANDROID_EMULATOR_HOME=str(home/'.android'),ANDROID_AVD_HOME=str(home/'.android/avd'),
                        ANDROID_USER_HOME=str(home/'.android'),ANDROID_ADB_SERVER_PORT=str(self.private),
                        TMPDIR=str(tmp),XDG_RUNTIME_DIR=str(tmp),LANG='C.UTF-8',ADB_MDNS_AUTO_CONNECT='0',
                        ADB_LOCAL_TRANSPORT_MAX_PORT='1',ANDROID_EMULATOR_USE_SYSTEM_LIBS='0',
                        ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL='2',PATH=str(sdk/'platform-tools')+':/usr/bin:/bin')
        if self.accel=='off':
            # Unsupported software emulation is an explicit per-node opt-in.
            _require(os.environ.get('ANDROID_I_WANT_MY_TCG')=='yes','avd_tcg_opt_in')
            self.env['ANDROID_I_WANT_MY_TCG']='yes'
        if self.accel=='kvm':
            self.advance('kvm_api')
            _check_kvm_api()
        self.advance('adb_server')
        self.server=self.spawn([self.adb_bin,'-P',str(self.private),
                                '--one-device',self.serial,'server','nodaemon'])
        self.children.append(self.server)
        self.wait_for(lambda:_owns(self.server,(self.private,)))
        self.advance('avd_boot')
        sdk_stream=self.live is not None and self.live.sdk
        stream_args=[]
        if sdk_stream:
            self.sdk_port=_unused_port()
            _require(self.sdk_port not in (*self.ports,self.private)
                     and not _listeners((self.sdk_port,)),'avd_port_busy')
            stream_args=['-grpc-use-token','-grpc',str(self.sdk_port)]
        self.emu=self.spawn([emulator,*stream_args,'-avd',self.name,'-ports',f'{self.port},{self.port+1}',
                             '-read-only','-no-snapshot','-no-window','-no-audio','-no-boot-anim',
                             '-no-metrics','-gpu','swiftshader','-feature','-Vulkan',
                             '-feature','-NetsimWebUi','-feature','-NetsimCliUi','-feature','-WiFiPacketStream',
                             '-accel','on' if self.accel=='kvm' else self.accel,'-cores','2','-memory','1024'])
        self.children.append(self.emu)
        self.wait_for(lambda:_owns(self.emu,self.ports))
        if sdk_stream:
            from cast_sdk import connect_info
            self.wait_for(lambda:_owns(self.emu,(self.sdk_port,)))
            connect_info(self)  # Fail before APK installation if SDK auth is unavailable.
        self.wait_for(lambda:self.adb(['get-state'],timeout=8,optional=True)=='device')
        self.wait_for(lambda:self.adb(['shell','getprop','sys.boot_completed'],timeout=20,optional=True)=='1')
        self.assert_target()
        for key,expected in (('ro.kernel.qemu','1'),('ro.build.version.sdk',api),('ro.product.cpu.abi',abi)):
            _require(self.adb(['shell','getprop',key])==expected,'avd_image_mismatch')
        if self.accel=='kvm':
            self.advance('kvm_active')
            _check_kvm_active(self.emu)
        self.advance('install')
        packages = self.adb(['shell','cmd','package','list','packages','-u']).splitlines()
        _require('package:android' in packages and all(re.fullmatch(r'package:\S+',p) for p in packages)
                 and 'package:'+self.app not in packages,'avd_dirty')
        status = self.adb(['install','--streaming','-R','--user','0',str(self.apk)],timeout=120)
        _require(status.splitlines()[-1:]==['Success'] and 'Failure' not in status,'avd_install_failed')
        self.advance('launch')
        prior=self.wait_for_desktop()
        self.assert_target()
        intent = ['--user','0','-a','android.intent.action.MAIN','-c','android.intent.category.LAUNCHER']
        comp = self.adb(['shell','cmd','package','resolve-activity','--components',*intent,'-p',self.app])
        _require(re.fullmatch(re.escape(self.app)+r'/\.?[A-Za-z_][A-Za-z0-9_.]*',comp),'avd_no_launcher')
        launched = self.adb(['shell','am','start','-W',*intent,'-n',comp],timeout=55)
        states=[line for line in launched.splitlines() if line.startswith('Status:')]
        if states==['Status: timeout'] and 'Error:' not in launched:
            if prior==self.app or 'Warning:' in launched:
                raise _Stop('launch_timeout','failed')
            self.verify_late_launch(comp)
        elif states!=['Status: ok'] or 'Error:' in launched:
            raise _Stop('launch_unconfirmed','failed')
        self.advance('foreground')
        self.cancel.wait(2)
        self.assert_target()
        first=self.verify_foreground()
        if self.capture is not None:
            self.advance('capture')
            from first_frame import capture
            capture(self,first)
        if self.live is not None:
            _require(self.accel=='kvm','kvm_required')
            from cast_session import Live
            Live(self,self.live).run()
        self.advance('cleanup')

    def verify_foreground(self):
        from first_frame import focused
        windows=self.adb(['shell','dumpsys','window'],timeout=30)
        token,state=focused(windows,self.app)
        processes=self.adb(['shell','pidof',self.app])
        if not re.fullmatch(r'[1-9]\d*',processes):
            raise _Stop('foreground_unconfirmed','failed')
        return processes,token,state

    def verify_live_foreground(self):
        # One fixed shell request, still checking the exit status of both
        # commands. A missing / repeated separator or multiple PIDs is unsafe.
        from first_frame import focused
        if len(self.app)>200 or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+',self.app):
            raise _Stop('foreground_unconfirmed','failed')
        command="dumpsys window && printf '\\nCLARVY_PID\\n' && pidof "+self.app
        fields=self.adb(['shell','-T',command],timeout=20).split('\nCLARVY_PID\n')
        if len(fields)!=2 or not re.fullmatch(r'[1-9][0-9]*',fields[1]):
            raise _Stop('foreground_unconfirmed','failed')
        token,state=focused(fields[0],self.app)
        return fields[1],token,state

    def close(self):
        for process in reversed(self.children):
            if not _terminate(process):
                _unclean(self,'adb_server_exit' if process is self.server else 'avd_exit')
        if self.children:
            try:
                if _listeners((*self.ports,self.private,getattr(self,'sdk_port',None))):
                    _unclean(self,'private_listeners')
            except (OSError,_Stop,ValueError,IndexError):
                _unclean(self,'private_listeners')
        return self.clean


def run_avd(slot:dict, apk:Path, app:str, timeout:int, cancel:threading.Event, work:Path, capture=None, live=None, *, on_stage=None)->tuple[dict,bool]:
    """Caller owns the slot + approved APK. Never return paths, identifiers or logs."""
    job=None
    clean=True
    checks=[]
    state,code='blocked','avd_configuration'
    try:
        _require(sys.platform=='linux','avd_linux_required')
        _require(work.is_absolute() and work.resolve()==work and work.is_dir() and not any(work.iterdir()))
        job=_Job(slot,apk,app,timeout,cancel)
        job.on_stage=on_stage
        job.capture=capture
        job.live=live
        checks=job.checks
        with tempfile.TemporaryDirectory(dir=work) as temp:
            try:
                job.start(Path(temp))
                state,code='passed','ok'
            finally:
                clean=job.close()
    except _Stop as exc:
        state,code=exc.state,exc.code
    except (OSError,ValueError,TypeError,KeyError,IndexError,subprocess.SubprocessError):
        state,code='blocked','avd_runtime'
    if job and job.stage!='cleanup':
        checks.append(dict(id=job.stage,passed=False))
    if job:
        try:
            if any(work.iterdir()):
                _unclean(job,'scratch')
        except OSError:
            _unclean(job,'scratch')
        clean=clean and job.clean
    if not clean:
        # Preserve the first failure; dispatcher records cleanupCode separately.
        if state=='passed':
            code='cleanup_unconfirmed'
        state='blocked'
    checks.append(dict(id='cleanup',passed=clean))
    report=dict(state=state,code=code,checks=checks)
    if not clean and job and getattr(job,'cleanup_issue',None):
        report['cleanupIssue']=job.cleanup_issue
    if job and job.late_launch:
        report['lateLaunchVerified']=True
    if job and getattr(job,'first_frame',None):
        report['firstFrame']=job.first_frame
    return report,clean
