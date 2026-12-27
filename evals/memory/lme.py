"""LongMemEval-S (cleaned, MIT): full histories only, never the Oracle split.

Input: longmemeval_s_cleaned.json or its lossless .gz. The upstream LFS digest
is checked on decompressed bytes before the first case is released. Session
order and dates follow the original file (dates are not reliable sort keys).
"""
import gzip
import hashlib
import json
from pathlib import Path
from typing import Iterator

REVISION = "98d7416c24c778c2fee6e6f3006e7a073259d48f"
FILE = "longmemeval_s_cleaned.json"
URL = f"https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/{REVISION}/{FILE}"
SHA256 = "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442"


def _select(root: Path, wanted: set[str]) -> dict:
    raw = root / FILE
    path = raw if raw.is_file() else root / (FILE + ".gz")
    if not path.is_file():
        raise FileNotFoundError(f"Missing LongMemEval-S: {raw} or {path}. Source: {URL}")
    opening = gzip.open if path.suffix == ".gz" else open
    found = {}
    digest = hashlib.sha256()
    decoder = json.JSONDecoder()
    # Decode the top-level array incrementally. Keep only selected records
    # and at most one partial JSON object across block boundaries.
    buf = ""
    with opening(path, "rt", encoding="utf-8", newline="") as stream:
        while block := stream.read(1 << 20):
            digest.update(block.encode("utf-8"))
            buf += block
            while True:
                buf = buf.lstrip("[, \r\n\t")
                if not buf or buf[0] == "]":
                    break
                try:
                    item, end = decoder.raw_decode(buf)
                except json.JSONDecodeError:
                    if len(buf) > 16 << 20:
                        raise ValueError(f"Invalid LongMemEval-S record in {path}") from None
                    break
                buf = buf[end:]
                ref = item["question_id"]
                if ref in wanted:
                    if ref in found:
                        raise ValueError(f"Duplicate question_id: {ref}")
                    found[ref] = item
    if digest.hexdigest() != SHA256 or buf.strip() != "]":
        raise ValueError(f"Wrong LongMemEval-S revision or incomplete file: {path} (expected {SHA256})")
    missing = wanted.difference(found)
    if missing:
        raise ValueError(f"Missing LongMemEval-S question_id(s): {sorted(missing)}")
    return found


def _case(case_id: str, raw: dict) -> dict:
    ids = raw["haystack_session_ids"]
    dates = raw["haystack_dates"]
    sessions = raw["haystack_sessions"]
    evidence = set(raw["answer_session_ids"])
    if not (len(ids) == len(dates) == len(sessions) > 0) or not evidence.issubset(ids):
        raise ValueError(f"Inconsistent LongMemEval-S history or evidence: {case_id}")

    history = []
    support = []
    for i, (source_id, date, turns) in enumerate(zip(ids, dates, sessions), 1):
        # Source ids can repeat and even begin with "answer_". Expose neither
        # them nor turn labels (has_answer) to the memory system.
        sid = f"s{i:04d}"
        lines = [f"Session date: {date}"]
        lines.extend(f"{turn['role']}: {turn['content']}" for turn in turns)
        history.append({"id": sid, "text": "\n".join(lines)})
        if source_id in evidence:
            support.append(sid)
    abstain = raw["question_id"].endswith("_abs")
    gold = {"answer": raw["answer"], "evidence": [] if abstain else support, "abstain": abstain}
    if abstain:
        # Related sessions in these questions support a correction or a
        # refusal to guess, not the missing fact. Don't score them as positives.
        gold["context_evidence"] = support
    return {
        "id": case_id,
        "query": f"Question date: {raw['question_date']}\n{raw['question']}",
        "history": history,
        "gold": gold,
    }


def load(root: Path, rows: list[dict]) -> Iterator[dict]:
    """Yield the selected public cases in manifest order, never dataset order."""
    if not rows:
        return
    items = _select(root, {row["ref"] for row in rows})
    for row in rows:
        yield _case(row["id"], items[row["ref"]])
