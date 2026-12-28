"""Score public blind predictions offline. Never infer correctness from retrieval.

Input JSONL: id, arm (off/old/new), answer, snapshot = bench.digest(blind_case),
model, tools, budget. Rebuild the blind snapshot and key from verified sources.
Only the fixed Small panel's deterministic specs are supported. Reference:
https://github.com/xiaowu0162/LongMemEval-V2/tree/2cc8c540bdb87fe6761629b585e727e1c4704520/evaluation
(Apache-2.0, harness.py and qa_eval_metrics.py). No judge model is called here.
"""
import argparse
from collections import Counter
import json
from pathlib import Path
import re

if __package__:
    from . import bench, lme, lme2, persona
else:
    import bench
    import lme
    import lme2
    import persona


_PHRASE = "|lower=true|normalize_hyphen=true|strip_punct=true|separators="
_REQUIRED = "|require_non_empty=true"
_CHOICE = "mc_choice_match" + _REQUIRED
_RULES = {
    "norm_phrase_set_match" + _PHRASE + ",;" + _REQUIRED: (False, ",;"),
    "norm_phrase_set_match_ordered" + _PHRASE + ",;" + _REQUIRED: (True, ",;"),
    "norm_phrase_set_match_ordered" + _PHRASE + ";" + _REQUIRED: (True, ";"),
}


def _boxed(raw):
    # The upstream harness takes the final box, preserving nested braces.
    _, marker, tail = raw.rpartition("\\boxed{")
    if not marker:
        return raw.strip()
    depth = 1
    for i, ch in enumerate(tail):
        depth += (ch == "{") - (ch == "}")
        if not depth:
            tail = tail[:i]
            break
    return tail.strip() or raw.strip()


def _normalize(text):
    spaced = re.sub(r"[-_,;]", " ", text.lower())
    return " ".join(re.sub(r"[^\w\s]", "", spaced).split())


def _grade(suite: str, gold: dict, answer: str) -> bool | None:
    """None means independent review required; no substring or fuzzy scoring."""
    expected = gold["answer"]
    if suite == "persona":
        if expected not in ("A", "B", "C", "D"):
            raise ValueError("invalid PersonaMem-v2 answer key")
        return answer.strip().upper() == expected
    spec = gold.get("eval_function")
    if suite != "lme2" or (spec not in _RULES and spec != _CHOICE):
        return None
    prediction = _boxed(answer)
    if prediction.lower() == "unknown":
        return False
    if spec == _CHOICE:
        nested = re.search(r"\\boxed\{([^}]*)\}", prediction.lower())
        candidate = nested[1] if nested else prediction
        cleaned = re.sub(r"\b(choice|option)\b", "", candidate, flags=re.I)
        choice = cleaned.replace(".", "").strip().upper()
        return bool(choice) and choice == expected.strip().upper()
    ordered, separators = _RULES[spec]
    terms = [_normalize(s) for s in re.split("[" + separators + "]", expected)]
    text = _normalize(prediction)
    if not text or not any(terms):
        return False
    # Upstream checks required whole phrases; extra words are allowed.
    for term in filter(None, terms):
        found = re.search(r"\b" + re.escape(term) + r"\b", text)
        if not found:
            return False
        if ordered:
            text = text[found.end():]
    return True


def _predictions(rows):
    groups, config = {}, None
    fields = {"arm", "id", "snapshot", "answer", "model", "tools", "budget"}
    for row in rows:
        if (not isinstance(row, dict) or set(row) != fields
                or not all(isinstance(v, str) for v in row.values())
                or not all(row[k].strip() for k in fields - {"answer"})):
            raise ValueError("invalid blind answer record")
        settings = tuple(row[k] for k in ("model", "tools", "budget"))
        if config and config != settings:
            raise ValueError("conditions differ between predictions")
        config = settings
        arms = groups.setdefault(row["id"], {})
        arm = row["arm"]
        if arm not in bench.ARMS or arm in arms:
            raise ValueError("invalid or duplicate arm")
        arms[arm] = row
    return groups


def score(suite: str, cache: Path, predictions) -> dict:
    rows = bench.manifest(suite)
    groups = _predictions(predictions)
    if not groups.keys() <= {r["id"] for r in rows}:
        raise ValueError("unknown prediction id")
    loader = {"lme": lme, "lme2": lme2, "persona": persona}[suite]
    totals = {arm: Counter() for arm in bench.ARMS}
    review, decisions = [], []
    for loc, item in zip(rows, loader.load(cache / suite, rows), strict=True):
        if item["id"] != loc["id"] or "missing" in item:
            raise ValueError("incomplete or changed reference panel")
        key, gold = item["id"], item["gold"]
        if _grade(suite, gold, "") is None:
            review.append(key)
        if key not in groups:
            continue
        snapshot = bench.digest(bench.blind(item))
        for arm, row in groups[key].items():
            if snapshot != row["snapshot"]:
                raise ValueError("blind input snapshot mismatch")
            result = _grade(suite, gold, row["answer"])
            counts = totals[arm]
            counts["submitted"] += 1
            if result is None:
                counts["pending"] += 1
                continue
            counts["correct" if result else "wrong"] += 1
            if row["answer"].strip().upper() == "UNKNOWN":
                counts["unknown"] += 1
            decisions.append(dict(row, suite=suite, success=result))
    for counts in totals.values():
        counts["missing"] = len(rows) - counts["submitted"]
        counts["graded"] = counts["correct"] + counts["wrong"]
        for field in ("submitted", "pending", "correct", "wrong", "unknown"):
            counts.setdefault(field, 0)
    paired = bench.paired(suite, decisions)
    return dict(suite=suite, planned=len(rows), deterministic=len(rows)-len(review),
                independentReview=review, arms=totals, pairedOldNew=paired["paired"],
                cells=paired["cells"], deltaPP=paired["deltaPP"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite", choices=bench.PUBLIC)
    parser.add_argument("cache", type=Path)
    parser.add_argument("predictions", type=Path)
    args = parser.parse_args()
    print(json.dumps(score(args.suite, args.cache, bench.read_lines(args.predictions))))
