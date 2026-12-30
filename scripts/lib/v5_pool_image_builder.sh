#!/usr/bin/env bash
# OCV5-1470: Reusable builder for offline KVM build-pool images
# Outputs:
#   - guest-vmlinuz          (0444 root:root, copied from host kernel so oc-pool-vm can read)
#   - guest-initrd.img       (0444 root:root, zstd cpio with busybox + required kernel modules)
#   - guest-rootfs.sqfs      (0444 root:root, zstd squashfs with node/npm/git/python3/v5_pool_peer.py)
#   - deps-<lock_sha256>.sqfs (0444 root:root, zstd squashfs with root + workspace node_modules)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_NAME="$(basename "$0")"
ACTION="${1:-all}"
if [[ "$ACTION" != -* ]]; then
  shift || true
else
  ACTION="all"
fi

OUT_DIR="${OC_POOL_IMAGES_OUT_DIR:-/var/lib/oc-v5-pool/images}"
REPO_DIR="${OC_POOL_REPO_DIR:-/opt/openclaude/openclaude-v5-selfhost}"
PEER_SCRIPT=""
ROOT_SEED=""
DEPS_SOURCE=""
KERNEL_RELEASE="$(uname -r)"
ZSTD_LEVEL="3"
PEER_UID="1000"
PEER_GID="1000"
SKIP_EXISTING="0"

usage() {
  cat <<EOF
Usage: $SCRIPT_NAME [all|kernel|initrd|rootfs|deps] [options]

Options:
  --out <dir>              Output directory (default: $OUT_DIR)
  --repo <dir>             Source repo containing package-lock.json (default: $REPO_DIR)
  --peer <file>            Path to v5_pool_peer.py (default: auto from repo/live)
  --root-seed <file>       Optional operator-built root-ts seed (rootfs/all only)
  --deps-source <dir>      Optional preinstalled node_modules tree matching package-lock.json
  --kernel-release <krel>  Kernel version under /boot & /lib/modules (default: $KERNEL_RELEASE)
  --zstd-level <1-19>      SquashFS zstd compression level (default: $ZSTD_LEVEL)
  --skip-existing          Skip rebuilding deps-<lock>.sqfs if output already exists
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT_DIR="$2"; shift 2 ;;
    --repo) REPO_DIR="$2"; shift 2 ;;
    --peer) PEER_SCRIPT="$2"; shift 2 ;;
    --root-seed) ROOT_SEED="$2"; shift 2 ;;
    --deps-source) DEPS_SOURCE="$2"; shift 2 ;;
    --kernel-release) KERNEL_RELEASE="$2"; shift 2 ;;
    --zstd-level) ZSTD_LEVEL="$2"; shift 2 ;;
    --skip-existing) SKIP_EXISTING="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$PEER_SCRIPT" ]]; then
  if [[ -f "$SCRIPT_DIR/v5_pool_peer.py" ]]; then
    PEER_SCRIPT="$SCRIPT_DIR/v5_pool_peer.py"
  elif [[ -f "$REPO_DIR/scripts/lib/v5_pool_peer.py" ]]; then
    PEER_SCRIPT="$REPO_DIR/scripts/lib/v5_pool_peer.py"
  elif [[ -f "/opt/openclaude/openclaude-v5-selfhost-live/scripts/lib/v5_pool_peer.py" ]]; then
    PEER_SCRIPT="/opt/openclaude/openclaude-v5-selfhost-live/scripts/lib/v5_pool_peer.py"
  fi
fi

mkdir -p "$OUT_DIR"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oc-pool-imgbuild.XXXXXX")"
cleanup() {
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

log() {
  printf '[v5_pool_image_builder] %s\n' "$*"
}

die() {
  printf '[v5_pool_image_builder] ERROR: %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

build_kernel() {
  local src="/boot/vmlinuz-${KERNEL_RELEASE}"
  local dst="$OUT_DIR/guest-vmlinuz"
  [[ -r "$src" ]] || die "kernel not readable: $src"
  log "Copying kernel $src -> $dst"
  install -o 0 -g 0 -m 0444 "$src" "${dst}.tmp"
  mv -f "${dst}.tmp" "$dst"
  ls -lh "$dst"
}

copy_module_with_deps() {
  local kdir="$1"
  local mod_name="$2"
  local stage_mods="$3"
  local load_list="$4"

  # Already built-in?
  local mod_re="${mod_name//[-_]/[-_]}"
  if grep -Eq "(^|/)${mod_re}\.ko$" "$kdir/modules.builtin" 2>/dev/null; then
    return 0
  fi

  local mod_rel
  mod_rel="$(awk -v re="^${mod_re}$" '
    {
      split($1, a, ":");
      path = a[1];
      n = split(path, parts, "/");
      base = parts[n];
      sub(/\.ko(\.(zst|xz|gz))?$/, "", base);
      if (base ~ re) { print path; exit }
    }
  ' "$kdir/modules.dep")"
  if [[ -z "$mod_rel" ]]; then
    return 0
  fi

  # Recursively copy dependencies first
  local deps
  deps="$(awk -v target="$mod_rel:" '$1 == target { for (i=2; i<=NF; i++) print $i }' "$kdir/modules.dep")"
  local dep
  for dep in $deps; do
    local dep_base
    dep_base="$(basename "$dep")"
    dep_base="${dep_base%.zst}"
    dep_base="${dep_base%.xz}"
    dep_base="${dep_base%.gz}"
    dep_base="${dep_base%.ko}"
    copy_module_with_deps "$kdir" "$dep_base" "$stage_mods" "$load_list"
  done

  local ko_name="${mod_name}.ko"
  if [[ -f "$stage_mods/$ko_name" ]]; then
    return 0
  fi

  local src="$kdir/$mod_rel"
  [[ -f "$src" ]] || die "module missing: $src"
  case "$src" in
    *.ko.zst) zstd -dq -c "$src" > "$stage_mods/$ko_name" ;;
    *.ko.xz)  xz -dc "$src" > "$stage_mods/$ko_name" ;;
    *.ko.gz)  gzip -dc "$src" > "$stage_mods/$ko_name" ;;
    *.ko)     cp -f "$src" "$stage_mods/$ko_name" ;;
    *)        die "unsupported module compression: $src" ;;
  esac
  chmod 0644 "$stage_mods/$ko_name"
  printf '%s\n' "$ko_name" >> "$load_list"
}

build_initrd() {
  require_cmd busybox
  require_cmd cpio
  require_cmd zstd

  local kdir="/lib/modules/${KERNEL_RELEASE}"
  [[ -d "$kdir" ]] || die "kernel modules dir missing: $kdir"

  local stage="$TMP_ROOT/initrd"
  mkdir -p "$stage"/{bin,sbin,dev,proc,sys,etc,lib/modules,mnt/ro,mnt/rw,newroot}
  install -m 0755 /usr/bin/busybox "$stage/bin/busybox"
  for app in sh ash mount umount mkdir chmod chown sleep insmod switch_root poweroff cat ls grep tr echo sync; do
    ln -sf busybox "$stage/bin/$app"
  done

  : > "$stage/etc/modules.load"
  local m
  for m in virtio virtio_ring virtio_pci virtio_pci_modern_dev virtio_pci_legacy_dev \
           virtio_blk virtio_console virtio_rng squashfs overlay ext4 mbcache jbd2 crc16 \
           zstd zstd_decompress xxhash; do
    copy_module_with_deps "$kdir" "$m" "$stage/lib/modules" "$stage/etc/modules.load"
  done
  log "Initrd non-builtin modules: $(tr '\n' ' ' < "$stage/etc/modules.load")"

  cat <<'EOF' > "$stage/init"
#!/bin/sh
set -eu

fail() {
  echo "[oc-pool-initrd] FATAL: $*" > /dev/console 2>/dev/null || echo "[oc-pool-initrd] FATAL: $*"
  /bin/busybox sync || true
  /bin/busybox poweroff -f
  while true; do /bin/busybox sleep 1; done
}

trap 'fail "unexpected error"' ERR 2>/dev/null || true

/bin/busybox mount -t devtmpfs devtmpfs /dev || fail "mount /dev"
/bin/busybox mount -t proc proc /proc || fail "mount /proc"
/bin/busybox mount -t sysfs sysfs /sys || fail "mount /sys"

if [ -s /etc/modules.load ]; then
  while IFS= read -r mod; do
    [ -n "$mod" ] || continue
    /bin/busybox insmod "/lib/modules/$mod" || fail "insmod $mod"
  done < /etc/modules.load
fi

find_disk() {
  local want_serial="$1"
  local fallback="$2"
  local s dev
  for s in /sys/block/vd*/serial; do
    [ -r "$s" ] || continue
    if [ "$(/bin/busybox tr -d '\0\r\n' < "$s")" = "$want_serial" ]; then
      dev="/dev/$(/bin/busybox basename "$(/bin/busybox dirname "$s")")"
      [ -b "$dev" ] && { echo "$dev"; return 0; }
    fi
  done
  [ -b "$fallback" ] && { echo "$fallback"; return 0; }
  return 1
}

ROOT_DEV=""
i=0
while [ "$i" -lt 100 ]; do
  ROOT_DEV="$(find_disk oc-rootfs /dev/vda || true)"
  if [ -n "$ROOT_DEV" ] && [ -d /sys/class/virtio-ports ] && [ -n "$(/bin/busybox ls /sys/class/virtio-ports 2>/dev/null || true)" ]; then
    break
  fi
  /bin/busybox usleep 50000 2>/dev/null || /bin/busybox sleep 1
  i=$((i + 1))
done
[ -n "$ROOT_DEV" ] || fail "rootfs block device not found"

/bin/busybox mount -t squashfs -o ro,threads=multi "$ROOT_DEV" /mnt/ro 2>/dev/null || \
  /bin/busybox mount -t squashfs -o ro "$ROOT_DEV" /mnt/ro || fail "mount rootfs $ROOT_DEV"
/bin/busybox mount -t tmpfs -o size=256M,mode=0755 tmpfs /mnt/rw || fail "mount rw tmpfs"
/bin/busybox mkdir -p /mnt/rw/upper /mnt/rw/work
/bin/busybox chmod 0755 /mnt/rw/upper /mnt/rw/work
/bin/busybox mount -t overlay overlay -o lowerdir=/mnt/ro,upperdir=/mnt/rw/upper,workdir=/mnt/rw/work /newroot || fail "mount overlay root"
/bin/busybox chmod 0755 /newroot

/bin/busybox mount --move /dev /newroot/dev || fail "move /dev"
/bin/busybox mount --move /proc /newroot/proc || fail "move /proc"
/bin/busybox mount --move /sys /newroot/sys || fail "move /sys"

exec /bin/busybox switch_root /newroot /usr/local/libexec/oc-pool-guest-init || fail "switch_root"
EOF
  chmod 0755 "$stage/init"

  local dst="$OUT_DIR/guest-initrd.img"
  log "Packing initrd -> $dst"
  (cd "$stage" && find . -print0 | LC_ALL=C sort -z | cpio --null -o --format=newc --owner=0:0 2>/dev/null | zstd -q -9 > "${dst}.tmp")
  chmod 0444 "${dst}.tmp"
  mv -f "${dst}.tmp" "$dst"
  ls -lh "$dst"
}

copy_lib_and_target() {
  local lib_path="$1"
  local stage="$2"
  [[ -e "$lib_path" ]] || return 0
  # Canonicalize merged-usr paths under /usr/lib*
  local rel="${lib_path#/}"
  case "$rel" in
    lib/*)   rel="usr/$rel" ;;
    lib64/*) rel="usr/$rel" ;;
  esac
  local dst="$stage/$rel"
  mkdir -p "$(dirname "$dst")"
  if [[ -L "$lib_path" ]]; then
    cp -af "$lib_path" "$dst"
    local real_target
    real_target="$(readlink -f "$lib_path")"
    copy_lib_and_target "$real_target" "$stage"
  else
    [[ -e "$dst" ]] || cp -af "$lib_path" "$dst"
  fi
}

stage_rootfs() (
  local stage="$1"
  # seed-refresh.service uses UMask=0077. Only the guest filesystem needs
  # traversable tool/library paths; keep host outputs and other stages private.
  umask 0022
  mkdir -p "$stage"/{usr/bin,usr/sbin,usr/lib/x86_64-linux-gnu,usr/lib64,usr/local/bin,usr/local/libexec,usr/share,etc,dev,proc,sys,run,tmp,root,work,mnt/deps,mnt/job,mnt/ovl}
  chmod 0700 "$stage/root"
  ln -s usr/bin "$stage/bin"
  ln -s usr/sbin "$stage/sbin"
  ln -s usr/lib "$stage/lib"
  ln -s usr/lib64 "$stage/lib64"

  # 1. Busybox + standard POSIX applets (do NOT overwrite real tools below)
  install -m 0755 /usr/bin/busybox "$stage/usr/bin/busybox"
  local app
  for app in sh ash env mkdir rmdir rm cp mv cat ls grep egrep fgrep sed awk head tail wc \
             sort uniq tr cut xargs dirname basename readlink realpath touch chmod chown ln \
             echo printf test "[" true false sleep usleep kill pkill ps uname date mktemp \
             pwd id whoami which ifconfig ip mount umount poweroff sync tar gzip gunzip \
             sha256sum diff cmp tee stat du df free seq expr clear reset; do
    ln -sf busybox "$stage/usr/bin/$app"
  done

  # 2. Real bash, find, env
  install -m 0755 /usr/bin/bash "$stage/usr/bin/bash"
  install -m 0755 /usr/bin/find "$stage/usr/bin/find"
  install -m 0755 /usr/bin/env "$stage/usr/bin/env"

  # 3. Exact host Node.js + npm
  install -m 0755 /usr/bin/node "$stage/usr/bin/node"
  mkdir -p "$stage/usr/lib/node_modules"
  cp -a /usr/lib/node_modules/npm "$stage/usr/lib/node_modules/npm"
  ln -sf ../lib/node_modules/npm/bin/npm-cli.js "$stage/usr/bin/npm"
  ln -sf ../lib/node_modules/npm/bin/npx-cli.js "$stage/usr/bin/npx"

  # 4. Exact host Git
  install -m 0755 /usr/bin/git "$stage/usr/bin/git"
  mkdir -p "$stage/usr/lib/git-core" "$stage/usr/share/git-core"
  cp -a /usr/lib/git-core/. "$stage/usr/lib/git-core/"
  if [[ -d /usr/share/git-core/templates ]]; then
    cp -a /usr/share/git-core/templates "$stage/usr/share/git-core/"
  fi

  # 5. Exact host Python 3.12 (trim test/gui/pycache)
  local py_bin
  py_bin="$(readlink -f /usr/bin/python3)"
  local py_ver
  py_ver="$(basename "$py_bin")"
  install -m 0755 "$py_bin" "$stage/usr/bin/$py_ver"
  ln -sf "$py_ver" "$stage/usr/bin/python3"
  ln -sf python3 "$stage/usr/bin/python"
  mkdir -p "$stage/usr/lib/$py_ver"
  cp -a "/usr/lib/$py_ver/." "$stage/usr/lib/$py_ver/"
  rm -rf "$stage/usr/lib/$py_ver"/{test,idlelib,tkinter,turtledemo,ensurepip,lib2to3}
  find "$stage/usr/lib/$py_ver" -type d -name "__pycache__" -exec rm -rf {} +

  # 6. Collect all required shared libraries dynamically
  log "Resolving shared libraries for rootfs..."
  local libs_file="$TMP_ROOT/libs.txt"
  python3 - "$stage" > "$libs_file" <<'PY'
import glob, os, re, subprocess, sys

stage = sys.argv[1]
targets = [
    "/usr/bin/node",
    "/usr/bin/git",
    os.path.realpath("/usr/bin/python3"),
    "/usr/bin/bash",
    "/usr/bin/find",
    "/usr/bin/env",
]
py_ver = os.path.basename(os.path.realpath("/usr/bin/python3"))
targets += glob.glob(f"/usr/lib/{py_ver}/lib-dynload/*.so")
targets += [
    "/usr/lib/git-core/git-index-pack",
    "/usr/lib/git-core/git-unpack-objects",
]
extra_libs = [
    "/lib/x86_64-linux-gnu/libresolv.so.2",
    "/lib/x86_64-linux-gnu/librt.so.1",
    "/lib/x86_64-linux-gnu/libstdc++.so.6",
    "/lib/x86_64-linux-gnu/libgcc_s.so.1",
    "/lib/x86_64-linux-gnu/libnss_files.so.2",
    "/lib64/ld-linux-x86-64.so.2",
]
seen = set()
queue = []

def add_lib(p):
    if p and os.path.exists(p) and p not in seen:
        seen.add(p)
        queue.append(p)

for p in extra_libs:
    add_lib(p)

for t in targets:
    if not os.path.exists(t):
        continue
    try:
        out = subprocess.check_output(["ldd", t], text=True, stderr=subprocess.DEVNULL)
    except Exception:
        continue
    for line in out.splitlines():
        m = re.search(r"=>\s+(\S+)", line)
        if m and m.group(1).startswith("/"):
            add_lib(m.group(1))
        m2 = re.match(r"\s*(/lib64/\S+|/usr/lib\S+)", line)
        if m2:
            add_lib(m2.group(1))

# Transitively resolve libraries of libraries
idx = 0
while idx < len(queue):
    cur = queue[idx]
    idx += 1
    try:
        out = subprocess.check_output(["ldd", cur], text=True, stderr=subprocess.DEVNULL)
    except Exception:
        continue
    for line in out.splitlines():
        m = re.search(r"=>\s+(\S+)", line)
        if m and m.group(1).startswith("/"):
            add_lib(m.group(1))

for p in sorted(seen):
    print(p)
PY
  while IFS= read -r lib; do
    [[ -n "$lib" ]] || continue
    copy_lib_and_target "$lib" "$stage"
  done < "$libs_file"

  # 7. Minimal /etc
  cat <<EOF > "$stage/etc/passwd"
root:x:0:0:root:/root:/bin/sh
oc-pool-peer:x:${PEER_UID}:${PEER_GID}:oc-pool-peer:/tmp:/bin/sh
EOF
  cat <<EOF > "$stage/etc/group"
root:x:0:
oc-pool-peer:x:${PEER_GID}:
EOF
  cat <<'EOF' > "$stage/etc/nsswitch.conf"
passwd: files
group: files
hosts: files
EOF
  cat <<'EOF' > "$stage/etc/hosts"
127.0.0.1 localhost
::1 localhost
EOF
  cat <<'EOF' > "$stage/etc/os-release"
NAME="OpenClaude V5 Build Pool Guest"
ID=oc-v5-pool
PRETTY_NAME="OpenClaude V5 Offline Build Pool Guest"
EOF

  # 8. Trusted peer script (0755 root:root)
  install -o 0 -g 0 -m 0755 "$PEER_SCRIPT" "$stage/usr/local/libexec/v5_pool_peer.py"
  if [[ -n "$ROOT_SEED" ]]; then
    # Never auto-discover seeds in the submitted tree, dependency cache or VM.
    [[ "$ROOT_SEED" = /* && -f "$ROOT_SEED" && ! -L "$ROOT_SEED" &&
       "$(stat -c %u:%h:%a "$ROOT_SEED")" = 0:1:400 ]] || die "untrusted root seed"
    local helper
    for helper in build-v5-worktree-tsc-seed.mjs v5_pool_seed.mjs; do
      install -o 0 -g 0 -m 0444 "$(dirname "$PEER_SCRIPT")/$helper" "$stage/usr/local/libexec/$helper"
    done
    install -o 0 -g 0 -m 0444 "$ROOT_SEED" "$stage/usr/local/libexec/pool-root-seed.gz"
  fi

  # 9. Guest PID 1 orchestrator (/usr/local/libexec/oc-pool-guest-init)
  cat <<'PY' > "$stage/usr/local/libexec/oc-pool-guest-init"
#!/usr/bin/python3 -IB
"""PID 1 inside disposable offline KVM build-pool guest."""
import ctypes
import json
import os
from pathlib import Path
import re
import select
import shutil
import subprocess
import sys
import time

PEER_UID = 1000
PEER_GID = 1000
LINUX_REBOOT_CMD_POWER_OFF = 0x4321FEDC
VPORT_NAME = "oc.v5.pool.0"


def find_vport():
    ports = sorted(Path("/sys/class/virtio-ports").glob("vport*")) if Path("/sys/class/virtio-ports").is_dir() else []
    for p in ports:
        name_file = p / "name"
        if name_file.is_file():
            try:
                if name_file.read_text("ascii").strip() == VPORT_NAME:
                    dev = "/dev/" + p.name
                    if os.path.exists(dev):
                        return dev
            except OSError:
                pass
    for fallback in ("/dev/vport0p1", "/dev/vport0p0"):
        if os.path.exists(fallback):
            return fallback
    raise FileNotFoundError(f"virtio-serial port {VPORT_NAME!r} not found; ports={[p.name for p in ports]}")


def log(msg):
    try:
        with open("/dev/console", "w") as c:
            c.write(f"[oc-pool-guest] {msg}\n")
            c.flush()
    except OSError:
        pass


def poweroff():
    try:
        os.sync()
    except OSError:
        pass
    try:
        ctypes.CDLL("libc.so.6").reboot(LINUX_REBOOT_CMD_POWER_OFF)
    except Exception:
        pass
    try:
        subprocess.run(["/usr/bin/busybox", "poweroff", "-f"], check=False)
    except Exception:
        pass
    time.sleep(5)


def run(argv, **kwargs):
    subprocess.run(argv, check=True, **kwargs)


def find_block_by_serial(serial, fallback):
    for p in sorted(Path("/sys/block").glob("vd*/serial")):
        try:
            val = p.read_bytes().replace(b"\x00", b"").strip().decode("ascii", "ignore")
            if val == serial:
                dev = "/dev/" + p.parent.name
                if os.path.exists(dev):
                    return dev
        except OSError:
            continue
    return fallback


def safe_deps_rel(rel):
    if rel == "node_modules":
        return True
    if not rel.startswith("packages/") or not rel.endswith("/node_modules"):
        return False
    parts = rel.split("/")
    return all(p and p not in (".", "..") and re.fullmatch(r"[A-Za-z0-9._-]+", p) for p in parts)


def prepare_and_serve():
    # Mount runtime filesystems
    run(["/usr/bin/mount", "-t", "tmpfs", "-o", "mode=0755,size=16M", "tmpfs", "/run"])
    run(["/usr/bin/mount", "-t", "tmpfs", "-o", "mode=1777,size=1G", "tmpfs", "/tmp"])
    os.makedirs("/dev/pts", exist_ok=True)
    os.makedirs("/dev/shm", exist_ok=True)
    run(["/usr/bin/mount", "-t", "devpts", "devpts", "/dev/pts"])
    run(["/usr/bin/mount", "-t", "tmpfs", "-o", "mode=1777,size=512M", "tmpfs", "/dev/shm"])
    run(["/usr/bin/mount", "-t", "tmpfs", "-o", "mode=0755,size=2560M", "tmpfs", "/work"])
    run(["/usr/bin/mount", "-t", "tmpfs", "-o", "mode=0755,size=512M", "tmpfs", "/mnt/ovl"])

    # Bring up loopback only and verify strict network isolation
    run(["/usr/bin/busybox", "ifconfig", "lo", "127.0.0.1", "netmask", "255.0.0.0", "up"])
    nets = {p.name for p in Path("/sys/class/net").iterdir()}
    if nets != {"lo"}:
        raise RuntimeError(f"unexpected network interfaces: {sorted(nets)}")

    # Mount read-only deps squashfs & job ext4
    deps_dev = find_block_by_serial("oc-deps", "/dev/vdb")
    job_dev = find_block_by_serial("oc-job", "/dev/vdc")
    try:
        run(["/usr/bin/mount", "-t", "squashfs", "-o", "ro,threads=multi", deps_dev, "/mnt/deps"])
    except subprocess.CalledProcessError:
        run(["/usr/bin/mount", "-t", "squashfs", "-o", "ro", deps_dev, "/mnt/deps"])
    run(["/usr/bin/mount", "-t", "ext4", "-o", "ro,noload", job_dev, "/mnt/job"])

    job_meta_path = Path("/mnt/job/job.json")
    raw_job = job_meta_path.read_bytes()
    if len(raw_job) > 2048:
        raise RuntimeError("job.json too large")
    job_doc = json.loads(raw_job.decode("ascii"))
    if set(job_doc) != {"v", "job", "profile", "snapshot"}:
        raise RuntimeError("invalid job.json schema")
    snap = job_doc["snapshot"]
    base = snap["base"]
    tree = snap["tree"]
    lock = snap["lock"]
    if not (re.fullmatch(r"[a-f0-9]{40}", base) and re.fullmatch(r"[a-f0-9]{40}", tree)
            and re.fullmatch(r"[a-f0-9]{64}", lock)):
        raise RuntimeError("invalid snapshot hashes")

    deps_lock_file = Path("/mnt/deps/lock.sha256")
    if deps_lock_file.is_file():
        actual_lock = deps_lock_file.read_text("ascii").strip()
        if actual_lock != lock:
            raise RuntimeError(f"deps lock mismatch: {actual_lock} != {lock}")

    # Provision /run/oc-v5-pool/guest.json (root:root 0644) & guest.claim (root:peer 0660, 0 bytes)
    state_dir = Path("/run/oc-v5-pool")
    state_dir.mkdir(mode=0o755)
    os.chown(state_dir, 0, 0)
    os.chmod(state_dir, 0o755)

    boot_id = Path("/proc/sys/kernel/random/boot_id").read_text("ascii").strip()
    guest_permit = dict(job_doc)
    guest_permit["boot"] = boot_id
    permit_path = state_dir / "guest.json"
    permit_path.write_text(json.dumps(guest_permit, separators=(",", ":")), "ascii")
    os.chown(permit_path, 0, 0)
    os.chmod(permit_path, 0o644)

    claim_path = state_dir / "guest.claim"
    fd_claim = os.open(claim_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o660)
    os.close(fd_claim)
    os.chown(claim_path, 0, PEER_GID)
    os.chmod(claim_path, 0o660)

    # Materialize exact git working tree in RAM tmpfs /work/source as oc-pool-peer
    source = Path("/work/source")
    source.mkdir(mode=0o755)
    os.chown(source, PEER_UID, PEER_GID)

    git_env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": "/tmp",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_NO_LAZY_FETCH": "1",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
    }
    git_kw = dict(cwd=str(source), env=git_env, user=PEER_UID, group=PEER_GID,
                  extra_groups=[PEER_GID], stdin=subprocess.DEVNULL,
                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

    run(["/usr/bin/git", "init", "-q", "--template="], **git_kw)
    pack_dir = source / ".git" / "objects" / "pack"
    pack_dir.mkdir(parents=True, exist_ok=True)
    os.chown(pack_dir, PEER_UID, PEER_GID)
    dst_pack = pack_dir / "pool.pack"
    shutil.copyfile("/mnt/job/source.pack", dst_pack)
    os.chown(dst_pack, PEER_UID, PEER_GID)
    os.chmod(dst_pack, 0o444)

    run(["/usr/bin/git", "index-pack", "--threads=4", str(dst_pack)], **git_kw)
    run(["/usr/bin/git", "update-ref", "--no-deref", "HEAD", base], **git_kw)
    run(["/usr/bin/git", "read-tree", "--reset", "-u", tree], **git_kw)

    # Unmount job disk now that metadata and packfile are materialized in RAM
    run(["/usr/bin/umount", "/mnt/job"])

    # Overlay-mount root and workspace node_modules from read-only deps squashfs
    paths_file = Path("/mnt/deps/deps-paths.txt")
    if paths_file.is_file():
        deps_paths = [line.strip() for line in paths_file.read_text("ascii").splitlines() if line.strip()]
    else:
        deps_paths = ["node_modules"]

    for idx, rel in enumerate(deps_paths):
        if not safe_deps_rel(rel):
            raise RuntimeError(f"unsafe deps path: {rel}")
        lower = Path("/mnt/deps") / rel
        if not lower.is_dir():
            raise RuntimeError(f"missing deps dir: {lower}")
        target = source / rel
        target.mkdir(parents=True, exist_ok=True)
        os.chown(target, PEER_UID, PEER_GID)
        upper = Path(f"/mnt/ovl/{idx}/upper")
        work = Path(f"/mnt/ovl/{idx}/work")
        upper.mkdir(parents=True, exist_ok=True)
        work.mkdir(parents=True, exist_ok=True)
        os.chown(upper, PEER_UID, PEER_GID)
        os.chown(work, PEER_UID, PEER_GID)
        run([
            "/usr/bin/mount", "-t", "overlay", "overlay",
            "-o", f"lowerdir={lower},upperdir={upper},workdir={work}",
            str(target),
        ])

    # Open virtio-serial channel and wait briefly if host socket not yet connected
    vport_dev = find_vport()
    vfd = os.open(vport_dev, os.O_RDWR)
    try:
        poller = select.poll()
        poller.register(vfd, select.POLLIN)
        deadline = time.monotonic() + 30.0
        while time.monotonic() < deadline:
            ev = poller.poll(200)
            if not ev:
                # No POLLHUP -> host is connected and waiting (or ready)
                break
            _, mask = ev[0]
            if mask & select.POLLIN:
                break
            if mask & select.POLLHUP:
                time.sleep(0.05)
                continue
            break

        # Launch trusted peer as non-root oc-pool-peer with stdin/stdout on vport
        uptime_s = Path("/proc/uptime").read_text("ascii").split()[0]
        log(f"ready vport={vport_dev} uptime_s={uptime_s} nets={sorted(nets)}")
        t_exec0 = time.monotonic()
        peer_env = {"PATH": "/usr/local/bin:/usr/bin:/bin"}
        proc = subprocess.Popen(
            ["/usr/bin/python3", "-I", "-B", "/usr/local/libexec/v5_pool_peer.py", "serve"],
            cwd=str(source),
            stdin=vfd,
            stdout=vfd,
            stderr=sys.stderr,
            env=peer_env,
            user=PEER_UID,
            group=PEER_GID,
            extra_groups=[PEER_GID],
            close_fds=True,
        )
        try:
            rc = proc.wait(timeout=870)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=3)
            rc = 124
        exec_ms = int((time.monotonic() - t_exec0) * 1000)
        log(f"v5_pool_peer.py exited rc={rc} exec_ms={exec_ms}")

        # Wait briefly for host to receive response and close peer.sock (POLLHUP)
        drain_deadline = time.monotonic() + 2.0
        p2 = select.poll()
        p2.register(vfd, select.POLLHUP)
        while time.monotonic() < drain_deadline:
            ev = p2.poll(50)
            if ev and (ev[0][1] & select.POLLHUP):
                break
    finally:
        os.close(vfd)


def main():
    try:
        prepare_and_serve()
    except subprocess.CalledProcessError as exc:
        err = (exc.stderr or b"").decode("utf-8", "replace").strip() if isinstance(exc.stderr, bytes) else str(exc.stderr or "")
        log(f"ERROR: CalledProcessError rc={exc.returncode} cmd={exc.cmd} stderr={err}")
    except Exception as exc:
        log(f"ERROR: {type(exc).__name__}: {exc}")
    finally:
        poweroff()


if __name__ == "__main__":
    main()
PY
  chmod 0755 "$stage/usr/local/libexec/oc-pool-guest-init"

  # Ensure strict root:root non-group/world-writable dirs for v5_pool_peer.owned()
  chmod 0755 "$stage" "$stage/usr" "$stage/usr/local" "$stage/usr/local/libexec" "$stage/etc" "$stage/run" "$stage/work" "$stage/mnt"
  chmod 1777 "$stage/tmp"
)

build_rootfs() {
  require_cmd mksquashfs
  require_cmd node
  require_cmd npm
  require_cmd git
  require_cmd python3
  require_cmd busybox
  [[ -f "$PEER_SCRIPT" ]] || die "v5_pool_peer.py not found: $PEER_SCRIPT"

  local stage="$TMP_ROOT/rootfs"
  stage_rootfs "$stage"

  # Check the guest loader, libraries and tools as the actual unprivileged
  # peer before packing. Never execute submitted source or seed helpers here.
  # At boot /dev is devtmpfs. For the offline check Git opens /dev/null
  # read-write even for --version. Use a private, empty file for this probe
  # only: no host device bind and no device creation capability required.
  install -m 0600 -o "$PEER_UID" -g "$PEER_GID" /dev/null "$stage/dev/null"
  env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp /usr/sbin/chroot \
    --userspec="$PEER_UID:$PEER_GID" --groups="$PEER_GID" "$stage" /usr/bin/python3 -I -B - <<'PY'
import os, subprocess
if not os.geteuid() or not os.getegid() or 0 in os.getgroups():
    raise SystemExit("rootfs probe did not drop privileges")
for tool in ("/usr/bin/git", "/usr/bin/node"):
    subprocess.run([tool, "--version"], check=True)
for path in ("/usr/bin/npm", "/usr/local/libexec/v5_pool_peer.py"):
    if not os.access(path, os.R_OK | os.X_OK):
        raise SystemExit(f"guest peer cannot access {path}")
PY
  rm -- "$stage/dev/null"

  local dst="$OUT_DIR/guest-rootfs.sqfs"
  log "Packing rootfs -> $dst (zstd level $ZSTD_LEVEL)"
  mksquashfs "$stage" "${dst}.tmp" -comp zstd -Xcompression-level "$ZSTD_LEVEL" \
    -noappend -quiet -force-uid 0 -force-gid 0
  chmod 0444 "${dst}.tmp"
  mv -f "${dst}.tmp" "$dst"
  ls -lh "$dst"
}

get_lock_deps_roots() {
  local lock_file="$1"
  node - "$lock_file" <<'JS'
const fs = require("fs");
const lock = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const roots = new Set(["node_modules"]);
const checks = [];
for (const key of Object.keys(lock.packages || {})) {
  if (key.startsWith("packages/") && key.includes("/node_modules/")) {
    const idx = key.indexOf("/node_modules/");
    const root = key.slice(0, idx + "/node_modules".length);
    roots.add(root);
    checks.push(key);
  }
}
const sorted = [...roots].sort();
console.log(JSON.stringify({ roots: sorted, subpkgCount: checks.length, sampleSubpkg: checks[0] || "" }));
JS
}

validate_deps_tree() {
  local tree_dir="$1"
  local expected_lock_sha="$2"
  local roots_json="$3"

  [[ -f "$tree_dir/package-lock.json" ]] || return 1
  [[ ! -L "$tree_dir/node_modules" && -d "$tree_dir/node_modules" ]] || return 1
  local actual_sha
  actual_sha="$(sha256sum "$tree_dir/package-lock.json" | awk '{print $1}')"
  [[ "$actual_sha" == "$expected_lock_sha" ]] || return 1
  [[ -f "$tree_dir/node_modules/.package-lock.json" ]] || return 1
  [[ -x "$tree_dir/node_modules/.bin/tsx" ]] || return 1
  [[ -f "$tree_dir/node_modules/typescript/package.json" ]] || return 1

  # Verify all required subpackage node_modules roots & relative workspace symlinks
  node - "$tree_dir" "$roots_json" <<'JS'
const fs = require("fs");
const path = require("path");
const treeDir = process.argv[2];
const info = JSON.parse(process.argv[3]);
const lock = JSON.parse(fs.readFileSync(path.join(treeDir, "package-lock.json"), "utf8"));

for (const root of info.roots) {
  const full = path.join(treeDir, root);
  if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) {
    process.exit(1);
  }
}
// Verify every top-level package under each subpackage node_modules exists
for (const key of Object.keys(lock.packages || {})) {
  if (key.startsWith("packages/") && key.includes("/node_modules/")) {
    const pkgJson = path.join(treeDir, key, "package.json");
    if (!fs.existsSync(pkgJson)) {
      process.exit(1);
    }
  }
}
// Verify @openclaude workspace symlinks are relative (never absolute host paths)
const scopeDir = path.join(treeDir, "node_modules", "@openclaude");
if (fs.existsSync(scopeDir)) {
  for (const name of fs.readdirSync(scopeDir)) {
    const p = path.join(scopeDir, name);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(p);
      if (path.isAbsolute(target)) {
        process.exit(1);
      }
    }
  }
}
JS
}

build_deps() {
  require_cmd mksquashfs
  require_cmd node
  require_cmd npm

  local lock_file="$REPO_DIR/package-lock.json"
  [[ -f "$lock_file" ]] || die "package-lock.json not found: $lock_file"
  local lock_sha
  lock_sha="$(sha256sum "$lock_file" | awk '{print $1}')"
  local dst="$OUT_DIR/deps-${lock_sha}.sqfs"

  if [[ "$SKIP_EXISTING" == "1" && -f "$dst" ]]; then
    log "Deps image already exists, skipping: $dst"
    ls -lh "$dst"
    return 0
  fi

  local roots_json
  roots_json="$(get_lock_deps_roots "$lock_file")"
  log "Target lock sha256=$lock_sha roots=$roots_json"

  local chosen_src=""
  local candidates=()
  [[ -n "$DEPS_SOURCE" ]] && candidates+=("$DEPS_SOURCE")
  candidates+=("$REPO_DIR" "/opt/openclaude/openclaude-v5-selfhost-live")

  local cand
  for cand in "${candidates[@]}"; do
    [[ -d "$cand" ]] || continue
    if validate_deps_tree "$cand" "$lock_sha" "$roots_json"; then
      chosen_src="$cand"
      log "Using validated preinstalled deps tree: $chosen_src"
      break
    fi
  done

  if [[ -z "$chosen_src" ]]; then
    log "No matching clean preinstalled deps tree found; running clean npm ci in staging dir..."
    chosen_src="$TMP_ROOT/npm-ci-src"
    mkdir -p "$chosen_src"
    cp -f "$REPO_DIR/package.json" "$REPO_DIR/package-lock.json" "$chosen_src/"
    while IFS= read -r rel_pkg; do
      mkdir -p "$chosen_src/$(dirname "$rel_pkg")"
      cp -f "$REPO_DIR/$rel_pkg" "$chosen_src/$rel_pkg"
    done < <(cd "$REPO_DIR" && find packages -maxdepth 3 -name "package.json" -not -path "*/node_modules/*")
    (cd "$chosen_src" && npm ci --no-audit --no-fund --prefer-offline)
    validate_deps_tree "$chosen_src" "$lock_sha" "$roots_json" || die "npm ci tree failed validation"
  fi

  local stage="$TMP_ROOT/deps-stage"
  mkdir -p "$stage"
  printf '%s\n' "$lock_sha" > "$stage/lock.sha256"
  : > "$stage/deps-paths.txt"

  local rel
  while IFS= read -r rel; do
    [[ -n "$rel" ]] || continue
    printf '%s\n' "$rel" >> "$stage/deps-paths.txt"
    mkdir -p "$stage/$(dirname "$rel")"
    # Try fast zero-extra-space hardlink copy first, fall back to normal copy
    if ! cp -al "$chosen_src/$rel" "$stage/$rel" 2>/dev/null; then
      cp -a "$chosen_src/$rel" "$stage/$rel"
    fi
    # Remove any host vite/temp caches if present
    chmod u+w "$stage/$rel" 2>/dev/null || true
    rm -rf "$stage/$rel/.vite" "$stage/$rel/.vite-temp" "$stage/$rel/.cache" 2>/dev/null || true
    # Strip any stray @openclaude symlink inside subpackage node_modules
    if [[ "$rel" != "node_modules" && -d "$stage/$rel/@openclaude" ]]; then
      chmod -R u+w "$stage/$rel/@openclaude" 2>/dev/null || true
      rm -rf "$stage/$rel/@openclaude"
    fi
  done < <(node -e 'JSON.parse(process.argv[1]).roots.forEach(r => console.log(r))' "$roots_json")

  log "Packing deps squashfs -> $dst (zstd level $ZSTD_LEVEL)"
  mksquashfs "$stage" "${dst}.tmp" -comp zstd -Xcompression-level "$ZSTD_LEVEL" \
    -noappend -quiet -force-uid "$PEER_UID" -force-gid "$PEER_GID" \
    -action 'chmod(u+w)@true'
  chmod 0444 "${dst}.tmp"
  mv -f "${dst}.tmp" "$dst"
  ls -lh "$dst"
}

case "$ACTION" in
  all)
    build_kernel
    build_initrd
    build_rootfs
    build_deps
    ;;
  kernel) build_kernel ;;
  initrd) build_initrd ;;
  rootfs) build_rootfs ;;
  deps)   build_deps ;;
  *) echo "Unknown action: $ACTION" >&2; usage >&2; exit 2 ;;
esac

log "Done. Artifacts in $OUT_DIR:"
ls -lh "$OUT_DIR"
