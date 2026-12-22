"""HDC device lab. Main process, default display, visible application window only."""
from pathlib import Path
import re
import secrets
import shlex
import tempfile

_SERIAL = r'[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}'
_FAIL = re.compile(rb'(?im)^\s*(?:\[fail\]|\[e\d+\]|error\b|failed\b|permission denied|device (?:offline|unauthorized)|.*?: not found\s*$)')
_LOG = re.compile(rb'^\s*\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+(\d+)\s+\d+\s+([FEWID])\s+(.+)$')
_TEXT_FORBIDDEN = re.compile(r'[\x00-\x08\x0b-\x1f\x7f]')
_ANSI_RE = re.compile(r'\x1b\[[0-9;]*[A-Za-z]')
_PATH_RE = re.compile(r'/(?:home|var|root|work|tmp|etc|opt|usr|run|clt|data/local/tmp|data/app|Users)/[^\s\'",;:\])\}]+')
_SECRET_RE = re.compile(
    r'(?i)(?:-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?|bearer\s+[A-Za-z0-9._~+/=-]{8,}|'
    r'(?:password|passwd|secret|token|apikey|api_key|private_key|storePassword|keyPassword)\s*[:=]\s*[^\s,;\"\'`]+)'
)
_DIAG_KEYWORDS = re.compile(rb'(?i)exception|crash|js\s*error|error:|fatal|appfreeze|app_freeze|\banr\b|typeerror|referenceerror|syntaxerror')


def devices(run):
    result = {}
    output = run(['list', 'targets', '-v'], limit=65536)
    for row in output.decode('utf-8', 'replace').splitlines():
        fields = row.split()
        if len(fields) < 2 or not re.fullmatch(_SERIAL, fields[0]):
            continue
        serial = fields[0]
        if len(fields) > 2 and fields[1].upper() in ('USB', 'TCP', 'UART'):
            status = fields[2].lower()
        elif fields[1].lower() == 'unauthorized':
            status = 'unauthorized'
        else:
            continue
        # "Ready" is not yet an established HDC connection.
        state = {'connected': 'ready', 'unauthorized': 'unauthorized'}.get(status, 'offline')
        result[serial] = state if serial not in result else 'offline'
    return result


_IME_WINDOW_TYPES = frozenset({b'2105', b'2106', b'2134'})
_SYSTEM_DIALOG_NAMES = (b'com.ohos.permissionmanager', b'permissionmanager', b'grantability', b'scbsystemdialog')


def _sanitize_log_line(raw, limit=220):
    text = raw.decode('utf-8', 'replace') if isinstance(raw, bytes) else str(raw)
    text = _ANSI_RE.sub('', text)
    text = _SECRET_RE.sub('[REDACTED]', text)
    text = _PATH_RE.sub('[PATH]', text)
    text = re.sub(r'[\x00-\x1f\x7f]+', ' ', text).strip()
    return text[:limit]


def _row_bounds(line):
    region = re.search(rb'\[\s*(\d{1,5})\s+(\d{1,5})\s+(\d{1,5})\s+(\d{1,5})\s*\]', line)
    if not region:
        return None
    x, y, w, h = map(int, region.groups())
    return (x, y, x + w, y + h) if w and h else None


def _is_app_subwindow_type(win_type):
    return win_type.isdigit() and 1000 <= int(win_type) < 2000


def _focused_bounds(dump, pid):
    """WMS window names can be truncated, so require exact main PID, visible main window, and allowed focus."""
    lines = dump.splitlines()
    ids = re.findall(rb'(?m)^\s*Focus window\s*:\s*(\d+)\s*$', dump)
    headers = [i for i, line in enumerate(lines)
               if line.split()[:5] == [b'WindowName', b'DisplayId', b'Pid', b'WinId', b'Type']]
    if len(headers) != 1 or len(ids) != 1:
        return None
    focus_id = ids[0]
    focused = []
    main_windows = []
    for line in lines[headers[0] + 1:]:
        row = line.split()
        if not row or line.strip().startswith((b'-', b'Focus window', b'total window')):
            break
        if len(row) < 5:
            continue
        if row[3] == focus_id:
            focused.append((row, line))
        if row[1] == b'0' and row[2] == pid and row[4] == b'1':
            bounds = _row_bounds(line)
            if bounds:
                main_windows.append(bounds)
    if len(focused) != 1 or len(main_windows) != 1:
        return None
    frow, fline = focused[0]
    if frow[1] != b'0':
        return None
    # Main application window focused directly.
    if frow[2] == pid and frow[4] == b'1':
        return _row_bounds(fline)
    # Any visible window owned by the same app process (Dialog / Sheet / Popup / Menu / Toast /
    # UIExtension, Pid == pid), system soft keyboard (InputMethod / SCBKeyboardPanel,
    # types 2105/2106/2134), or transient system permission/dialog overlay while the app's main
    # window remains uniquely visible on display 0.
    # Launcher, LockScreen, StatusBar, Settings, and other apps remain strictly rejected.
    fname = frow[0].lower()
    if (frow[2] == pid or frow[4] in _IME_WINDOW_TYPES
            or any(token in fname for token in _SYSTEM_DIALOG_NAMES)):
        return main_windows[0]
    return None


class Harmony:
    def __init__(self, run, device: str, app: str, ability: str):
        if not (re.fullmatch(_SERIAL, device)
                and re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+', app)
                and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.]{0,127}', ability)):
            raise RuntimeError('请检查鸿蒙设备、包名和 Ability 名称')
        self.run, self.device, self.app, self.ability = run, device, app, ability
        self.bounds = None
        self._last_pid = None

    def _hdc(self, *args, limit=65536, timeout=8):
        out = self.run(['-t', self.device, *args], limit=limit, timeout=timeout)
        if _FAIL.search(out):
            raise RuntimeError('HDC 操作失败，请检查设备授权和 SDK')
        return out

    def _pid(self):
        pid = self._hdc('shell', 'pidof', self.app, limit=256).strip()
        if not re.fullmatch(rb'[1-9][0-9]{0,8}', pid):
            raise RuntimeError('无法核实目标应用唯一主进程')
        self._last_pid = pid
        return pid

    def foreground(self):
        self.bounds = None
        try:
            pid = self._pid()
            dump = self._hdc('shell', 'hidumper', '-s', 'WindowManagerService', '-a', '-a',
                             limit=1024**2)
            self.bounds = _focused_bounds(dump, pid)
        except RuntimeError:
            return False
        return self.bounds is not None

    def frame(self):
        # The caller gates both sides of capture on foreground() and validates PNG.
        remote = '/data/local/tmp/clarvy-' + secrets.token_hex(16) + '.png'
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp).resolve()/'screen.png'
            try:
                self._hdc('shell', 'snapshot_display', '-i', '0', '-f', remote)
                self._hdc('file', 'recv', remote, str(local))
                if local.is_symlink() or not local.is_file() or not 57 <= local.stat().st_size <= 16*1024**2:
                    raise RuntimeError('未收到有效的设备画面')
                return local.read_bytes()
            finally:
                self._hdc('shell', 'rm', '-f', remote)

    def _point(self, x, y):
        if self.bounds and type(x) is int and type(y) is int:
            left, top, right, bottom = self.bounds
            if left <= x < right and top <= y < bottom:
                return [str(x), str(y)]
        raise RuntimeError('仅可操作目标应用主窗口内的坐标')

    def tap(self, x, y):
        self._hdc('shell', 'uitest', 'uiInput', 'click', *self._point(x, y))

    def longpress(self, x, y):
        self._hdc('shell', 'uitest', 'uiInput', 'longClick', *self._point(x, y))

    def swipe(self, x, y, x2, y2):
        self._hdc('shell', 'uitest', 'uiInput', 'swipe', *self._point(x, y), *self._point(x2, y2))

    def back(self):
        self._hdc('shell', 'uitest', 'uiInput', 'keyEvent', 'Back')

    def text(self, value):
        if type(value) is not str or not 1 <= len(value) <= 500 or _TEXT_FORBIDDEN.search(value):
            raise RuntimeError('无效的文本输入')
        lines = value.split('\n')
        for idx, part in enumerate(lines):
            if part:
                self._hdc('shell', 'uitest', 'uiInput', 'text', shlex.quote(part))
            if idx < len(lines) - 1:
                self._hdc('shell', 'uitest', 'uiInput', 'keyEvent', '2054')

    def relaunch(self):
        try:
            self._hdc('shell', 'aa', 'force-stop', self.app)
        except RuntimeError:
            pass
        self.launch()

    def key(self, name):
        if name == 'enter':
            self._hdc('shell', 'uitest', 'uiInput', 'keyEvent', '2054')
        elif name == 'backspace':
            self._hdc('shell', 'uitest', 'uiInput', 'keyEvent', '2055')
        elif name == 'home':
            self._hdc('shell', 'uitest', 'uiInput', 'keyEvent', 'Home')
            self.launch()
        elif name == 'relaunch':
            self.relaunch()
        else:
            raise RuntimeError('不支持的按键操作')

    def launch(self):
        out = self._hdc('shell', 'aa', 'start', '-a', self.ability, '-b', self.app)
        if b'start ability successfully' not in out.lower():
            raise RuntimeError('未收到鸿蒙启动确认')

    def recent_logs(self, max_lines=25):
        cap = min(max(1, int(max_lines)), 30)
        try:
            pid = self._pid()
        except RuntimeError:
            pid = self._last_pid
        if not pid:
            return []
        try:
            output = self._hdc('shell', 'hilog', '-x', '-P', pid.decode(), limit=1024**2)
        except RuntimeError:
            return []
        collected = []
        for line in output.splitlines():
            row = _LOG.fullmatch(line)
            if not row or row[1] != pid:
                continue
            level, msg = row[2], row[3]
            if level in (b'E', b'F') or _DIAG_KEYWORDS.search(msg):
                cleaned = _sanitize_log_line(level + b' ' + msg, limit=220)
                if cleaned:
                    collected.append(cleaned)
        return collected[-cap:]

    def diagnostics(self):
        pid = self._pid()
        output = self._hdc('shell', 'hilog', '-x', '-P', pid.decode(), limit=1024**2)
        if self._pid() != pid:
            raise RuntimeError('目标进程已切换')
        counts = dict(crash=0, anr=0, exception=0, fatal=0)
        for line in output.splitlines():
            row = _LOG.fullmatch(line)
            if not row or row[1] != pid:
                continue
            msg = row[3].lower()
            counts['fatal'] += row[2] == b'F'
            counts['exception'] += b'exception' in msg
            counts['crash'] += b'crash' in msg
            counts['anr'] += bool(re.search(rb'\banr\b|appfreeze|app_freeze', msg))
        return counts

    def install(self, path: Path):
        # DevEco hdc.md and bm-tool.md: even omitting -r defaults to replacement.
        raise RuntimeError('HDC 无法保证只安装新包，请先由开发者手动安装调试 HAP')
