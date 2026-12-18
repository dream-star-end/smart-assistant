"""Declarative recipes. Never load commands, tools, or arguments from a project manifest."""
import json
import os
import platform
import re
import shutil
from pathlib import Path

TARGETS = ('harmony', 'android', 'ios', 'windows', 'macos', 'linux', 'web')
HOSTS = {'windows': 'Windows', 'macos': 'Darwin', 'linux': 'Linux', 'ios': 'Darwin'}
DESKTOP = {'windows', 'linux', 'macos'}
BUNDLE = Path(__file__).resolve().parent


def bounded_json(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 1024 * 1024:
        return {}
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except (ValueError, OSError):
        return {}


def detect(p):
    info = bounded_json(p / 'package.json')
    deps = set()
    for k in ('dependencies', 'devDependencies'):
        if isinstance(info.get(k), dict):
            deps.update(info[k])
    has = lambda f: (p / f).is_file() and not (p / f).is_symlink()
    if '@dcloudio/uni-app' in deps or (has('pages.json') and has('manifest.json')):
        return 'uni-app'
    if has('pubspec.yaml'):
        return 'flutter'
    if has('Index.ets'):
        return 'arkui-page'
    if has('build-profile.json5') or has('AppScope/app.json5'):
        return 'arkui-x' if (p / '.arkui-x').is_dir() else 'arkui'
    if has('src-tauri/tauri.conf.json'):
        return 'tauri'
    if 'electron' in deps:
        return 'electron'
    if 'expo' in deps:
        return 'expo'
    if 'react-native' in deps:
        return 'react-native'
    if has('settings.gradle') or has('settings.gradle.kts'):
        return 'gradle'
    if any(p.glob('*.xcodeproj')) or any(p.glob('*.xcworkspace')):
        return 'xcode'
    if has('index.html'):
        return 'static'
    return 'unknown'


def project(root, target):
    # Only predefined paths. Users explicitly point --root at other monorepo locations.
    if detect(root) != 'unknown':
        return root
    names = [target]
    if target in DESKTOP:
        names.append('desktop')
    if target in ('android', 'ios'):
        names.append('mobile')
    for name in names:
        p = root / name
        if p.is_dir() and not p.is_symlink() and detect(p) != 'unknown':
            return p
    return root


def skills(stack, target):
    selected = {
        'android': ['android-cli', 'android-permissions-security', 'camerax', 'testing-setup'],
        'ios': ['swiftui-expert-skill'], 'macos': ['swiftui-expert-skill'],
        'harmony': ['deveco-cli'],
    }.get(target, [])
    if stack == 'expo':
        selected = ['expo-project-structure', 'expo-dev-client', 'expo-module', 'react-native-best-practices']
    if stack == 'react-native':
        selected = ['react-native-best-practices']
    if stack == 'flutter':
        selected = ['flutter-add-integration-test']
    return selected


class Blocked(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Blocked(reason)


def checked_location(p, anchor):
    require(p.resolve().is_relative_to(anchor.resolve()), '路径越出工程')
    return p


def cli(name, root):
    found = shutil.which(name)
    require(found and Path(found).is_absolute() and not Path(found).resolve().is_relative_to(root),
            '缺少可信工具：' + name)
    return found


def plan(root, target, action, scheme=None, unsigned=False):
    """Return argv, cwd, artifact globs. Probe is read-only and never starts project tools."""
    p = project(root, target)
    stack = detect(p)
    require(stack not in ('unknown', 'uni-app'), '未识别工程或需使用 DCloud 官方打包路径')
    require(stack != 'arkui-page', '仅有原生页面，先在授权 CLT 节点用 prepare 创建工程')
    if unsigned:
        require(action == 'build' and ((target == 'android' and stack in ('gradle','expo','react-native'))
                or (target == 'harmony' and stack in ('arkui','arkui-x'))), '此工程暂不支持未签名变体')
    if target in HOSTS:
        require(platform.system() == HOSTS[target], f'需 {HOSTS[target]} 节点')
    if stack == 'static' and target == 'web':
        require(action == 'build', '静态网页需另用浏览器验证')
        return [], p, []
    if stack == 'flutter':
        require(target != 'harmony', '需单独验证 Flutter OH 工具链与插件')
        require(action == 'build', '请按现有 Flutter 工程选择测试套件')
        dest = {'android': 'apk'}.get(target, target)
        args = [cli('flutter', root), 'build', dest]
        if target == 'ios':
            args += ['--simulator', '--debug', '--no-codesign']
        elif target != 'web':
            args += ['--debug']
        return args, p, {
            'android': ['build/app/outputs/flutter-apk/*debug.apk'],
            'ios': ['build/ios/iphonesimulator/*.app'],
            'web': ['build/web'],
            'macos': ['build/macos/Build/Products/Debug/*.app'],
            'linux': ['build/linux/*/debug/bundle'],
            'windows': ['build/windows/*/runner/Debug'],
        }[target]
    if stack == 'tauri' and target in DESKTOP:
        require(action == 'build', '请单独执行桌面回归')
        return [cli('cargo', root), 'tauri', 'build', '--debug', '--no-bundle'], p, [
            'src-tauri/target/debug/inspection' + ('.exe' if target == 'windows' else '')]
    if stack in ('expo','react-native') and target in ('android','ios'):
        require((p/target).is_dir(), '尚无原生目录；开发者确认后在副本执行 Prebuild，不用 --clean')
        p = checked_location(p / target, root)
        stack = detect(p)
    if stack in ('arkui', 'arkui-x') and target == 'harmony':
        require(action == 'build', '请选定设备后使用 UiTest，不默认首台设备')
        if platform.system() == 'Linux':
            require(os.getenv('DEVECO_CLI_CLT_PATH') and Path(os.environ['DEVECO_CLI_CLT_PATH']).is_dir(),
                    '需在已授权节点配置 DEVECO_CLI_CLT_PATH')
        return [cli('devecocli',root), 'build', '--modules', 'entry', '--build-mode', 'release' if unsigned else 'debug'], p, [
            'entry/build/*/outputs/*/*-unsigned.hap' if unsigned else 'entry/build/*/outputs/*/*.hap']
    if stack == 'arkui-x' and target in ('android', 'ios') and action == 'build':
        return [cli('ace',root), 'build', 'apk' if target == 'android' else 'ios'], p, [
            'build/**/*.apk' if target == 'android' else 'build/**/*.app']
    if stack == 'gradle' and target == 'android':
        wrapper = p / 'gradlew'
        if wrapper.is_file() and os.name != 'nt':
            args = [cli('sh',root), str(checked_location(wrapper, root))]
        else:
            args = [cli('gradle',root)]
        if unsigned:
            return args + ['--no-daemon', ':app:assembleRelease'], p, ['app/build/outputs/apk/release/*-unsigned.apk']
        return args + ['--no-daemon', ':app:assembleDebug' if action == 'build' else ':app:testDebugUnitTest'], p, [
            'app/build/outputs/apk/debug/*.apk' if action == 'build' else 'app/build/test-results/testDebugUnitTest/TEST-*.xml']
    if stack == 'xcode' and target in ('ios', 'macos'):
        require(action == 'build', '请使用开发者选定的 XCTest 测试目标')
        projects = list(p.glob('*.xcworkspace')) or list(p.glob('*.xcodeproj'))
        require(len(projects)==1, '请选择仅含一个 Xcode 工程或工作空间的目录')
        x = checked_location(projects[0],root)
        name = scheme or x.stem
        require(re.fullmatch(r'[\w .-]{1,80}', name) and not name.startswith('-'), '无效的 scheme')
        sdk = 'iphonesimulator' if target == 'ios' else 'macosx'
        return [cli('xcodebuild',root), '-workspace' if x.suffix=='.xcworkspace' else '-project',
                str(x), '-scheme', name, '-configuration','Debug','-sdk',sdk,'-derivedDataPath',
                str(checked_location(p/'.app-derived',root)), 'CODE_SIGNING_ALLOWED=NO','build'], p, [
                    '.app-derived/Build/Products/Debug'+('-iphonesimulator' if target=='ios' else '')+'/*.app']
    raise Blocked(f'{stack} 与 {target} 暂无匹配的受控命令，请按原工程流程验证')
