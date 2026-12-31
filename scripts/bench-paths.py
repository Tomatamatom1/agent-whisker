"""Pair two builds on the same synthetic DuckDB, with fresh service caches."""
import argparse
import json
import runpy
import statistics
import tempfile
from pathlib import Path
from time import perf_counter

bench = runpy.run_path(str(Path(__file__).with_name("bench-native.py")))


def trials(count, ids):
    for n in range(count):
        topic = bench["ZH_TOPICS"][n % len(bench["ZH_TOPICS"])]
        yield "ticket", dict(query=f"AW{(n*109)%100000:07d}")
        yield "single_conversation", dict(query="回归测试", session=ids[n % 12])
        yield "same_conversation", dict(query="回归测试", session=ids[0])
        yield "topic", dict(query=topic)
        yield "frequent", dict(query="回归测试")
        yield "filtered", dict(query=topic, role="user", session=ids[0])
        yield "quoted", dict(query=f'"{topic}"', session=ids[1])


def run(home, binary, repeats, create):
    engine = bench["Engine"]([str(binary.resolve())], home, "db")
    if create:
        bench["make_logs"](home / "claude/projects/bench", 250, True)
        engine.cli("init")
        assert engine.cli("sessions", "sync")["units"] == 100000
    ids = [s["session"] for s in engine.cli("sessions", "search", "--limit", "12")["sessions"]]
    engine.open({"AGENT_WHISKER_MCP_PROFILE": "jev"})
    try:
        for kind, params in trials(repeats, ids):
            t = perf_counter()
            reply = engine.call("retrieve", **params, corpus="sessions", jev=False)
            ms = bench["elapsed"](t)
            for key in ("generation", "synced"):
                reply.pop(key, None)
            yield kind, ms, reply
    finally:
        engine.close()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--baseline", type=Path, required=True)
    p.add_argument("--binary", type=Path, required=True)
    p.add_argument("--repeats", type=int, default=24)
    args = p.parse_args()
    if args.repeats < 2:
        p.error("--repeats must be at least 2")
    with tempfile.TemporaryDirectory(prefix="awcost-") as tmp:
        home = Path(tmp).resolve()
        samples = []
        for i, binary in enumerate((args.baseline, args.binary, args.binary, args.baseline)):
            rows = list(run(home, binary, args.repeats, i == 0))
            if i:
                for (kind, _, old), (label, _, new) in zip(samples[0], rows, strict=True):
                    assert kind == label and old == new, (kind, label)
            samples.append(rows)
        totals = [round(sum(t for _,t,_ in run), 3) for run in samples]
        print(json.dumps(dict(calls=len(samples[0]), before_ms=[totals[0], totals[3]],
                              after_ms=[totals[1], totals[2]])))
        for kind in sorted({x[0] for x in samples[0]}):
            result = {"workload": kind}
            for label, order in [("before", (0, 3)), ("after", (1, 2))]:
                times = [[t for k, t, _ in samples[i] if k == kind] for i in order]
                result[label] = dict(first_ms=round(statistics.mean(t[0] for t in times), 3),
                                     **bench["timing"]([t for series in times for t in series[1:]]))
            print(json.dumps(result))


if __name__ == "__main__":
    main()
