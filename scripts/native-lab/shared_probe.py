#!/usr/bin/python3 -I
"""Fail early on a shared supervisor. Never start/stop a VM or grant a lease."""
import os
from pathlib import Path
import shutil
import sys

# Same filesystem as both guards' /var/lib session directories; MiB, not MB.
# These are rejection-only preconditions, NOT a substitute for the guards.
PRESSURE = 75
MIB = 1024 * 1024
PROBES = {
    "android": "/usr/local/libexec/clarvy-android/public.sh",
    "harmony": "/usr/local/libexec/clarvy-harmony-project",
}


def blocked(platform, disk_mib, ram_mib, run_mib, warm):
    # An already allocated supervised Harmony VM does not need a second
    # cold-start reservation. The real probe checks ownership and occupancy.
    minimum_ram = 5500 if platform == "harmony" and warm else 13500
    return (disk_mib < 63000 or ram_mib < minimum_ram
            or (platform == "android" and run_mib < 1100))


def main(args):
    if len(args) != 1 or args[0] not in PROBES or os.geteuid() != 0:
        return 4
    platform = args[0]
    mem = next(line for line in Path("/proc/meminfo").read_text().splitlines()
               if line.startswith("MemAvailable:"))
    if blocked(platform, shutil.disk_usage("/var/lib").free // MIB,
               int(mem.split()[1]) // 1024, shutil.disk_usage("/run").free // MIB,
               Path("/run/clarvy-hm-warm").is_dir()):
        return PRESSURE
    program = PROBES[platform]
    os.execv(program, [program, "probe"])


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, IndexError, StopIteration):
        sys.exit(5)
