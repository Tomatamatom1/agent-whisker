"""Measure evidence recovery under candidate pressure using isolated stdio servers."""
import argparse
import json
from pathlib import Path
import random
import runpy
import statistics
import tempfile
from time import perf_counter

base = runpy.run_path(str(Path(__file__).with_name("bench-evidence.py")))
bench = base["bench"]


def dialogues(seed, long=False):
    """Vary order, key type, priority of the text match and the final outcome."""
    data = base["DATA"] / "iterations.jsonl"
    for index, line in enumerate(data.read_text(encoding="utf-8").splitlines()):
        item = json.loads(line)
        modes = ("combined", "revision") if long else ("ticket", "topic", "combined", "revision", "repeated", "side")
        for j, mode in enumerate(modes):
            n = index * len(modes) + j
            rng = random.Random(seed + n * 817)
            ticket = f"FLOW_{n:04d}"
            en = item["ask"].isascii()
            query = ticket + " " + item["topic"]
            if mode == "ticket":
                query = ticket
            if mode == "topic":
                query = item["topic"]
            label = query + (". " if en else "。")
            entries, gold, heads = [], set(), set()
            barrier = ("assistant", "Noted." if en else "嗯。")

            def add(rows, needed=False):
                if needed:
                    heads.add(len(entries))
                    gold.update(range(len(entries), len(entries) + len(rows)))
                entries.extend(rows)
                entries.append(barrier)

            def noise(count):
                for _ in range(count):
                    key = rng.choice(["Collecting logs", "Still running", "Checking files"]
                                     if en else ["核对输入中", "正在检查", "等待队列"])
                    tag = rng.randint(100, 999)
                    text = label + key if mode == "repeated" else f"{label}{key} {tag}."
                    add([("assistant", text)])

            count = rng.choice([620, 880, 1120]) if long else rng.choice([12, 32, 80, 150])
            noise(rng.randrange(3))
            phrase = "Can we settle the policy for " if en else "一起确定下次使用的方案，关于"
            add([("user", phrase + query), ("assistant", item["ask"]), ("user", item["choice"])], True)
            noise(count // 2)
            if mode == "revision":
                add([("user", label + ("Correction. " if en else "更正，") + item["changed"])], True)
            if mode == "side":
                add([("user", label + ("One more thing." if en else "顺便看一下。")),
                     ("assistant", item["side"]), ("user", "OK.")])
            noise(count // 3)
            outcome = item["ok" if rng.getrandbits(1) else "bad"]
            add([("assistant", label + outcome)], True)
            if mode == "side":
                add([("assistant", label + item["other"])])
            noise(count - count // 2 - count // 3)
            yield dict(mode=mode, query=query, turns=entries, gold=gold, heads=heads)


def transfer(seed):
    """Different topics and prose. No ticket to anchor a side conversation."""
    data = base["DATA"] / "outcomes.jsonl"
    for i, line in enumerate(data.read_text(encoding="utf-8").splitlines()):
        item = json.loads(line)
        for mode in ("phrase", "reason"):
            rng = random.Random(seed + i * 13 + (mode == "reason"))
            en = item["question"].isascii()
            title = item["topic"]
            if mode == "reason":
                title = ("Rationale for " + title if en else title + "的原因")
            prefix = title + (" — " if en else "。")
            query = f'"{title}"' if mode == "phrase" else title
            opening = [("user", prefix + ("Let's confirm." if en else "这件事先说清楚。")),
                       ("assistant", item["question"]), ("user", item["answer"])]
            side = [("user", prefix + ("By the way, check this too." if en else "另外还有件事。")),
                    ("assistant", item["other"]), ("user", "OK.")]
            groups = [(True, opening), (False, side), (True, [("assistant", prefix + item["outcome"])]),
                      (False, [("assistant", prefix + item["extra"])])]
            if rng.getrandbits(1):
                groups[2], groups[3] = groups[3], groups[2]
            for j in range(rng.randint(25, 90)):
                text = rng.choice(["Partition {} queued.", "Loaded batch {}.", "Buffer {} ready."]
                                  if en else ["分段 {} 入队。", "已读取第 {} 份。", "缓存区 {} 已就绪。"])
                groups.insert(rng.randint(0, len(groups)), (False, [("assistant", prefix + text.format(j))]))
            entries, gold, heads = [], set(), set()
            for target, rows in groups:
                if target:
                    heads.add(len(entries))
                    gold.update(range(len(entries), len(entries) + len(rows)))
                entries.extend(rows)
                entries.append(("assistant", "OK."))
            yield dict(mode=mode, query=query, turns=entries, gold=gold, heads=heads)


def evaluate(binary, cases, program):
    with tempfile.TemporaryDirectory(prefix="awrec-") as path:
        eng = bench["Engine"]([str(binary.resolve())], Path(path).resolve(), "db")
        for n, task in enumerate(cases):
            base["write_log"](eng, f"row{n}", task["turns"])
        eng.cli("init")
        assert eng.cli("sessions", "sync")["indexed"] == len(cases)
        listing = eng.cli("sessions", "search", "--limit", "100")
        ids = {s["session"]: s["nativeId"] for s in listing["sessions"]}
        assert len(ids) == len(cases)
        eng.open({"AGENT_WHISKER_MCP_PROFILE": "jev"})
        try:
            for n, task in enumerate(cases):
                args = dict(query=task["query"], corpus="sessions", jev=False)
                if task["mode"] in ("topic", "phrase", "reason"):
                    args["session"] = f"row{n}"
                for limit, budget in [(6, 4096), (6, 2048), (3, 2048)]:
                    for policy in ("ranked", "balanced", "compact"):
                        t = perf_counter()
                        packet = eng.call("retrieve", **args, limit=limit, max_bytes=budget, packing=policy)
                        ms = bench["elapsed"](t)
                        assert 0 < len(packet["hits"]) <= limit
                        shown = set()
                        for hit in packet["hits"]:
                            assert ids[hit["session"]] == f"row{n}"
                            for row in [hit, *hit.get("context", [])]:
                                role, source = task["turns"][row["at"]]
                                offset, quote = row["offset"], row["text"].encode()
                                assert role == row["who"] and source.encode()[offset:offset+len(quote)] == quote
                                if row["text"] == source:
                                    shown.add(row["at"])
                        # Every target block starts with a unique query hit, separated by a
                        # barrier. Its head cannot be a neighbour of a different hit. This
                        # bounds recall by count alone, regardless of which probes succeeded.
                        first = packet["hits"][0]
                        need = len(task["heads"] | {first["at"]})
                        assert not task["gold"] <= shown or need <= limit
                        yield dict(id=n, program=program, mode=task["mode"], limit=limit, budget=budget,
                                   policy=policy, first=first, shown=sorted(shown), min_groups=need,
                                   limited=packet.get("window_limited", False),
                                   complete=task["gold"] <= shown, bytes=eng.last_size, ms=ms)
        finally:
            eng.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--seed", type=int, default=19)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--long", action="store_true")
    source.add_argument("--transfer", action="store_true")
    args = parser.parse_args()
    cases = list(transfer(args.seed) if args.transfer else dialogues(args.seed, args.long))

    def key(x):
        return x["id"], x["limit"], x["budget"], x["policy"]

    before = {key(a): a for a in evaluate(args.baseline, cases, "baseline")} if args.baseline else {}
    rows = list(evaluate(args.binary, cases, "current"))
    for row in rows:
        old = before.get(key(row))
        if old:
            assert old["first"] == row["first"], key(row)
            if row["policy"] == "ranked":
                assert old["shown"] == row["shown"], key(row)
    if args.output:
        args.output.write_text("".join(json.dumps(row) + "\n" for row in [*before.values(), *rows]))
    for limit, budget in [(6, 4096), (6, 2048), (3, 2048)]:
        for policy in ("ranked", "balanced", "compact"):
            batch = [a for a in rows if (a["limit"], a["budget"], a["policy"]) == (limit, budget, policy)]
            report = dict(limit=limit, budget=budget, policy=policy, n=len(batch),
                          count_upper=sum(a["min_groups"] <= limit for a in batch),
                          limited=sum(a["limited"] for a in batch),
                          complete=sum(a["complete"] for a in batch),
                          mean_bytes=round(statistics.mean(a["bytes"] for a in batch)),
                          **bench["timing"]([a["ms"] for a in batch]))
            if before:
                report.update(previous=sum(before[key(a)]["complete"] for a in batch),
                              lost=sum(before[key(a)]["complete"] and not a["complete"] for a in batch))
            print(json.dumps(report))


if __name__ == "__main__":
    main()
