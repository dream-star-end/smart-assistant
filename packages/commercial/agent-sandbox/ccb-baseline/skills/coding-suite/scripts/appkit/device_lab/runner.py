"""Bounded commands on a developer-controlled POSIX machine. No shell or log files."""
import os
from pathlib import Path
import selectors
import shutil
import signal
import subprocess
import time

TOOLS = {'adb', 'hdc', 'aapt2', 'apksigner'}


def executable(name):
    if name not in TOOLS:
        raise RuntimeError('不支持的工具')
    found = shutil.which(name)
    if not found or not Path(found).is_absolute():
        raise RuntimeError('请在可信 PATH 中配置 '+name)
    return str(Path(found).resolve())


def run_tool(name, args, *, limit=2*1024**2, timeout=10):
    return execute(executable(name), args, limit=limit, timeout=timeout)


def execute(binary, args, *, limit=2*1024**2, timeout=10):
    allowed = {'PATH', 'HOME', 'LANG', 'USER', 'JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT',
               'HDC_HOME', 'TMPDIR', 'ANDROID_USER_HOME'}
    env = {k: v for k, v in os.environ.items() if k in allowed}
    env['PATH'] = os.pathsep.join(p for p in os.get_exec_path() if os.path.isabs(p))
    env['LC_ALL'] = 'C'
    deadline = time.monotonic()+min(120, timeout)
    data = bytearray()
    with subprocess.Popen([binary, *map(str, args)], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, start_new_session=True, umask=0o077) as proc:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline-time.monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise RuntimeError('设备命令超时')
                    block = os.read(proc.stdout.fileno(), 65536)
                    if not block:
                        break
                    data.extend(block)
                    if len(data) > min(limit, 16*1024**2):
                        raise RuntimeError('设备响应过大')
            if proc.wait(timeout=max(.01, deadline-time.monotonic())):
                raise RuntimeError('设备工具返回错误')
            return bytes(data)
        except subprocess.TimeoutExpired:
            raise RuntimeError('设备命令超时') from None
        finally:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
