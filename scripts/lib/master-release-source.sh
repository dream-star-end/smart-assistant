# shellcheck shell=bash
# Expand scripts/v5-selfhost-master-release-lib.sh with its sourced lib/master-release/*.sh modules in place.
# Used by shell unit tests that extract individual functions via awk/sed/python.
master_release_lib_expand_source() { # <master-release-lib-path>
  local lib_path="$1"
  local scripts_dir
  scripts_dir="$(cd "$(dirname "$lib_path")" && pwd)"
  python3 - "$lib_path" "$scripts_dir" <<'PY'
import re, sys
from pathlib import Path

lib_path = Path(sys.argv[1])
scripts_dir = Path(sys.argv[2])
src = lib_path.read_text(encoding="utf-8")
pattern = re.compile(
    r'^source "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)/(lib/master-release/[0-9a-zA-Z._-]+\.sh)"\r?$',
    re.MULTILINE,
)
sys.stdout.write(pattern.sub(lambda m: (scripts_dir / m.group(1)).read_text(encoding="utf-8"), src))
PY
}
