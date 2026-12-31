"""Exercise the real MCP, service and quote budget on synthetic sessions only."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import runpy
import tempfile
import time

bench = runpy.run_path(str(Path(__file__).with_name("bench-native.py")))
Engine = bench["Engine"]
FIXTURES = bench["ROOT"] / "evals/dialogue/decision.jsonl"


def turns(n, case, nana):
    ticket = f"CASE_{n:04d}"
    first = f"请为 {ticket} 规划{case['topic']}。原计划同时启用两端。"
    rows = [("user", first)]
    for i in range(50):
        rows.append(("assistant", f"第 {i} 项检查结束，我接着核对环境参数。"))
        rows.extend(("tool", f"read sample-{3 * i + k}") for k in range(3))
    for i, question in enumerate(case["options"]):
        if nana:
            question = json.dumps(
                {"lines": [
                    {"ja": "確認しますね。", "zh": "我核对一下。", "energy": 0.62},
                    {"ja": "続けてもいいですか？", "zh": question, "energy": 0.4},
                ], "performance": "x" * 250}, ensure_ascii=False
            )
        rows.extend([("assistant", question), ("user", f"第 {i} 项就按这个来，周五再看。")])
    return ticket, rows


def write(engine, n, case, nana):
    ticket, rows = turns(n, case, nana)
    if nana:
        folder = Path(engine.env["CODEX_HOME"]) / "sessions/2026/12/01"
        log_id = f"0198a000-0000-7000-8000-{n:012d}"
        name = f"rollout-2026-12-01T10-00-00-{log_id}"
    else:
        folder = Path(engine.env["CLAUDE_CONFIG_DIR"]) / "projects/fixture"
        name = ticket
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / (name + ".jsonl")).open("w", encoding="utf-8") as f:
        if nana:
            print(json.dumps({"type": "session_meta", "payload": {"id": log_id, "cwd": "/sample"}}), file=f)
        for j, (role, text) in enumerate(rows):
            ts = 1700000000000 + n * 10000 + j
            if nana:
                p = {"type": "message", "role": role, "content": [{"type": "input_text" if role == "user" else "output_text", "text": text}]}
                if role == "tool":
                    p = {"type": "function_call", "name": "read", "arguments": text, "call_id": str(j)}
                record = {"type": "response_item", "payload": p, "timestamp": ts}
            else:
                if role == "tool":
                    role = "assistant"
                    text = [{"type": "tool_use", "name": "read", "id": str(j), "input": {"command": text}}]
                record = {"type": role, "sessionId": ticket, "cwd": "/sample", "timestamp": ts,
                          "message": {"role": role, "content": text}}
            print(json.dumps(record, ensure_ascii=False), file=f)


def evaluate(engine, n, case, nana, mode):
    ticket, rows = turns(n, case, nana)
    args = {"query": ticket + " " + case["topic"]}
    if mode == "offline":
        args["decision"] = False
    start = time.perf_counter()
    result = engine.call("retrieve", **args)
    duration = bench["elapsed"](start)
    size = engine.last_size
    hit = result["hits"][0]
    assert hit["at"] == 0 and ticket in hit["text"]
    assert "pairs" not in result
    retained = engine.send("tools/call", {"name": "session_read", "arguments": {
        "session": hit["session"], "role": "dialogue", "at": 0, "after": 384, "max_bytes": 65536
    }})
    visible = {r["at"]: r for r in json.loads(retained["content"][0]["text"])["entries"]}
    picked = []
    context = hit.get("context", [])
    for row in [hit, *context]:
        pos = row["at"]
        role, original = rows[pos]
        assert role == row["who"] == visible[pos]["who"] and visible[pos]["text"] == original
        offset = row["offset"]
        text = row["text"].encode()
        assert text and original.encode()[offset:offset+len(text)] == text
        if row.get("relation") == "later_question":
            index, remainder = divmod(pos - 201, 2)
            assert remainder == 0 and row["text"] == case["options"][index]
            assert any(r.get("reply_to") == pos and r["at"] == pos+1 and r["text"] == rows[pos+1][1] for r in context)
            picked.append(index)
    assert len(picked) <= 1
    pred = picked[0] if picked else None
    gold = case["gold"]
    if gold is None:
        outcome = "abstain" if pred is None else "false_link"
    else:
        outcome = "correct" if gold == pred else "miss" if pred is None else "wrong"
    return {"case": n, "set": case["dataset"], "mode": mode, "selected": pred, "outcome": outcome,
            "review": result.get("decision", "skipped"), "ms": duration, "bytes": size}


def run(binary, cases, live, nana, output, model=None, url=None, protocol=None):
    with tempfile.TemporaryDirectory(prefix="wj-") as work:
        home = Path(work).resolve()
        engine = Engine([str(binary.resolve())], home, "db")
        if nana:
            engine.env.update(AGENT_WHISKER_AGENTS="codex", CODEX_HOME=str(home / ".nana/codex"))
        for n, c in enumerate(cases):
            write(engine, n, c, nana)
        engine.cli("init")
        assert engine.cli("sessions", "sync")["indexed"] == len(cases)
        assert engine.cli("doctor")["ok"]
        env = {"AGENT_WHISKER_MCP_PROFILE": "decision"}
        if live:
            env.update(AGENT_WHISKER_DECISION_MODEL=model, AGENT_WHISKER_DECISION_URL=url,
                       AGENT_WHISKER_DECISION_PROTOCOL=protocol)
            key = "AGENT_WHISKER_DECISION_API_KEY"
            if key in os.environ:
                env[key] = os.environ[key]
        engine.open(env)
        try:
            tools = engine.send("tools/list", {})["tools"]
            assert tools[0]["inputSchema"]["properties"]["decision"]["default"] is True
            for mode in ("offline", "live" if live else "unconfigured"):
                results = []
                for n, c in enumerate(cases):
                    row = evaluate(engine, n, c, nana, mode)
                    results.append(row)
                    if output:
                        print(json.dumps(row), file=output, flush=True)
                    if mode == "live" and n == 2 and all(x["review"] == "unavailable" for x in results):
                        raise RuntimeError("check Decision access before continuing")
                for group in sorted({r["set"] for r in results}):
                    batch = [r for r in results if r["set"] == group]
                    print(group, mode, dict(Counter(r["outcome"] for r in batch)),
                          dict(Counter(r["review"] for r in batch)), bench["timing"]([r["ms"] for r in batch]), flush=True)
        finally:
            engine.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=bench["ROOT"] / "target/release/agent-whisker")
    parser.add_argument("--live", action="store_true", help="Send synthetic topics and questions to the configured Decision provider")
    parser.add_argument("--model", default=os.getenv("AGENT_WHISKER_DECISION_MODEL"), help="Model or route ID")
    parser.add_argument("--url", default=os.getenv("AGENT_WHISKER_DECISION_URL"), help="Full Decision endpoint")
    parser.add_argument("--protocol", choices=("systemone", "decisions"),
                        default=os.getenv("AGENT_WHISKER_DECISION_PROTOCOL", "systemone"))
    parser.add_argument("--transfer", action="store_true", help="Vary question counts and languages on a separate fixture")
    parser.add_argument("--nana", action="store_true", help="Write Codex logs with bilingual subtitles")
    parser.add_argument("--output", type=argparse.FileType("x"))
    args = parser.parse_args()
    if args.live and not (args.model and args.url):
        parser.error("--live requires --url and --model or their environment variables")
    source = FIXTURES.with_name("decision-transfer.jsonl") if args.transfer else FIXTURES
    cases = [json.loads(s) for s in source.read_text(encoding="utf-8").splitlines()]
    run(args.binary, cases, args.live, args.nana, args.output, args.model, args.url, args.protocol)
