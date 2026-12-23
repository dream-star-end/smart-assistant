"""One optional handoff from an overdue, silent tsc to its exact full push.

The compiler starts immediately. Only its parent can retire this copy, and
only after the regular push verifier has independently succeeded. Nothing
here marks a release green, manages a train, or adopts a process by name.
"""
import os
from pathlib import Path
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time


def supersede(child, output, proof, budget):
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        return False
    try:
        fd = os.pidfd_open(child.pid)
    except OSError:
        return False
    try:
        # No CI polling or sleep. A normal compiler exit ends this wait.
        if select.select([fd], [], [], budget)[0] or os.fstat(output.fileno()).st_size:
            return False
        env = os.environ.copy()
        env.pop("NODE_OPTIONS", None)
        env.pop("OC_V5_SELFHOST_TSC_TIMER_FILE", None)
        # Same bounded 15s command used before compilation. A hint alone
        # cannot authorize cancellation, including if the run was replaced.
        if subprocess.run(proof, env=env, stdin=subprocess.DEVNULL).returncode:
            return False
        if child.poll() is not None or os.fstat(output.fileno()).st_size:
            return False
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        return child.wait() == -signal.SIGTERM and not os.fstat(output.fileno()).st_size
    except (OSError, ValueError):
        return False
    finally:
        os.close(fd)


def compile_web(compiler, proof, budget=120):
    started = time.monotonic()
    with tempfile.TemporaryFile() as output:
        with subprocess.Popen([compiler, "-b"], stdout=output, stderr=subprocess.STDOUT) as child:
            if supersede(child, output, proof, budget):
                # Only the staging copy. An interrupted incremental cache
                # must never be saved or reach the sealed release.
                Path("tsconfig.tsbuildinfo").unlink(missing_ok=True)
                elapsed = time.monotonic() - started
                metric = Path(os.environ["OC_V5_SELFHOST_TSC_TIMER_FILE"])
                metric.write_text(f"{elapsed:.3f}\n")
                metric.with_name("frontend-late-push").write_text(f"{proof[-1]}\n")
                print(f"web-typecheck: late full push replaced duplicate tsc after {elapsed:.1f}s")
                return 0
            status = child.wait()
        output.seek(0)
        shutil.copyfileobj(output, sys.stdout.buffer)
        return status if status >= 0 else 128 - status


if __name__ == "__main__":
    sys.exit(compile_web(sys.argv[1], sys.argv[2:]))
