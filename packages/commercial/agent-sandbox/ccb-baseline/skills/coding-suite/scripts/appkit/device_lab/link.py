"""One authorized device. The USB path never initiates a network connection."""
from contextlib import contextmanager
from functools import partial
import hashlib
import os
from pathlib import Path
import re
import stat
import tempfile
from types import SimpleNamespace

import android
import harmony
import wireless
from runner import executable, execute
from session import BUNDLE, SERIAL, Session, Rejected, check, snapshot


@contextmanager
def windows_lock(name):
    # Named object lifetime, not thread ownership: HTTP worker opens, main thread closes.
    import ctypes
    from ctypes import wintypes
    api = ctypes.WinDLL('kernel32', use_last_error=True)
    api.CreateMutexW.argtypes = (ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR)
    api.CreateMutexW.restype = wintypes.HANDLE
    api.CloseHandle.argtypes = (wintypes.HANDLE,)
    api.CloseHandle.restype = wintypes.BOOL
    ctypes.set_last_error(0)
    handle = api.CreateMutexW(None, False, 'Local\\ClarvyDeviceLab-'+name)
    already = ctypes.get_last_error() == 183
    check(handle, '无法获取 Windows 设备锁')
    try:
        check(not already, '设备已被另一个本机调试会话占用')
        yield
    finally:
        api.CloseHandle(handle)


@contextmanager
def lease(target, serial):
    name = hashlib.sha256((target+':'+serial).encode()).hexdigest()
    if os.name == 'nt':
        with windows_lock(name):
            yield
        return
    import fcntl
    parent = Path.home()/'.clarvy-device-locks'
    parent.mkdir(mode=0o700, exist_ok=True)
    info = parent.lstat()
    check(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
          '设备锁目录必须为本机私有目录')
    with os.fdopen(os.open(parent/name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600),'rb+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Rejected('设备已被另一个本机调试会话占用') from None
        yield


def tools(target):
    check(target in ('android','harmony'), '仅支持 Android / 鸿蒙')
    module, adapter, name = ((android,android.Android,'adb') if target == 'android'
                             else (harmony,harmony.Harmony,'hdc'))
    try:
        return module, adapter, partial(execute, executable(name))
    except (RuntimeError, OSError):
        raise Rejected('请先配置可信的 '+name+' 工具路径，再重启客户端') from None


def devices(target):
    module, _, run = tools(target)
    return module.devices(run)


def pair(address, code):
    wireless.endpoint(address)
    _, _, run = tools('android')
    with lease('android',address):
        wireless.pair(run,address,code)


def options(target, mode, device, app, ability, isolated, duration=300):
    check(all(type(x) is str for x in (target,mode,device,app,ability))
          and target in ('android','harmony') and mode in ('usb','wifi')
          and isolated is True and SERIAL.fullmatch(device) and BUNDLE.fullmatch(app)
          and len(app) <= 200 and type(duration) is int and 1 <= duration <= 900
          and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.]{0,127}',ability),
          '需确认独占授权、设备、合法包名与 Ability，时限 1–900 秒')
    if mode == 'wifi':
        wireless.endpoint(device)
    else:
        check(':' not in device and '_adb-tls-' not in device,
              '网络连接请使用无线模式，填写设备显示的连接地址')
    return SimpleNamespace(target=target,mode=mode,device=device,app=app,ability=ability,duration=duration)


@contextmanager
def open_device(opt, apk=None, digest=None):
    from contextlib import ExitStack
    check((apk is None and digest is None) or (opt.target == 'android' and apk and digest),
          '仅 Android 支持同时提供 APK 和可信摘要')
    module, adapter, run = tools(opt.target)
    with ExitStack() as stack:
        stack.enter_context(lease(opt.target,opt.device))
        artifact = None
        if apk:
            tmp = stack.enter_context(tempfile.TemporaryDirectory())
            artifact = snapshot(apk,digest,Path(tmp).resolve()/'test.apk')
        if opt.mode == 'wifi':
            stack.enter_context(wireless.connection(opt.target,run,module.devices,opt.device))

        def online():
            return module.devices(run).get(opt.device) == 'ready'
        check(online(), '指定设备未连接或未授权，请用设备列表核对')
        driver = adapter(run,opt.device,opt.app,opt.ability)
        yield Session(driver,online,opt,artifact)
