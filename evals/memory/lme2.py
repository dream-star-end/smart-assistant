"""LongMemEval-V2 Small (Apache-2.0), text observations + original question images.

load() is offline. The optional fetch command streams the pinned JSONL release
and keeps the 200 trajectories used by Small, never the screenshot archives.
This is NOT the full visual-history track. No supporting trajectory labels
are public: empty evidence means unavailable, not an abstention target.
"""
import argparse
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Iterator
from urllib.request import Request, urlopen

REVISION = "f152293e235517d504809563c833d7190b8c713b"
URL = f"https://huggingface.co/datasets/xiaowu0162/longmemeval-v2/resolve/{REVISION}/"
MANIFEST = "checksums.sha256"
MANIFEST_SHA = "b17a18daa52873f915808502217c3c5fab39d20638544f986401155c9e8d67a6"
QUESTIONS = "questions.jsonl"
STACKS = "haystacks/lme_v2_small.json"
TRAJECTORIES = "trajectories.jsonl"
# SHA-256 of the original lines used by Small in their original file order.
SMALL_SHA = "a739c0f1b763fbb1984e12253525e9ddd6b845d52b78de75a57a513a93b1f5eb"


def _verified(data: bytes, sha: str, name: str) -> bytes:
    if hashlib.sha256(data).hexdigest() != sha:
        raise ValueError(f"Wrong LongMemEval-V2 revision or incomplete file: {name}")
    return data


def _checksums(data: bytes) -> dict:
    lines = _verified(data, MANIFEST_SHA, MANIFEST).decode().splitlines()
    return {name: sha for sha, name in map(str.split, lines)}


def _text(trajectory: dict) -> str:
    # Allow-list, not a blacklist: omit thoughts, outcome, source identifiers,
    # screenshot paths and any annotation metadata added to the input.
    parts = ["Goal: " + trajectory["goal"]]
    for state in trajectory["states"]:
        parts.append("URL: " + (state["url"] or ""))
        if state["action"]:
            parts.append("Action: " + state["action"])
        parts.append("Observation: " + (state["accessibility_tree"] or ""))
    return "\n".join(parts)


def _histories(path: Path, wanted: set[str], full_sha: str) -> dict:
    digest = hashlib.sha256()
    found = {}
    with path.open("rb") as stream:
        for line in stream:
            digest.update(line)
            item = json.loads(line)
            key = item["id"]
            if key in wanted:
                if key in found:
                    raise ValueError(f"Duplicate LongMemEval-V2 trajectory: {key}")
                found[key] = _text(item)
    if digest.hexdigest() not in (full_sha, SMALL_SHA):
        raise ValueError(f"Wrong LongMemEval-V2 revision or incomplete file: {path.name}")
    return found


def _case(row, question, order, history, root, hashes):
    if not question or not order or len(order) != 100 or not set(order) <= history.keys():
        return {"id": row["id"], "missing": "Missing LongMemEval-V2 question or Small history"}
    images = []
    if name := question.get("image"):
        target = root / name
        if (name != f"question_screenshots/{row['ref']}.png" or name not in hashes
                or not target.is_file() or not target.resolve().is_relative_to(root.resolve())):
            return {"id": row["id"], "missing": "Missing LongMemEval-V2 question image"}
        _verified(target.read_bytes(), hashes[name], name)
        images.append(name)
    return {
        "id": row["id"],
        "query": question["question"],
        "images": images,
        "history": [{"id": f"t{i:04d}", "text": history[key]} for i, key in enumerate(order, 1)],
        "gold": {
            "answer": question["answer"],
            "evidence": [],
            "abstain": question["question_type"].endswith("-abs"),
            "eval_function": question["eval_function"],
        },
    }


def load(root: Path, rows: list[dict]) -> Iterator[dict]:
    """Yield cases in caller order. Fail closed on unverified source bytes."""
    if not rows:
        return
    try:
        hashes = _checksums((root / MANIFEST).read_bytes())
        stacks = json.loads(_verified((root / STACKS).read_bytes(), hashes[STACKS], STACKS))
        questions = _verified((root / QUESTIONS).read_bytes(), hashes[QUESTIONS], QUESTIONS)
        lookup = {q["id"]: q for q in map(json.loads, questions.splitlines())}
        wanted = {key for row in rows for key in stacks.get(row["ref"], [])}
        history = _histories(root / TRAJECTORIES, wanted, hashes[TRAJECTORIES])
    except FileNotFoundError as exc:
        for row in rows:
            yield {"id": row["id"], "missing": f"Missing LongMemEval-V2: {Path(exc.filename).name}"}
        return
    for row in rows:
        ref = row["ref"]
        yield _case(row, lookup.get(ref), stacks.get(ref), history, root, hashes)


def _chunks() -> Iterator[bytes]:
    # Bounded requests avoid buffering the entire 1.2 GB upstream object.
    size, block = 1_195_604_539, 12 << 20
    for start in range(0, size, block):
        end = min(start + block, size) - 1
        req = Request(URL + TRAJECTORIES, headers={"Range": f"bytes={start}-{end}"})
        with urlopen(req, timeout=90) as response:
            expected = f"bytes {start}-{end}/{size}"
            if response.status != 206 or response.headers.get("Content-Range") != expected:
                raise ValueError("Unexpected trajectory byte range")
            data = response.read(block + 1)
            if len(data) != end - start + 1:
                raise ValueError("Truncated trajectory byte range")
            yield data


def _extract(chunks, path, wanted, full_sha):
    full = hashlib.sha256()
    subset = hashlib.sha256()
    remaining = set(wanted)
    pending = b""

    def keep(line, output):
        key = json.loads(line)["id"]
        if key in remaining:
            remaining.remove(key)
            subset.update(line + b"\n")
            output.write(line + b"\n")

    with path.open("wb") as output:
        for block in chunks:
            full.update(block)
            lines = (pending + block).split(b"\n")
            pending = lines.pop()
            for line in lines:
                keep(line, output)
        if pending:
            keep(pending, output)
    if remaining or full.hexdigest() != full_sha or subset.hexdigest() != SMALL_SHA:
        raise ValueError("Incomplete or unverified LongMemEval-V2 Small extraction")


def fetch(root: Path) -> None:
    """Explicit network operation, only for this pinned public release."""
    root.mkdir(parents=True, exist_ok=True)
    if (root / TRAJECTORIES).exists():
        raise FileExistsError("Choose a fresh cache directory; will not overwrite an existing release")
    with TemporaryDirectory(dir=root) as tmp:
        work = Path(tmp)

        def download(name, sha):
            with urlopen(URL + name, timeout=60) as response:
                data = _verified(response.read(8 << 20), sha, name)
            path = work / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            return data

        hashes = _checksums(download(MANIFEST, MANIFEST_SHA))
        stacks = json.loads(download(STACKS, hashes[STACKS]))
        download(QUESTIONS, hashes[QUESTIONS])
        for name, sha in hashes.items():
            if name.startswith("question_screenshots/"):
                download(name, sha)
        wanted = {key for order in stacks.values() for key in order}
        _extract(_chunks(), work / TRAJECTORIES, wanted, hashes[TRAJECTORIES])
        for path in sorted(work.rglob("*")):
            if path.is_file():
                target = root / path.relative_to(work)
                target.parent.mkdir(parents=True, exist_ok=True)
                path.replace(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["fetch"])
    parser.add_argument("--root", type=Path, required=True)
    fetch(parser.parse_args().root)
