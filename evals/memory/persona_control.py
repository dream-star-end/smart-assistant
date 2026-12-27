"""Toy extractive control, not a model, a production delivery or an official score.

Read **only** blind.jsonl and the two frozen retrieval runs. Hold the selector
fixed while varying the text supplied to it: none, old literal, new literal.
"""
import argparse
from fractions import Fraction
import json
from pathlib import Path
import re

if __package__:
    from . import bench
else:
    import bench


_PROMPT = "\n\nChoose one answer (A, B, C or D):\n"
_EXCLUDE = set(
    "and are but can could did for from had has have how not one our should that the their "
    "them there they this was were what when where which who will with would you your".split()
)


def _features(text):
    words = [w for w in re.findall("[a-z0-9]{3,}", text.lower()) if w not in _EXCLUDE]
    return set(words) | set(zip(words, words[1:]))


def choose(query: str, passages: list[str]) -> str:
    """Squared binary cosine, dropping the context norm shared by all four options."""
    question, sep, options = query.partition(_PROMPT)
    parts = re.split(r"^([A-D])\. ", options, flags=re.MULTILINE)
    if not sep or not question.strip() or parts[0] or parts[1::2] != list("ABCD"):
        raise ValueError("expected four labeled Persona choices")
    context = _features(question)
    for passage in passages:
        context.update(_features(passage))
    scores = {}
    for letter, text in zip(parts[1::2], parts[2::2]):
        if not text.strip():
            raise ValueError("empty option")
        features = _features(text)
        scores[letter] = Fraction(len(features & context) ** 2, max(1, len(features)))
    best = max(scores.values())
    winners = [key for key, score in scores.items() if score == best]
    # No position-based guess: ties remain visible as unsuccessful answers.
    return winners[0] if len(winners) == 1 else "UNKNOWN"


def _passages(entry, docs):
    if set(entry) - {"id", "literal", "keywords"}:
        raise ValueError("unexpected ranking metadata")
    ids = entry.get("literal")
    if (not isinstance(ids, list) or len(ids) > 5 or any(not isinstance(k, str) for k in ids)
            or len(set(ids)) != len(ids) or not set(ids) <= docs.keys()):
        raise ValueError("invalid literal ranking")
    return [docs[k]["text"] for k in ids]


def run(blind: Path, old: Path, new: Path):
    cases, previous, current = (bench.unique(bench.read_lines(p), "id") for p in (blind, old, new))
    if not cases or cases.keys() != previous.keys() or cases.keys() != current.keys():
        raise ValueError("incomplete or mismatched control inputs")
    for key, case in cases.items():
        if (set(case) != {"id", "query", "retrievalQuery", "images", "history"} or case["images"]
                or case["query"].partition(_PROMPT)[0] != case["retrievalQuery"]):
            raise ValueError("expected blind text-only inputs")
        docs = bench.unique(case["history"], "id")
        if not docs or any(set(doc) != {"id", "text"} for doc in docs.values()):
            raise ValueError("unexpected history metadata")
        snapshot = bench.digest(case)
        for arm, context in (("off", []), ("old", _passages(previous[key], docs)),
                             ("new", _passages(current[key], docs))):
            yield dict(id=key, arm=arm, snapshot=snapshot, model="lexical-control-v1",
                       tools="frozen-literal", budget="top5", answer=choose(case["query"], context))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("blind", "old", "new"):
        parser.add_argument(field, type=Path)
    args = parser.parse_args()
    for prediction in run(args.blind, args.old, args.new):
        print(json.dumps(prediction))
