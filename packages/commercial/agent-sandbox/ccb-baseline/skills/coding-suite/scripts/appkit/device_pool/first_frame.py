"""Read-only, bounded first-draw checks on a single private AVD."""
import re
import struct
import time

from avd import _Stop, _has_content, _require

STATES=('unknown','pending','drawn','display_off')


def focused(windows,app):
    # Do not use the draw state of the wallpaper, splash or another display.
    tokens=re.findall(r'^\s*mCurrentFocus=(Window\{[0-9a-fA-F]+ u0 '+re.escape(app)
                      +r'/[A-Za-z0-9_.$]+\})\s*$',windows,re.M)
    if len(tokens)!=1 or len(re.findall(r'^\s*mCurrentFocus=',windows,re.M))!=1:
        raise _Stop('foreground_unconfirmed','failed')
    token=tokens[0]
    if re.search(r'\b(?:mAwake|mScreenOnFully|mDisplayEnabled)=false\b',windows):
        return token,'display_off'
    sections=re.split(r'(?m)^[ \t]*Window #\d+ ',windows)
    for section in sections[1:]:
        if not section.startswith(token+':'):
            continue
        draw=re.search(r'\bmDrawState=(\w+)',section)
        if draw and draw[1]=='HAS_DRAWN':
            return token,'drawn'
        if draw and draw[1] in ('NO_SURFACE','DRAW_PENDING','COMMIT_DRAW_PENDING','READY_TO_SHOW'):
            return token,'pending'
    # Older window managers omit these fields. Content is still mandatory.
    return token,'unknown'


def _raw_capture(job,expected,timeout):
    from cast_frames import encode_rgba
    raw=job.adb(['exec-out','screencap'],timeout=timeout,binary=True,optional=True)
    if not raw:
        return None
    _require(len(raw)>=16,'avd_capture_format')
    w,h,fmt=struct.unpack_from('<III',raw)
    _require((w,h)==expected and fmt in (1,2) and len(raw)==16+w*h*4,'avd_capture_format')
    return encode_rgba(raw[16:],w,h,fmt)


def capture(job,first):
    start=time.monotonic()
    stop=min(job.deadline,start+120)
    info=job.first_frame=dict(attempts=0,blanks=0,waits=0,source='none',window='unknown')
    initial_pid=first[0]
    expected=None
    # Keep the original lossless capture and high-rate SDK video on the
    # same display path; avoid a guest screencap before subscribing.
    from cast_sdk import motion_session
    sdk=motion_session(job)
    raw_supported=not sdk and job.api>=29
    # No input, waking the screen or relaunching. Back off if the focus has
    # arrived before the app surface. Never save an intermediate frame.
    for index,delay in enumerate((0,1,2,4,8,12)):
        if delay:
            job.cancel.wait(max(0,min(delay,stop-time.monotonic())))
        job.check_time()
        if time.monotonic()>=stop:
            break
        before=first if index==0 else job.verify_foreground()
        if before[0]!=initial_pid:
            raise _Stop('foreground_unconfirmed','failed')
        info['window']=before[2]
        if before[2] in ('display_off','pending'):
            info['waits']+=1
            continue
        remaining=stop-time.monotonic()
        if remaining<=0:
            break
        info['attempts']+=1
        raw=raw_supported and expected and info['blanks']>=2 and index%2==0
        if sdk:
            from cast_sdk import capture_png
            png=capture_png(job,remaining)
        elif raw:
            png=_raw_capture(job,expected,min(35,remaining))
            if not png:
                raw_supported=False
        else:
            png=job.adb(['exec-out','screencap','-p'],timeout=min(35,remaining),binary=True)
        job.check_time()
        after=job.verify_foreground()
        if before[:2]!=after[:2]:
            raise _Stop('foreground_unconfirmed','failed')
        info['window']=after[2]
        if after[2] in ('display_off','pending'):
            info['waits']+=1
            continue
        if not png and raw:
            continue
        visible=_has_content(png)
        size=struct.unpack_from('>II',png,16)
        _require(expected is None or size==expected,'avd_capture_format')
        expected=size
        raw_supported=raw_supported and 16+size[0]*size[1]*4<=4*1024**2
        job.check_time()
        if not visible:
            info['blanks']+=1
            continue
        if time.monotonic()>=stop:
            raise _Stop('avd_capture_timeout')
        with job.capture.open('xb') as out:
            out.write(png)
        info['source']='raw' if raw else 'png'
        return
    job.check_time()
    raise _Stop('avd_capture_blank' if info['blanks'] else 'avd_display_not_ready')
