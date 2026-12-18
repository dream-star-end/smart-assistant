"""Read-only local device preview. No server, upload, recording, or automatic device choice."""
import os
from pathlib import Path
import re
import signal
import struct
import subprocess
import sys
import tempfile
from time import monotonic, sleep
import zlib

from routing import cli, require

MAX_BYTES = 16 * 1024 * 1024
MAX_SECONDS = 8


def _command(opts):
    require(os.name == 'posix' and opts.isolated, '预览需要已授权且独占的 Linux 或 Mac 设备节点')
    require(type(opts.duration) is int and 1 <= opts.duration <= 900, '预览时长限 1–900 秒')
    require(opts.target and len(opts.target) == 1, '每次仅预览一个系统')
    ident = opts.device
    require(ident and re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}', ident),
            '须指定已授权独占设备 ID')
    target = opts.target[0]
    if target == 'android':
        return [cli('adb', opts.root), '-s', ident, 'exec-out', 'screencap', '-p']
    if target == 'harmony':
        return [cli('devecocli', opts.root), 'ui', 'screenshot', '--device', ident, '--path']
    require(target == 'ios' and sys.platform == 'darwin' and
            re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', ident),
            '仅支持 Android、鸿蒙或 Mac 上指定 UDID 的 iOS 模拟器')
    return [cli('xcrun', opts.root), 'simctl', 'io', ident, 'screenshot']


def _limits():
    import resource
    _, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
    cap = MAX_BYTES if hard == resource.RLIM_INFINITY else min(MAX_BYTES, hard)
    resource.setrlimit(resource.RLIMIT_FSIZE, (cap, cap))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def _check_png(path):
    if (path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1
            or not 57 <= path.stat().st_size <= MAX_BYTES):
        raise ValueError
    data = memoryview(path.read_bytes())
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError
    pos, pixels = 8, False
    while pos + 12 <= len(data):
        size, kind = struct.unpack_from('>I4s', data, pos)
        end = pos + 8 + size
        if end + 4 > len(data) or zlib.crc32(data[pos+4:end]) != struct.unpack_from('>I', data, end)[0]:
            raise ValueError
        if pos == 8:
            if kind != b'IHDR' or size != 13:
                raise ValueError
            w, h = struct.unpack_from('>II', data, pos+8)
            if not (0 < w <= 8192 and 0 < h <= 8192 and w*h <= 16_777_216):
                raise ValueError
        elif kind in (b'IHDR', b'acTL'):
            raise ValueError
        pixels |= kind == b'IDAT' and size > 0
        pos = end + 4
        if kind == b'IEND':
            if pixels and size == 0 and pos == len(data):
                return
            break
    raise ValueError


def _capture(argv, android, dest, timeout, root):
    # Use a new empty location each frame. Never reuse a stale SDK screenshot.
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        shot = Path(tmp)/'shot.png'
        allowed = ('HOME', 'LANG', 'LC_ALL', 'USER', 'DEVECO_CLI_CLT_PATH', 'DEVECO_SDK_HOME',
                   'JAVA_HOME', 'DEVELOPER_DIR', 'ANDROID_HOME')
        env = {k: os.environ[k] for k in allowed if k in os.environ}
        paths = [Path(p) for p in os.get_exec_path() if os.path.isabs(p)]
        env.update(PATH=os.pathsep.join(str(p) for p in paths if not p.resolve().is_relative_to(root)),
                   TMPDIR=tmp, DEVECO_CLI_DISABLE_TELEMETRY='1',
                   DEVECO_CLI_DISABLE_UPDATE='all', DEVECO_CLI_DATA_DIR=tmp)
        with (shot.open('xb') if android else open(os.devnull, 'wb')) as out:
            proc = subprocess.Popen(argv if android else argv + [str(shot)], cwd=tmp, env=env,
                                    stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.DEVNULL,
                                    start_new_session=True, preexec_fn=_limits, umask=0o077)
            try:
                if proc.wait(timeout=timeout):
                    raise ValueError
            finally:
                if proc.poll() is None:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    proc.wait()
        _check_png(shot)
        shot.chmod(0o600)
        shot.replace(dest/'latest.png')


def _stop(*_):
    raise KeyboardInterrupt


def run_preview(opts, dest: Path) -> int:
    """Publish latest.png atomically; unlink on loss, timeout, interruption or exit."""
    argv = _command(opts)
    require(not dest.is_symlink() and dest.is_dir() and dest.stat().st_uid == os.getuid()
            and not dest.stat().st_mode & 0o077 and not any(dest.iterdir()),
            '请提供本人独占的全新预览目录（0700）')
    dest = dest.resolve()
    latest = dest/'latest.png'
    end = monotonic() + opts.duration
    saved = {}
    frames = failures = 0
    try:
        for sig in (signal.SIGTERM, signal.SIGHUP):
            saved[sig] = signal.signal(sig, _stop)
        while (remaining := end - monotonic()) > 0:
            try:
                _capture(argv, opts.target[0] == 'android', dest,
                         min(MAX_SECONDS, remaining), opts.root)
                frames += 1
                failures = 0
                if frames == 1:
                    print('已开始本地预览 latest.png；Ctrl+C 停止。', flush=True)
            except (ValueError, OSError, subprocess.SubprocessError):
                latest.unlink(missing_ok=True)
                failures += 1
                if failures >= 3:
                    raise RuntimeError('预览中断，请检查设备授权与截图工具') from None
            sleep(max(0, min(0.5, end - monotonic())))
        if not frames:
            raise RuntimeError('预览时限内未取得有效画面')
        return 0
    except KeyboardInterrupt:
        return 130
    finally:
        latest.unlink(missing_ok=True)
        for sig, handler in saved.items():
            signal.signal(sig, handler)
