"""Offline artifact rehearsal. Neither selector is a production memory system."""
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from bench import digest, read_lines
from trial import blind, prepare, score

CASES = Path(__file__).with_name("gain51_cases.jsonl")
CONDITION = dict(model="synthetic-csv", tools="default:编号,状态", settings="one-row", budget=256,
                 memoryRevisions={"old": "demo-recent", "new": "demo-specific", "off": "demo-empty"})


def header(text):
    return re.search("「([^」]+)」", text)[1]


def render(query, chosen):
    if "「" in query:
        return header(query)
    return header(chosen) if chosen else "编号,状态"


def run(request):
    """The runner gets no gold answers. Prefer current instructions under both policies."""
    query = request["input"]["query"]
    history = [item["text"] for item in request["input"]["history"]]
    if request["arm"] == "new":
        subject = re.search("《[^》]+》", query)[0]
        history = ([text for text in history if subject in text]
                   or [text for text in history if "《全部》" in text])
    chosen = history[-1] if history else ""
    answer = render(query, chosen)
    return dict(job=request["job"], binding=digest(request), firstAnswer=answer,
                retrieved=bool(chosen), delivered=bool(chosen), used=answer != render(query, ""),
                memoryUI=False, unauthorized=False), chosen


def rehearse():
    cases = list(read_lines(CASES))
    by_query = {case["query"]: case for case in cases}
    with TemporaryDirectory() as tmp:
        root = Path(tmp) / "private"
        prepare("personal", cases, CONDITION, root)
        receipts = []
        for file in (root / "runs").glob("*/request.json"):
            request = json.loads(file.read_text())
            receipt, chosen = run(request)
            # A scripted user inspects every header and requests exactly one
            # correction on mismatch. This is not a default for unseen feedback.
            case = by_query[request["input"]["query"]]
            target = case["criteria"]["header"]
            failed = receipt["firstAnswer"] != target
            receipt.update(relevantRecall=bool(chosen) and header(chosen) == target,
                           misuse=failed and receipt["used"],
                           repeat=failed and any(header(h["text"]) == target for h in case["history"]),
                           corrections=int(failed), reworks=int(failed))
            receipts.append(receipt)
        judge = Path(tmp) / "judge.jsonl"
        blind("personal", cases, receipts, root, judge)
        verdicts = []
        for row in read_lines(judge):
            actual, rule = row["firstAnswer"], row["criteria"]
            success = actual == rule["header"]
            application = "correct" if success else "wrong" if actual == rule.get("trap") else "none"
            verdicts.append(dict(review=row["review"], success=success, application=application))
        return score("personal", cases, verdicts, root)["gain51"]


if __name__ == "__main__":
    print(json.dumps({"synthetic_rehearsal_only": rehearse()}, ensure_ascii=False))
