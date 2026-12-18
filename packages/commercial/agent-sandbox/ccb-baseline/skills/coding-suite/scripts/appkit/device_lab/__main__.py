"""Clarvy Device Lab: run locally on the developer's authorized test workstation."""
import argparse
from contextlib import contextmanager
from functools import partial
import hashlib
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

import android
import harmony
from runner import executable, execute
from server import LabServer
from session import BUNDLE, SERIAL, Session, Rejected, check, snapshot


@contextmanager
def lease(target, serial):
    import fcntl
    parent = Path.home()/'.clarvy-device-locks'
    parent.mkdir(mode=0o700, exist_ok=True)
    info = parent.lstat()
    check(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
          '设备锁目录必须为本机私有目录')
    name = hashlib.sha256((target+':'+serial).encode()).hexdigest()
    with os.fdopen(os.open(parent/name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600),'rb+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Rejected('设备已被另一个本机调试会话占用') from None
        yield


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('action',choices=['devices','open'])
    ap.add_argument('--target',choices=['android','harmony'],required=True)
    ap.add_argument('--device')
    ap.add_argument('--app')
    ap.add_argument('--ability',default='EntryAbility')
    ap.add_argument('--duration',type=int,default=300)
    ap.add_argument('--isolated',action='store_true')
    ap.add_argument('--artifact',type=Path)
    ap.add_argument('--digest')
    opt = ap.parse_args()
    check(os.name == 'posix', '请在开发者的 Linux / Mac 上运行')
    module, adapter, name = ((android,android.Android,'adb') if opt.target == 'android'
                             else (harmony,harmony.Harmony,'hdc'))
    if opt.action == 'open':
        check(opt.isolated and SERIAL.fullmatch(opt.device or '') and BUNDLE.fullmatch(opt.app or '')
              and len(opt.app) <= 200 and 1 <= opt.duration <= 900
              and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.]{0,127}',opt.ability),
              '需 --isolated、指定设备、合法包名与 Ability，时限 1–900 秒')
        check((opt.artifact is None and opt.digest is None)
              or (opt.target == 'android' and opt.artifact and opt.digest), '仅 Android 支持同时提供 APK 和可信摘要')
    else:
        check(not any((opt.app, opt.device, opt.artifact, opt.digest)), '列出设备不接收包或设备参数')
    run = partial(execute, executable(name))
    if opt.action == 'devices':
        found = module.devices(run)
        for serial, state in found.items():
            print(serial, state)
        if not found:
            print('未检测到设备。请检查 USB 数据线、开发者模式和调试授权。')
        return int('ready' not in found.values())

    with lease(opt.target,opt.device), tempfile.TemporaryDirectory() as tmp:
        artifact = snapshot(opt.artifact,opt.digest,Path(tmp).resolve()/'test.apk') if opt.artifact else None

        def online():
            return module.devices(run).get(opt.device) == 'ready'
        check(online(), '指定设备未连接或未授权，请用 devices 核对')
        driver = adapter(run,opt.device,opt.app,opt.ability)
        with LabServer(Session(driver,online,opt,artifact)) as server:
            print('只在本机浏览器打开，勿分享地址或截图。Ctrl+C 结束。',flush=True)
            print(server.origin+'/#'+server.token,flush=True)
            server.run()
    return 0


if __name__=='__main__':
    try:
        sys.exit(main())
    except Rejected as e:
        sys.exit(str(e))
    except (OSError,RuntimeError):
        sys.exit('设备工具未就绪：请确认可信 PATH、USB 调试授权和本机目录权限。')
    except KeyboardInterrupt:
        sys.exit(130)
