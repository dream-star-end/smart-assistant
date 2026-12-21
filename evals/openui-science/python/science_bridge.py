"""Offline, standard-library data bridge for OpenUI Science. No code execution."""

import argparse
import csv
import io
import json
import math
from pathlib import Path
import re

MAX_BYTES = 1024 * 1024
NUMBER = re.compile(r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
INVALID_TEXT = re.compile(r"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ufeff\ufffe\uffff]")
DATA_MODES = ("line", "scatter", "error", "spectrum", "heatmap", "contour", "surface", "vector", "orbit")
MODEL_MODES = ("wave", "interference", "array", "vlbi")


def _text(value, limit):
    if (not isinstance(value, str) or not value.strip() or INVALID_TEXT.search(value)
            or len(value.encode("utf-16-le")) > limit * 2):
        raise ValueError("Invalid label or unsupported text length")
    return value.strip()


def _number(value):
    if type(value) not in (int, float) or not abs(value) <= 1e12:
        raise ValueError("Expected a finite real value of magnitude <= 1e12")
    return value


def data(columns, rows):
    """Build a validated table; rows may be a generator of numeric tuples."""
    if not isinstance(columns, (list, tuple)) or not 2 <= len(columns) <= 6:
        raise ValueError("Expected two to six columns")
    names = [_text(s, 24) for s in columns]
    if len(set(names)) != len(names) or all(NUMBER.fullmatch(s) for s in names):
        raise ValueError("Use distinct, descriptive column names")
    if any(s.startswith(tuple("=+@-＝＋＠－")) for s in names):
        raise ValueError("Spreadsheet formula prefixes are not allowed in headers")
    values = []
    for row in rows:
        if len(values) >= 4096:
            raise ValueError("Too many rows")
        if not isinstance(row, (list, tuple)) or len(row) != len(names):
            raise ValueError("Non-rectangular data")
        values.append([_number(x) for x in row])
    if not values:
        raise ValueError("Empty data")
    return {"columns": names, "rows": values}


def _write(path, content):
    payload = content.encode("utf-8")
    if len(payload) > MAX_BYTES:
        raise ValueError("Input limit is 1 MiB")
    with Path(path).open("xb") as output:
        output.write(payload)


def write_csv(path, columns, rows):
    table = data(columns, rows)
    out = io.StringIO(newline="")
    writer = csv.writer(out)
    writer.writerow(table["columns"])
    writer.writerows(table["rows"])
    _write(path, out.getvalue())


def _read(path):
    with Path(path).open("rb") as source:
        raw = source.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("Input limit is 1 MiB")
    return raw.decode("utf-8-sig")


def _decimal(cell):
    text = cell.strip()
    if len(text) > 64 or not NUMBER.fullmatch(text):
        raise ValueError("Invalid numeric cell")
    value = float(text)
    if value == 0 and re.search(r"[1-9]", text.lower().split("e")[0]):
        raise ValueError("Number underflow")
    return _number(value)


def read_csv(path):
    """Read the browser's UTF-8 CSV, including Excel-compatible BOM."""
    reader = csv.reader(io.StringIO(_read(path), newline=""), strict=True)
    return data(next(reader, []), ([_decimal(x) for x in row] for row in reader))


def read_science(path):
    """Read the numerical inputs of a v1 experiment without evaluating formulas."""
    obj = json.loads(_read(path))
    if (not isinstance(obj, dict) or obj.get("format") != "oc-science"
            or type(obj.get("version")) is not int or obj["version"] != 1):
        raise ValueError("Unknown experiment format")
    mode = obj.get("mode")
    if mode not in DATA_MODES + MODEL_MODES:
        raise ValueError("Unknown plot mode")
    if mode in MODEL_MODES and obj.get("input") is not None:
        raise ValueError("Model snapshots cannot contain input data")
    if mode in DATA_MODES:
        table = obj.get("input")
        if not isinstance(table, dict) or not isinstance(table.get("rows"), list):
            raise ValueError("Missing input data")
        obj["input"] = data(table.get("columns"), table["rows"])
    params = obj.get("values")
    if not isinstance(params, list) or len(params) > 3:
        raise ValueError("Invalid parameters")
    obj["values"] = [_number(n) for n in params]
    view = obj.get("view")
    if not isinstance(view, dict):
        raise ValueError("Missing view")
    for key, lo, hi in (("yaw", -180, 180), ("pitch", -80, 80), ("zoom", 0.6, 1.5)):
        if not lo <= _number(view.get(key)) <= hi:
            raise ValueError("Invalid view")
    return obj


def write_science(path, columns, rows, *, title, source, mode="surface", labels=()):
    """Send computed numeric data to Science without embedding executable Python."""
    if mode not in DATA_MODES or not isinstance(labels, (list, tuple)) or len(labels) > 3:
        raise ValueError("Invalid data mode or axis labels")
    table = data(columns, rows)
    width = len(columns)
    if mode in ("heatmap", "surface", "contour"):
        if width != 3:
            raise ValueError("Expected x, y, z")
        points = {(x, y) for x, y, _ in table["rows"]}
        nx, ny = (len({p[i] for p in points}) for i in (0, 1))
        if not (2 <= nx <= 40 and 2 <= ny <= 40 and len(points) == nx * ny == len(table["rows"])):
            raise ValueError("Grid must be a complete 2–40 by 2–40 lattice")
    elif mode in ("line", "scatter"):
        if width > 4:
            raise ValueError("At most three dependent variables")
    elif width != {"spectrum": 2, "error": 3, "vector": 6, "orbit": 3}[mode]:
        raise ValueError("Wrong number of columns for this mode")
    payload = {
        "format": "oc-science", "version": 1, "mode": mode, "title": _text(title, 48),
        "source": _text(source, 160), "labels": [_text(s, 24) for s in labels],
        "values": [], "input": table, "view": {"yaw": 35, "pitch": 30, "zoom": 1},
    }
    _write(path, json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False))


def examples(directory):
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    times = (i / 128 for i in range(256))
    samples = ((t, 2 * math.sin(math.tau * 8 * t) + 0.5 * math.cos(math.tau * 21 * t)) for t in times)
    write_csv(directory / "tones.csv", ["t (s)", "V"], samples)
    grid = [i / 5 for i in range(-10, 11)]
    write_science(directory / "saddle.science.json", ["x", "y", "z"],
                  ((x, y, x * x - y * y) for y in grid for x in grid),
                  title="鞍面 · z = x² − y²", source="Python 合成示例，步长 0.2，非测量值",
                  labels=["x", "y", "z"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Write two synthetic Science datasets; never overwrite files.")
    parser.add_argument("output_directory", type=Path)
    examples(parser.parse_args().output_directory)
