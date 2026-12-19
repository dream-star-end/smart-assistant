#!/usr/bin/env bash
# Controller-only template, delivered over strictly pinned SSH. No arguments from HTTP.
set -euo pipefail; umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ "$(sha256sum /etc/machine-id | cut -c1-64)" = '@MACHINE@' ]]
[[ "$(sha256sum /etc/ssh/ssh_host_ed25519_key.pub | cut -c1-64)" = '@HOSTKEY@' ]]
pg_isready -q -h /var/run/postgresql -p 5432 -t 3
pg_isready -q -h 127.0.0.1 -p 6432 -t 3
[[ $(id -u) = 0 && $(findmnt --target /var/tmp -no MAJ:MIN|xargs) = 253:1 ]]
old=(postgresql@16-main.service pgbouncer.service openclaude-site-db-agent.service openclaude-site-db-backup.timer)
live(){ systemctl is-active --quiet "${old[0]}" && systemctl is-active --quiet "${old[1]}" && systemctl is-active --quiet "${old[2]}" && systemctl is-active --quiet "${old[3]}" && systemctl show "${old[@]}" -p MainPID -p NRestarts -p ActiveEnterTimestampMonotonic|sha256sum|cut -c1-64; }
before=$(live)
next=$(systemctl show openclaude-site-db-backup.timer --value -p NextElapseUSecRealtime)
[[ $(date -d "$next" +%s) -gt $(($(date +%s)+1200)) ]]
awk '/^full/{split($2,v,"=");exit(v[2]>2.0)}' /proc/pressure/io
! systemctl is-active --quiet openclaude-site-db-backup.service || exit 21
room(){ df -PB1 /var/tmp|awk 'NR==2 {print $4}'; }
mem(){ awk '/MemAvailable:/{print $2}' /proc/meminfo; }
[[ $(room) -gt 64424509440 && $(mem) -gt 9437184 ]]
exec 8</var/tmp
flock -n 8 || exit 22
# One-at-a-time dedicated ephemeral test lab. Refuse rather than collide.
if compgen -G '/var/tmp/oc1381-pg-lab.*' >/dev/null; then echo 'another lab exists; abort' >&2; exit 22;fi
work=$(mktemp -d /var/tmp/oc1381-pg-lab.XXXXXXXX)
unit=oc1381-pg-lab-${work##*.}
export work unit
cleanup(){
 local v=$?
 set +e
 if systemctl is-active --quiet "$unit.service";then systemctl stop "$unit.service";fi
 if ! systemctl is-active --quiet "$unit.service";then
  python3 - <<'PY'
import os, pathlib,re,shutil
p=pathlib.Path(os.environ['work'])
assert p.resolve()==p and p.parent==pathlib.Path('/var/tmp') and re.fullmatch(r'oc1381-pg-lab\.[A-Za-z0-9]{8}',p.name)
assert p.stat().st_uid==0 and not p.is_mount()
shutil.rmtree(p)
PY
 fi
 after=$(live)
 if [[ -z "$before" || "$before" != "$after" || -e "$work" ]] ||
   ! pg_isready -q -h /var/run/postgresql -p 5432 -t 3 ||
   ! pg_isready -q -h 127.0.0.1 -p 6432 -t 3 ||
   [[ -n "$(losetup --list --noheadings --output BACK-FILE | grep -F "$work/isolated.raw")" ]]; then echo "guard: service drift or cleanup incomplete" >&2;exit 32;fi
 echo "post: same PG/PgBouncer/site-agent/timer/PIDs, scratch removed; memKiB=$(mem) diskB=$(room) UTC=$(date -u +%FT%TZ)" >&2
 [[ $v != 0 ]] || printf '%s\n' '{"servicesStable":true,"cleaned":true}'
 exit "$v"
}
trap cleanup EXIT
trap 'exit 30' HUP TERM INT
echo "pre: unit=$unit memKiB=$(mem) diskB=$(room) UTC=$(date -u +%FT%TZ)" >&2
cd "$work"
mkdir -p r/{etc/ssh,lab,usr/bin,usr/lib,usr/share,dev,proc,sys,run,home,root,var/tmp,tmp}
chmod 755 r r/{etc,usr,usr/bin,usr/lib,usr/share,dev,proc,sys,run,var,home}
chmod 1777 r/{tmp,var/tmp}
ln -s usr/bin r/bin;ln -s usr/lib r/lib;ln -s usr/lib64 r/lib64
cp -L /etc/{machine-id,os-release} r/etc/;cp /etc/ssh/ssh_host_ed25519_key.pub r/etc/ssh/
getent passwd root nobody >r/etc/passwd; getent group root nogroup >r/etc/group;chmod 644 r/etc/{passwd,group}
for c in python3.12 openssl bash dash rsync tar gzip env unshare readlink;do cp -L "/usr/bin/$c" r/usr/bin/;done
ln -s python3.12 r/usr/bin/python3;ln -s dash r/usr/bin/sh
timeout 45 head -c @B@ >r/usr/bin/bwrap
echo 'e318903862396f96de3df57264e0158682b952fd3fb53ac23d876413e7b30f71  r/usr/bin/bwrap'|sha256sum --status -c -
chmod 755 r/usr/bin/bwrap
timeout 45 head -c @N@ >r/worker.py
echo '@H@  r/worker.py'|sha256sum --status -c -
truncate -s 14G isolated.raw
ionice -c3 nice -n15 mkfs.ext4 -q -m 1 -N 196608 -E nodiscard,lazy_itable_init=1,lazy_journal_init=1 -d r isolated.raw
args=(--unit="$unit" --quiet --pipe --wait --collect -p "RootImage=$work/isolated.raw" -p "WorkingDirectory=/lab"
-p "BindReadOnlyPaths=/usr/lib/x86_64-linux-gnu /usr/lib/python3.12 /usr/lib/locale /usr/lib64 /usr/share/zoneinfo"
-p MountAPIVFS=yes -p PrivateDevices=yes -p ProtectSystem=full -p ProtectHome=yes -p ProtectKernelModules=yes -p ProtectKernelTunables=yes -p ProtectControlGroups=yes
-p NoNewPrivileges=yes -p PrivateNetwork=yes -p PrivateIPC=yes -p UMask=0077
-p CPUQuota=150% -p CPUWeight=10 -p Nice=12 -p TasksMax=128 -p MemoryMax=3G -p MemoryHigh=2G -p MemorySwapMax=0
-p IOWeight=10 -p "IOReadBandwidthMax=/dev/vda 24000000" -p "IOWriteBandwidthMax=/dev/vda 12000000" -p IOSchedulingClass=idle -p LimitCORE=0
-p RuntimeMaxSec=900 -p TimeoutStopSec=15 -p KillMode=control-group)
systemd-run "${args[@]}" /usr/bin/unshare --mount --pid --fork --kill-child --mount-proc /usr/bin/python3 -IBu /worker.py
