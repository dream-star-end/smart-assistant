"""Clarvy Device Lab: run on a developer-controlled workstation only."""
import argparse
import getpass
import os
from pathlib import Path
import sys
import warnings

# Also works with an unmodified Windows embeddable runtime and isolated (-I) mode.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import link
import wireless
from desktop import Desktop
from server import LabServer
from session import Rejected, check


def serve(controller, wizard=False):
    with LabServer(controller) as server:
        url = server.origin+('/connect.html#' if wizard else '/#')+server.token
        print('只在本机浏览器打开，勿分享地址或截图。Ctrl+C 结束。',flush=True)
        print(url,flush=True)
        if wizard and os.name == 'nt':
            try:
                os.startfile(url)
            except OSError:
                print('请手动打开上面的本机地址。')
        server.run()


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    commands = ap.add_subparsers(dest='action',required=True)
    commands.add_parser('desktop', help='Launch local setup wizard')
    pairing = commands.add_parser('pair', help='Android only. Enter code privately on this workstation')
    pairing.add_argument('--address',required=True)
    pairing.add_argument('--target',required=True,choices=['android'])
    listing = commands.add_parser('devices')
    opening = commands.add_parser('open')
    for cmd in (listing,opening):
        cmd.add_argument('--target',choices=['android','harmony'],required=True)
    target = opening.add_mutually_exclusive_group(required=True)
    target.add_argument('--device',help='Authorized USB serial')
    target.add_argument('--connect',help='Wireless: private IPv4:connection-port')
    opening.add_argument('--app',required=True)
    opening.add_argument('--ability',default='EntryAbility')
    opening.add_argument('--duration',type=int,default=300)
    opening.add_argument('--isolated',action='store_true')
    opening.add_argument('--artifact',type=Path)
    opening.add_argument('--digest')
    opt = ap.parse_args()
    check(os.name in ('posix','nt'), '请在本机 Windows、Linux 或 macOS 上运行')
    if opt.action == 'desktop':
        with Desktop() as wizard:
            serve(wizard,True)
    elif opt.action == 'pair':
        wireless.endpoint(opt.address)
        check(sys.stdin.isatty() and sys.stderr.isatty(), '请用本机交互式终端输入配对码')
        with warnings.catch_warnings():
            warnings.simplefilter('error',getpass.GetPassWarning)
            try:
                link.pair(opt.address,getpass.getpass('配对会在手机保留此电脑的调试授权。输入六位配对码，或 Ctrl+C 取消：'))
            except (EOFError,getpass.GetPassWarning):
                raise Rejected('无法隐藏输入，已取消配对') from None
        print('配对已获确认。请使用无线调试主界面的连接端口，不要复用配对端口。')
    elif opt.action == 'devices':
        found = link.devices(opt.target)
        for serial, state in found.items():
            print(serial, state)
        if not found:
            print('未检测到设备。请检查连接、开发者模式和调试授权。')
        return int('ready' not in found.values())
    else:
        args = link.options(opt.target,'wifi' if opt.connect is not None else 'usb',
                            opt.connect or opt.device,opt.app,opt.ability,opt.isolated,opt.duration)
        with link.open_device(args,opt.artifact,opt.digest) as session:
            serve(session)
    return 0


if __name__=='__main__':
    try:
        sys.exit(main())
    except (Rejected,wireless.WirelessError) as e:
        sys.exit(str(e))
    except (OSError,RuntimeError):
        sys.exit('设备工具未就绪：请确认可信 PATH、调试授权和本机目录权限。')
    except KeyboardInterrupt:
        sys.exit(130)
