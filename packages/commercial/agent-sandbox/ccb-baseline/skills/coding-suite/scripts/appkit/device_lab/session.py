"""Short-lived, single-device interactive session. No arbitrary command or path API."""
import hashlib
import hmac
import os
from pathlib import Path
import re
import secrets
import stat
import struct
import time
import zlib

SERIAL = re.compile(r'[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}')
BUNDLE = re.compile(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*){1,20}')
MAX_IMAGE = 16*1024**2


class Rejected(Exception):
    """Safe public message; adapter exceptions never reach the browser."""


def check(ok, reason='请求参数不符合约定'):
    if not ok:
        raise Rejected(reason)


def snapshot(source, digest, dest):
    check(re.fullmatch('[a-f0-9]{64}', digest or '') and source.suffix.lower() == '.apk'
          and source.absolute() == source.resolve(), '需本地普通 APK 文件和已核实的 SHA-256')
    h = hashlib.sha256()
    if os.name == 'nt':
        check(not source.drive.startswith(chr(92)*2) and ':' not in str(source)[len(source.drive):]
              and not source.is_reserved() and not source.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT,
              '请使用本地非链接的普通 APK')
        flags = os.O_RDONLY | os.O_BINARY
    else:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(source, flags), 'rb') as src:
        st = os.fstat(src.fileno())
        check(stat.S_ISREG(st.st_mode) and 0 < st.st_size <= 512*1024**2, '安装包类型或大小不符')
        with dest.open('xb') as out:
            while chunk := src.read(1024**2):
                check(out.tell()+len(chunk) <= st.st_size, '安装包大小变化')
                out.write(chunk)
                h.update(chunk)
            check(out.tell() == st.st_size and hmac.compare_digest(h.hexdigest(), digest),
                  '安装包摘要不匹配，未连接设备')
    if os.name != 'nt':
        dest.chmod(0o400)
    return (dest, digest, st.st_size)


def png_size(data):
    check(57 <= len(data) <= MAX_IMAGE and data[:8] == b'\x89PNG\r\n\x1a\n', '无效设备截图')
    pos = 8
    has_image = False
    view = memoryview(data)
    while pos+12 <= len(data):
        size, kind = struct.unpack_from('>I4s', data, pos)
        end = pos+8+size
        check(end+4 <= len(data) and zlib.crc32(view[pos+4:end]) == struct.unpack_from('>I',data,end)[0],
              '设备截图损坏')
        if pos == 8:
            check(kind == b'IHDR' and size == 13)
            w, h = struct.unpack_from('>II', data, pos+8)
            check(0 < w <= 8192 and 0 < h <= 8192 and w*h <= 16777216, '屏幕尺寸不支持')
        else:
            check(kind not in (b'IHDR', b'acTL'))
        has_image |= kind == b'IDAT' and size > 0
        pos = end+4
        if kind == b'IEND':
            check(has_image and size == 0 and pos == len(data))
            return w, h
    raise Rejected('截图不完整')


class Session:
    def __init__(self, adapter, online, options, artifact=None):
        self.adapter = adapter
        self.online = online
        self.mode = getattr(options, "mode", "usb")
        self.app = options.app
        self.target = options.target
        self.label = hashlib.sha256(options.device.encode()).hexdigest()[:10]
        self.deadline = time.monotonic()+options.duration
        self.artifact = artifact
        self.control = self.stopped = self.installed = self.attempted = False
        self.frame = None
        self.last_capture = self.last_action = 0.0

    def active(self):
        return not self.stopped and time.monotonic() < self.deadline

    def invalidate(self):
        self.frame = None
        self.control = False

    def foreground(self):
        check(self.adapter.foreground(), '无法确认目标应用位于前台。请在手机上打开应用，关闭遮挡窗口。')

    def call(self, op, body):
        try:
            return self._call(op, body)
        except Rejected:
            self.invalidate()
            raise
        except Exception:
            self.invalidate()
            raise Rejected('本机命令未得到确认。请检查工具、设备授权和前台状态，勿重复操作。') from None

    def _call(self, op, body):
        check(self.active(), '会话已结束')
        check(type(body) is dict)
        if op not in ('install','control','input'):
            check(not body)
        if op == 'stop':
            self.stopped = True
            self.invalidate()
            return {'ok': True}
        if op == 'status':
            online = bool(self.online())
            if not online:
                self.invalidate()
            artifact = None
            if self.artifact and not self.attempted:
                _, sha, size = self.artifact
                artifact = dict(sha256=sha, bytes=size)
            return dict(app=self.app, mode=self.mode, target=self.target, device=self.label, artifact=artifact, online=online,
                        remaining=max(0, int(self.deadline-time.monotonic())), control=self.control,
                        installed=self.installed)
        if op == 'control':
            check(set(body) == {'enabled'} and type(body['enabled']) is bool)
            self.invalidate()
            if body['enabled']:
                self.foreground()
                self.control = True
            return {'ok': True}
        if op == 'frame':
            self.frame = None
            check(time.monotonic()-self.last_capture >= .4, '采集过快，请重新开始')
            self.last_capture = time.monotonic()
            self.foreground()
            data = self.adapter.frame()
            w, h = png_size(data)
            self.foreground()
            check(self.active(), '会话已过期')
            token = secrets.token_hex(16)
            self.frame = (token, w, h, time.monotonic())
            return data, token
        if op == 'input':
            frame, self.frame = self.frame, None
            check(self.control and frame and body.get('frame') == frame[0], '当前帧已失效，请重新启用控制')
            _, w, h, captured = frame
            kind = body.get('kind')
            coords = {'tap': ('x','y'), 'swipe': ('x','y','x2','y2'), 'back': ()}
            check(kind in coords and set(body) == {'kind','frame',*coords[kind]})
            values = [body[k] for k in coords[kind]]
            check(all(type(n) is int and 0 <= n < (w,h)[i%2] for i,n in enumerate(values)),
                  '操作位置不在屏幕内')
            check(time.monotonic()-self.last_action >= .25 and time.monotonic()-captured < 3, '画面过期或操作过快')
            self.foreground()
            check(self.active() and time.monotonic()-captured < 3, '授权或画面已过期')
            self.last_action = time.monotonic()
            actions = {'tap':self.adapter.tap, 'swipe':self.adapter.swipe, 'back':self.adapter.back}
            actions[kind](*values)
            return {'ok':True}
        if op == 'diagnostics':
            stats = self.adapter.diagnostics()
            check(type(stats) is dict and set(stats) <= {'crash','anr','exception','fatal'}
                  and all(type(v) is int and 0 <= v <= 1000000 for v in stats.values()))
            return {'counts':stats}
        self.invalidate()
        check(self.online() and self.active(), '设备不在线或未授权')
        if op == 'launch':
            self.adapter.launch()
        elif op == 'install':
            check(self.artifact and self.target == 'android' and not self.attempted,
                  '当前会话不允许安装或已经尝试过')
            path, digest, _ = self.artifact
            check(body == {'digest':digest}, '安装摘要不匹配')
            self.attempted = True
            self.adapter.install(path)
            self.installed = True
        else:
            raise Rejected('未知操作')
        return {'ok':True}
