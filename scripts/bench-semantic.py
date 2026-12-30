"""Optional offline experiment. Reads only the fixed synthetic data and local model files.
No downloads, network scorer, writes to the user's index, or runtime dependencies for Whisker.
"""

import argparse
import hashlib
import json
import runpy
import tempfile
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

replay = runpy.run_path(str(Path(__file__).with_name("bench-evidence.py")))


def checked(folder, name, digest):
    file = folder / name
    if hashlib.sha256(file.read_bytes()).hexdigest() != digest:
        raise ValueError("Expected the pinned multilingual-e5-small export: " + name)
    return str(file)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--precision", choices=("fp32", "int8"), default="fp32")
    args = parser.parse_args()
    tok = Tokenizer.from_file(
        checked(
            args.model_dir,
            "tokenizer.json",
            "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
        )
    )
    tok.enable_padding(pad_id=1, pad_token="<pad>")
    tok.enable_truncation(max_length=512)
    config = ort.SessionOptions()
    config.intra_op_num_threads = 4
    fn, digest = {
        "fp32": ("model.onnx", "ca456c06b3a9505ddfd9131408916dd79290368331e7d76bb621f1cba6bc8665"),
        "int8": (
            "model_qint8_avx512_vnni.onnx",
            "dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88",
        ),
    }[args.precision]
    model = ort.InferenceSession(
        checked(args.model_dir, fn, digest), config, providers=["CPUExecutionProvider"]
    )

    def encode(kind, texts):
        chunks = []
        for start in range(0, len(texts), 16):
            batch = tok.encode_batch([kind + ": " + text for text in texts[start : start + 16]])
            ids = np.array([item.ids for item in batch], dtype=np.int64)
            mask = np.array([item.attention_mask for item in batch], dtype=np.int64)
            hidden = model.run(
                None, {"input_ids": ids, "attention_mask": mask, "token_type_ids": np.zeros_like(ids)}
            )[0]
            pooled = (hidden * mask[:, :, None]).sum(axis=1) / mask.sum(axis=1, keepdims=True)
            chunks.append(pooled / np.linalg.norm(pooled, axis=1, keepdims=True))
        return np.vstack(chunks)

    cases = [json.loads(line) for line in (replay["DATA"] / "replies.jsonl").read_text().splitlines()]
    logs = {
        str(i): [("user", c["topic"]), ("assistant", c["question"]), ("user", c["answer"])]
        for i, c in enumerate(cases)
    }
    times = {}
    start = time.perf_counter()
    docs = encode("passage", [s for turns in logs.values() for _, s in turns])
    whole = encode("passage", ["\n".join(s for _, s in turns) for turns in logs.values()])
    times["passages_ms"] = round(1000 * (time.perf_counter() - start))
    start = time.perf_counter()
    qs = encode("query", [case["cross"] for case in cases])
    times["queries_ms"] = round(1000 * (time.perf_counter() - start))
    scores = (qs @ docs.T).reshape(len(cases), len(cases), 3)
    ranks = {}
    for label, s in [
        ("e5_best_line", scores.max(axis=2)),
        ("e5_answer_only", scores[:, :, 2]),
        ("e5_question_only", scores[:, :, 0]),
        ("e5_whole_turn", qs @ whole.T),
    ]:
        order = np.argsort(-s, axis=1, kind="stable")
        ranks[label] = [int(list(row).index(i)) + 1 for i, row in enumerate(order)]
    with tempfile.TemporaryDirectory(prefix="aw-semantic-") as temp:
        engine = replay["Engine"]([str(args.binary.resolve())], Path(temp).resolve(), "store")
        ids = replay["start"](engine, logs)
        try:
            for key in ("cross", "rewrite", "combined"):
                ranks[key] = []
                for i, case in enumerate(cases):
                    kwargs = (
                        {"query": case["cross"], "rephrase": case["rewrite"]}
                        if key == "combined"
                        else {"query": case[key]}
                    )
                    packet = engine.call("retrieve", evidence=True, corpus="sessions", **kwargs)
                    list(replay["excerpts"](packet, ids, logs))
                    matched = list(dict.fromkeys(ids[h["session"]] for h in packet["hits"]))
                    ranks[key].append(matched.index(str(i)) + 1 if str(i) in matched else None)
        finally:
            engine.close()
    totals = {
        k: {
            "first": v.count(1),
            "top3": sum(x is not None and x <= 3 for x in v),
            "missed_top3": [i + 1 for i, x in enumerate(v) if x is None or x > 3],
        }
        for k, v in ranks.items()
    }
    # Independent line embeddings are only a control for query-conditioned selection.
    # Spend the same four positions on direct relevance or relevance plus a second probe.
    mixed = json.loads((replay["DATA"] / "topics.json").read_text())
    lines = encode("passage", [text for _, text in mixed["turns"]])
    probes = {}
    for case in mixed["cases"]:
        q = case["query"]
        scores = (
            encode("query", [q, "What correction, exception or reversal affects this question? " + q])
            @ lines.T
        )
        direct, change = np.argsort(-scores, axis=1, kind="stable") + 1
        both = list(dict.fromkeys([*direct[:2], *change]))[:4]
        probes[case["id"]] = {}
        for name, order in [("direct", direct[:4]), ("dual", both)]:
            shown = [int(x) for x in order]
            probes[case["id"]][name] = {
                "lines": shown,
                "missing": sorted(set(case["need"]) - set(shown)),
                "noise": sorted(set(case["noise"]) & set(shown)),
            }
    print(
        json.dumps(
            {
                "precision": args.precision,
                "questions": len(cases),
                "session_recall": totals,
                "line_selection": probes,
                "batch_times": times,
            }
        )
    )


if __name__ == "__main__":
    main()
