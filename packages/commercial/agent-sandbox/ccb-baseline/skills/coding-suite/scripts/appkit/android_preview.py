"""Pack a developer-selected clean Android project for the personal offline builder."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import zipfile

LIMIT = 32 * 1024**2
SKIP = {'.git', '.gitignore', '.gitattributes', '.github', '.editorconfig', '.DS_Store',
        '.gradle', '.idea', 'build', 'node_modules', '.kotlin', 'out', '__pycache__', 'local.properties'}
SECRET = {'.jks', '.key', '.p12', '.pfx', '.pem', '.keystore', '.crt', '.der', '.p7b', '.kdbx'}
HOST = '/home/agent/.local/bin/host'
ENTRY = '/usr/local/libexec/clarvy-android-build'


def require(ok, message='不支持此工程，请提供干净的 Android 源码或隔离构建的单一测试 APK'):
    if not ok:
        raise ValueError(message)


def read(path, available):
    require(path.resolve() == path and path.is_file())
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= available)
    data = path.read_bytes()
    after = path.lstat()
    require(len(data) == info.st_size == after.st_size and os.path.samestat(info, after)
            and after.st_mtime_ns == info.st_mtime_ns)
    return data


def layout(root, plain=False):
    require(root.is_dir() and root.resolve() == root)
    settings = [d for d in [root, root/'android', root/'mobile/android']
                if any((d/f).is_file() for f in ('settings.gradle', 'settings.gradle.kts'))]
    require(len(settings) <= 1, '检测到多个工程，请指定单个 Android 根目录')
    if settings and not plain:
        return settings[0], 'gradle'
    base = settings[0] if settings else root
    candidates = [d for d in (base, base/'app/src/main', base/'src/main') if (d/'AndroidManifest.xml').is_file()]
    require(len(candidates) == 1)
    return candidates[0], 'java'


def package(root, plain=False):
    source, mode = layout(root, plain)
    require(source.resolve() == source)
    out = io.BytesIO()
    size = count = 0
    def fail(error):
        raise error
    with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_STORED) as z:
        for directory, dirs, files in os.walk(source, onerror=fail):
            here = Path(directory)
            dirs[:] = sorted(set(dirs) - SKIP)
            for name in dirs + sorted(files):
                if name in SKIP:
                    continue
                path = here/name
                rel = path.relative_to(source)
                if mode == 'java' and rel.parts[0] not in ('AndroidManifest.xml', 'src', 'java', 'res', 'assets', 'aidl', 'jniLibs', 'kotlin'):
                    continue
                require(not path.is_symlink() and not re.search(r'[\x00-\x1f\\:]', name))
                require(not name.startswith('.') and name.lower() not in (
                    'credentials.json', 'id_rsa', 'id_ed25519', 'google-services.json', 'key.properties',
                    'keystore.properties', 'signing.properties', 'secrets.properties',
                ) and path.suffix.lower() not in SECRET, '发现隐藏文件、凭据或签名材料，请先提供干净副本')
                if path.is_dir():
                    continue
                if mode == 'java':
                    require(rel.parts[0] in ('res', 'assets') or rel.as_posix() == 'AndroidManifest.xml'
                            or (rel.parts[0] in ('src', 'java') and path.suffix == '.java'),
                            '该项目需要 Gradle 及其离线依赖，不能静默忽略源码')
                require(path.suffix.lower() not in ('.apk', '.aab', '.apks'))
                if rel.as_posix() == 'gradle.properties':
                    require(not re.search(rb'(?i)password|token|private.?key|secret|signing', read(path, 65536)),
                            '请移除 gradle.properties 中的凭据')
                data = read(path, LIMIT-size)
                size += len(data)
                count += 1
                require(count <= 4096 and len(rel.as_posix().encode()) <= 300)
                z.writestr(zipfile.ZipInfo(rel.as_posix()), data)
    require(count > 0 and out.tell() <= LIMIT, '源码包超过 32 MiB 或为空')
    return mode, out.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--root', type=Path)
    group.add_argument('--apk', type=Path)
    parser.add_argument('--sha256')
    parser.add_argument('--plain-java', action='store_true')
    args = parser.parse_args()
    require(os.environ.get('OC_USER_ID') == '3' and Path(HOST).is_file(), '当前环境没有登记个人版构建入口')
    if args.apk:
        require(not args.plain_java and args.apk.suffix == '.apk')
        data = read(args.apk.absolute(), LIMIT)
        require(hashlib.sha256(data).hexdigest() == args.sha256, 'APK 摘要不匹配')
        mode = 'apk'
    else:
        require(not args.sha256)
        mode, data = package(args.root.absolute(), args.plain_java)
    wire = mode.encode() + b'\n' + data
    info = submit(wire, args.sha256 if args.apk else None)
    print('【设备预览：Android#'+info['digest']+'】')
    label = '已验签：' if args.apk else '已构建并验签：'
    print(label+info['app']+'。在右栏确认本次测试包后才会安装。本次预览包有效期最长 6 小时。')
    print('CLARVY_PREVIEW_V1 android '+info['digest'])


def submit(wire, pin=None):
    proc = subprocess.run([HOST, ENTRY], input=wire, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=420)
    require(len(proc.stdout) < 2048 and proc.stdout.startswith(b'{'), '隔离构建入口未就绪或资源繁忙')
    info = json.loads(proc.stdout)
    if proc.returncode or not info.get('ok'):
        reasons = {'gradle': 'Gradle 离线构建失败，请检查工程与缓存，或使用隔离 CI 已签名的 APK',
                   'java': 'Java 或 Android 资源编译失败，请检查源文件及 SDK 兼容性',
                   'verify': 'APK 缺少有效签名、启动页，或不兼容当前 API 29 x86 模拟器',
                   'busy': '构建节点繁忙或空间不足，请稍后再试'}
        base = reasons.get(info.get('stage'), '构建未完成，不会替换原有预览')
        loc = info.get('location', '')
        valid_loc = (isinstance(loc, str) and '..' not in loc and not loc.startswith('/')
                     and re.fullmatch(r'[\w./-]{1,120}\.(?:java|kt|xml|gradle(?:\.kts)?):\d{1,6}(?::\d{1,6})?', loc))
        err = info.get('error', '')
        clean_err = re.sub(r'[\x00-\x1f\x7f]+', ' ', err).strip()[:280] if isinstance(err, str) else ''
        if valid_loc and clean_err:
            raise ValueError(f'{base}（{loc}）：{clean_err}')
        if clean_err:
            raise ValueError(f'{base}：{clean_err}')
        if valid_loc:
            raise ValueError(f'{base}：{loc}')
        raise ValueError(base)
    require(re.fullmatch(r'[0-9a-f]{64}', info['digest']) and
            re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+', info['app'])
            and info['source'] == hashlib.sha256(wire).hexdigest()
            and (pin is None or info['digest'] == pin))
    return info


if __name__ == '__main__':
    try:
        main()
    except ValueError as e:
        sys.exit(str(e)[:360])
    except (OSError, KeyError, TypeError, subprocess.SubprocessError):
        sys.exit('未生成 Android 预览，请检查项目或构建节点')
