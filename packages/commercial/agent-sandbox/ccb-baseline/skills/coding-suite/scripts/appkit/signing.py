"""One artifact, one developer test identity, one approval. No signing daemon."""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import tempfile
import time
import zipfile

from routing import Blocked, require

SUFFIX = {'android': '.apk', 'harmony': '.hap'}
SESSION_SECONDS = 300


def _publish(folder, name, value):
    with tempfile.NamedTemporaryFile('w', dir=folder, encoding='utf-8', delete=False) as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
    try:
        os.link(f.name, folder/name)
    finally:
        os.unlink(f.name)


def _snapshot(source, dest):
    digest = hashlib.sha256()
    # Pin the exact bytes shown to the user. Never reopen the original for signing.
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        st = os.fstat(f.fileno())
        require(stat.S_ISREG(st.st_mode) and 0 < st.st_size <= 512 * 1024**2, '仅支持 512 MiB 内的普通文件')
        with dest.open('xb') as out:
            while block := f.read(1024**2):
                require(out.tell()+len(block) <= st.st_size, '文件已改变')
                digest.update(block)
                out.write(block)
            require(out.tell() == st.st_size, '文件复制不完整')
    return digest.hexdigest()


def _confirm(folder, target, sha, size, nonce):
    # The workbench can only confirm this pinned request. No user-supplied file
    # paths, shell arguments, credentials or device identifiers cross the bridge.
    end = time.monotonic()+SESSION_SECONDS
    request = dict(schema='clarvy.sign/1', nonce=nonce, target=target, sourceSha256=sha)
    _publish(folder, 'ready.json', dict(request, bytes=size, expiresAt=int(time.time())+SESSION_SECONDS))
    print('请在应用开发 → 测试签名中选择本次 --out 目录，核对 SHA-256：', sha, flush=True)
    grant = folder/('approve-'+nonce+'.json')
    while time.monotonic() < end:
        if os.path.lexists(grant):
            with os.fdopen(os.open(grant, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
                require(stat.S_ISREG(os.fstat(f.fileno()).st_mode), '无效确认文件')
                data = f.read(1025)
            # Chromium creates an empty entry before atomically closing its writer.
            if data:
                require(len(data) <= 1024 and json.loads(data) == request, '签名确认不匹配')
                return
        time.sleep(.25)
    raise Blocked('签名确认已过期，未使用密钥')


def _run(target, source, output, keys):
    if target == 'android':
        from sign_android import sign
    else:
        from sign_hap import sign
    return sign(source, output, keys)


def run_sign(opts, folder):
    target = opts.target[0]
    result = dict(target=target, action='sign', sha256='', file='', state='blocked')
    start = time.monotonic()
    nonce = secrets.token_hex(16)
    try:
        require(os.name == 'posix' and opts.isolated, '仅在开发者授权的独立 POSIX 签名节点运行')
        ext = SUFFIX.get(target)
        require(ext and opts.artifact and opts.artifact.suffix.lower() == ext, '明确指定 Android APK 或鸿蒙 HAP')
        require(opts.key_dir and opts.key_dir.is_absolute(), '需要独立的绝对 --key-dir 路径')
        keys = opts.key_dir
        source = opts.artifact.absolute()
        require(keys == keys.resolve() and source == source.resolve()
                and not source.is_relative_to(keys) and not folder.is_relative_to(keys)
                and not keys.is_relative_to(folder), '拒绝符号链接、密钥与输入输出目录交叉')
        require(opts.confirm_in_workbench or re.fullmatch('[0-9a-f]{64}', opts.digest or ''),
                '自动签名必须用 --digest 锁定可信源摘要，或用 --confirm-in-workbench 单次确认')
        if target == 'harmony':
            require((keys/'hap-debug.json').is_file(), '请在独立节点配置开发者调试证书与匹配的调试 Profile')
            require(os.getenv('HAP_SIGN_TOOL'), '请配置已核实的 HAP_SIGN_TOOL')
        with tempfile.TemporaryDirectory(dir=folder.parent) as tmp:
            staged = Path(tmp)/('source'+ext)
            sha = _snapshot(source, staged)
            result['sourceSha256'] = sha
            if opts.digest is not None:
                require(sha == opts.digest, '源产物 SHA-256 不匹配，未签名')
            if opts.confirm_in_workbench:
                _confirm(folder, target, sha, staged.stat().st_size, nonce)
            output = Path(tmp)/('test-signed'+ext)
            proof = _run(target, staged, output, keys)
            if not (proof.get('verified') is True and proof.get('sourceSha256') == sha
                    and re.fullmatch('[a-f0-9]{64}', proof.get('certificateSha256', ''))
                    and proof.get('bytes') == output.stat().st_size
                    and re.fullmatch('[a-f0-9]{64}', proof.get('sha256', ''))):
                raise RuntimeError('invalid proof')
            os.link(output, folder/output.name)
            result.update(state='signed', reason='测试签名及验签通过；不代表设备信任或安装成功',
                          sha256=proof['sha256'], file=output.name, signature=proof)
    except Blocked as e:
        result.update(reason=str(e))
    except (RuntimeError, ValueError, OSError, zipfile.BadZipFile, subprocess.SubprocessError):
        result.update(state='failed', reason='签名未完成，请核对未签名包、工具版本、权限、测试身份和授权文件')
    except KeyboardInterrupt:
        result.update(reason='操作已中断，请检查本地目录')
    finally:
        (folder/'ready.json').unlink(missing_ok=True)
    result['elapsedMs'] = round(1000*(time.monotonic()-start))
    _publish(folder, 'report.json', dict(schema='clarvy.app/1', at=int(time.time()), nonce=nonce, results=[result]))
    print(target, result['state'], result['reason'])
    return int(result['state'] != 'signed')
