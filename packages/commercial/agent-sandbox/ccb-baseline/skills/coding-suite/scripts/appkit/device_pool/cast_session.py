"""Single-use KVM viewing session with bounded manual and reviewed AI inputs."""
import base64
from collections import deque
from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import re
import shlex
import threading
import time

from avd import _Stop, _require, _check_kvm_active
from autopilot import load_plan, describe, run_plan, PlanError
from explorer import Scope, explore, load_scope
from cast_bridge import PrivateServer, endpoint
from cast_frames import pump

_TEXT_FORBIDDEN=re.compile(r'[\x00-\x08\x0b-\x1f\x7f]')
_ALLOWED_KEYS=frozenset(('home','enter','backspace','relaunch'))


def _type_text(job,value):
    lines=value.split('\n')
    for idx,part in enumerate(lines):
        if part:
            if all(0x20<=ord(ch)<=0x7e for ch in part):
                job.adb(['shell','input','text',shlex.quote(part.replace(' ','%s'))])
            else:
                b64=base64.b64encode(part.encode('utf-8')).decode('ascii')
                out=job.adb(['shell','am','broadcast','-a','ADB_INPUT_B64','--es','msg',b64],optional=True)
                if 'result=-1' not in out:
                    job.adb(['shell','input','text',shlex.quote(part.replace(' ','%s'))],optional=True)
        if idx<len(lines)-1:
            job.adb(['shell','input','keyevent','KEYCODE_ENTER'])


def _launch_app(job):
    intent=['--user','0','-a','android.intent.action.MAIN','-c','android.intent.category.LAUNCHER']
    comp=job.adb(['shell','cmd','package','resolve-activity','--components',*intent,'-p',job.app])
    _require(re.fullmatch(re.escape(job.app)+r'/\.?[A-Za-z_][A-Za-z0-9_.]*',comp),'avd_no_launcher')
    launched=job.adb(['shell','am','start','-W',*intent,'-n',comp],timeout=20)
    states=[line for line in launched.splitlines() if line.startswith('Status:')]
    _require(states==['Status: ok'] and 'Error:' not in launched,'launch_unconfirmed')


@dataclass(frozen=True)
class Options:
    folder: Path
    duration: int
    control: bool
    plan: tuple | Scope
    digest: str
    sdk: bool=False
    fps: int=0
    low_latency: bool=False
    sdk_gesture: bool=False

    @property
    def fast_manual(self):
        # Explicit node setting, not a browser/plan controlled switch.
        return (self.low_latency is True and self.sdk and self.control
                and not self.plan and self.fps==0)


def configure(opt,slots):
    folder=getattr(opt,'live_dir',None)
    sdk=getattr(opt,'sdk_stream',False)
    plan=getattr(opt,'plan',None)
    digest=getattr(opt,'plan_digest',None)
    duration=getattr(opt,'live_seconds',None)
    control=getattr(opt,'allow_control',False)
    fps=getattr(opt,'stream_fps',None)
    explore=getattr(opt,'explore',False)
    if fps is not None and (not sdk or type(fps) is not int or not 4<=fps<=24):
        raise ValueError('invalid stream rate')
    if explore and (not plan or control):
        raise ValueError('exclusive exploration only')
    if folder is None:
        if any(x is not None for x in (plan,digest,duration)) or control or sdk:
            raise ValueError('need live session')
        return None
    if (not opt.require_kvm or len(slots)!=1 or slots[0]['kind']!='android-avd'
            or slots[0]['accel']!='kvm' or opt.parallel!=1 or not opt.isolated
            or not opt.allow_install or not opt.apk or not opt.digest
            or duration is not None and not 15<=duration<=600
            or os.path.lexists(endpoint(folder)) or any(folder.iterdir())
            or (plan is None)!=(digest is None)):
        raise ValueError('live configuration')
    parsed=()
    if plan is not None:
        if (not plan.is_absolute() or plan.resolve()!=plan or not plan.is_file()
                or not re.fullmatch('[0-9a-f]{64}',digest)):
            raise ValueError('plan file')
        with plan.open('rb') as file:
            raw=file.read(8193)
        if hashlib.sha256(raw).hexdigest()!=digest:
            raise ValueError('plan changed')
        parsed=(load_scope if explore else load_plan)(raw,opt.digest)
    return Options(folder,duration or 180,control,parsed,digest or '',sdk,fps or 0)


def coordinates(args,size):
    w,h=size
    return len(args) in (2,4) and all(type(n) is int and 0<=n<(w if i%2==0 else h)
                                     for i,n in enumerate(args))


def video_cursor(frames,after):
    # Under pressure keep two release groups, not just two images.
    # Don't sacrifice a few uneven focus batches for a small time saving.
    if len(frames)<3 or frames[-1][0]-after<=2:
        return after
    pending=frames[-1][0]-max(after,frames[0][0]-1)
    prev=None
    groups=0
    for i,at,_ in reversed(frames):
        if i<=after:
            break
        if prev is None or prev-at>.025:
            groups+=1
            if groups>2:
                # Three releases within three 24 Hz ticks, or at least
                # a third of the maximum one-second queue left unread.
                if frames[-1][1]-at<=.125 or pending>=8:
                    return i
                break
        prev=at
    return after


def video_due(history,seq):
    """Earliest send time for one confirmed frame in a burst.

    Reconstruct only the contiguous batch around seq. A 24 fps source
    can't produce arrivals <25 ms apart in steady state. Distribute a
    bounded delay across that batch, not the whole session.
    """
    start=prev=None
    count=index=0
    for i,at,_ in history:
        if prev is None or at-prev>.025:
            if index:
                break
            start=at
            count=0
        count+=1
        if i==seq:
            index=count
        prev=at
    if not index:
        return 0
    if count==1:
        return start
    # First frame immediately. At most 225 ms over the 24 fps clock;
    # never wait beyond 600 ms from release, well inside the 850 ms TTL.
    step=min(.105,1/24+.225/(count-1),.6/(count-1))
    return start+(index-1)*step


class Live:
    def __init__(self,job,options):
        self.job=job
        self.opt=options
        self.scope=options.plan if isinstance(options.plan,Scope) else None
        self.lock=threading.Condition()
        self.stop=threading.Event()
        self.deadline=min(job.deadline-2,time.monotonic()+options.duration)
        self.history=deque(maxlen=64)
        # Three seconds at 24 fps plus one in-flight release group.
        self.verified=deque(maxlen=96)
        self.sent=deque(maxlen=96)
        self.action_end=None
        self.frames=deque()
        self.buffered=0
        self.shown_frames=set()
        self.state='waiting'
        self.code='waiting'
        self.seq=self.step=self.delivered=self.actions=0
        self.shown=0
        self.frame=b''
        self.size=None
        self.pending=None
        self.busy=False
        self.fence=None
        self.error=None
        self.last_seen=None

    def publish(self,png,size,*,arrived=None):
        with self.lock:
            if self.stop.is_set():
                return
            _require(not self.size or size==self.size,'stream_resized')
            if arrived is not None and self.action_end is not None and arrived<=self.action_end:
                return  # A delayed SDK batch from before a verified input.
            self.seq+=1
            self.size=size
            self.frame=png
            if self.fence is not None:
                # Keep manual controls locked until a post-action frame is
                # actually requested. A frame in transit can predate the tap.
                if self.seq<=self.fence:
                    return
            now=time.monotonic()
            self.history.append((self.seq,now,hashlib.sha256(png).digest()))
            if arrived is not None and 0<=now-arrived<=6:
                self.verified.append((self.seq,arrived,now))
            if self.opt.fps:
                self.frames.append((self.seq,now,png))
                self.buffered+=len(png)
                while (len(self.frames)>self.opt.fps or self.buffered>12*1024**2
                       or now-self.frames[0][1]>1):
                    self.buffered-=len(self.frames.popleft()[2])
            if self.state=='waiting':
                self.state,self.code='live','ok'
            self.lock.notify_all()

    def discard(self):
        self.frames.clear()
        self.buffered=0
        self.history.clear()
        self.verified.clear()
        self.sent.clear()
        self.shown_frames.clear()

    def fail(self,exc):
        with self.lock:
            self.frame=b''
            self.discard()
            self.error=exc
            self.stop.set()
            self.lock.notify_all()

    def reader_failed(self,exc):
        # Revoke reads before waiting for the guard/SDK process groups.
        with self.lock:
            if not self.stop.is_set():
                self.fail(exc if isinstance(exc,_Stop) else _Stop('stream_error'))

    def read_frames(self):
        try:
            reader=pump
            if self.opt.sdk:
                from cast_sdk import pump as reader
            reader(self.job,self.stop,self.publish,on_error=self.reader_failed)
        except Exception as exc:
            self.reader_failed(exc)

    def valid(self,seq):
        now=time.monotonic()
        return (type(seq) is int and seq in self.shown_frames and self.history and
                any(i==seq and now-at<6 and tag==self.history[-1][2] for i,at,tag in self.history))

    def valid_live(self,seq):
        now=time.monotonic()
        return (type(seq) is int and seq in self.shown_frames and self.history and
                any(i==seq and now-at<6 for i,at,_ in self.history))

    def timing(self,now):
        # One monotonic worker clock, SDK pipe ingress to approval and
        # sender fetch. No claims about the guest or browser clock.
        def average(history):
            samples=[end-start for _,start,end in history if 0<=now-end<3]
            return round(1000*sum(samples)/len(samples)) if samples else None
        return dict(verificationMs=average(self.verified),
                    toSenderMs=average(self.sent))

    def request(self,route,data,*,video=False):
        with self.lock:
            if self.stop.is_set() or time.monotonic()>=self.deadline or type(data) is not dict:
                return 410,0,{}
            if route=='/status' and not data:
                # Only aggregate already-verified PNGs. Neither hashes nor
                # frame identifiers are exposed by this diagnostic.
                now=time.monotonic()
                recent=[tag for _,at,tag in self.history if 0<=now-at<2]
                return 200,0,dict(state=self.state,code=self.code,
                                  source=dict(frames=len(recent),distinct=len(set(recent))),
                                  timing=self.timing(now) if self.opt.sdk and self.opt.fps else None,
                                  plan=self.scope.describe() if self.scope else describe(self.opt.plan),
                                  exploration=dict(self.scope.metrics) if self.scope else None,
                                  total=self.scope.limit if self.scope else len(self.opt.plan),
                                  step=self.step,control=self.opt.control,
                                  busy=self.busy,fps=self.opt.fps,remaining=max(0,int(self.deadline-time.monotonic())))
            if route=='/frame' and set(data)=={'after'} and type(data['after']) is int:
                after=data['after']
                if not 0<=after<=self.seq:
                    return 409,0,{}
                self.lock.wait_for(lambda:self.stop.is_set() or (self.seq>after and self.history),timeout=3)
                if video and after and self.opt.fps and self.frames:
                    # The first frame and skipped batches need no delay. Do
                    # not reserve pixels, advance a fence or mark a delivery
                    # until after the interruptible wait and fresh selection.
                    cursor=video_cursor(self.frames,after)
                    due=min(self.deadline,video_due(self.history,cursor+1))
                    wait=min(.105,due-time.monotonic())
                    if wait>0:
                        self.lock.wait_for(lambda:self.stop.is_set() or not self.frames or
                                           self.frames[0][0]>cursor+1 or
                                           video_cursor(self.frames,after)>cursor,timeout=wait)
                if self.stop.is_set() or time.monotonic()>=self.deadline:
                    return 410,0,{}
                if self.seq<=after or not self.history:
                    return 204,0,b''
                if time.monotonic()-self.history[-1][1]>6:
                    return 409,0,{}
                self.last_seen=time.monotonic()
                if self.fence is not None and self.seq>self.fence:
                    self.busy=False
                    self.fence=None
                seq,frame=self.seq,self.frame
                # Interactive originals must not lag behind a moving target.
                # Video pacing and passive frame-by-frame reads remain separate.
                interactive=self.opt.control or bool(self.opt.plan)
                if self.frames and after and (video or not interactive):
                    now=time.monotonic()
                    cursor=video_cursor(self.frames,after) if video else after
                    for i,at,data in self.frames:
                        if i>cursor and now-at<=.85:
                            seq,frame=i,data
                            break
                if video and self.verified and (not self.sent or seq>self.sent[-1][0]):
                    for number,at,_ in reversed(self.verified):
                        if number==seq:
                            self.sent.append((seq,at,time.monotonic()))
                            break
                if seq>self.shown:
                    self.shown=seq
                    self.delivered+=1
                    self.shown_frames.intersection_update(i for i,_,_ in self.history)
                    self.shown_frames.add(seq)
                    self.lock.notify_all()
                return 200,seq,frame
            if route!='/action':
                return 409,0,{}
            if data=={'op':'stop'}:
                self.stop.set()
                self.lock.notify_all()
                return 200,0,dict(ok=True)
            op=data.get('op')
            seq=data.get('frame')
            if self.state!='live' or self.busy:
                return 409,0,{}
            if self.scope and op=='run':
                # Never derive input coordinates from a moving frame. Starting
                # exploration only enables semantic lookup on a NEW tree.
                if (type(seq) is not int or seq not in self.shown_frames or
                        not any(i==seq and time.monotonic()-at<3 for i,at,_ in self.history)):
                    return 409,0,{}
            elif op in ('text','key'):
                if not self.valid_live(seq):
                    return 409,0,{}
            elif not self.valid(seq):
                return 409,0,{}
            if op=='run' and self.opt.plan and set(data)=={'op','frame'}:
                self.state='running'
                args=()
            elif self.opt.control and op in ('tap','longpress','swipe','back'):
                keys={'tap':('x','y'),'longpress':('x','y'),'swipe':('x','y','x2','y2'),'back':()}[op]
                args=tuple(data.get(k) for k in keys)
                if set(data)!={'op','frame',*keys} or (keys and not coordinates(args,self.size)):
                    return 409,0,{}
            elif self.opt.control and op=='text':
                value=data.get('text')
                if (set(data)!={'op','frame','text'} or type(value) is not str
                        or not 1<=len(value)<=500 or _TEXT_FORBIDDEN.search(value)):
                    return 409,0,{}
                args=(value,)
            elif self.opt.control and op=='key':
                name=data.get('key')
                if set(data)!={'op','frame','key'} or type(name) is not str or name not in _ALLOWED_KEYS:
                    return 409,0,{}
                args=(name,)
            else:
                return 409,0,{}
            self.busy=True
            self.pending=(op,args,data['frame'])
            self.lock.notify_all()
            return 200,0,dict(ok=True)

    def check(self):
        self.job.check_time()
        if self.error:
            raise self.error
        _require(not self.stop.is_set() and time.monotonic()<self.deadline,'stream_stopped')
        _require(self.last_seen is None or time.monotonic()-self.last_seen<20,'viewer_lost')

    def guard(self):
        self.check()
        if self.opt.fast_manual:
            self.job.verify_live_foreground()
        else:
            self.job.verify_foreground()
        _check_kvm_active(self.job.emu)
        self.check()

    def _wait_foreground(self,timeout=3.0):
        until=time.monotonic()+timeout
        while True:
            self.check()
            try:
                if self.opt.fast_manual:
                    self.job.verify_live_foreground()
                else:
                    self.job.verify_foreground()
                return
            except _Stop as exc:
                if exc.code!='foreground_unconfirmed' or time.monotonic()>=until:
                    raise
                time.sleep(.15)

    def tree(self):
        self.guard()
        # Fixed, per-AVD temporary file. Never export UI text or device logs.
        name='/data/local/tmp/clarvy-window.xml'
        self.job.adb(['shell','rm','-f',name])
        self.job.adb(['shell','uiautomator','dump',name],timeout=35)
        raw=self.job.adb(['exec-out','cat',name],binary=True)
        self.job.adb(['shell','rm','-f',name])
        self.guard()
        return raw

    def act(self,op,args,seq=None):
        self.guard()
        with self.lock:
            if seq is not None:
                ok=self.valid_live(seq) if op in ('text','key') else self.valid(seq)
                if not ok:
                    return False
        if op in ('tap','swipe','back'):
            if op in ('tap','swipe'):
                _require(coordinates(args,self.size),'stream_bounds')
                command=[op,*map(str,args)]
                if op=='swipe':
                    command.append('350')
            else:
                command=['keyevent','4']
            self.check()
            if self.opt.sdk_gesture:
                from cast_sdk import manual_gesture
                _require(self.opt.fast_manual and self.size==(720,1560) and seq is not None,
                         'sdk_control')

                def authorize():
                    self.check()
                    with self.lock:
                        return self.valid(seq)
                if not manual_gesture(self.job,op,args,authorize):
                    return False
            else:
                self.job.adb(['shell','input',*command])
        elif op=='longpress':
            _require(len(args)==2 and coordinates(args,self.size),'stream_bounds')
            x,y=args
            self.check()
            self.job.adb(['shell','input','swipe',str(x),str(y),str(x),str(y),'650'])
        elif op=='text':
            if seq is None:
                _require(len(args)==1 and type(args[0]) is str
                         and re.fullmatch('[A-Za-z][A-Za-z0-9_-]{0,31}',args[0]),'plan_invalid')
                self.check()
                self.job.adb(['shell','input','text',args[0]])
            else:
                _require(len(args)==1 and type(args[0]) is str and 1<=len(args[0])<=500
                         and not _TEXT_FORBIDDEN.search(args[0]),'stream_bounds')
                self.check()
                _type_text(self.job,args[0])
        elif op=='key':
            _require(seq is not None and len(args)==1 and type(args[0]) is str
                     and args[0] in _ALLOWED_KEYS,'stream_bounds')
            name=args[0]
            self.check()
            if name=='enter':
                self.job.adb(['shell','input','keyevent','KEYCODE_ENTER'])
            elif name=='backspace':
                self.job.adb(['shell','input','keyevent','KEYCODE_DEL'])
            else:
                self.job.relaunching=True
                self.job.relaunch_grace_until=time.monotonic()+10.0
                restored=False
                try:
                    if name=='relaunch':
                        self.job.adb(['shell','am','force-stop','--user','0',self.job.app])
                    else:
                        self.job.adb(['shell','input','keyevent','KEYCODE_HOME'])
                    _launch_app(self.job)
                    self._wait_foreground()
                    restored=True
                finally:
                    self.job.relaunching=False
                    self.job.relaunch_grace_until=time.monotonic()+2.0 if restored else 0.0
        else:
            _require(False,'plan_invalid')
        self.guard()
        self.actions+=1
        return True

    def progress(self,index,total):
        with self.lock:
            self.step=index

    def execute(self,op,args,seq):
        if op=='run':
            try:
                runner=explore if self.scope else run_plan
                runner(self.opt.plan,self.job.app,self.tree,self.act,self.progress,self.check)
                self.guard()
                self.state,self.code='passed','ok'
            except PlanError as exc:
                self.state,self.code='failed',exc.code
        else:
            self.code='ok' if self.act(op,args,seq) else 'frame_changed'
        with self.lock:
            self.discard()
            self.action_end=time.monotonic()
            if op!='run':
                self.fence=self.seq+1
            else:
                self.busy=False

    def loop(self):
        opened=False
        while True:
            self.job.check_time()
            with self.lock:
                if self.error:
                    raise self.error
                if not opened and self.delivered:
                    self.job.advance('exploration' if self.scope else 'autopilot' if self.opt.plan else 'interaction')
                    opened=True
                if self.stop.is_set() or time.monotonic()>=self.deadline:
                    break
                if self.last_seen and time.monotonic()-self.last_seen>=20:
                    raise _Stop('viewer_lost')
                if not self.pending:
                    self.lock.wait(.25)
                    continue
                action=self.pending
                self.pending=None
            self.execute(*action)
            if self.state=='passed':
                self.job.advance('interaction')
        if self.error:
            raise self.error
        _require(opened and self.delivered>=2,'stream_unobserved')
        if self.opt.plan:
            if self.state=='failed':
                blocked=self.code in ('explore_budget','explore_exhausted','explore_control',
                                      'plan_unsafe','plan_ambiguous','plan_hidden')
                raise _Stop(self.code,'blocked' if blocked else 'failed')
            _require(self.state=='passed','plan_not_executed')
        _require(not self.busy,'input_unconfirmed')

    def run(self):
        self.job.advance('stream')
        with PrivateServer(self.opt.folder,self.request) as server:
            http=threading.Thread(target=server.serve_forever,args=(.15,))
            frames=threading.Thread(target=self.read_frames)
            http.start()
            frames.start()
            try:
                self.loop()
            finally:
                with self.lock:
                    self.stop.set()
                    self.frame=b''
                    self.discard()
                    self.lock.notify_all()
                server.shutdown()
                http.join()
                frames.join()
                print('stream: received=%d viewed=%d actions=%d steps=%d' %
                      (self.seq,self.delivered,self.actions,self.step),flush=True)
