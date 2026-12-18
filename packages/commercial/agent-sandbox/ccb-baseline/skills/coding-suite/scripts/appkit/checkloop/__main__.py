"""AI-assisted repair handoff. Only the calling conversation proposes code."""
import argparse
import os
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
import cycle


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    sub=ap.add_subparsers(dest='action',required=True)
    start=sub.add_parser('start')
    start.add_argument('--root',type=Path,required=True)
    start.add_argument('--target',choices=('web','android','harmony'),required=True)
    start.add_argument('--cases',type=Path)
    retry=sub.add_parser('retry')
    retry.add_argument('--proposal',type=Path,required=True)
    retry.add_argument('--receipt',required=True)
    for cmd in (start,retry):
        cmd.add_argument('--out',type=Path,required=True)
        cmd.add_argument('--isolated',action='store_true',required=True)
    args=ap.parse_args()
    if args.out.is_symlink():
        ap.error('拒绝链接目录')
    job=args.out.resolve()
    if args.action=='start':
        report=cycle.start(Path(os.path.abspath(args.root)),args.target,Path(os.path.abspath(args.cases)) if args.cases else None,job)
    else:
        report=cycle.retry(job,Path(os.path.abspath(args.proposal)),args.receipt)
    current=report['attempts'][-1]
    print('state:',report['state'],'code:',current['code'],'round:',len(report['attempts'])-1)
    print('baseline:',report['baselineSha256'])
    for item in current['checks']:
        print(item['id'], 'PASS' if item['passed'] else 'FAIL', item['code'])
    print('receipt:',cycle.sha(cycle.read(job/'report.json')))
    return 0 if report['state'] in ('passed','fixed') else (2 if report['state']=='blocked' else 1)


if __name__=='__main__':
    try:
        sys.exit(main())
    except cycle.Invalid as e:
        print(str(e),file=sys.stderr)
        sys.exit(2)
    except (OSError,ValueError,KeyError,TypeError,RuntimeError):
        print('输入、文件或已存在的回合无效。请检查本机文件，不要覆盖已有报告。',file=sys.stderr)
        sys.exit(2)
