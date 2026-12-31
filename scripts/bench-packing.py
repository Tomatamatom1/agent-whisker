"""Score real offline MCP packets against whole-group optima from synthetic logs."""
import argparse
import json
import random
import runpy
import statistics
import tempfile
from pathlib import Path
from time import perf_counter

bench = runpy.run_path(str(Path(__file__).with_name("bench-native.py")))
fixtures = bench["ROOT"] / "evals/dialogue/outcomes.jsonl"
write_log = runpy.run_path(str(Path(__file__).with_name("bench-evidence.py")))["write_log"]
policies = ("ranked", "balanced", "compact")


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def cases():
    for i, line in enumerate(fixtures.read_text().splitlines()):
        c = json.loads(line)
        for j, kind in enumerate(("separate", "interleaved", "correction")):
            rng = random.Random(3871 * i + j)
            query = f"TEST_{i*3+j:03d} {c['topic']}"
            lead = query + "。"

            def note():
                return "".join(rng.choices([
                    "我正在整理上次的记录，稍后会对照原始输入。",
                    "这里先保留上下文，等处理结束后再作判断。",
                    "这段用于交代当时的工作状态，最后的结果见后续消息。",
                    "The notes describe the order in which the samples were collected. ",
                ], k=rng.randint(4, 7)))

            initial = c["answer"] if kind != "correction" else "先沿用上一版。"
            groups = [
                ("old", [("assistant", lead + "旧版测试失败，下面查原因。" + note())]),
                ("decision", [("user", lead + "确定一下这次怎么处理。"),
                              ("assistant", c["question"]), ("user", initial)]),
                ("work", [("assistant", lead + "正在准备。" + note())]),
                ("other", [("user", lead + "还有一项要看。" + note()),
                           ("assistant", c["other"]), ("user", "暂时不调整。")]),
                ("check", [("assistant", lead + c["outcome"] + note())]),
            ]
            if kind == "separate":
                groups.insert(0, ("progress", [("assistant", lead + "检查中。" + note())]))
            if kind == "interleaved":
                groups.append(("extra", [("assistant", lead + c["extra"] + note())]))
            if kind == "correction":
                groups.insert(-1, ("change", [("user", lead + "更正，" + c["answer"])]))
            turns, gold = [], {}
            for key, group in groups:
                if key in ("decision", "change", "check"):
                    gold[key] = list(range(len(turns), len(turns) + len(group)))
                turns.extend(group)
                turns.append(("assistant", "我先记下。"))
            yield dict(query=query, turns=turns, gold=gold, mode=kind)


def iterations(variation=0):
    """Same ticket, shuffled side topics, later reversals and unfinished work."""
    for i, line in enumerate(fixtures.with_name("iterations.jsonl").read_text().splitlines()):
        item = json.loads(line)
        for j, mode in enumerate(("retry", "regression", "revision", "unfinished", "side_first")):
            rng = random.Random(131 * i + 7 * j + 7919 * variation)
            query = item["topic"] if variation else f"CASE-{i*5+j:03d} {item['topic']}"
            en = item["ask"].isascii()
            lead = query + (". " if en else "。")
            if variation:
                lead = rng.choice([query + " — ", lead, "[" + query + "] "])

            def note():
                return "".join(rng.choices([
                    " I kept a copy of the inputs for comparison.",
                    " This run uses the same data as last time.",
                    " The steps are in the attached notebook.",
                ] if en else [
                    "我把每个步骤和对应的输入都单独记下来了。",
                    "这一步用的还是上个星期提供的那份样本。",
                    "前后两次的记录在一个文件里，可以一起对照。",
                ], k=rng.randrange(3, 9)))

            def report(key, text):
                return (key, [("assistant", lead + text + note())])

            groups = [
                ("decision", [("user", lead + ("Let's settle this." if en else "咱们定一下吧。")),
                              ("assistant", item["ask"]), ("user", item["choice"])]),
                ("side", [("user", lead + ("One more thing." if en else "顺便看一下显示效果。") + note()),
                          ("assistant", item["side"]), ("user", "Sure." if en else "好。")]),
                report("aside", item["other"]),
                report("progress", "Still running." if en else "数据还在读。"),
            ]
            if mode == "revision":
                groups.extend([
                    ("change", [("user", lead + ("Scratch that. " if en else "撤回前面的决定。") + item["changed"])]),
                    ("final", [("user", lead + ("Correction. " if en else "改为最初的安排。") + item["choice"])]),
                ])
            elif mode == "unfinished":
                groups.extend([
                    report("old", "Earlier attempt failed." if en else "上一次试验失败了。"),
                    report("pending", "No result yet." if en else "现在还不能下结论。"),
                ])
            else:
                failed_last = mode == "regression"
                groups.extend([report("old", item["ok" if failed_last else "bad"]),
                               report("check", item["bad" if failed_last else "ok"])])
            rng.shuffle(groups)
            chain = ["decision", "old", "check"]
            if mode == "side_first":
                chain = ["old", "decision", "side", "aside", "check"]
            if mode == "revision":
                chain = ["decision", "change", "final"]
            if mode == "unfinished":
                chain = ["old", "decision", "pending"]
            ordered = iter((k, dict(groups)[k]) for k in chain)
            turns, gold = [], {}
            for k, entries in groups:
                if k in chain:
                    k, entries = next(ordered)
                if k in ("decision", "check", "change", "final", "pending"):
                    gold[k] = list(range(len(turns), len(turns) + len(entries)))
                turns.extend(entries)
                turns.append(("assistant", "Noted." if en else "嗯。"))
            yield dict(query=query, turns=turns, gold=gold, mode=mode, scoped=bool(variation))


def visible(c, hit, strict):
    out = set()
    for r in [hit, *hit.get("context", [])]:
        pos, offset = r["at"], r["offset"]
        role, text = c["turns"][pos]
        quote = r["text"].encode()
        assert r["who"] == role and quote and text.encode()[offset:offset + len(quote)] == quote
        # The passage window trims edge whitespace. Always verify the bytes
        # against source offsets first, even when ignoring that whitespace.
        if r["text"] == text or (not strict and r["text"].strip() == text.strip()):
            out.add(pos)
    return out


def oracle(c, wide, limited, strict):
    """Minimum serialized bytes with the original anchor and all labeled quotes."""
    rows = wide["hits"]
    assert 0 < len(rows) <= 12 and not wide.get("budget_limited")
    targets = {k for group in c["gold"].values() for k in group}
    positions = [visible(c, h, strict) for h in rows]
    costs = [len(encoded(h)) + 1 for h in rows]
    fixed = len(encoded(dict(wide, hits=[], **({"budget_limited": True} if limited else {})))) - 1
    best = None
    for mask in range(1, 1 << len(rows), 2):
        sub = [i for i in range(len(rows)) if mask & (1 << i)]
        if targets <= set().union(*(positions[i] for i in sub)):
            size = fixed + sum(costs[i] for i in sub)
            best = size if best is None else min(size, best)
    return best


def measure(binary, data, output, strict, budgets):
    results = []
    with tempfile.TemporaryDirectory(prefix="awpk-") as path:
        eng = bench["Engine"]([str(binary.resolve())], Path(path).resolve(), "db")
        for i, c in enumerate(data):
            write_log(eng, f"job{i}", c["turns"])
        eng.cli("init")
        assert eng.cli("sessions", "sync")["indexed"] == len(data)
        eng.open({"AGENT_WHISKER_MCP_PROFILE": "jev"})
        try:
            for i, c in enumerate(data):
                kwargs = dict(query=c["query"], corpus="sessions", jev=False, limit=6)
                if c.get("scoped"):
                    kwargs["session"] = f"job{i}"
                wide = eng.call("retrieve", **kwargs, max_bytes=16384, packing="ranked")
                if c.get("scoped"):
                    assert wide["searched"]["sessions"] == 1
                for budget in budgets:
                    rank = None
                    for policy in policies:
                        t = perf_counter()
                        r = eng.call("retrieve", **kwargs, max_bytes=budget, packing=policy)
                        ms = bench["elapsed"](t)
                        assert len(encoded(r)) == eng.last_size <= budget
                        if policy == "ranked":
                            rank = r
                            minimum = oracle(c, wide, r.get("budget_limited", False), strict)
                        assert r["hits"][0] == rank["hits"][0]
                        assert all(h["session"] == wide["hits"][0]["session"] for h in r["hits"])
                        seen = set().union(*(visible(c, h, strict) for h in r["hits"]))
                        full = all(set(g) <= seen for g in c["gold"].values())
                        if full:
                            assert minimum is not None and minimum <= budget
                        results.append(dict(id=i, kind=c["mode"], cap=budget, policy=policy,
                                            bytes=eng.last_size, ms=ms, minimum=minimum, complete=full,
                                            shown=sorted(seen)))
        finally:
            eng.close()
    if output:
        output.write_text("".join(json.dumps(r) + "\n" for r in results))
    for key in [*sorted({r["kind"] for r in results}), "all"]:
        for budget in budgets:
            items = [r for r in results if r["cap"] == budget and key in (r["kind"], "all")]
            def by_method(m):
                return [r for r in items if r["policy"] == m]
            before = by_method("ranked")
            summary = dict(kind=key, cap=budget, n=len(before), strict=strict,
                           feasible=sum(r["minimum"] is not None and r["minimum"] <= budget for r in before))
            for name in policies:
                batch = by_method(name)
                summary[name] = dict(correct=sum(a["complete"] for a in batch),
                                     lost=sum(a["complete"] and not b["complete"] for a, b in zip(before, batch)),
                                     mean_bytes=round(statistics.mean(a["bytes"] for a in batch)),
                                     **bench["timing"]([a["ms"] for a in batch]))
            print(json.dumps(summary))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--cases", type=Path, help="Optional synthesized benchmark inputs in JSONL")
    source.add_argument("--iterations", action="store_true", help="Run the retry and reversal set")
    source.add_argument("--stress", action="store_true", help="Five permutations scoped by session, no tickets")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--strict", action="store_true", help="Require edge whitespace too")
    parser.add_argument("--budgets", type=int, nargs="+", default=[2048, 3072, 4096])
    args = parser.parse_args()
    if any(b < 3 * 672 or b > 16384 for b in args.budgets):
        parser.error("Use 2016 to 16384 bytes to hold excerpt width fixed for comparison")
    data = list(iterations() if args.iterations else cases())
    if args.cases:
        data = [json.loads(row) for row in args.cases.read_text().splitlines()]
    if args.stress:
        data = [case for variant in range(1, 6) for case in iterations(variant)]
    measure(args.binary, data, args.output, args.strict, sorted(set(args.budgets)))
