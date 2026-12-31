"""Compare local retrieval on synthetic logs and frozen multilingual questions."""
import argparse
import json
import math
import os
from pathlib import Path
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
EVAL = ROOT / "evals/library"
TOPICS = [
    "compiler cache invalidation", "schema migration rollback", "expired refresh token",
    "foreground process supervision", "document search index", "network proxy timeout",
    "deployment health probe", "streaming audio playback", "registry lease renewal",
    "response header parsing", "certificate chain validation", "payment retry policy",
    "background session collection", "dependency version conflict", "database connection pool",
    "command history pagination", "embedded query planner", "incremental snapshot backup",
    "configuration file parsing", "temporary file cleanup",
]
ZH_TOPICS = [
    "编译缓存失效", "数据迁移回滚", "刷新令牌过期", "前台进程监控", "文档检索索引",
    "网络代理超时", "部署健康检查", "流式音频播放", "注册租约续期", "响应头解析",
    "证书链校验", "支付重试策略", "后台会话收集", "依赖版本冲突", "数据库连接池",
    "命令历史分页", "内置查询计划", "增量快照备份", "配置文件解析", "临时文件清理",
]


def make_logs(folder, count, chinese=False):
    folder.mkdir(parents=True)
    for session in range(count):
        name = f"00000000-0000-4000-8000-{session:012d}"
        with (folder / (name + ".jsonl")).open("w", encoding="utf-8") as stream:
            for index in range(400):
                number = session * 400 + index
                topics = ZH_TOPICS if chinese else TOPICS
                topic = topics[(number * 17 + session) % len(topics)]
                role = "user" if index % 2 == 0 else "assistant"
                text = f"Investigate {topic} in module{number % 701}. Check request AW{number:07d} before release."
                if role == "assistant":
                    text = f"Resolved {topic} in module{number % 701}. Saved request AW{number:07d} and added regression tests."
                if chinese:
                    action = "请排查" if role == "user" else "已解决"
                    text = f"{action}模块module{number % 701}的{topic}问题。发布前核对工单AW{number:07d}的回归测试。"
                row = {"type": role, "sessionId": name, "cwd": "/sample/retrieval", "timestamp": f"2026-03-04T14:{index // 60:02d}:{index % 60:02d}.000Z",
                       "message": {"role": role, "content": text}}
                stream.write(json.dumps(row, separators=(",", ":")) + "\n")


def elapsed(start):
    return round((time.perf_counter() - start) * 1000, 3)


def timing(samples):
    values = sorted(samples)
    return {f"p{p}_ms": values[math.ceil(len(values) * p / 100) - 1] for p in (50, 95)}


class Engine:
    def __init__(self, command, work, name):
        self.command = command
        self.path = work / name
        self.env = {k: v for k, v in os.environ.items() if k in {"PATH", "SystemRoot", "TMP", "TEMP", "TMPDIR", "LANG"}}
        self.env.update(HOME=str(work), USERPROFILE=str(work), AGENT_WHISKER_HOME=str(self.path),
                        AGENT_WHISKER_AGENTS="claude", CLAUDE_CONFIG_DIR=str(work / "claude"), AGENT_WHISKER_RERANK="off")

    def cli(self, *args):
        output = subprocess.check_output([*self.command, *args, "--json"], env=self.env, cwd=ROOT)
        value = json.loads(output)
        if value.get("error") is not None:
            raise ValueError(value["error"])
        return value

    def open(self, mcp_env=None):
        self.service = None
        if os.name == "posix" and self.command[0] != "node":
            self.service = subprocess.Popen([*self.command, "service", "run", "--interval", "3600"],
                                            env=self.env, cwd=ROOT, stdout=subprocess.DEVNULL)
            until = time.monotonic() + 15
            while not (self.path / "run/db.sock").exists():
                if self.service.poll() is not None or time.monotonic() > until:
                    self.stop_service()
                    raise RuntimeError("native service did not start")
                time.sleep(.01)
        self.child = subprocess.Popen([*self.command, "mcp"], env={**self.env, **(mcp_env or {})}, cwd=ROOT,
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8")
        self.send("initialize", {"capabilities": {}, "clientInfo": {"name": "bench", "version": "1"}, "protocolVersion": "2025-11-25"})
        self.send("notifications/initialized", {}, notify=True)

    def send(self, method, params, notify=False):
        msg = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notify:
            msg["id"] = 1
        self.child.stdin.write(json.dumps(msg) + "\n")
        self.child.stdin.flush()
        if not notify:
            answer = json.loads(self.child.stdout.readline())
            if "error" in answer or answer.get("id") != 1:
                raise ValueError(answer)
            return answer["result"]

    def call(self, tool, **args):
        result = self.send("tools/call", {"name": tool, "arguments": args})
        if result.get("isError"):
            raise ValueError(result)
        text = result["content"][0]["text"]
        self.last_size = len(text.encode("utf-8"))
        value = json.loads(text)
        if tool == "retrieve":
            if self.last_size > args.get("max_bytes", 4096) or value != result["structuredContent"]:
                raise ValueError("invalid evidence packet")
        if not isinstance(value.get("hits"), list):
            raise ValueError(value)
        return value

    def stop_service(self):
        if self.service and self.service.poll() is None:
            try:
                self.cli("service", "stop")
                self.service.wait(timeout=10)
            finally:
                if self.service.poll() is None:
                    self.service.terminate()
                    self.service.wait(timeout=10)

    def close(self):
        try:
            self.child.stdin.close()
            self.child.stdout.close()
            if self.child.wait(timeout=10):
                raise RuntimeError("MCP exited unsuccessfully")
        finally:
            self.stop_service()


def passage_ranks(engine, language):
    engine.open()
    ranks = {}
    try:
        for line in (EVAL / "questions.jsonl").read_text().splitlines():
            q = json.loads(line)
            if q["lang"] != language:
                continue
            evidence = []
            for ref in q["evidence"]:
                source = EVAL / "corpus" / ref["source"]
                body = source.read_bytes()
                needle = ref["contains"].encode()
                if body.count(needle) != 1:
                    raise ValueError(ref)
                pos = body.index(needle)
                evidence.append((source, pos, pos + len(needle)))
            result = engine.call("library_search", queries=q["queries"], limit=8, max_excerpt_bytes=4096)
            ranks[q["id"]] = None
            for rank, hit in enumerate(result["hits"], 1):
                path = Path(result["docs"][hit["doc"]]["source"])
                start = hit["start"]
                end = hit["end"]
                if not 0 <= start < end <= path.stat().st_size:
                    raise ValueError("invalid hit range")
                if any(path == src and start < hi and end > lo for src, lo, hi in evidence):
                    ranks[q["id"]] = rank
                    break
    finally:
        engine.close()
    found = [rank for rank in ranks.values() if rank]
    return {"questions": len(ranks), "top1": found.count(1), "top3": sum(n <= 3 for n in found), "top8": len(found),
            "mrr8": round(sum(1 / n for n in found) / len(ranks), 4), "ranks": ranks}


def visible_evidence(engine, language):
    """Score the actual text sent to the agent with each tool's defaults."""
    totals = {}
    engine.open()
    try:
        for tool in ["library_search", "retrieve"]:
            sizes, ranks = [], {}
            for line in (EVAL / "questions.jsonl").read_text(encoding="utf-8").splitlines():
                q = json.loads(line)
                if q["lang"] != language:
                    continue
                query, = q["queries"]
                result = engine.call(tool, query=query)
                sizes.append(engine.last_size)
                ranks[q["id"]] = None
                for i, hit in enumerate(result["hits"], 1):
                    path = Path(result["docs"][hit["doc"]]["source"])
                    if tool == "retrieve":
                        original = path.read_bytes()[hit["start"]:hit["end"]].decode("utf-8")
                        if hit["text"] != original:
                            raise ValueError("quote differs from its source")
                    if not ranks[q["id"]] and any(
                        path == EVAL / "corpus" / ref["source"] and ref["contains"] in hit["text"]
                        for ref in q["evidence"]
                    ):
                        ranks[q["id"]] = i
            found = [r for r in ranks.values() if r]
            totals[tool] = {"questions": len(ranks), "first": found.count(1), "any": len(found),
                            "missed": [key for key, rank in ranks.items() if not rank],
                            "mean_bytes": round(sum(sizes) / len(sizes), 1),
                            "answers_per_kib": round(1024 * len(found) / sum(sizes), 3)}
    finally:
        engine.close()
    return totals


def dialogue_cases(engine):
    root = Path(engine.env["CLAUDE_CONFIG_DIR"]) / "projects/zh"
    root.mkdir(parents=True)
    fixture = ROOT / "evals/dialogue/zh.jsonl"
    cases = [json.loads(line) for line in fixture.read_text(encoding="utf-8").splitlines()]
    bodies = {}
    for i, case in enumerate(cases):
        for kind in ("answer", "distractor"):
            name = f"{kind}-{i}"
            bodies[name] = case[kind].encode()
            row = {"type": "assistant", "sessionId": name, "cwd": "/sample/zh",
                   "message": {"role": "assistant", "content": case[kind]}}
            (root / (name + ".jsonl")).write_text(json.dumps(row) + "\n", encoding="utf-8")
    engine.cli("init")
    engine.cli("sessions", "sync")
    page = engine.cli("sessions", "search", "--limit", "50")
    ids = {s["session"]: s["nativeId"] for s in page["sessions"]}
    engine.open()
    first = found = forbidden = 0
    try:
        for i, case in enumerate(cases):
            result = engine.call("retrieve", query=case["query"], max_bytes=1536)
            correct = []
            for hit in result["hits"]:
                name = ids[hit["session"]]
                quote = hit["text"].encode()
                start = hit["offset"]
                if not quote or hit["at"] != 0 or bodies[name][start:start+len(quote)] != quote:
                    raise ValueError("invalid session quote")
                correct.append(name == f"answer-{i}" and case.get("literal", "") in hit["text"])
                if case.get("exclude") and name == f"distractor-{i}":
                    forbidden += 1
            first += int(bool(correct) and correct[0])
            found += int(any(correct))
    finally:
        engine.close()
    return {"questions": len(cases), "first": first, "any": found, "forbidden": forbidden}


def one_call(engine, requests, topics, common):
    engine.open()
    try:
        samples = {}
        correct = 0
        sizes = []
        for key, words in [("unique", requests), ("topic", topics * 2), ("common", common * 10)]:
            times = []
            for query in words:
                start = time.perf_counter()
                answer = engine.call("retrieve", query=query)
                times.append(elapsed(start))
                if answer["coverage"] != "all_terms":
                    raise ValueError((query, answer))
                if key == "unique":
                    correct += int(query in answer["hits"][0]["text"])
                if key == "topic":
                    sizes.append(engine.last_size)
            samples[key] = timing(times)
            if key == "topic":
                samples["first_pass"] = timing(times[:len(topics)])
                samples["repeat"] = timing(times[len(topics):])
        return {"mcp": samples, "identifier_top1_of_40": correct, "topic_mean_bytes": round(sum(sizes)/len(sizes))}
    finally:
        engine.close()


def measure(engine, count, *, include_retrieve=False, chinese=False):
    topics = ZH_TOPICS if chinese else TOPICS
    common = ["工单", "回归测试"] if chinese else ["request", "regression tests"]
    engine.cli("init")
    start = time.perf_counter()
    engine.cli("sessions", "sync")
    imported = elapsed(start)
    before = sum(p.stat().st_size for p in engine.path.rglob("*") if p.is_file())
    start = time.perf_counter()
    engine.cli("sessions", "sync")
    unchanged = elapsed(start)
    requests = [f"AW{(n * 1933) % (count * 400):07d}" for n in range(40)]
    cold = []
    for query in requests[:10]:
        start = time.perf_counter()
        result = engine.cli("sessions", "search", query)
        cold.append(elapsed(start))
        if not result["hits"]:
            raise ValueError(query)
    engine.open()
    try:
        start = time.perf_counter()
        engine.call("session_search", query=requests[0])
        first = elapsed(start)
        times = {}
        correct = 0
        queries = {"unique": requests, "topic": topics * 2,
                   "mixed": [f"{topics[n % len(topics)]} module{n}" for n in range(40)],
                   "common": common * 10}
        for kind, words in queries.items():
            samples = []
            for query in words:
                start = time.perf_counter()
                value = engine.call("session_search", query=query, limit=8)
                samples.append(elapsed(start))
                if not value["hits"]:
                    raise ValueError(query)
                if kind == "unique" and query in value["hits"][0]["text"]:
                    correct += 1
            times[kind] = timing(samples)
    finally:
        engine.close()
    report = {"entries": count * 400, "sync_ms": imported, "unchanged_ms": unchanged, "bytes": before,
              "cli": timing(cold), "mcp_first_ms": first, "mcp": times, "identifier_top1_of_40": correct}
    if include_retrieve:
        report["retrieve"] = one_call(engine, requests, topics, common)
    return report


def growing_log(engine):
    engine.cli("init")
    source = Path(engine.env["CLAUDE_CONFIG_DIR"]) / "projects/growth/session.jsonl"
    source.parent.mkdir(parents=True)
    def add(count):
        with source.open("a") as stream:
            for i in range(count):
                text = f"Investigate issue ticket #{i} on deployment. Please verify current storage decisions {i % 412} and follow the previous work."
                stream.write(json.dumps({"type": "user", "sessionId": "test", "cwd": "/sample/retrieval", "message": {"content": text}}) + "\n")

    add(24000)
    engine.cli("sessions", "sync")
    samples = []
    for _ in range(10):
        add(1)
        start = time.perf_counter()
        report = engine.cli("sessions", "sync")
        samples.append(elapsed(start))
        if report["units"] != 1:
            raise ValueError("expected only the appended entry to be indexed")
    if engine.cli("doctor")["entries"] != 24010:
        raise ValueError("wrong final entry count")
    return timing(samples)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", default=str(ROOT / "target/release/agent-whisker"))
    parser.add_argument("--legacy", action="store_true", help="Also run the old Node CLI on the same invented logs")
    parser.add_argument("--sessions", type=int, default=250)
    parser.add_argument("--english-only", action="store_true")
    parser.add_argument("--chinese-logs", action="store_true", help="Also measure synthetic Chinese sessions")
    parser.add_argument("--library-only", action="store_true", help="Run all three languages without synthetic logs")
    opt = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="aw-bench-") as directory:
        work = Path(directory).resolve()
        native = [str(Path(opt.binary).resolve())]
        library = Engine(native, work, "library")
        library.cli("init")
        library.cli("ingest", str(EVAL / "corpus"))
        for lang in (["en"] if opt.english_only else ["en", "zh", "mixed"]):
            print(json.dumps({"lang": lang, "passages": passage_ranks(library, lang),
                              "visible_evidence": visible_evidence(library, lang)}), flush=True)
        if opt.english_only or opt.library_only:
            return
        print(json.dumps({"dialogue_zh": dialogue_cases(Engine(native, work / "dialogue", "store"))}), flush=True)
        print(json.dumps({"append_one_to_24000": growing_log(Engine(native, work / "growth", "store"))}), flush=True)
        make_logs(work / "claude/projects/bench", opt.sessions)
        print(json.dumps({"rust": measure(Engine(native, work, "native"), opt.sessions, include_retrieve=True)}), flush=True)
        if opt.legacy:
            command = ["node", str(ROOT / "archive/node-0.3/packages/cli/src/main.ts")]
            print(json.dumps({"legacy": measure(Engine(command, work, "legacy"), opt.sessions)}), flush=True)
        if opt.chinese_logs:
            zh = work / "zh"
            make_logs(zh / "claude/projects/bench", opt.sessions, chinese=True)
            print(json.dumps({"rust_zh": measure(Engine(native, zh, "native"), opt.sessions,
                                                 include_retrieve=True, chinese=True)}), flush=True)


if __name__ == "__main__":
    main()
