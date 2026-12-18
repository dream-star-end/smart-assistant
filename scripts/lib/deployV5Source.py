"""Shared source reader for scripts/deploy-v5.sh and its sourced libraries."""

from pathlib import Path
import re

_SOURCE_LINE_RE = re.compile(
    r'^source "\$SCRIPT_DIR/lib/deploy-v5/([^"]+\.sh)"$',
    re.MULTILINE,
)


def read_deploy_v5_source(repo_root: str | Path) -> str:
    """Read scripts/deploy-v5.sh with every scripts/lib/deploy-v5/*.sh inlined."""
    root = Path(repo_root)
    entry = (root / "scripts/deploy-v5.sh").read_text(encoding="utf-8")
    lib_dir = root / "scripts/lib/deploy-v5"
    if not lib_dir.is_dir():
        return entry

    sourced: set[str] = set()

    def _replace(match: re.Match[str]) -> str:
        mod_name = match.group(1)
        mod_path = lib_dir / mod_name
        if not mod_path.is_file():
            raise FileNotFoundError(
                f"scripts/deploy-v5.sh sources missing module: {mod_name}"
            )
        sourced.add(mod_name)
        return mod_path.read_text(encoding="utf-8")

    combined = _SOURCE_LINE_RE.sub(_replace, entry)
    on_disk = sorted(p.name for p in lib_dir.glob("*.sh"))
    unsourced = [name for name in on_disk if name not in sourced]
    if unsourced:
        raise RuntimeError(
            f"unsourced modules in scripts/lib/deploy-v5/: {', '.join(unsourced)}"
        )
    return combined
