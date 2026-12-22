"""Read one bounded PNG stream from the leased, owned ADB endpoint only."""
import os
import selectors
import time
import subprocess
import re
import struct
import zlib

from avd import _owns, _require, _terminate, _Stop, _has_content, _unclean
from session import png_size, Rejected

MARK=b'CLV1'
MAX=4*1024**2


class Decoder:
    """Parse chunk lengths, never split on accidental byte sequences in pixels."""
    def __init__(self):
        self.data=bytearray()
        self.offset=8

    def feed(self,block):
        self.data.extend(block)
        while len(self.data)>=self.offset+8:
            pos=self.offset
            end=pos+12+int.from_bytes(self.data[pos:pos+4],'big')
            _require(end<=MAX,'stream_frame')
            last=self.data[pos+4:pos+8]==b'IEND'
            if len(self.data)<end+(len(MARK) if last else 0):
                return
            if not last:
                self.offset=end
                continue
            _require(self.data[end:end+len(MARK)]==MARK,'stream_guard')
            png=bytes(self.data[:end])
            del self.data[:end+len(MARK)]
            self.offset=8
            try:
                size=png_size(png)
            except Rejected:
                raise _Stop('stream_frame') from None
            yield png,size


def _chunk(name,data):
    return struct.pack('>I',len(data))+name+data+struct.pack('>I',zlib.crc32(name+data))


def encode_rgba(pixels,w,h,fmt):
    """Pack one size-checked Android RGBA/RGBX buffer without resampling."""
    if fmt==2:
        pixels=bytearray(pixels)
        pixels[3::4]=b'\xff'*(w*h)
    rows=b''.join(b'\0'+pixels[i:i+4*w] for i in range(0,len(pixels),4*w))
    return (b'\x89PNG\r\n\x1a\n'+_chunk(b'IHDR',struct.pack('>IIBBBBB',w,h,8,6,0,0,0))
            +_chunk(b'IDAT',zlib.compress(rows,2))+_chunk(b'IEND',b''))


class RawFrames:
    """AOSP 29+ screencap: little-endian dimensions, pixel format, dataspace.
    Compress RGBA on the worker rather than using the guest's emulated CPU.
    """
    def __init__(self):
        self.data=bytearray()

    def feed(self,block):
        self.data.extend(block)
        while len(self.data)>=16:
            w,h,fmt=struct.unpack_from('<III',self.data)
            _require(80<=w<=3840 and 80<=h<=3840 and w*h<=2160*3840 and fmt in (1,2),
                     'stream_pixel_format')
            end=16+w*h*4
            if len(self.data)<end+len(MARK):
                return
            _require(self.data[end:end+len(MARK)]==MARK,'stream_guard')
            png=encode_rgba(self.data[16:end],w,h,fmt)
            del self.data[:end+len(MARK)]
            _require(len(png)<=MAX,'stream_frame')
            yield png,(w,h)


def command(app,raw=False):
    # Fixed guest program. No plan text, commands, activity names or viewer data.
    _require(re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+',app)
             and len(app)<=200,'stream_target')
    pkg=app.replace('.','[.]')
    allowed=("(" + pkg
             + "|com[.]android[.]permissioncontroller|com[.]google[.]android[.]permissioncontroller)")
    return ("focus() { dumpsys window | grep -E '^ *mCurrentFocus=Window[{][0-9A-Fa-f]+ u0 "
            +allowed+"/[A-Za-z0-9_.$]+[}] *$' >/dev/null; }; "
            "wait_focus() { i=0; while [ \"$i\" -le 3 ]; do focus && return 0; "
            "i=$((i+1)); [ \"$i\" -le 3 ] && sleep 0.15; done; return 1; }; "
            "wait_focus || exit 1; while true; do wait_focus || exit 1; screencap "
            +('' if raw else '-p')+" || exit 1; wait_focus || exit 1; printf CLV1; sleep 0.08; done")


def pump(job,stop,publish,*,on_error=None):
    def owner():
        _require(_owns(job.server,(job.private,)) and _owns(job.emu,job.ports),'avd_owner_lost')
    owner()
    raw=job.api>=29
    decoder=RawFrames() if raw else Decoder()
    proc=job.spawn([job.adb_bin,'-H','127.0.0.1','-P',str(job.private),'-s',job.serial,
                    'exec-out',command(job.app,raw)],subprocess.PIPE)
    try:
        with selectors.DefaultSelector() as reader:
            reader.register(proc.stdout,selectors.EVENT_READ)
            deadline=time.monotonic()+20
            visible=False
            while not stop.is_set():
                job.check_time()
                _require(time.monotonic()<deadline,'stream_stalled')
                if not reader.select(.25):
                    continue
                data=os.read(proc.stdout.fileno(),65536)
                _require(data,'stream_focus_lost')
                for png,size in decoder.feed(data):
                    if stop.is_set():
                        return
                    owner()
                    if not visible and not _has_content(png):
                        continue
                    visible=True
                    deadline=time.monotonic()+15
                    publish(png,size)
    except Exception as exc:
        if on_error is not None:
            on_error(exc)
        raise
    finally:
        proc.stdout.close()
        if not _terminate(proc):
            _unclean(job,'stream_reader')
