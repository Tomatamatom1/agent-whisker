"""Compare paged failure reads on identical synthetic logs, then check retry links."""
import argparse
import json
from pathlib import Path
import runpy
import tempfile
from time import perf_counter

bench = runpy.run_path(str(Path(__file__).with_name("bench-native.py")))


def fixture(home):
    folder = home / "claude/projects/bench"
    folder.mkdir(parents=True)
    with (folder / "trace.jsonl").open("w", encoding="utf-8") as log:
        for i in range(128):
            def emit(j, role, body):
                print(json.dumps({"type": role, "cwd": "/sample", "sessionId": "trace",
                                  "timestamp": 1700000000000 + 10 * i + j,
                                  "message": {"role": role, "content": body}}), file=log)

            emit(0, "user", "Please check this entry.")
            for j, name in enumerate(("Read", "Edit", "Read")):
                key = f"{i}-{j}"
                emit(1 + 2*j, "assistant", [{"type": "tool_use", "name": name, "id": key,
                                             "input": {"file_path": f"file{i}.md"}}])
                emit(2 + 2*j, "user", [{"type": "tool_result", "tool_use_id": key,
                                        "is_error": j == 0, "content": "missing" if not j else "ok"}])


def failures(engine, **args):
    reply = engine.send("tools/call", {"name": "session_failures", "arguments": args})
    assert not reply["isError"] and reply["structuredContent"] == json.loads(reply["content"][0]["text"])
    return reply["structuredContent"]


def measure(home, binary, baseline, samples):
    engine = bench["Engine"]([str(binary.resolve())], home, "db")
    if not engine.path.exists():
        engine.cli("init")
        assert engine.cli("sessions", "sync")["indexed"] == 1
    engine.open()
    try:
        for limit, context in [(20, 3), (100, 0)]:
            for n in range(13):
                start = perf_counter()
                result = failures(engine, limit=limit, context=context)
                ms = bench["elapsed"](start)
                rows = result["rows"]
                assert len(rows) == limit and result["next_skip"] == limit
                assert rows == samples.setdefault((limit, "rows"), rows)
                if n:
                    samples.setdefault((limit, baseline), []).append(ms)
        if not baseline:
            skip, checked = 0, 0
            while True:
                page = failures(engine, limit=100, trace=True, context=0, skip=skip)
                for row in page["rows"]:
                    trace = row["trace"]
                    assert trace["state"] == "retry_returned" and trace["changes"][0]["link"] == "same_path"
                    assert trace["attempts"][0]["call_at"] == row["at"] + 2
                    checked += 1
                if not page["truncated"]:
                    break
                skip = page["next_skip"]
                assert skip == checked
            assert checked == 128
    finally:
        engine.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--binary", type=Path, required=True)
    opts = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="aw-failure-") as folder:
        home = Path(folder).resolve()
        fixture(home)
        samples = {}
        for old in (True, False, False, True):
            measure(home, opts.baseline if old else opts.binary, old, samples)
        for limit in (20, 100):
            print(json.dumps({"limit": limit, "baseline": bench["timing"](samples[limit, True]),
                              "current": bench["timing"](samples[limit, False])}))
