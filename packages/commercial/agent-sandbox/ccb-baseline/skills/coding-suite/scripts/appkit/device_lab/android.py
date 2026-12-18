"""ADB adapter for one authorized, dedicated test handset. No arbitrary shell.

The controller owns the exclusive lease, validates frame geometry, calls
foreground() before each input and before/after every frame, and pins a private
APK snapshot. Use a single display, with notifications and overlays disabled.
"""
from pathlib import Path
import re


_SERIAL = re.compile(r'[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}')
_APP = re.compile(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+')


def _require(ok):
    if not ok:
        raise RuntimeError('设备、目标应用或签名检查未通过')


def devices(run) -> dict[str, str]:
    lines = run(['devices']).decode('utf-8', 'replace').splitlines()
    _require('List of devices attached' in lines)
    result = {}
    for line in lines[lines.index('List of devices attached')+1:]:
        parts = line.split()
        if len(parts) < 2 or not _SERIAL.fullmatch(parts[0]):
            continue
        serial, state = parts[:2]
        _require(serial not in result)
        result[serial] = {'device': 'ready', 'unauthorized': 'unauthorized',
                          'no': 'unauthorized'}.get(state, 'offline')
    return result


def _check_apk(path, app):
    from runner import run_tool
    _require(path.is_absolute() and path.resolve() == path and path.is_file()
             and path.suffix == '.apk')
    verified = run_tool('apksigner', ['verify', '--verbose', str(path)]).decode('utf-8', 'replace')
    _require(re.search(r'^Verified using v[23] [^\r\n]*: true\r?$', verified, re.M)
             and re.search(r'^Number of signers: 1\r?$', verified, re.M))
    manifest = run_tool('aapt2', ['dump', 'badging', str(path)]).decode('utf-8', 'replace')
    _require(re.findall(r"^package: name='([^']+)'", manifest, re.M) == [app])


def _inputs(*coords):
    _require(all(type(x) is int and 0 <= x < 16384 for x in coords))
    return [str(x) for x in coords]


class Android:
    def __init__(self, run, device: str, app: str, ability: str):
        _require(_SERIAL.fullmatch(device) and _APP.fullmatch(app))
        self.run, self.device, self.app = run, device, app

    def _adb(self, *args, **options):
        return self.run(['-s', self.device, *args], **options)

    def _shell(self, *args, **options):
        return self._adb('shell', *args, **options).decode('utf-8', 'replace')

    def _user(self):
        user = self._shell('am', 'get-current-user').strip()
        _require(re.fullmatch('[0-9]{1,5}', user))
        return user

    def foreground(self) -> bool:
        dump = self._shell('dumpsys', 'window', limit=4*1024**2)
        focus = re.findall(r'^\s*mCurrentFocus=(.*)$', dump, re.M)
        if len(focus) != 1:
            return False
        current = focus[0].strip()
        if not re.fullmatch(r'Window\{[a-fA-F0-9]+ u\d+ ' + re.escape(self.app)
                            + r'/[A-Za-z0-9_.$]+\}', current):
            return False
        # Check the actual window owner, not just its app-controlled title.
        owners = re.findall(r'^\s*Window #\d+ ' + re.escape(current)
                            + r':\s*\n\s*mDisplayId=0\b[^\n]*\n\s*mOwnerUid=\d+ '
                              r'[^\n]*?\bpackage=([^\s]+)', dump, re.M)
        return owners == [self.app]

    def frame(self) -> bytes:
        return self._adb('exec-out', 'screencap', '-p', limit=16*1024**2)

    def tap(self, x, y):
        self._shell('input', 'tap', *_inputs(x, y))

    def swipe(self, x, y, x2, y2):
        self._shell('input', 'swipe', *_inputs(x, y, x2, y2), '350')

    def back(self):
        self._shell('input', 'keyevent', 'KEYCODE_BACK')

    def launch(self):
        user = self._user()
        intent = ['--user', user, '-a', 'android.intent.action.MAIN',
                  '-c', 'android.intent.category.LAUNCHER']
        comp = self._shell('cmd', 'package', 'resolve-activity', '--components',
                           *intent, '-p', self.app).strip()
        _require(re.fullmatch(re.escape(self.app) + r'/\.?[A-Za-z_][A-Za-z0-9_.]*', comp))
        output = self._shell('am', 'start', '-W', *intent, '-n', comp, timeout=20)
        _require('Status: ok' in output.splitlines() and 'Error:' not in output)

    def diagnostics(self) -> dict[str, int]:
        # UID, not a stale PID: includes failed processes, but no shared UID.
        user = self._user()
        lines = self._shell('cmd', 'package', 'list', 'packages', '-U',
                            '--user', user, limit=1024**2).splitlines()
        rows = [re.fullmatch(r'package:(\S+) uid:([0-9]+)', s) for s in lines]
        _require(rows and all(rows))
        matches = [m[2] for m in rows if m[1] == self.app]
        _require(len(matches) == 1)
        uid = matches[0]
        _require(int(uid) // 100000 == int(user) and 10000 <= int(uid) % 100000 <= 19999
                 and sum(m[2] == uid for m in rows) == 1)
        logs = self._shell('logcat', '-d', '-t', '200', '-b', 'main', '-b', 'crash',
                           '--uid='+uid, '-v', 'raw', limit=1024**2)
        # Marker counts, not unique incidents. Never return lines, PID or names.
        patterns = {'crash': r'FATAL EXCEPTION:|Fatal signal \d+', 'anr': r'\bANR in ',
                    'exception': r'\b[\w.]*Exception\b', 'fatal': r'\bfatal\b'}
        return {key: len(re.findall(rx, logs, re.I)) for key, rx in patterns.items()}

    def install(self, path: Path):
        _check_apk(path, self.app)
        user = self._user()
        listing = self._shell('cmd', 'package', 'list', 'packages', '-u', limit=1024**2)
        lines = listing.splitlines()
        _require('package:android' in lines and all(re.fullmatch(r'package:\S+', s) for s in lines)
                 and 'package:' + self.app not in lines)
        # Modern PackageManager defaults to replacing apps; -R is mandatory,
        # even after the preflight, to close a concurrent installation race.
        status = self._adb('install', '--streaming', '-R', '--user', user,
                           str(path), timeout=120).decode('utf-8', 'replace')
        _require(status.strip().splitlines()[-1:] == ['Success'] and 'Failure' not in status)
