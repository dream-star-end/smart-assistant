"""Bounded local SDK invocations. No shell, command logging, or inherited server overrides."""
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import threading
import time

TOOLS = {'adb', 'hdc', 'aapt2', 'apksigner'}
WINDOWS = os.name == 'nt'
MAX_BYTES = 16*1024**2


def _directory(value):
    # shutil.which can prefer the current directory and PATHEXT on Windows.
    if not value:
        return None
    path = Path(value.strip('"') if WINDOWS else value)
    if not path.is_absolute() or path.drive.startswith('\\\\'):
        return None
    try:
        path = path.resolve(strict=True)
        if (path.is_dir() and not path.drive.startswith('\\\\')
                and path not in (Path.cwd().resolve(), Path(__file__).resolve().parent)):
            return path
    except (OSError, RuntimeError):
        pass
    return None


def _path():
    for value in os.get_exec_path():
        root = _directory(value)
        if root:
            yield root


def _locations(name):
    if name == 'java':
        home = _directory(os.getenv('JAVA_HOME'))
        if home:
            yield home/'bin'
    elif name == 'hdc':
        home = _directory(os.getenv('HDC_HOME'))
        if home:
            yield home
            yield home/'bin'
    else:
        for var in ('ANDROID_HOME','ANDROID_SDK_ROOT'):
            home = _directory(os.getenv(var))
            if not home:
                continue
            if name == 'adb':
                yield home/'platform-tools'
            elif (home/'build-tools').is_dir():
                versions = [p for p in (home/'build-tools').iterdir()
                            if re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', p.name)]
                yield from sorted(versions, key=lambda p: tuple(map(int,p.name.split('.'))), reverse=True)
    yield from _path()


def _find(name):
    jar = WINDOWS and name == 'apksigner'
    # The SDK's Windows wrapper is a .bat. Never invoke cmd.exe for it.
    suffix = 'lib/apksigner.jar' if jar else name+('.exe' if WINDOWS else '')
    for root in _locations(name):
        path = root/suffix
        if not path.is_file() or (not jar and not os.access(path, os.X_OK)):
            continue
        resolved = path.resolve()
        if (resolved.name == path.name and not resolved.drive.startswith('\\\\')
                and resolved.parent not in (Path.cwd().resolve(), Path(__file__).resolve().parent)):
            return str(resolved)
    raise RuntimeError('请在可信工具目录中配置 '+name)


def executable(name):
    if name not in TOOLS:
        raise RuntimeError('不支持的工具')
    return _find(name)


def run_tool(name, args, *, limit=2*1024**2, timeout=10):
    return execute(executable(name), args, limit=limit, timeout=timeout)


def execute(binary, args, *, limit=2*1024**2, timeout=10, input_bytes: bytes | None = None):
    path = Path(binary)
    name = path.stem if WINDOWS else path.name
    if not path.is_absolute() or Path(executable(name)) != path:
        raise RuntimeError('只允许运行已配置的 SDK 工具')
    argv = list(map(str,args))
    if input_bytes is not None or (name == 'adb' and 'pair' in argv):
        if not (name == 'adb' and len(argv) == 2 and argv[0] == 'pair'
                and re.fullmatch(r'[0-9.]+:[0-9]{1,5}', argv[1])
                and isinstance(input_bytes,bytes) and re.fullmatch(rb'[0-9]{6}(?:\r?\n)?',input_bytes)):
            raise RuntimeError('配对码仅允许通过标准输入传入')
        input_bytes = input_bytes[:6]+b'\n'
    if WINDOWS and name == 'apksigner':
        binary, argv = _find('java'), ['-jar', str(path), *argv]
    result = _spawn(binary, argv, limit=limit, timeout=timeout, input_bytes=input_bytes)
    return result.replace(input_bytes[:6], b'******') if input_bytes else result


def _windows_job(proc):
    """Group child utilities for timeout cleanup without stopping a normally started SDK daemon."""
    import ctypes
    from ctypes import wintypes
    api = ctypes.WinDLL('kernel32', use_last_error=True)
    api.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    api.CreateJobObjectW.restype = wintypes.HANDLE
    api.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    api.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = api.CreateJobObjectW(None, None)
    if not handle:
        raise RuntimeError('无法创建 Windows 作业对象')
    if not api.AssignProcessToJobObject(handle, int(proc._handle)):
        api.CloseHandle(handle)
        if proc.poll() is not None:
            return None
        raise RuntimeError('无法建立 Windows 进程组')
    return api, handle


def _spawn(binary, args, *, limit=2*1024**2, timeout=10, input_bytes=None):
    allowed = {'HOME','LANG','USER','JAVA_HOME','ANDROID_HOME','ANDROID_SDK_ROOT','HDC_HOME',
               'TMPDIR','ANDROID_USER_HOME','SYSTEMROOT','SYSTEMDRIVE','USERPROFILE','TEMP',
               'TMP','LOCALAPPDATA','APPDATA','HOMEDRIVE','HOMEPATH'}
    env = {k: v for k,v in os.environ.items() if k in allowed}
    paths = list(_path())
    if not WINDOWS and Path(binary).name == 'apksigner':
        # The POSIX SDK wrapper runs "exec java" even when JAVA_HOME is set.
        paths.insert(0,Path(_find('java')).parent)
    env.update(PATH=os.pathsep.join(map(str, paths)), ADB_MDNS_AUTO_CONNECT='0')
    if not WINDOWS:
        env['LC_ALL'] = 'en_US.UTF-8' if sys.platform == 'darwin' else 'C.UTF-8'
    flags = ({'creationflags': subprocess.CREATE_NO_WINDOW} if WINDOWS
             else {'start_new_session':True,'umask':0o077})
    deadline = time.monotonic()+min(120,timeout)
    cap = min(limit,MAX_BYTES)
    data = bytearray()
    done = threading.Event()
    problem = []

    def consume():
        # select() cannot wait on an anonymous pipe on Windows. Never buffer
        # arbitrary output with communicate(), or spool device logs to disk.
        try:
            while True:
                chunk = proc.stdout.read(65536)
                if not chunk:
                    break
                if len(data)+len(chunk) > cap:
                    problem.append('设备响应过大')
                    break
                data.extend(chunk)
        except (ValueError,OSError):
            problem.append('设备输出中断')
        finally:
            done.set()

    pipe = subprocess.PIPE if input_bytes is not None else subprocess.DEVNULL
    job = reader = None
    with subprocess.Popen([binary,*args], stdin=pipe, stdout=subprocess.PIPE, bufsize=0,
                          stderr=subprocess.DEVNULL, env=env, cwd=Path(binary).parent, **flags) as proc:
        try:
            if WINDOWS:
                job = _windows_job(proc)
            reader = threading.Thread(target=consume,daemon=True)
            reader.start()
            if input_bytes is not None:
                proc.stdin.write(input_bytes)
                proc.stdin.close()
            if not done.wait(deadline-time.monotonic()):
                raise RuntimeError('设备命令超时')
            if problem:
                raise RuntimeError(problem[0])
            if proc.wait(timeout=max(.01,deadline-time.monotonic())):
                raise RuntimeError('设备工具返回错误')
            return bytes(data)
        except subprocess.TimeoutExpired:
            raise RuntimeError('设备命令超时') from None
        finally:
            if proc.returncode is None:
                if WINDOWS:
                    if job:
                        job[0].TerminateJobObject(job[1], 1)
                    proc.kill()
                else:
                    try:
                        os.killpg(proc.pid,signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                proc.wait()
            if job:
                job[0].CloseHandle(job[1])
            if reader and reader.ident is not None:
                reader.join(timeout=.5)
