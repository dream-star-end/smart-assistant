"""Source-only snapshots and literal edits. These are guardrails, not a sandbox."""
import difflib
import hashlib
import json
import os
from pathlib import Path
import re
import stat

MiB = 1024**2
SKIP = {'.git','.gradle','.idea','.hvigor','build','node_modules','oh_modules','__pycache__'}
SECRETS = {'.pem','.key','.keystore','.jks','.p12','.pfx','.p7b','.cer','.mobileprovision','.der'}
EDITABLE = {'.js','.jsx','.ts','.tsx','.css','.html','.kt','.java','.ets','.swift','.dart','.mjs','.cpp'}
LOCKED = re.compile(r'(^|[./_-])(androidtest|ohostest|test|tests|testcase|spec|fixture|fixtures|mock|mocks|e2e|__tests__|coverage|build|config|gradle|hvigor|vendor|scripts|tooling|generated)([./_-]|$)',re.I)


class Invalid(Exception):
    pass


def require(ok, why='输入或证据无效'):
    if not ok:
        raise Invalid(why)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read(path, limit=256*1024):
    info=path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink==1 and info.st_size<=limit
            and path.absolute()==path.resolve(), '拒绝非普通文件、链接或超限文件')
    data=path.read_bytes()
    require(len(data)==info.st_size,'读取时文件发生变化')
    return data


def encode(value):
    return (json.dumps(value,sort_keys=True,indent=2,ensure_ascii=False)+'\n').encode()


def snapshot(root, dest=None, *, initial=False):
    require(root.is_dir() and root.absolute()==root.resolve() and not root.is_symlink(), '需要可信的实际源码目录')
    if dest:
        dest.mkdir(mode=0o700)
    items=[]
    size=0
    def fail(error):
        raise error
    for directory, dirs, files in os.walk(root, onerror=fail):
        here=Path(directory)
        rel=here.relative_to(root)
        if initial:
            dirs[:]=[n for n in dirs if n not in SKIP]
        for name in dirs+files:
            p=here/name
            require(not p.is_symlink() and p.resolve()==p.absolute()
                    and not re.search(r'[\x00-\x1f\\:]',name),'工程含链接或不支持的路径')
            require(not name.lower().startswith('.env') and name.lower() not in {
                '.npmrc','.ohpmrc','local.properties','credentials.json','id_ed25519','id_rsa',
                'google-services.json','googleservice-info.plist'} and p.suffix.lower() not in SECRETS,
                '先移除本地配置或凭据，只提供干净副本')
        for name in files:
            p=here/name
            data=read(p,32*MiB)
            size+=len(data)
            require(size<=256*MiB and len(items)<15000, '工程过大，请指定独立子工程')
            key=(rel/name).as_posix()
            mode=bool(p.stat().st_mode & 0o111) if os.name=='posix' else False
            items.append((key,sha(data),mode))
            if dest:
                out=dest/key
                out.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
                with out.open('xb') as f:
                    f.write(data)
                out.chmod(0o700 if mode else 0o600)
    require(items,'工程为空')
    return sha(encode(sorted(items)))


def edits(proposal, seed, expected):
    data=json.loads(read(proposal))
    require(type(data) is dict and set(data)=={'baseSha256','edits'} and data['baseSha256']==expected,
            '候选未绑定本次原始源码')
    rows=data['edits']
    require(type(rows) is list and 1<=len(rows)<=16, '最多 16 处字面量替换')
    originals, changes={},{}
    for row in rows:
        require(type(row) is dict and set(row)=={'path','before','after'}
                and all(type(x) is str and '\0' not in x for x in row.values()))
        name,before,after=row['path'],row['before'],row['after']
        require(re.fullmatch(r'[\w/@.+-]{1,240}',name) and all(
            part and not part.startswith('.') for part in name.split('/'))
            and Path(name).suffix.lower() in EDITABLE and not LOCKED.search(name)
            and not re.search(r'(?:Test|Tests|Spec)\.\w+$',name,re.I)
            and not any(s in name.lower() for s in ('hvigor','vite.config','webpack','jest.config')),
            '只允许修改既有业务源文件，不能改用例、依赖和构建配置')
        p=seed/name
        require(p.is_file() and p.resolve().is_relative_to(seed),'候选路径不存在或越界')
        if name not in changes:
            originals[name]=changes[name]=read(p,2*MiB).decode('utf8')
        require(before and before!=after and changes[name].count(before)==1, '替换必须准确命中唯一原文')
        changes[name]=changes[name].replace(before,after,1)
    require(len(changes)<=6 and all(changes[k]!=v for k,v in originals.items()),'候选为空或超过 6 个文件')
    patch=[]
    for name in sorted(changes):
        for line in difflib.unified_diff(originals[name].splitlines(True),changes[name].splitlines(True),
                                         fromfile='a/'+name,tofile='b/'+name):
            patch.append(line if line.endswith('\n') else line+'\n\\ No newline at end of file\n')
    return changes,''.join(patch).encode()
