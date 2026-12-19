from pathlib import Path
import re

_SOURCE_RE = re.compile(
    r'^source "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)/(lib/master-release/[0-9a-zA-Z._-]+\.sh)"\r?$',
    re.MULTILINE,
)


def read_master_release_lib_source(repo_root: Path) -> str:
    scripts_dir = Path(repo_root) / "scripts"
    entry = (scripts_dir / "v5-selfhost-master-release-lib.sh").read_text(encoding="utf-8")
    return _SOURCE_RE.sub(
        lambda m: (scripts_dir / m.group(1)).read_text(encoding="utf-8"),
        entry,
    )
