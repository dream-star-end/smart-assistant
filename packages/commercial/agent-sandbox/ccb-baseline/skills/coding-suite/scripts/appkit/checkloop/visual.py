"""Offline, two-run Android visual regression gate. Never runs project code or edits the original."""
import argparse
from io import BytesIO
import json
import os
from pathlib import Path
import re
import sys
from files import Invalid, edits, encode, read, require, sha, snapshot

HEX=re.compile('[0-9a-f]{64}')
STAGES=['preflight','kvm_api','adb_server','avd_boot','kvm_active','install','launch','foreground','capture']
LIMIT=4*1024*1024


def unique(pairs):
    obj=dict(pairs)
    require(len(obj)==len(pairs),'重复字段')
    return obj


def decode(raw):
    return json.loads(raw.decode('utf8'),object_pairs_hook=unique)


def image(raw):
    # Lossy WebRTC frames, rescaled browser canvases and multi-frame images
    # cannot substitute for lossless, foreground-checked AVD screenshots.
    from PIL import Image
    with Image.open(BytesIO(raw),formats=['PNG']) as im:
        w,h=im.size
        require(80<=w<=3840 and 80<=h<=3840 and w*h<=2160*3840 and
                im.mode in ('RGB','RGBA') and not im.is_animated,'截图规格不支持')
        im.load()
        require(im.mode!='RGBA' or im.getchannel('A').getextrema()==(255,255),'拒绝透明画面')
        return im.convert('RGB')


def validate_cases(raw,size):
    data=decode(raw)
    require(type(data) is dict and set(data)=={'schema','referenceSha256','regions'}
            and data['schema']=='clarvy.regions/1' and HEX.fullmatch(data['referenceSha256']))
    regions=data['regions']
    require(type(regions) is list and 1<=len(regions)<=12)
    names=set()
    total=0
    for r in regions:
        require(type(r) is dict and set(r)=={'id','box','tolerance','maxBps'}
                and re.fullmatch('[a-z][a-z0-9_]{0,31}',r['id']) and r['id'] not in names
                and type(r['tolerance']) is int and 0<=r['tolerance']<=96
                and type(r['maxBps']) is int and 0<=r['maxBps']<=1000
                and type(r['box']) is list and len(r['box'])==4 and all(type(x) is int for x in r['box']))
        names.add(r['id'])
        x,y,w,h=r['box']
        require(x>=0 and y>=0 and w>=8 and h>=8 and x+w<=size[0] and y+h<=size[1])
        total+=w*h
    require(total<=16*1024**2)
    return data


def compare(reference,screen,regions):
    from PIL import ImageChops
    require(reference.size==screen.size,'尺寸不同，不缩放也不判为代码缺陷')
    checks=[]
    for case in regions:
        x,y,w,h=case['box']
        box=(x,y,x+w,y+h)
        channels=ImageChops.difference(reference.crop(box),screen.crop(box)).split()
        peak=ImageChops.lighter(ImageChops.lighter(channels[0],channels[1]),channels[2])
        mask=peak.point([255 if i>case['tolerance'] else 0 for i in range(256)])
        changed=mask.histogram()[255]
        loc=mask.getbbox()
        bounds=[x+loc[0],y+loc[1],x+loc[2],y+loc[3]] if loc else []
        checks.append(dict(id=case['id'],pixels=w*h,changed=changed,bounds=bounds,
                           maxBps=case['maxBps'],passed=changed*10000<=case['maxBps']*w*h))
    return checks


def capture(folder,digest,slot=None):
    raw=read(folder/'report.json')
    data=decode(raw)
    require(data['schema']=='clarvy.pool/1' and data['state']=='passed'
            and data['parallel']==1 and data['apkSha256']==digest and len(data['results'])==1,
            '需要绑定本次 APK 的单一成功批次')
    row=data['results'][0]
    require(row['kind']=='android-avd' and row['state']=='passed' and row['code']=='ok'
            and row['clean'] is True and re.fullmatch('[a-z0-9_-]{1,32}',row['slot'])
            and (slot is None or slot==row['slot']),'槽位、状态或回收不符合要求')
    require(all(c['passed'] is True for c in row['checks'])
            and [c['id'] for c in row['checks']] in
            (STAGES+['cleanup'],STAGES+['stream','interaction','cleanup']),'启动截图链不完整')
    png=read(folder/row['slot']/'foreground.png',LIMIT)
    require(sha(png)==row['captureSha256'],'截图摘要不符')
    return png,sha(raw),row['slot']


def artifact(apk,app):
    # Pin the exact APK bytes before package and signature checks.
    import tempfile
    sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'device_lab'))
    from android import _check_apk
    from session import BUNDLE,Rejected
    require(type(app) is str and len(app)<=200 and BUNDLE.fullmatch(app))
    payload=read(apk,128*1024**2)
    with tempfile.TemporaryDirectory() as tmp:
        pinned=Path(tmp).resolve()/'visual.apk'
        pinned.write_bytes(payload)
        try:
            _check_apk(pinned,app)
        except (Rejected,OSError,RuntimeError):
            raise Invalid('无法确认 APK 的测试签名或包名') from None
    return sha(payload)


def initialize(job,root,cases,golden,apk,app):
    require(not os.path.lexists(job) and job.resolve()==job and not job.is_relative_to(root.resolve())
            and not cases.resolve().is_relative_to(root.resolve())
            and not golden.resolve().is_relative_to(root.resolve()),'基准、用例和新工作目录须在工程之外')
    data=read(cases,32768)
    ref,run,slot=capture(golden,artifact(apk,app))
    spec=validate_cases(data,image(ref).size)
    require(spec['referenceSha256']==sha(ref),'请核对批准的基准截图摘要')
    job.mkdir(mode=0o700)
    src=snapshot(root,job/'seed',initial=True)
    require(snapshot(job/'seed',job/'candidate-0')==src)
    (job/'reference.png').write_bytes(ref)
    (job/'regions.json').write_bytes(data)
    return dict(app=app,slot=slot,seed=src,current=src,spec=sha(data),reference=sha(ref),
                runs=[run],stage='ready',attempts=[])


def frozen(job,receipt):
    raw=read(job/'state.json')
    require(HEX.fullmatch(receipt) and sha(raw)==receipt,'回执过期或状态被改写')
    state=decode(raw)
    require(sha(read(job/'reference.png',LIMIT))==state['reference']
            and sha(read(job/'regions.json'))==state['spec'] and snapshot(job/'seed')==state['seed'],
            '用例、基准或源码被改写')
    return state


def patch(job,state,proposal):
    n=len(state['attempts'])
    require(state['stage']=='failed' and 1<=n<=2,'仅对已复现的视觉失败最多修复两次')
    changes,delta=edits(proposal,job/'seed',state['seed'])
    dest=job/('candidate-'+str(n))
    require(snapshot(job/'seed',dest)==state['seed'])
    for name,value in changes.items():
        (dest/name).write_bytes(value.encode('utf8'))
    digest=snapshot(dest)
    require(all(x['sourceSha256']!=digest for x in state['attempts']),'重复的修复候选')
    (job/('change-'+str(n)+'.diff')).write_bytes(delta)
    return dict(state,current=digest,stage='ready')


def check(job,state,apk,source,runs):
    index=len(state['attempts'])
    require(state['stage']=='ready' and 0<=index<=2 and len(runs)==2
            and snapshot(job/('candidate-'+str(index)))==source==state['current'],'请核对本次构建源码和两份新报告')
    digest=artifact(apk,state['app'])
    require(all(x['apkSha256']!=digest for x in state['attempts']),'未更换重编译后的 APK')
    reference=image(read(job/'reference.png',LIMIT))
    cases=validate_cases(read(job/'regions.json'),reference.size)
    seen=list(state['runs'])
    samples=[]
    for run in runs:
        png,batch,_=capture(run,digest,state['slot'])
        require(batch not in seen,'拒绝重放已有批次')
        seen.append(batch)
        rows=compare(reference,image(png),cases['regions'])
        samples.append(dict(batchSha256=batch,imageSha256=sha(png),checks=rows))
    outcomes=[[r['passed'] for r in s['checks']] for s in samples]
    require(outcomes[0]==outcomes[1],'两次视觉结果不一致，阻塞；请排查动态区域或环境')
    result='passed' if all(outcomes[0]) else 'failed'
    attempt=dict(state=result,sourceSha256=source,apkSha256=digest,samples=samples)
    return dict(state,attempts=state['attempts']+[attempt],stage=result,runs=seen)


def persist(job,state):
    data=encode(state)
    with (job/'.state').open('xb') as f:
        f.write(data)
    (job/'.state').replace(job/'state.json')
    if state['stage']!='ready':
        report=dict(schema='clarvy.visual/1',state=state['stage'],specSha256=state['spec'],
                    referenceSha256=state['reference'],attempts=state['attempts'])
        with (job/'.report').open('xb') as f:
            f.write(encode(report))
        (job/'.report').replace(job/'report.json')
    print('state='+state['stage'],'source='+state['current'],'receipt='+sha(data))
    return int(state['stage']=='failed')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest='command',required=True)
    start=sub.add_parser('start')
    for key in ('root','cases','golden'):
        start.add_argument('--'+key,required=True,type=Path)
    start.add_argument('--app',required=True)
    fix=sub.add_parser('repair')
    fix.add_argument('--proposal',required=True,type=Path)
    verify=sub.add_parser('verify')
    verify.add_argument('--source-sha256',required=True)
    verify.add_argument('--run',type=Path,action='append',required=True)
    for cp in (start,fix,verify):
        cp.add_argument('--job',required=True,type=Path)
        cp.add_argument('--isolated',required=True,action='store_true')
        if cp!=start:
            cp.add_argument('--receipt',required=True)
        if cp!=fix:
            cp.add_argument('--apk',type=Path,required=True)
    args=parser.parse_args()
    job=args.job.absolute()
    require(job.resolve()==job and sys.platform=='linux','需要独占 Linux 目录')
    if args.command=='start':
        state=initialize(job,args.root.absolute(),args.cases.absolute(),args.golden.absolute(),
                         args.apk.absolute(),args.app)
    else:
        import fcntl
        require(job.is_dir() and job.stat().st_uid==os.getuid() and not job.stat().st_mode&0o077)
        with (job/'.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            state=frozen(job,args.receipt)
            if args.command=='repair':
                result=patch(job,state,args.proposal.absolute())
            else:
                result=check(job,state,args.apk.absolute(),args.source_sha256,[r.absolute() for r in args.run])
            require(frozen(job,args.receipt)==state,'验证期间输入被改写')
            return persist(job,result)
    return persist(job,state)


if __name__=='__main__':
    try:
        sys.exit(main())
    except Invalid as exc:
        print('blocked:',exc,file=sys.stderr)
        sys.exit(2)
    except (ImportError,ValueError,TypeError,OSError,KeyError,IndexError,RuntimeError,
            RecursionError,AttributeError):
        print('blocked: 请检查 Pillow、SDK、文件和批次证据',file=sys.stderr)
        sys.exit(2)
