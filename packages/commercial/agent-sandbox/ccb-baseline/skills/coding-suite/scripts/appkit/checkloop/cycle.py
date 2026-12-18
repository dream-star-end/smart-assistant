"""Bounded red -> candidate -> independent rebuild -> regression cycle."""
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import time
import zipfile

from files import Invalid, edits, encode, read, require, sha, snapshot

HERE=Path(__file__).resolve().parent
KIT=HERE.parent
DIGEST=re.compile('[a-f0-9]{64}')
CODE=re.compile('[a-z][a-z0-9_]{0,39}')
ID=re.compile('[a-z][a-z0-9_-]{0,39}')


def block(code):
    return dict(state='blocked',code=code,checks=[],tests=0,artifactSha256='',testSetSha256='')


def evaluate(kit,target,source,work,plan):
    if target!='web':
        from native import run_native
        return run_native(kit,source,target,work)
    node=shutil.which('node')
    if not node or not Path(node).is_absolute() or Path(node).resolve().is_relative_to(source):
        return block('runtime_unavailable')
    # Test the packaged bytes, not a dev server or the original working directory.
    artifact=work/'web.zip'
    dist=work/'dist'
    dist.mkdir()
    with zipfile.ZipFile(artifact,'x',zipfile.ZIP_DEFLATED) as z:
        for p in sorted(source.rglob('*')):
            if p.is_file():
                info=zipfile.ZipInfo(p.relative_to(source).as_posix())
                z.writestr(info,p.read_bytes(),compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(artifact) as z:
        z.extractall(dist)
    env={k:v for k,v in os.environ.items() if k in {'PATH','HOME','LANG','TMPDIR','TEMP','TMP',
         'SYSTEMROOT','USERPROFILE','LOCALAPPDATA','PLAYWRIGHT_CORE_PATH','CHROMIUM_PATH','PLAYWRIGHT_BROWSERS_PATH'}}
    with subprocess.Popen([node,str(HERE/'web.cjs'),str(dist),str(plan)],cwd=work,env=env,
           stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,stdin=subprocess.DEVNULL,
           start_new_session=os.name=='posix') as proc:
        try:
            out=proc.communicate(timeout=165)[0]
        except (subprocess.TimeoutExpired,KeyboardInterrupt) as error:
            if os.name=='posix':
                try:
                    os.killpg(proc.pid,signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                proc.kill()
            proc.wait()
            if isinstance(error,KeyboardInterrupt):
                raise
            return block('browser_timeout')
    if len(out)>65536 or not out:
        return block('driver_unavailable')
    proof=json.loads(out)
    if not isinstance(proof,dict) or {'passed':0,'failed':1,'blocked':2}.get(proof.get('state'))!=proc.returncode:
        return block('invalid_exit')
    suite=read(plan)
    if proof['state']!='blocked':
        ids=[c['id'] for c in json.loads(suite)['cases']]
        if [c['id'] for c in proof['checks']]!=ids:
            return block('suite_changed')
    return dict(**proof,tests=len(proof['checks']),testSetSha256=sha(suite),artifactSha256=sha(artifact.read_bytes()))


def validate(proof):
    require(type(proof) is dict and set(proof)==set(block('blocked')))
    state,rows=proof['state'],proof['checks']
    require(state in ('failed','passed','blocked') and CODE.fullmatch(proof['code']))
    require(type(rows) is list and len(rows)<=32 and type(proof['tests']) is int and proof['tests']>=0)
    require(all(not proof[k] or DIGEST.fullmatch(proof[k]) for k in ('testSetSha256','artifactSha256')))
    seen=set()
    for row in rows:
        require(type(row) is dict and set(row)=={'id','passed','code'} and ID.fullmatch(row['id'])
                and row['id'] not in seen and type(row['passed']) is bool and CODE.fullmatch(row['code']))
        seen.add(row['id'])
    if state!='blocked':
        require(rows and (state=='passed')==all(r['passed'] for r in rows))
        if state=='passed':
            require(proof['artifactSha256'] and proof['code'] in ('ok','hap_structure_only'))
    return proof


def verified_run(target,source,work,plan):
    try:
        proof=validate(evaluate(KIT,target,source,work,plan))
        if target in ('web','android') and proof['state']=='passed':
            require(proof['tests']>0 and proof['testSetSha256'])
        return proof
    except (Invalid,ValueError,OSError,RuntimeError,subprocess.SubprocessError,KeyError,
            TypeError,AttributeError,zipfile.BadZipFile):
        return block('unverified_run')


def unchanged(report,job):
    require(sha(read(job/'suite.json'))==report['suiteSha256'] and
            snapshot(job/'seed')==report['baselineSha256'],'冻结的源码或用例已改变，请重新建基线')


def run(job,report,changes,delta):
    target=report['target']
    history=report['attempts']
    index=len(history)
    folder=job/('round-'+str(index))
    folder.mkdir(mode=0o700)  # exclusive reservation, never retry a partial job
    src=folder/'candidate'
    snapshot(job/'seed',src)
    for name,text in changes.items():
        (src/name).write_bytes(text.encode('utf8'))
    digest=snapshot(src)
    start=time.monotonic()
    runs=[]
    # Two fresh executions protect against transient red/green signals. Native
    # builds can differ in ZIP metadata, so compare check semantics, not bytes.
    for n in (1,2):
        trial=folder/('pass-'+str(n))
        trial.mkdir()
        clone,work,plan=trial/'src',trial/'result',trial/'suite.json'
        work.mkdir()
        require(snapshot(src,clone)==digest,'候选在运行前被改写')
        plan.write_bytes(read(job/'suite.json'))
        proof=verified_run(target,clone,work,plan)
        unchanged(report,job)
        require(snapshot(src)==digest and sha(read(plan))==report['suiteSha256'],'验证输入已改变')
        runs.append(proof)
        if proof['state']=='blocked':
            break
    if len(runs)==2 and proof['state']!='blocked':
        if any(runs[0][k]!=proof[k] for k in ('checks','state','tests','testSetSha256','code')):
            proof=block('unstable_checks')
    if index and proof['state']!='blocked':
        base=history[0]
        if base['testSetSha256'] and (proof['testSetSha256']!=base['testSetSha256']
                                      or proof['tests']!=base['tests']):
            proof=block('test_set_changed')
        elif proof['state']=='passed' and not ({r['id'] for r in base['checks']}
                                                <= {r['id'] for r in proof['checks']}):
            proof=block('missing_checks')
        elif proof['state']=='passed' and base['artifactSha256']==proof['artifactSha256']:
            proof=block('unchanged_artifact')
    history.append(dict(proof,sourceSha256=digest,elapsedMs=round((time.monotonic()-start)*1000),
                        runs=len(runs),patchSha256=sha(delta) if delta else ''))
    state=proof['state']
    if state=='passed' and index:
        state='fixed'
        with (job/'fix.patch').open('xb') as f:
            f.write(delta)
    elif state=='failed':
        state='repair_needed' if index<2 else 'exhausted'
    report['state']=state
    out=encode(report)
    with (folder/'report.json').open('xb') as f:
        f.write(out)
    temp=folder/'.report'
    with temp.open('xb') as f:
        f.write(out)
    temp.replace(job/'report.json')
    return report


def start(root,target,cases,job):
    require(target in ('web','harmony','android') and not job.is_relative_to(root) and
            not job.exists() and not job.is_symlink(), '必须指定新目录且在原工程之外')
    if target=='web':
        require(cases and not cases.resolve().is_relative_to(root), '用例必须独立于应用源码')
        suite=read(cases,128*1024)
    else:
        require(cases is None,'原生端使用原工程固定检查，不接受额外命令')
        suite=encode(dict(target=target,version=1))
    job.mkdir(mode=0o700,parents=True)
    digest=snapshot(root,job/'seed',initial=True)
    (job/'suite.json').write_bytes(suite)
    report=dict(schema='clarvy.loop/1',target=target,baselineSha256=digest,
                suiteSha256=sha(suite),attempts=[])
    return run(job,report,{},b'')


def retry(job,proposal,receipt):
    data=read(job/'report.json')
    require(sha(data)==receipt,'报告摘要不匹配，请使用上轮命令返回的 receipt')
    report=json.loads(data)
    require(report['schema']=='clarvy.loop/1' and report['target'] in ('web','android','harmony')
            and report['state']=='repair_needed' and 1<=len(report['attempts'])<=2
            and all(a['state']=='failed' for a in report['attempts']), '基线未失败、已结束或超出两轮限制')
    unchanged(report,job)
    changes,delta=edits(proposal,job/'seed',report['baselineSha256'])
    require(sha(delta) not in [a['patchSha256'] for a in report['attempts']], '拒绝重复候选')
    return run(job,report,changes,delta)
