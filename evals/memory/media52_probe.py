"""Exercise isolated synthetic replay through the input handoff, not a model."""
from collections import Counter
from hashlib import sha256
import io
import json
from pathlib import Path
import struct
import subprocess
import wave
import zlib

from bench import ARMS
from media52 import cases_for, file_bytes, prepare, replay
from media52_cases import COLORS, DIGITS


def read_panel(data):
    size, = struct.unpack(">I", data[33:37])
    rows = zlib.decompress(data[41:41+size])

    def pixel(x, y):
        start = 721 * y + 1 + 3 * x
        return rows[start:start+3]
    color = next(name for name, rgb in COLORS.items() if bytes(rgb) == pixel(5, 5))
    count = sum(pixel(15 + 28 * i, 81) == pixel(5, 5) for i in range(8))
    serial = ""
    for digit in range(5):
        value = "".join(str(sum((4 >> x) for x in range(3) if
                            pixel(15 + digit * 24 + 6 * x, 27 + 6 * y)[0] < 100)) for y in range(5))
        serial += str(DIGITS.index(value))
    return color + "色", str(count), serial


def decode(source):
    """Only for locally generated fixtures. Check the gold label against the bytes, not model quality."""
    verified = Counter()
    for case in cases_for("synthetic", source).values():
        if case["target"] == "abstain":
            continue
        ref = next(item for item in case["history"] if item["id"] == case["expected"])
        data = file_bytes(source, ref)
        ext = Path(ref["file"]).suffix
        if ext == ".png":
            color, count, serial = read_panel(data)
            label = (count if "数量" in case["query"] else serial if "编号" in case["query"] else color)
        elif ext == ".pdf":
            page = case["locator"].split(":")[1]
            text = subprocess.check_output(["pdftotext", "-f", page, "-l", page, "-", "-"], input=data).decode()
            label = f"第 {page} 页：" + text.split("Reading: ")[1].strip()
            if case["current"] and f'Station {read_panel(file_bytes(source, case["current"][0]))[2]} /' not in text:
                raise ValueError("cross-modal document mismatch")
        else:
            if ext == ".mp4":
                stream = subprocess.check_output(["ffmpeg", "-v", "error", "-protocol_whitelist", "pipe",
                    "-f", "mov", "-i", "pipe:0", "-threads", "1", "-frames:v", "61",
                    "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"], input=data)
                pulses = [v >= 128 for v in stream[::128*72]]
            elif ext == ".wav":
                with wave.open(io.BytesIO(data), "rb") as w:
                    pulses = [v != 128 for v in w.readframes(w.getnframes())[::800]]
            else:
                raise ValueError("unknown fixture format")
            start, end = [int(v) // 100 for v in case["locator"][3:].split("-")]
            if len(pulses) != 60 or any(pulses[:start] + pulses[end:]):
                raise ValueError("impulse outside target window")
            label = f"{sum(pulses[start:end])} 次"
        if label != case["criteria"]:
            raise ValueError("invalid synthetic label: " + case["id"])
        verified[ext] += 1
    return verified


def inspect_input(name, data):
    if name.endswith(".png") and data.startswith(b"\x89PNG\r\n\x1a\n"):
        size, = struct.unpack(">I", data[33:37])
        return data[37:41] == b"IDAT" and len(zlib.decompress(data[41:41+size])) == 116 * 721
    if name.endswith(".pdf"):
        return data.startswith(b"%PDF-") and data.count(b"/Type /Page ") == 8 and data.endswith(b"%%EOF\n")
    if name.endswith(".wav"):
        with wave.open(io.BytesIO(data), "rb") as w:
            return w.getframerate() == 8000 and w.getnframes() == 48000 and 216 in w.readframes(48000)
    if name.endswith(".mp4"):
        return data[4:8] == b"ftyp" and b"moov" in data and b"mdat" in data and b"avc1" in data
    return False


def probe(source, root):
    condition = dict(model="no-model", settings="synthetic-only", tools="none", budget=1,
                     memoryRevisions={a: f"input-only-{a}" for a in ARMS})
    ready = prepare("synthetic", source, root, condition)
    observations = {a: Counter(jobs=0, history=0, current=0) for a in ARMS}

    def execute(path):
        item = json.loads((path / "request.json").read_text())
        obs = observations[item["arm"]]
        obs["jobs"] += 1
        for kind in ("history", "current"):
            for ref in item["input"][kind]:
                data = (path / ref["file"]).read_bytes()
                if sha256(data).hexdigest() != ref["sha256"] or not inspect_input(ref["file"], data):
                    raise ValueError("malformed input")
                obs[kind] += 1
                obs[Path(ref["file"]).suffix] += 1
        return None  # no observed outcome, no receipts

    list(replay("synthetic", source, root, execute))
    if (observations["off"]["history"] or observations["off"]["current"] != 180
            or observations["old"] != observations["new"] or observations["new"]["history"] != 1950
            or any(obs["jobs"] != 1000 for obs in observations.values())):
        raise ValueError("arm contamination or missing assets")
    return dict(ready, arms=observations, taskOutcomes=None, scope="synthetic-input-only")


if __name__ == "__main__":
    import argparse
    import os
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("root", type=Path)
    parser.add_argument("--decode", action="store_true")
    args = parser.parse_args()
    result = probe(args.source, args.root)
    if args.decode:
        result["verifiedLabels"] = decode(args.source)
    print(json.dumps(result))
