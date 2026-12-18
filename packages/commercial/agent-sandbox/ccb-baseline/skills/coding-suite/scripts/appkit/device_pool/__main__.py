"""Device pool for one authorized, isolated node. Not a public server."""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import sys
import threading

sys.path.insert(0,str(Path(__file__).resolve().parent))
from pool import DEFAULT, Invalid, PHYSICAL, read_config, registry, require, perform
from jobs import dedicated, run_job, usable_app


def path(value):
    return Path(os.path.abspath(value))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest='command',required=True)
    init=sub.add_parser('init')
    init.add_argument('--config',type=path)
    view=sub.add_parser('preview',help='Open a private one-session viewer on loopback')
    view.add_argument('--live-dir',type=path,required=True)
    view.add_argument('--port',type=int,default=0)
    view.add_argument('--webrtc',action='store_true',help='Permit one video-only peer over local ICE')
    view.add_argument('--duration',type=int,default=600)
    status=sub.add_parser('status')
    run=sub.add_parser('run')
    run.add_argument('--slot',action='append',required=True)
    run.add_argument('--out',type=path,required=True)
    run.add_argument('--root',type=path)
    run.add_argument('--cases',type=path)
    run.add_argument('--apk',type=path)
    run.add_argument('--digest')
    run.add_argument('--allow-install',action='store_true')
    run.add_argument('--require-kvm',action='store_true',
                     help='Require registered KVM-only Android slots; refuse auto or software fallback.')
    run.add_argument('--capture',action='store_true')
    run.add_argument('--live-dir',type=path)
    run.add_argument('--live-seconds',type=int)
    run.add_argument('--sdk-stream',action='store_true',
                     help='Use authenticated local Emulator SDK screenshots, Node 20+ required')
    run.add_argument('--stream-fps',type=int,help='SDK motion stream ceiling, 4-24 fps')
    run.add_argument('--explore',action='store_true',help='Execute a reviewed exploration scope, never a fixed plan')
    run.add_argument('--allow-control',action='store_true')
    run.add_argument('--plan',type=path)
    run.add_argument('--plan-digest')
    run.add_argument('--parallel',type=int,default=1)
    run.add_argument('--timeout',type=int,default=180)
    run.add_argument('--wait',type=int,default=0)
    review=sub.add_parser('review')
    review.add_argument('--slot',required=True)
    review.add_argument('--duration',type=int,default=300)
    recover=sub.add_parser('recover')
    recover.add_argument('--slot',required=True)
    recover.add_argument('--generation',type=int,required=True)
    recover.add_argument('--cleanup-confirmed',action='store_true',required=True)
    for p in (run,review):
        p.add_argument('--app',required=p==review)
        p.add_argument('--isolated',action='store_true',required=True)
    for p in (init,status,run,review,recover):
        p.add_argument('--state',type=path,required=True)
    args=parser.parse_args()
    if args.command=='preview':
        require(sys.platform=='linux','需在 Linux 私有节点预览')
        from cast_bridge import preview
        preview(args.live_dir,args.port,args.duration,args.webrtc)
        return 0
    config=None
    if args.command=='init':
        config=read_config(args.config) if args.config else DEFAULT
    db,slots=registry(args.state,config)
    if args.command=='recover':
        require(db.recover(args.slot,args.generation),'只可在人工完成清理后恢复同一代隔离设备')
    if args.command=='run':
        report=run_job(args,db,slots,args.out)
        for item in report['results']:
            print(item['slot'],item['kind'],item['state'],item['code'],'clean='+str(item['clean']))
        return {'passed':0,'failed':1,'blocked':2}[report['state']]
    if args.command=='review':
        slot=slots.get(args.slot)
        require(slot and slot['kind'] in PHYSICAL and usable_app(args.app)
                and 1<=args.duration<=900 and sys.stdin.isatty(),
                '交互回放仅限开发者本机终端、指定授权实体设备与包名')
        def local(cancel):
            return dedicated(slot,args.app,cancel,True,args.duration)
        result=perform(db,slot,local,wait=0,stop=threading.Event(),timeout=args.duration+30)
        print(result['code'])
        return 0 if result['state']=='passed' else 2
    print(json.dumps(dict(capacity=db.capacity,slots=[dict(row,kind=slots[row['slot']]['kind'])
                                                      for row in db.status()]),indent=2))
    return 0


if __name__=='__main__':
    try:
        sys.exit(main())
    except Invalid as exc:
        print(str(exc),file=sys.stderr)
        sys.exit(2)
    except (OSError,RuntimeError,TypeError,ValueError,KeyError,sqlite3.Error):
        print('无法确认设备池状态，请核对本机权限、登记配置和租约；勿直接删除设备池。',file=sys.stderr)
        sys.exit(2)
    except KeyboardInterrupt:
        sys.exit(130)
