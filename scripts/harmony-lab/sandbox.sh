#!/bin/bash
# Entrypoint *inside* an operator-provisioned temporary root, not an installer.
set -euo pipefail
umask 077
test "$(id -u)" -ne 0
test "$(ls /sys/class/net)" = lo
test -c /dev/kvm && test ! -e /run/postgresql && test ! -e /var/lib/postgresql
test ! -w /app && test ! -w /appkit && test ! -w /clt && test -w /work
test ! -e /work/hvd && test ! -e /work/tried-install
cd /work
export HOME=/work XDG_RUNTIME_DIR=/work/runtime TMPDIR=/work/tmp
mkdir -m 700 "$XDG_RUNTIME_DIR" "$TMPDIR"
export PATH=/clt/sdk/default/openharmony/toolchains:/usr/bin:/bin
export LD_LIBRARY_PATH=/lib/x86_64-linux-gnu:/clt/emulator/lib:/clt/emulator:/clt/sdk/default/openharmony/toolchains
export DEVECO_SDK_HOME=/clt/sdk DEVECO_CLI_DISABLE_UPDATE=all DEVECO_CLI_DISABLE_TELEMETRY=1
export LIBGL_DRIVERS_PATH=/lib/x86_64-linux-gnu/dri LIBGL_ALWAYS_SOFTWARE=true GALLIUM_DRIVER=llvmpipe
export LP_NUM_THREADS=3 OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MESA_GLTHREAD=false
export EGL_PLATFORM=x11 DISPLAY=:78 QT_QPA_PLATFORM=xcb QT_X11_NO_MITSHM=1
export MESA_SHADER_CACHE_DIR=/work/tmp/mesa
Xvfb :78 -nolisten tcp -screen 0 900x1800x24 -noreset -dpi 96 </dev/null >/dev/null 2>&1 &
xpid=$!
for attempt in {1..40}; do
    kill -0 "$xpid"
    if test -S /tmp/.X11-unix/X78; then break; fi
    sleep .08
done
test -S /tmp/.X11-unix/X78 && kill -0 "$xpid" || exit 1
exec /usr/bin/python3.11 -IBu /appkit/worker.py
