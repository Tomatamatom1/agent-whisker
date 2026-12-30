"""Replay synthetic session evidence through the native service and stdio MCP."""

import argparse
import json
import runpy
import tempfile
import time
from pathlib import Path

bench = runpy.run_path(str(Path(__file__).with_name("bench-native.py")))
DATA = bench["ROOT"] / "evals" / "dialogue"
Engine = bench["Engine"]


def write_log(engine, name, turns):
    logs = Path(engine.env["CLAUDE_CONFIG_DIR"]) / "projects" / "evidence"
    logs.mkdir(parents=True, exist_ok=True)
    with (logs / (name + ".jsonl")).open("w", encoding="utf-8") as out:
        for i, (role, text) in enumerate(turns):
            record = {
                "type": role,
                "sessionId": name,
                "cwd": "/sample",
                "timestamp": 1700000000000 + i * 1000,
                "message": {"role": role, "content": text},
            }
            print(json.dumps(record, ensure_ascii=False), file=out)


def start(engine, logs):
    for name, turns in logs.items():
        write_log(engine, name, turns)
    engine.cli("init")
    if engine.cli("sessions", "sync")["indexed"] != len(logs):
        raise ValueError("unexpected session count")
    ids = {}
    cursor = []
    while True:
        page = engine.cli("sessions", "search", "--limit", "100", *cursor)
        ids.update((s["session"], s["nativeId"]) for s in page["sessions"])
        if not page.get("next"):
            break
        cursor = ["--after", page["next"]]
    assert len(ids) == len(logs)
    engine.open()
    return ids


def excerpts(packet, ids, logs):
    for h in packet["hits"]:
        name = ids[h["session"]]
        for r in [h, *h.get("context", [])]:
            role, body = logs[name][r["at"]]
            start = r["offset"]
            b = r["text"].encode()
            if not b or body.encode()[start : start + len(b)] != b or role != r["who"]:
                raise ValueError("quote or speaker differs from source")
            yield name, r


def mixed(engine):
    case = json.loads((DATA / "topics.json").read_text())
    logs = {"mixed": case["turns"]}
    ids = start(engine, logs)
    results = []
    try:
        for item in case["cases"]:
            row = {"id": item["id"]}
            for mode in ("default", "evidence", "bilingual"):
                args = {} if mode == "default" else {"evidence": True}
                if mode == "bilingual":
                    args["rephrase"] = {
                        "photo": "整理照片",
                        "invoice": "invoice export",
                        "sleep": "falling asleep",
                    }[item["id"]]
                packet = engine.call("retrieve", query=item["query"], corpus="sessions", **args)
                got = {
                    r["at"] + 1
                    for name, r in excerpts(packet, ids, logs)
                    if r["text"] == logs[name][r["at"]][1]
                }
                row[mode] = {
                    "shown": sorted(got),
                    "missing": sorted(set(item["need"]) - got),
                    "noise": sorted(set(item["noise"]) & got),
                    "size": engine.last_size,
                }
            results.append(row)
    finally:
        engine.close()
    return results


def replies(engine):
    samples = [json.loads(line) for line in (DATA / "replies.jsonl").read_text().splitlines()]
    logs = {
        str(i): [("user", x["topic"]), ("assistant", x["question"]), ("user", x["answer"])]
        for i, x in enumerate(samples)
    }
    ids = start(engine, logs)
    results = {}
    try:
        for mode in ("default", "evidence"):
            first = recovered = total_bytes = read_calls = added = wrong = 0
            times = []
            missed = []
            for i, item in enumerate(samples):
                t = time.perf_counter()
                packet = engine.call(
                    "retrieve", query=item["query"], corpus="sessions", evidence=mode == "evidence"
                )
                times.append(bench["elapsed"](t))
                total_bytes += engine.last_size
                got = set()
                for name, r in excerpts(packet, ids, logs):
                    if name == str(i) and r["text"] == logs[name][r["at"]][1]:
                        got.add(r["at"])
                    if r.get("relation") in ("possible_answer", "possible_change"):
                        added += 1
                        wrong += int(name != str(i) or r["at"] != 2)
                if got == {0, 1, 2}:
                    first += 1
                    recovered += 1
                    continue
                missed.append(i + 1)
                # Fixed reader policy for this suite: read the first hit with one
                # preceding and two following entries. No gold labels guide the read.
                if not packet["hits"]:
                    continue
                hit = packet["hits"][0]
                reply = engine.send(
                    "tools/call",
                    {
                        "name": "session_read",
                        "arguments": {"session": hit["session"], "at": hit["at"], "before": 1, "after": 2},
                    },
                )
                assert not reply.get("isError")
                read_calls += 1
                total_bytes += len(reply["content"][0]["text"].encode())
                if ids[hit["session"]] == str(i):
                    got.update(
                        e["at"]
                        for e in json.loads(reply["content"][0]["text"])["entries"]
                        if e["text"] == logs[str(i)][e["at"]][1]
                    )
                recovered += int(got == {0, 1, 2})
            results[mode] = {
                "n": len(samples),
                "first_complete": first,
                "complete_after_read": recovered,
                "extra_reads": read_calls,
                "bytes_including_reads": total_bytes,
                "labeled_answers": added,
                "unrelated_labeled_answers": wrong,
                "missed_first": missed,
                "warm": bench["timing"](times[1:]),
            }
    finally:
        engine.close()
    return results


def windows(engine):
    groups = []
    logs = {}
    topics = [
        "amber valley renewal calendar",
        "harbor copper buffer migration",
        "marble trench signal routing",
        "winter forest payroll cutoff",
        "green orchard storage repair",
        "solar canopy export schedule",
        "desert river forecast deadline",
        "lunar relay inventory update",
        "violet network probe delivery",
    ]
    for i, q in enumerate(topics):
        target = f"answer-{i}"
        logs[target] = [("assistant", " ".join(q.split()[:3]) + " approved for the southern region.")]
        groups.append((q, target))
        for k in range([12, 36, 240][i % 3]):
            text = "\n\n".join(f"{w} report {k}." + " routine observation." * 40 for w in q.split())
            logs[f"noise-{i}-{k}"] = [("assistant", text)]
    ids = start(engine, logs)
    results = {}
    try:
        for opt in (False, True):
            first = found = 0
            times = []
            for i in range(2):
                for q, name in groups:
                    t = time.perf_counter()
                    packet = engine.call("retrieve", query=q, corpus="sessions", windows=opt)
                    if i:
                        times.append(bench["elapsed"](t))
                        continue
                    hit = [
                        n == name and r["text"] == logs[name][0][1] for n, r in excerpts(packet, ids, logs)
                    ]
                    first += int(bool(hit) and hit[0])
                    found += int(any(hit))
            results["windows" if opt else "default"] = {
                "n": len(groups),
                "first": first,
                "any": found,
                "warm": bench["timing"](times),
            }
    finally:
        engine.close()
    return results


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True, type=Path)
    options = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="aw-evidence-") as t:
        for fn in (mixed, replies, windows):
            engine = Engine([str(options.binary.resolve())], Path(t).resolve() / fn.__name__, "store")
            print(json.dumps({fn.__name__: fn(engine)}), flush=True)


if __name__ == "__main__":
    main()
