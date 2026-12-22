"""ADB adapter for one authorized, dedicated test handset. No arbitrary shell.

The controller owns the exclusive lease, validates frame geometry, calls
foreground() before each input and before/after every frame, and pins a private
APK snapshot. Use a single display, with notifications and overlays disabled.
"""
import base64
from pathlib import Path
import re
import shlex


_SERIAL = re.compile(r'[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}')
_APP = re.compile(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+')
_TEXT_FORBIDDEN = re.compile(r'[\x00-\x08\x0b-\x1f\x7f]')
_ANSI_RE = re.compile(r'\x1b\[[0-9;]*[A-Za-z]')
_PATH_RE = re.compile(r'/(?:home|var|root|work|tmp|etc|opt|usr|run|data/local/tmp|data/app|Users)/[^\s\'",;:\])\}]+')
_SECRET_RE = re.compile(
    r'(?i)(?:-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?|bearer\s+[A-Za-z0-9._~+/=-]{8,}|'
    r'(?:password|passwd|secret|token|apikey|api_key|private_key|storePassword|keyPassword)\s*[:=]\s*[^\s,;\"\'`]+)'
)
_DIAG_KEYWORDS = re.compile(r'(?i)FATAL EXCEPTION|Fatal signal|AndroidRuntime|Exception|Error:|ANR in|\bfatal\b|^\s*[EF]/')


def _sanitize_log_line(raw, limit=220):
    text = raw.decode('utf-8', 'replace') if isinstance(raw, bytes) else str(raw)
    text = _ANSI_RE.sub('', text)
    text = _SECRET_RE.sub('[REDACTED]', text)
    text = _PATH_RE.sub('[PATH]', text)
    text = re.sub(r'[\x00-\x1f\x7f]+', ' ', text).strip()
    return text[:limit]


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

    def longpress(self, x, y):
        self._shell('input', 'swipe', *_inputs(x, y, x, y), '650')

    def swipe(self, x, y, x2, y2):
        self._shell('input', 'swipe', *_inputs(x, y, x2, y2), '350')

    def back(self):
        self._shell('input', 'keyevent', 'KEYCODE_BACK')

    def text(self, value):
        _require(type(value) is str and 1 <= len(value) <= 500 and not _TEXT_FORBIDDEN.search(value))
        lines = value.split('\n')
        for idx, part in enumerate(lines):
            if part:
                if all(0x20 <= ord(ch) <= 0x7e for ch in part):
                    self._shell('input', 'text', shlex.quote(part.replace(' ', '%s')))
                else:
                    b64 = base64.b64encode(part.encode('utf-8')).decode('ascii')
                    out = self._shell('am', 'broadcast', '-a', 'ADB_INPUT_B64', '--es', 'msg', b64)
                    if 'result=-1' not in out:
                        self._shell('input', 'text', shlex.quote(part.replace(' ', '%s')))
            if idx < len(lines) - 1:
                self._shell('input', 'keyevent', 'KEYCODE_ENTER')

    def relaunch(self):
        user = self._user()
        self._shell('am', 'force-stop', '--user', user, self.app)
        self.launch()

    def key(self, name):
        if name == 'enter':
            self._shell('input', 'keyevent', 'KEYCODE_ENTER')
        elif name == 'backspace':
            self._shell('input', 'keyevent', 'KEYCODE_DEL')
        elif name == 'home':
            self._shell('input', 'keyevent', 'KEYCODE_HOME')
            self.launch()
        elif name == 'relaunch':
            self.relaunch()
        else:
            _require(False)

    def launch(self):
        user = self._user()
        intent = ['--user', user, '-a', 'android.intent.action.MAIN',
                  '-c', 'android.intent.category.LAUNCHER']
        comp = self._shell('cmd', 'package', 'resolve-activity', '--components',
                           *intent, '-p', self.app).strip()
        _require(re.fullmatch(re.escape(self.app) + r'/\.?[A-Za-z_][A-Za-z0-9_.]*', comp))
        output = self._shell('am', 'start', '-W', *intent, '-n', comp, timeout=20)
        _require('Status: ok' in output.splitlines() and 'Error:' not in output)

    def recent_logs(self, max_lines=30) -> list[str]:
        cap = min(max(1, int(max_lines)), 30)
        uid = None
        try:
            user = self._user()
            lines = self._shell('cmd', 'package', 'list', 'packages', '-U',
                                '--user', user, limit=1024**2).splitlines()
            rows = [re.fullmatch(r'package:(\S+) uid:([0-9]+)', s) for s in lines]
            if rows and all(rows):
                matches = [m[2] for m in rows if m[1] == self.app]
                if len(matches) == 1:
                    cand = matches[0]
                    if (int(cand) // 100000 == int(user)
                            and 10000 <= int(cand) % 100000 <= 19999
                            and sum(m[2] == cand for m in rows) == 1):
                        uid = cand
        except Exception:
            uid = None
        try:
            args = ['logcat', '-d', '-t', '40', '-b', 'main', '-b', 'crash']
            if uid is not None:
                args.append('--uid=' + uid)
            args.extend(['-v', 'brief'])
            raw = self._shell(*args, limit=512*1024)
        except Exception:
            return []
        collected = []
        for line in raw.splitlines():
            if uid is None:
                if not (self.app in line or 'FATAL EXCEPTION' in line or 'Fatal signal' in line or 'AndroidRuntime' in line):
                    continue
            elif not _DIAG_KEYWORDS.search(line):
                continue
            cleaned = _sanitize_log_line(line, limit=220)
            if cleaned:
                collected.append(cleaned)
        return collected[-cap:]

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
