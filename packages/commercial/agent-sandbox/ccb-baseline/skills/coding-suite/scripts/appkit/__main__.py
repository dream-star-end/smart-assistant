"""Clarvy AppKit: scoped local task runner. Use on an isolated, authorized builder only."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import zipfile
from xml.etree.ElementTree import ParseError

from routing import (BUNDLE, TARGETS, Blocked, checked_location, cli, detect,
                     plan, project, require, skills)


def sha256(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(2**20), b''):
            h.update(chunk)
    return h.hexdigest()


def pack(folder, dest, static=False):
    files = []
    for here, dirs, entries in os.walk(folder, followlinks=False):
        here = Path(here)
        for d in dirs:
            require(not (here/d).is_symlink(), '拒绝归档链接目录')
        for name in entries:
            p = here/name
            require(not p.is_symlink() and p.is_file(), '拒绝归档特殊文件')
            if static:
                require(p.suffix.lower() in {'.html','.css','.js','.svg','.png','.ico','.woff2','.webp','.webmanifest'}
                        and not any(part.startswith('.') for part in p.relative_to(folder).parts),
                        '仅可打包独立静态产物目录，请移除源码、配置或隐藏文件')
            files.append(p)
            require(len(files) <= 20000, '文件过多')
    require(files and sum(p.stat().st_size for p in files) <= 1024**3, '产物过大或为空')
    with zipfile.ZipFile(dest, 'x', zipfile.ZIP_DEFLATED) as z:
        for p in sorted(files):
            z.write(p, p.relative_to(folder) if static else p.relative_to(folder.parent))


def run(argv, cwd, log, binary=None):
    # This is not a sandbox. Execution requires a disposable node, never the service host.
    allowed = {'PATH','HOME','TMP','TMPDIR','TEMP','SYSTEMROOT','USERPROFILE','LANG','LC_ALL',
               'JAVA_HOME','ANDROID_SDK_ROOT','ANDROID_HOME','DEVECO_CLI_CLT_PATH',
               'DEVELOPER_DIR','FLUTTER_ROOT','LOCALAPPDATA','APPDATA','SystemRoot','USER','LOGNAME'}
    env = {k: v for k, v in os.environ.items() if k in allowed}
    with log.open('xb') as out:
        proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                stdout=binary or out, stderr=out, start_new_session=os.name=='posix')
        try:
            status = proc.wait(timeout=900)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            if os.name == 'posix':
                os.killpg(proc.pid, signal.SIGKILL)
            else:
                proc.kill()
            proc.wait()
            raise RuntimeError('已超时或中断')
    if status:
        raise RuntimeError('命令失败，退出码 '+str(status)+'；请查本地日志')


def artifacts(cwd, patterns, root):
    hits = {}
    for pattern in patterns:
        for p in cwd.glob(pattern):
            require(not p.is_symlink(), '拒绝链接产物')
            checked_location(p,root)
            require(p.is_dir() or p.is_file(), '非法产物')
            if p.is_dir():
                hits[p] = None
            elif p.stat().st_size:
                hits[p] = (p.stat().st_mtime_ns,p.stat().st_size,sha256(p))
    return hits


def build(opts, target, dest):
    argv, cwd, patterns = plan(opts.root, target, 'build' if opts.action == 'inspect' else opts.action, opts.scheme, opts.unsigned_release)
    if opts.action == 'inspect':
        return 'planned', '可尝试构建，尚未执行', None
    if not argv:
        final = dest/'web.zip'
        pack(cwd,final,True)
        return 'built','仅静态网页，未验证运行',final
    require(opts.isolated, '运行项目脚本须确认已授权的隔离节点')
    prior = artifacts(cwd, patterns, opts.root)
    require(None not in prior.values(), '请在干净构建副本运行，禁止覆盖已有目录产物')
    run(argv,cwd,dest/'private.log')
    fresh = [p for p,v in artifacts(cwd,patterns,opts.root).items() if p not in prior or prior[p]!=v]
    if not fresh:
        raise RuntimeError('命令完成但没有新产物；旧文件不计入成功')
    if opts.action == 'test':
        import xml.etree.ElementTree as ET
        count = 0
        for f in fresh:
            require(f.stat().st_size < 4 * 1024**2, '测试报告过大')
            suite = ET.parse(f).getroot()
            if suite.findall('.//failure') or suite.findall('.//error'):
                raise RuntimeError('测试报告中存在失败')
            count += sum(t.find('skipped') is None for t in suite.iter('testcase'))
        if not count:
            raise RuntimeError('没有实际执行的测试')
        return 'tested', f'单元测试 {count} 项；不代表真机通过',None
    require(len(fresh)==1,'多个新产物，请指定单一构建变体并分别核实')
    item = fresh[0]
    if item.is_dir():
        final = dest/'bundle.zip'
        pack(item,final)
    else:
        final = dest/('artifact'+item.suffix)
        with item.open('rb') as src, final.open('xb') as sink:
            import shutil
            shutil.copyfileobj(src,sink)
    return 'built', '仅编译，未验安装或签名',final


def device(opts,target,dest):
    require(opts.isolated and opts.device and re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}',opts.device),
            '仅可使用已授权独占设备，必须显式指定 ID')
    ident = opts.device
    root = opts.root
    log = dest/'private.log'
    if opts.action=='install':
        ext = {'harmony':'.hap','android':'.apk'}.get(target)
        require(ext and opts.artifact and opts.artifact.suffix.lower()==ext,'仅支持指定 APK 或 HAP')
        p = checked_location(opts.artifact, root)
        require(p.is_file() and not p.is_symlink() and sha256(p)==opts.digest, '需核对将安装的产物 SHA-256')
        cmd = [cli('adb',root),'-s',ident,'install'] if target=='android' else [cli('hdc',root),'-t',ident,'install']
        run([*cmd,str(p.resolve())],root,log)
        if log.stat().st_size > 65536 or not re.search(r'(?im)^(?:Success\s*$|.*successfully\b)', log.read_text(errors='replace')):
            raise RuntimeError('安装工具未返回明确成功回执')
        return 'installed','仅安装回执，未验证启动和功能',p
    shot = dest/'capture.png'
    if target == 'android':
        with shot.open('xb') as f:
            run([cli('adb',root),'-s',ident,'exec-out','screencap','-p'],root,log,f)
    elif target == 'harmony':
        run([cli('devecocli',root),'ui','screenshot','--device',ident,'--path',str(dest)],root,log)
        files = list(dest.glob('*.png'))
        require(len(files)==1 and not files[0].is_symlink(),'截屏未产生唯一 PNG')
        shot = files[0]
    elif target == 'ios':
        require(sys.platform=='darwin' and re.fullmatch(r'[A-Fa-f0-9-]{36}',ident), '需 Mac 上指定 UDID 的模拟器')
        run([cli('xcrun',root),'simctl','io',ident,'screenshot',str(shot)],root,log)
    else:
        raise Blocked('此平台暂无截图适配')
    with shot.open('rb') as f:
        if f.read(8)!=b'\x89PNG\r\n\x1a\n' or shot.stat().st_size < 45:
            raise RuntimeError('截图格式不正确')
    return 'captured', '屏幕证据，不代表功能通过'+('（模拟器）' if target=='ios' else ''),shot


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('action',choices=['inspect','build','test','install','capture','sample','prepare','guides','guide','sign','preview'])
    ap.add_argument('--root',type=Path,default=Path.cwd())
    ap.add_argument('--target',choices=TARGETS,action='append')
    ap.add_argument('--out',type=Path)
    ap.add_argument('--scheme')
    ap.add_argument('--isolated',action='store_true',help='Confirm disposable trusted environment, not a sandbox switch')
    ap.add_argument('--device')
    ap.add_argument('--artifact',type=Path)
    ap.add_argument('--digest')
    ap.add_argument('--name')
    ap.add_argument('--sources', type=Path, default=BUNDLE.parent/'sources')
    ap.add_argument('--key-dir', type=Path, help='Private per-app test identity directory, outside the project')
    ap.add_argument('--confirm-in-workbench', action='store_true')
    ap.add_argument('--duration', type=int, default=300, help='Preview seconds (1 to 900)')
    ap.add_argument('--unsigned-release', action='store_true', help='Android Gradle or Harmony entry, with signing disabled in project')
    args=ap.parse_args()
    if args.action!='sign' and (args.key_dir or args.confirm_in_workbench):
        ap.error('密钥只可在独立 sign 步骤指定')
    if args.unsigned_release and args.action!='build':
        ap.error('--unsigned-release 仅用于 build')
    args.root=args.root.resolve()
    if args.action=='guide':
        from guides import guide
        try:
            print(guide(args.name, args.sources))
            return 0
        except (Blocked, OSError, ValueError) as e:
            print(str(e),file=sys.stderr)
            return 1
    if args.action=='guides':
        print((BUNDLE/'guides.json').read_text(encoding='utf-8'))
        return 0
    targets=list(dict.fromkeys(args.target or TARGETS))
    if not args.out or args.out.exists() or args.out.is_symlink():
        ap.error('指定不存在的 --out 目录，旧记录不会被覆盖')
    dest=args.out.resolve()
    if args.action in ('sign','preview'):
        if not args.target or len(targets)!=1:
            ap.error('请显式指定一个目标系统')
        if args.action=='sign' and args.key_dir and dest.is_relative_to(args.key_dir.resolve()):
            ap.error('不能向密钥目录写入产物')
        dest.mkdir(mode=0o700, parents=True)
        if args.action=='sign':
            from signing import run_sign
            return run_sign(args,dest)
        from preview import run_preview
        try:
            return run_preview(args,dest)
        except (Blocked, RuntimeError, OSError, KeyboardInterrupt) as e:
            print(str(e) if isinstance(e, (Blocked, RuntimeError)) else '预览已中断',file=sys.stderr)
            return 1
    if args.action=='prepare':
        from samples import prepare
        try:
            prepare(args,run)
            return 0
        except (RuntimeError,OSError,Blocked) as e:
            print(str(e),file=sys.stderr)
            return 1
    if args.action=='sample':
        from samples import sample
        sample(dest,targets)
        return 0
    if not args.root.is_dir() or dest.is_relative_to(args.root):
        ap.error('需要有效工程目录，输出必须位于工程之外')
    if args.action!='inspect' and not args.target:
        ap.error('执行操作必须显式指定 --target')
    if args.action in ('install','capture') and len(targets)!=1:
        ap.error('设备操作每次限一个系统和一台设备')
    dest.mkdir(mode=0o700,parents=True)
    results=[]
    for target in targets:
        folder=dest/target
        folder.mkdir(mode=0o700)
        start=time.monotonic()
        stack='unknown'
        result={'target':target,'action':args.action,'sha256':'','file':''}
        try:
            stack=detect(project(args.root,target))
            handler=device if args.action in ('install','capture') else build
            state,reason,path=handler(args,target,folder)
            if path:
                result.update(sha256=sha256(path),file=path.name if state=='installed' else str(path.relative_to(dest)))
        except Blocked as e:
            state,reason='blocked',str(e)
        except (RuntimeError,OSError,ValueError,zipfile.BadZipFile,ParseError) as e:
            state,reason='failed',str(e) if isinstance(e,RuntimeError) else type(e).__name__
        result.update(state=state,reason=reason,stack=stack,skills=skills(stack,target),
                      elapsedMs=round(1000*(time.monotonic()-start)))
        if args.device:
            result['deviceHash']=hashlib.sha256(args.device.encode()).hexdigest()[:16]
        results.append(result)
        print(target,stack,state,reason)
        temp=dest/'.partial'
        with temp.open('x',encoding='utf-8') as f:
            json.dump(dict(schema='clarvy.app/1',at=int(time.time()),results=results),f,ensure_ascii=False,indent=2)
        temp.replace(dest/'report.json')
    return int(any(r['state'] in ('failed','blocked') for r in results))


if __name__=='__main__':
    sys.exit(main())
