"""Build exactly one owner's app offline. Return a suggestion, never install or control."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import android_preview as android

BUILD = '/usr/local/libexec/clarvy-harmony-build'
TOOLS = {'android': (android.ENTRY, '/usr/local/libexec/clarvy-android-lab'),
         'harmony': (BUILD, '/usr/local/libexec/clarvy-harmony-project')}
SKIP = android.SKIP | {'.hvigor', '.preview', 'oh_modules', '.deveco', '.vscode', 'hvigorw', 'hvigorw.bat'}
REQUIRED = {'build-profile.json5', 'AppScope/app.json5', 'entry/src/main/module.json5',
            'entry/hvigorfile.ts', 'hvigorfile.ts'}
require = android.require


def capabilities():
    # Static, fixed paths only. Does not allocate a device, access projects or run a build.
    command = '; '.join("if test -x "+file+" && test ! -L "+file+"; then echo 1; else echo 0; fi"
                        for pair in TOOLS.values() for file in pair)
    answer = subprocess.check_output([android.HOST, command], timeout=15, stderr=subprocess.DEVNULL).splitlines()
    require(len(answer) == 4 and all(v in (b'0', b'1') for v in answer), '无法确认托管工具链状态')
    return {key: dict(builder=answer[i*2] == b'1', relay=answer[i*2+1] == b'1') for i, key in enumerate(TOOLS)}


def harmony_source(root):
    require(root.is_dir() and root.resolve() == root, '请指定单个鸿蒙工程根目录')
    buf = io.BytesIO()
    paths = set()
    def fail(exc):
        raise exc
    with zipfile.ZipFile(buf, 'w') as z:
        for directory, dirs, files in os.walk(root, onerror=fail):
            dirs[:] = sorted(set(dirs) - SKIP)
            for name in dirs + sorted(set(files) - SKIP):
                path = Path(directory)/name
                rel = path.relative_to(root).as_posix()
                require(not path.is_symlink() and len(rel.encode()) <= 300 and
                        not re.search(r'[\x00-\x1f\\:]', name) and not name.startswith('.') and
                        path.suffix.lower() not in android.SECRET | {'.p8', '.so', '.hap', '.hsp', '.har', '.apk'} and
                        name.lower() not in {'credentials.json', 'agconnect-services.json', 'id_rsa', 'id_ed25519',
                                             'service-account.json', 'signing.properties', 'secrets.properties'},
                        '请提供不含密钥、私有配置、链接和预编译包的鸿蒙工程')
                if path.is_dir():
                    continue
                # Do not ship sibling applications, the developer home, docs or tests.
                if not (rel in REQUIRED or rel in ('entry/build-profile.json5', 'oh-package.json5',
                        'entry/oh-package.json5', 'hvigor/hvigor-config.json5', 'oh-package-lock.json5',
                        'entry/oh-package-lock.json5') or rel.startswith(('entry/src/main/', 'AppScope/'))):
                    continue
                data = android.read(path, android.LIMIT-buf.tell())
                require(not re.search(rb'(?i)-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:storePassword|keyPassword|privateKey|clientSecret)\s*["\x27]?\s*[:=]', data),
                        '工程包含签名材料或凭据，不能提交预览')
                if rel.endswith('build-profile.json5'):
                    require(not re.search(rb'signingConfigs["\x27]?\s*:\s*\[\s*[^\s\]]', data),
                            '模拟器构建不能提交签名配置')
                paths.add(rel)
                require(len(paths) <= 4096, '鸿蒙工程文件过多')
                z.writestr(zipfile.ZipInfo(rel), data)
    require(REQUIRED <= paths and buf.tell() <= android.LIMIT, '需要 32 MiB 内、完整的单 entry 鸿蒙手机工程')
    return buf.getvalue()


def harmony(root):
    wire = harmony_source(root)
    proc = subprocess.run([android.HOST, BUILD], input=wire, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=350)
    require(len(proc.stdout) < 2048 and proc.stdout.startswith(b'{'), '鸿蒙构建节点不可用')
    info = json.loads(proc.stdout)
    if proc.returncode or not info.get('ok'):
        errors = {'busy': '资源繁忙或磁盘不足', 'verify': '请核对 targetSdkVersion=6.0.0(20)、单 entry 手机模块、ohos.want.action.home 和权限',
                  'build': '离线编译失败，检查 ArkTS、SDK 与工程依赖'}
        loc = info.get('location', '')
        valid_loc = (isinstance(loc, str) and '..' not in loc and not loc.startswith('/')
                     and re.fullmatch(r'[\w./-]{1,120}\.(?:ets|ts|json5?):\d{1,6}:\d{1,6}', loc))
        err = info.get('error', '')
        clean_err = re.sub(r'[\x00-\x1f\x7f]+', ' ', err).strip()[:280] if isinstance(err, str) else ''
        if info.get('stage') == 'build' and (valid_loc or clean_err):
            if valid_loc and clean_err:
                raise ValueError(f'鸿蒙：离线编译失败（{loc}）：{clean_err}')
            if valid_loc:
                raise ValueError(f'鸿蒙：离线编译失败：{loc}')
            raise ValueError(f'鸿蒙：离线编译失败：{clean_err}')
        suffix = '：'+loc if valid_loc else ('：'+clean_err if clean_err else '')
        raise ValueError('鸿蒙：'+errors.get(info.get('stage'), '节点未就绪')+suffix)
    require(re.fullmatch('[0-9a-f]{64}', info['digest']) and
            re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+', info['app']) and
            info['source'] == hashlib.sha256(wire).hexdigest(), 'HAP 回执不匹配')
    return info


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--capabilities', action='store_true')
    parser.add_argument('--platform', choices=TOOLS)
    parser.add_argument('--root', type=Path)
    args = parser.parse_args()
    require(os.environ.get('OC_USER_ID') == '3' and Path(android.HOST).is_file(), '当前环境未登记个人版构建入口')
    if args.capabilities:
        require(not args.platform and not args.root, '能力检查不接受项目')
        print(json.dumps(capabilities()))
        return
    require(args.root and args.platform, '请指定平台和工程')
    if args.platform == 'android':
        mode, data = android.package(args.root.absolute())
        info = android.submit(mode.encode()+b'\n'+data)
        title, kind = 'Android', '已构建并验签 APK'
    else:
        info = harmony(args.root.absolute())
        title, kind = '鸿蒙', '已构建并检查模拟器专用未签名 HAP'
    print('【设备预览：'+title+'#'+info['digest']+'】')
    print(kind+'：'+info['app']+'。本人在右栏确认后才安装，有效期最长 6 小时。')
    print('CLARVY_PREVIEW_V1', args.platform, info['digest'])


if __name__ == '__main__':
    try:
        main()
    except ValueError as exc:
        sys.exit(str(exc)[:360])
    except (OSError, KeyError, TypeError, subprocess.SubprocessError):
        sys.exit('原生预览未完成，请检查工程或构建节点')
