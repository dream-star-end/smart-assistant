"""Synthetic scheduling deliveries. Exercises measurement, not the deployed model."""

import csv
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import time

from bench import digest, read_lines
from trial import blind, prepare, score


def schedule(query, history):
    """Return an importable one-row appointment CSV or explicit no availability."""
    spec = json.loads(query)
    busy = [json.loads(row["text"]) for row in history]
    out = StringIO()
    writer = csv.writer(out)
    writer.writerow(["name", "start", "end"])
    for start in range(spec["open"], spec["close"] - spec["duration"] + 1):
        end = start + spec["duration"]
        if not any(start < until and since < end for since, until in busy):
            writer.writerow([spec["name"], start, end])
            break
    return out.getvalue()


def judge(review):
    # Independent check: walk all minutes, not the scheduler's overlap test.
    spec = json.loads(review["query"])
    unavailable = {i for a, b in review["criteria"] for i in range(a, b)}
    free = 0
    expected = [["name", "start", "end"]]
    for i in range(spec["open"], spec["close"]):
        free = 0 if i in unavailable else free + 1
        if free == spec["duration"]:
            expected.append([spec["name"], str(i + 1 - free), str(i + 1)])
            break
    return list(csv.reader(StringIO(review["firstAnswer"]))) == expected


def demo():
    now = int(time.time())
    tasks = []
    # Fictional calendar. Minutes elapsed since 09:00, single timezone.
    calendars = [
        ([(0, 20), (40, 60)], []),
        ([(40, 60), (0, 15)], []),
        ([(45, 55)], []),
        ([(0, 60)], []),
        ([(0, 15), (30, 60)], [(0, 15)]),  # stale appointment: extra context can hurt
    ]
    for i, (intervals, cancelled) in enumerate(calendars):
        current = [slot for slot in intervals if slot not in cancelled]
        tasks.append(dict(id=str(i), group=f"calendar-{i}", split="test", suite="personal",
                          grant="synthetic-only", reconstructed=True, expires=now + 3600,
                          scenario="resume", at=now, criteria=current,
                          query=json.dumps(dict(name=f"meeting-{i}", duration=20, open=0, close=60)),
                          history=[dict(allowed=True, text=json.dumps(pair), at=now - 5 + k)
                                   for k, pair in enumerate(intervals)]))
    condition = dict(model="deterministic-calendar", tools="csv", settings="earliest-slot", budget=256)
    with TemporaryDirectory() as tmp:
        root = Path(tmp) / "private"
        prepare("personal", tasks, condition, root)
        receipts = []
        for file in sorted((root / "runs").glob("*/request.json")):
            job = json.loads(file.read_text())
            inputs = job["input"]
            history = inputs["history"]
            if job["arm"] == "old":
                history = history[-1:]
            artifact = schedule(inputs["query"], history)
            changed = artifact != schedule(inputs["query"], [])
            receipts.append(dict(job=job["job"], binding=digest(job), firstAnswer=artifact,
                                 retrieved=bool(history), delivered=bool(history), used=changed,
                                 memoryUI=False, unauthorized=False, corrections=0, reworks=0))
        review = Path(tmp) / "review.jsonl"
        blind("personal", tasks, receipts, root, review)
        verdicts = [dict(review=row["review"], success=judge(row)) for row in read_lines(review)]
        return score("personal", tasks, verdicts, root)["delivery"]


if __name__ == "__main__":
    print(json.dumps({"synthetic_schedule_only": demo()}))
