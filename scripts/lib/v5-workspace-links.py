"""OCV5-1280: one exact workspace topology for development and release.

Only explicit developer bind may replace a stale workspace symlink. Release
can add missing links, never retarget one. Dry runs open no writable files.
"""
import fcntl
import glob
import json
import os
import re
import stat
import subprocess
import sys
import uuid
from contextlib import ExitStack
from pathlib import Path

NAME = re.compile(r"(?:@[a-zA-Z0-9_~-][\w.~\-]*/)?[a-zA-Z0-9_~-][\w.~\-]*", re.ASCII)


def read_json(path):
    if not path.is_file() or path.is_symlink():
        raise ValueError(f"缺少或非本树文件: {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def packages(root):
    patterns = read_json(root / "package.json").get("workspaces")
    if not isinstance(patterns, list) or not patterns:
        raise ValueError("缺少 workspaces 清单")
    result = {}
    for pattern in patterns:
        if not isinstance(pattern, str) or not pattern or pattern.startswith("/") or ".." in pattern.split("/"):
            raise ValueError(f"非法 workspace 路径: {pattern!r}")
        dirs = sorted(root.glob(pattern)) if glob.has_magic(pattern) else [root / pattern]
        if not dirs:
            raise ValueError(f"workspace 未匹配: {pattern}")
        for directory in dirs:
            if directory == root or directory.resolve() != directory or not directory.is_dir():
                raise ValueError(f"workspace 不是本树实际目录: {directory}")
            meta = read_json(directory / "package.json")
            name = meta.get("name")
            if not isinstance(name, str) or not NAME.fullmatch(name) or name in result:
                raise ValueError(f"非法或重复 workspace 名称: {name!r}")
            deps = set(meta.get("dependencies", {})) | set(meta.get("optionalDependencies", {}))
            if not all(NAME.fullmatch(dep) for dep in deps):
                raise ValueError(f"{name} 有非法依赖名")
            result[name] = (directory, deps)
    return result


def verify_fallback(root, modules, name, expected):
    # A dangling *nested* entry is not necessarily selected by Node. A
    # release can use the root link only with affirmative evidence from
    # both resolvers. Never import or execute the workspace's code.
    link = root / "node_modules" / name
    if not link.is_symlink() or link.resolve(strict=True) != expected:
        raise ValueError(f"{name} 缺少确切的根链接")
    probe = """
      import {createRequire} from 'node:module';
      import {fileURLToPath} from 'node:url';
      const name = process.argv[1];
      console.log(JSON.stringify([fileURLToPath(import.meta.resolve(name)),
          createRequire(import.meta.url).resolve(name)]));
    """
    result = subprocess.run(
        ["node", "--input-type=module", "-e", probe, name],
        cwd=modules.parent, capture_output=True, text=True, timeout=8,
        env={"PATH": os.environ["PATH"]},
    )
    if result.returncode:
        raise ValueError(f"{name} 悬空链接且 Node 无法验证回退")
    paths = json.loads(result.stdout)
    if len(paths) != 2 or not all(expected in Path(p).resolve(strict=True).parents for p in paths):
        raise ValueError(f"{name} 回退目标不是本树包")
    print(f"  ⚠ dangling nested link: {(modules / name).relative_to(root)}; ESM+CJS verified", file=sys.stderr)


def check_nested(root, pkgs, mode):
    # Node searches nearer node_modules first, including packages/channels.
    parents = set()
    for directory, _ in pkgs.values():
        while directory != root:
            parents.add(directory / "node_modules")
            directory = directory.parent
    for modules in sorted(parents):
        if not modules.is_dir():
            continue
        for name, (expected, _) in pkgs.items():
            candidate = modules / name
            if not os.path.lexists(candidate):
                continue
            try:
                target = candidate.resolve(strict=True)
            except FileNotFoundError:
                if mode not in ("plan", "ensure") or not candidate.is_symlink():
                    raise
                verify_fallback(root, modules, name, expected)
                continue
            if target != expected:
                raise ValueError(f"{candidate} 遮蔽本树工作区 {name}")


def open_dir(stack, name, parent=None):
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    stack.callback(os.close, fd)
    return fd


def reconcile(root, pkgs, mode, stack):
    modules = root / "node_modules"
    if modules.is_symlink():
        raise ValueError("node_modules 软链不在本树独立目录，拒绝沿链接操作")
    base = open_dir(stack, modules)
    writing = mode in ("ensure", "bind")
    # L0 is observational only: never take a lock or delay a writer.
    if writing:
        fcntl.flock(base, fcntl.LOCK_EX | fcntl.LOCK_NB)
    check_nested(root, pkgs, mode)
    pending = []
    for name, (directory, deps) in pkgs.items():
        link = modules / name
        if link.parent.is_symlink():
            raise ValueError(f"{link.parent} 是共享软链，拒绝跨树写入")
        if link.parent.exists() and not link.parent.is_dir():
            raise ValueError(f"{link.parent} 不是目录")
        exists = os.path.lexists(link)
        if exists:
            if link.is_symlink() and link.resolve() == directory:
                continue
            if mode != "bind" or not link.is_symlink():
                raise ValueError(f"node_modules/{name} 不指向 {directory.relative_to(root)}")
        elif mode == "check":
            raise ValueError(f"缺少 node_modules/{name}")
        elif mode != "bind":
            missing = sorted(d for d in deps - pkgs.keys() if not (modules / d).exists())
            if missing:
                raise ValueError(f"{name} 的依赖未安装: {', '.join(missing)}，请在独立树运行 npm ci")
        pending.append((link, os.path.relpath(directory, link.parent), exists))

    # No mutation before validating every workspace. Use directory-relative
    # operations so swapping a parent for a symlink cannot redirect a write.
    scopes = {}
    for link, target, replace in pending:
        rel = link.relative_to(root)
        if not writing:
            print(f"  [dry-run] ln -s {target} {rel}")
            continue
        fd = base
        if link.parent != modules:
            scope = link.parent.name
            if scope not in scopes:
                try:
                    os.mkdir(scope, dir_fd=base)
                except FileExistsError:
                    pass
                scopes[scope] = open_dir(stack, scope, base)
            fd = scopes[scope]
        if replace:
            if not stat.S_ISLNK(os.stat(link.name, dir_fd=fd, follow_symlinks=False).st_mode):
                raise ValueError(f"{rel} 已发生变化")
            tmp = f".ws-{uuid.uuid4().hex}"
            os.symlink(target, tmp, dir_fd=fd)
            try:
                os.replace(tmp, link.name, src_dir_fd=fd, dst_dir_fd=fd)
            finally:
                try:
                    os.unlink(tmp, dir_fd=fd)
                except FileNotFoundError:
                    pass
        else:
            os.symlink(target, link.name, dir_fd=fd)
        print(f"  + {rel} -> {target}")


WEB_SUPPLEMENTED_SCOPES = {
    "@openuidev/",
    "@jitl/quickjs-singlefile-browser-release-sync",
    "@jitl/quickjs-ffi-types",
    "@types/three",
    "@types/stats.js",
    "@types/webxr",
    "@dimforge/rapier3d-compat",
    "@tweenjs/tween.js",
    "quickjs-emscripten-core",
    "three",
    "fflate",
    "meshoptimizer",
}


def is_web_supplemented(pkg_name):
    return pkg_name in WEB_SUPPLEMENTED_SCOPES or any(
        pkg_name.startswith(prefix) for prefix in WEB_SUPPLEMENTED_SCOPES if prefix.endswith("/")
    )


def verify_lock_installed(root, source, mode):
    lock_file = root / "package-lock.json"
    if not lock_file.is_file() or lock_file.is_symlink():
        return
    lock_packages = read_json(lock_file).get("packages")
    if not isinstance(lock_packages, dict) or not lock_packages:
        return
    base = source if mode == "manifest" else root
    allow_web_supplement = mode == "manifest" and source == Path("/opt/openclaude/openclaude-v5-selfhost")
    missing = []
    for key, meta in sorted(lock_packages.items()):
        if not isinstance(key, str) or not key.startswith("node_modules/"):
            continue
        if "/node_modules/" in key:
            continue
        if not isinstance(meta, dict) or meta.get("optional") or meta.get("link"):
            continue
        pkg_name = key[len("node_modules/"):]
        if allow_web_supplement and is_web_supplemented(pkg_name):
            continue
        if (base / key / "package.json").is_file():
            continue
        if mode == "check" and (root / "packages/web-react" / key / "package.json").is_file():
            continue
        missing.append(pkg_name)
    if missing:
        sample = ", ".join(missing[:5])
        more = f" 等共 {len(missing)} 项" if len(missing) > 5 else ""
        raise ValueError(
            f"donor node_modules 缺少必装依赖({sample}{more})，与 package-lock.json 漂移，请改用最新 donor（如 --donor /opt/openclaude/openclaude-v5-selfhost）或 --fresh"
        )


def main(mode, path, donor=""):
    root = Path(path).resolve(strict=True)
    pkgs = packages(root)
    if donor:
        source = Path(donor).resolve(strict=True)
        if source == root:
            raise ValueError("拒绝将 donor 自身作为共享目标")
        a, b = root / "package-lock.json", source / "package-lock.json"
        if os.path.lexists(a) or os.path.lexists(b):
            if a.is_symlink() or b.is_symlink() or not a.is_file() or not b.is_file() or a.read_bytes() != b.read_bytes():
                raise ValueError("package-lock.json 与 donor 冲突，请使用 --fresh")
            if mode in ("manifest", "check"):
                verify_lock_installed(root, source, mode)
    if mode != "manifest":
        if mode not in {"bind", "plan", "ensure", "check"}:
            raise ValueError("未知操作")
        with ExitStack() as stack:
            reconcile(root, pkgs, mode, stack)
    if mode == "check":
        print(len(pkgs))


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (ValueError, OSError, RuntimeError, AttributeError, TypeError, subprocess.TimeoutExpired) as exc:
        print(f"  ✗ workspace-links: {exc}", file=sys.stderr)
        sys.exit(1)
