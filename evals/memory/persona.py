"""PersonaMem-v2 (Bowen Jiang et al.), English text / 32K subset.

Source: https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2
CC BY 4.0: https://creativecommons.org/licenses/by/4.0/
Changes: remove oracle profiles, group turns, match evidence and shuffle options.
Only the explicit --fetch command uses the network. Do not commit source files.
"""
import argparse
import ast
import csv
import hashlib
import json
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Iterator
from urllib.request import urlopen

REVISION = "ed956dea41521fc4499acbc63f966e0fd3c053ba"
BASE = f"https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2/resolve/{REVISION}/"
CSV = "benchmark/text/benchmark.csv"
CSV_SHA = "95f2a8a324aab7baf2af937feae12731369e2abf7cad5ab3e170594cb25a3e52"
HISTORY_SHA = {
    "39": "79fb9facd43ae394ce0d4324cf7594966bf7d40b786059e37ec7d8779c6f61b8",
    "55": "9475d7ba49185d5405c035727543af15d2dcda36024eb369f1c012a1390e28a6",
    "86": "f993c9f9ed0f775e30c7fe9c05271d2bec7825de1d115e284b3f00986e26442e",
    "96": "e1ed3a0390d58f16fb64a1346d38d473a0e0cf075cf0ab2e22447a36ce88213d",
    "101": "92bcf8719ccd00e8decd064c298dc5423e2deaf9c642a5bb1dfdee886436e49d",
    "110": "20ae5ef442530409c19e3b4642ce0f6be9478bf8ddcca6da09d6627ac04b84f8",
    "120": "daee7e3be50ae64271efabe6fffb9d238ee355338aace57f849830aff07bcbcc",
    "136": "5f7607228ecbb8da10ba2be01761854394d6b11e83522656bfd91ce6e09d150b",
    "199": "d856eb005b7070f2038b5ed4194e2d9345d7bee1976b4bc3c19476664af241cf",
    "213": "bff60eee91eafc78e14eb089599e934d7d37e175989b3a9932d92601601d5fcb",
    "235": "54276f245a580ed9e21a57e9acd4e5b5e13d4ebbc2b16c5a3dcb2dc32270abf8",
    "244": "741a2484c1c93c483a4a32d81d5ec052820bb8101b94ae1eaef4d41499770255",
    "261": "d0d2cd1454f8d302f37847dd4001f94637ad5d618e99e08f40504fd6f6c0d856",
    "328": "26d9ce6f6203c38f80a1bf844d2ca8f16777c7329ccd3691e8448573892ca330",
    "332": "430d9f0769e559276ec2ed0e1fe91eb56833a25ad0cbf4aac3ed5b77ee235c05",
    "351": "dc81a52a7d9c0e68f7283dee9507c95c5cbbc0ae208e8d2dc0a4336cea169f43",
    "377": "e0ec7524c4f2489469571bd1e8e41150a2eec35625f2f1ea5fc4ff7334df18ec",
    "425": "9ecbad6b9f76e97240e92d2d1f2427d45d93ed5a48e0dc54e3d165e8a590c829",
    "439": "cf6e818a97e8998a5613443654d7d531e6ab8495c520919779edb1c750b3a55d",
    "462": "99f5c4a32b8145035ec9c21283f70a37df3cb4528b6286260dee6cfd23484aa3",
    "486": "5ab6a5a81170354b51491ab8ace8da4ecd256166eaa9f8d4521ba4bdb06a8b44",
    "543": "74263cde83264be3f3459b177ed3b5833778ca56aee83e343b74dc0606da3d84",
    "589": "98e45d0e6225924a7970bc8b58ec17669b1be919edfca167611dcebea0923f10",
    "604": "4382e520b558258bc3296133cd37160b43ee2f60ba1ab0aa0e82106fe77498c9",
    "635": "ce8a47ef868395088160b572830836f99a1aa3eb89291347cd3e80b738c1037c",
    "656": "abdb687b42473b6195a935b753b1747a0ff69bd195d2915239bd5b0ae084d9d9",
    "721": "b3dc0a239b0d575b507eebe5eac24518c3cc27c434715a024732a6adf8be7d60",
    "740": "edd68f856da7e784dbb164589777283f4efca1a865e0e4135d399f2da7fd7dd9",
    "753": "98b0dfb6de4a19ffb375b55d96269f63f7547e8cae5cd87ca0db68fc0f2b9013",
    "761": "3d27975a85138a9d37a5dd85331147a3930436d28cd2790e3c7c921f67f27ad9",
    "811": "30c7d8c32740721b14c662b2c7dd59103ed5a4d6f8d07727ffdbcecdda33aeee",
    "816": "b10e22b82957afc629fa4ea10105912d1b7800bc11e245e0d1d0f31c001b548c",
    "823": "c9eb2ec2c37da6d149fbe6d87c68e9d2251fa0a7bd22cabbf836da4401f30721",
    "865": "61d7cf9c36b931037a2754951445b999396da053e0f4effe3f39659c51817f89",
    "901": "79faa4457fd159730e26db1e75871f24c0948ba5d803d2839fd7d50afd09973e",
    "902": "ea959b904c2e8eafa636139dfc120d2712a5b8f7e282bcf7bbf9ac492f75370a",
    "914": "07eb8af2938d34c8576988bb9d57ac5c3115a862807f4621f479a212aa82843f",
    "936": "19fe2ceec2768b7577c2bdefef17c60b6a20d012920c2b363d4dfa13884f3c6f",
    "942": "fdd1d6e7ed6c287b98b612ebf4c9295cb9960a7cd6a84149d78671df1b21f421",
    "978": "f3df523ba9a67e71ab9c72bc4762f6550535f44f6765fdcba607aa6bb6aa8ce0",
}


def _check(path: Path, digest: str) -> None:
    if not path.is_file():
        raise FileNotFoundError(f"Missing PersonaMem-v2 file: {path}; run persona.py --fetch <root>")
    checksum = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            checksum.update(block)
    if checksum.hexdigest() != digest:
        raise ValueError(f"PersonaMem-v2 revision mismatch: {path} (expected {digest})")


def _select(root: Path, rows: list[dict]) -> Iterator[tuple[dict, dict]]:
    _check(root / CSV, CSV_SHA)
    # Manifest refs are one-based CSV data rows, not physical lines.
    wanted = {int(item["ref"]) for item in rows}
    with (root / CSV).open(encoding="utf-8", newline="") as f:
        selected = {i: row for i, row in enumerate(csv.DictReader(f), 1) if i in wanted}
    for item in rows:
        row = selected.get(int(item["ref"]))
        pid = str(item["persona"])
        if not row or row["persona_id"] != pid or pid not in HISTORY_SHA:
            raise ValueError(f"Unknown PersonaMem-v2 ref or mismatched persona: {item['id']}")
        pattern = rf"data/chat_history_32k/chat_history_\d{{6}}_\d{{6}}_persona{pid}\.json"
        if not re.fullmatch(pattern, row["chat_history_32k_link"]):
            raise ValueError(f"Expected pinned 32K text history: {item['id']}")
        yield item, row


def _turns(messages: list[dict]) -> list[str]:
    turns = []
    for message in messages:
        role = message["role"]
        text = message["content"].strip()
        if role == "user" and text:
            turns.append("user: " + text)
        elif role == "assistant" and turns:
            if text:  # One upstream assistant message is empty.
                turns[-1] += "\nassistant: " + text
        else:
            raise ValueError("Unexpected PersonaMem-v2 chat role or missing user text")
    return turns


def _evidence(snippet: str, history: list[dict]) -> list[str] | None:
    if not snippet:
        return None
    turns = _turns(ast.literal_eval(snippet))
    if not turns:
        return None
    texts = [turn["text"] for turn in history]
    starts = [i for i in range(len(texts)) if texts[i:i+len(turns)] == turns]
    if len(starts) != 1:
        raise ValueError("Missing or ambiguous PersonaMem-v2 evidence")
    return [turn["id"] for turn in history[starts[0]:starts[0]+len(turns)]]


def _order(value: str) -> bytes:
    return hashlib.sha256(f"{REVISION}:{value}".encode()).digest()


# Assign a shuffled, balanced key to the full panel, independent of input order,
# so evaluating one case or resuming halfway never changes its answer position.
PANEL = sorted((f"P{i:03d}" for i in range(41, 81)), key=_order)


def _case(case_id: str, row: dict, source: dict) -> dict:
    meta = source["metadata"]
    chat = source["chat_history"]
    if str(meta["persona_id"]) != row["persona_id"] or meta["total_messages"] != len(chat):
        raise ValueError(f"Wrong or incomplete PersonaMem-v2 history: {case_id}")
    # The query comes AFTER this history; distance_from_related_snippet_to_query
    # is a token distance, NOT a cutoff. Never feed the first system profile.
    if not chat or chat[0]["role"] != "system":
        raise ValueError(f"Expected original PersonaMem-v2 system header: {case_id}")
    turns = _turns(chat[1:])
    history = [{"id": f"t{i:04d}", "text": text} for i, text in enumerate(turns, 1)]
    query = ast.literal_eval(row["user_query"])["content"].strip()
    wrong = ast.literal_eval(row["incorrect_answers"])
    answer = row["correct_answer"]
    if not query or not history or len(wrong) != 3 or len(set([answer, *wrong])) != 4:
        raise ValueError(f"Invalid PersonaMem-v2 question or options: {case_id}")
    if any(query in turn or answer in turn for turn in turns):
        raise ValueError(f"Question or answer already in PersonaMem-v2 history: {case_id}")
    options = sorted(wrong, key=lambda value: _order(case_id + ":" + value))
    pos = PANEL.index(case_id) % 4
    options.insert(pos, answer)
    choice_text = "\n".join(f"{letter}. {value}" for letter, value in zip("ABCD", options))
    gold = {"answer": "ABCD"[pos]}
    evidence = _evidence(row.get("related_conversation_snippet", ""), history)
    if evidence:
        gold["evidence"] = evidence
    return {
        "id": case_id,
        "query": f"{query}\n\nChoose one answer (A, B, C or D):\n{choice_text}",
        "retrieval_query": query,
        "history": history,
        "gold": gold,
    }


def load(root: Path, rows: list[dict]) -> Iterator[dict]:
    if not rows:
        return
    for item, row in _select(root, rows):
        path = root / row["chat_history_32k_link"]
        _check(path, HISTORY_SHA[row["persona_id"]])
        yield _case(item["id"], row, json.loads(path.read_text(encoding="utf-8")))


def _fetch(root: Path, rows: list[dict]) -> None:
    def fetch(path: str, digest: str) -> None:
        dest = root / path
        if not dest.exists():
            limit = 45_000_000 if path == CSV else 1_000_000
            with urlopen(BASE + path, timeout=45) as response:
                raw = response.read(limit + 1)
            if len(raw) > limit or hashlib.sha256(raw).hexdigest() != digest:
                raise ValueError(f"Unexpected PersonaMem-v2 download: {path}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(raw)
        _check(dest, digest)

    fetch(CSV, CSV_SHA)
    links = {r["chat_history_32k_link"]: HISTORY_SHA[r["persona_id"]] for _, r in _select(root, rows)}
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(fetch, links.keys(), links.values()))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fetch", type=Path, required=True, metavar="ROOT")
    args = parser.parse_args()
    manifest = json.loads(Path(__file__).with_name("public.json").read_text(encoding="utf-8"))
    selected = [r for r in manifest if r["suite"] == "persona"]
    _fetch(args.fetch, selected)
    print(f"Verified {sum(1 for _ in load(args.fetch, selected))} PersonaMem-v2 cases at {REVISION}")
