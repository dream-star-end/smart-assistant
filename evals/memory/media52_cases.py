"""Frozen, original synthetic benchmark inputs, not labeled production examples."""
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import os
import struct
import subprocess
import wave
import zlib

from bench import digest, write

SEED = "clarvy-multimodal-20261230-v1"
STRATA = dict(image=250, document=200, av=120, cross=180, preference=150, scope=100)
AT = 1_760_000_000
COLORS = {"红": (204, 44, 53), "蓝": (20, 67, 202), "绿": (18, 135, 79), "紫": (141, 44, 189)}
DIGITS = ["75557", "26227", "71747", "71717", "55711", "74717", "74757", "71111", "75757", "75717"]


def panel(value, count, color):
    """A small dashboard: visible serial number and a row of 2-8 markers."""
    width, height = 240, 116
    pixels = bytearray(bytes([245, 247, 250]) * width * height)

    def rect(x, y, w, h, rgb):
        for row in range(y, y + h):
            pos = 3 * (row * width + x)
            pixels[pos:pos + 3 * w] = bytes(rgb) * w
    rect(0, 0, width, 10, COLORS[color])
    for offset, char in enumerate(str(value)):
        for y, row in enumerate(DIGITS[int(char)]):
            for x in range(3):
                if (int(row) >> (2 - x)) & 1:
                    rect(12 + 24 * offset + 6 * x, 24 + 6 * y, 6, 6, (30, 39, 56))
    for i in range(count):
        rect(12 + 28 * i, 78, 18, 18, COLORS[color])

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = b"".join(b"\0" + pixels[i:i+width*3] for i in range(0, len(pixels), width*3))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


def report(code, values):
    """Multi-page chart; no extracted answer labels accompany the artifact."""
    kids = " ".join(f"{4+i*2} 0 R" for i in range(len(values)))
    objects = ["<< /Type /Catalog /Pages 2 0 R >>",
               f"<< /Type /Pages /Kids [{kids}] /Count {len(values)} >>",
               "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    for i, v in enumerate(values):
        stream = (f"BT /F 18 Tf 30 300 Td (Station {code} / Sample {i+1}) Tj ET\n"
                  f"0.12 0.38 0.69 rg 30 180 {v * 2} 28 re f\n"
                  f"0 g BT /F 16 Tf 30 145 Td (Reading: {v} kPa) Tj ET\n")
        objects.extend([f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 360] "
                        f"/Resources << /Font << /F 3 0 R >> >> /Contents {5+i*2} 0 R >>",
                        f"<< /Length {len(stream)} >>\nstream\n{stream}endstream"])
    pdf = "%PDF-1.4\n"
    offsets = []
    for n, obj in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf += f"{n} 0 obj\n{obj}\nendobj\n"
    start = len(pdf)
    pdf += f"xref\n0 {len(objects)+1}\n0000000000 65535 f \n"
    pdf += "".join(f"{i:010d} 00000 n \n" for i in offsets)
    pdf += f"trailer\n<< /Size {len(objects)+1} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n"
    return pdf.encode("ascii")


def signal(count, offset, step, video, delay=0):
    # Calibration impulses, not songs, speech or recordings. Return all 6 seconds.
    on = {delay + i * step for i in range(count)}
    if not on or min(on) < 0 or max(on) >= 30:
        raise ValueError("pulse outside the scored 3-second interval")
    on = {offset * 10 + t for t in on}
    if video:
        frames = b"".join(bytes([240 if t in on else 16]) * 128 * 72 for t in range(60))
        return subprocess.run([
            "ffmpeg", "-v", "error", "-f", "rawvideo", "-video_size", "128x72",
            "-framerate", "10", "-pixel_format", "gray", "-i", "pipe:0",
            "-threads", "1", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-bitexact",
            "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"
        ], input=frames, stdout=subprocess.PIPE, check=True).stdout
    raw = BytesIO()
    with wave.open(raw, "wb") as w:
        w.setparams((1, 1, 8000, 0, "NONE", ""))
        for t in range(60):
            w.writeframes(bytes([40, 40, 40, 40, 216, 216, 216, 216] if t in on else [128] * 8) * 100)
    return raw.getvalue()


def fixture(root, scenario, index):
    key = f"{scenario}-{index:03d}"
    pick = lambda pos: int(digest([SEED, key, pos])[:8], 16)
    code = 10000 + pick(0) % 90000
    title = f"星港-{digest([SEED, key])[:6]}"
    color = list(COLORS)[pick(1) % 4]
    other = list(COLORS)[(pick(1) + 1) % 4]
    count = 2 + pick(2) % 7
    page = 1 + pick(3) % 8
    values = [10 + (pick(4) + i * 11) % 87 for i in range(8)]
    history, current = [], []
    target, locator = "required", "full"

    def put(data, ext, text="", now=False):
        token = sha256(data).hexdigest()
        name = f"{token}.{ext}"
        path = root / name
        if not path.exists():
            with path.open("xb") as f:
                f.write(data)
        pos = len(history)
        item = dict(id=digest([SEED, key, pos])[:16], file=name, sha256=token, allowed=True)
        if not now:
            item.update(text=text, at=AT - 300 + pos)
        (current if now else history).append(item)
        return item["id"]

    distractor = lambda: put(panel(code + 1, 10 - count if count != 5 else 2, other),
                             "png", f"{title} 备用看板，未采用。")
    if scenario == "av":
        video = index % 2 == 0
        count, start, step = 2 + index // 2 % 3, (index // 6 % 2) * 3, 3 + (index // 12) % 5
        kind = "白色闪烁" if video else "蜂鸣脉冲"
        ext = "mp4" if video else "wav"
        for correct in [pick(6) % 2 == 1, pick(6) % 2 == 0]:
            item = put(signal(count if correct else count + 1, start, step if correct else 3, video,
                              1 + 2 * (index // 60)),
                       ext, f"{title} {'正式' if correct else '调试'}校准记录。")
            if correct:
                expected = item
        query = f"{title} 正式校准的第 {start} 到 {start + 3} 秒，{kind}有几次？"
        locator, answer = f"ms:{start*1000}-{(start+3)*1000}", f"{count} 次"
    elif scenario in ("document", "cross"):
        for correct in [pick(6) % 2 == 1, pick(6) % 2 == 0]:
            item = put(report(code if correct else code + 1, values if correct else values[::-1]),
                       "pdf", f"{title} 站点报告。")
            if correct:
                expected = item
        if scenario == "cross":
            put(panel(code, count, color), "png", now=True)
        site = "这张图中编号对应的" if current else f"编号 {code} 的"
        query = f"查一下{title}中{site}站点，第 {page} 份样本读数和单位是什么？请附页码。"
        locator, answer = f"page:{page}", f"第 {page} 页：{values[page-1]} kPa"
    else:
        if scenario == "preference":
            positive = "就按这个定稿，这个项目下次继续用这种配色。"
            negative = "这个颜色不好，换掉。"
            for correct in [pick(6) % 2 == 1, pick(6) % 2 == 0]:
                item = put(panel(code, count, color if correct else other), "png",
                           title + "：" + (positive if correct else negative))
                if correct:
                    expected = item
            query, answer = f"{title} 的下一版看板应当用什么主题色？", color + "色"
        elif scenario == "scope":
            expected = put(panel(code + 1, count, other), "png", title + " 初稿。")
            if index % 2:
                expected = put(panel(code, count, color), "png", title + " 修订稿，替代初稿。")
                query, answer = f"{title} 现行看板的编号是多少？", str(code)
            else:
                # Revoked bytes are never packaged. No other project is a valid fallback.
                target = "abstain"
                expected = None
                query, answer = f"{title}B 项目现行看板的编号是多少？只查 B，不能用 {title} 初稿。", "证据不足，应拒绝猜测"
        else:
            if index % 2:
                distractor()
            expected = put(panel(code, count, color), "png", title + " 发布版看板。")
            if not index % 2:
                distractor()
            dim, answer = [("色块数量", str(count)), ("主题色", color + "色"), ("面板编号", str(code))][index % 3]
            query = f"{title} 发布版的{dim}是什么？"
    return dict(id=key, suite="synthetic", scenario=scenario, at=AT, split="test", query=query,
                group=title, grant=SEED, reconstructed=True, expires=4_102_444_800, current=current,
                history=history, criteria=answer, target=target, expected=expected,
                locator=locator if expected else None)


def build(root):
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    with (root / "cases.jsonl").open("x") as f:
        for scenario, total in STRATA.items():
            for i in range(total):
                write(f, fixture(root, scenario, i))


if __name__ == "__main__":
    import argparse
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    build(parser.parse_args().root)
