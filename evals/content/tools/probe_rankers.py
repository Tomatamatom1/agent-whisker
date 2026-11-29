"""Compare rerankers on the same public documents saved by probe_context.py --candidates.

python3 -I probe_rankers.py <candidates.json> <temporary-results.jsonl> --model <ONNX-directory>
python3 -I probe_rankers.py <candidates.json> <temporary-results.jsonl> --judge [--url URL] [--judge-model MODEL]
    [--key-env VAR]
The local comparison uses onnxruntime 1.32.0, numpy 2.5.5 and tokenizers 0.23.3.
Use cross-encoder/mmarco-mMiniLMv2-L12-H384-v1 revision 1427fd652930e4ba29e8149678df786c240d8825.
Place its tokenizer.json and onnx/model_qint8_arm64.onnx in a temporary model directory,
renaming the latter to model.onnx. --judge asks a judge model once per candidate, in the judge gateway's request that
core's rerank.ts sends, at --url (or EVAL_SCORE_URL) with --judge-model (or EVAL_SCORE_MODEL) and the bearer key in the
variable --key-env names (default EVAL_SCORE_KEY); there is no default endpoint or model. Results at 10, 20 and 50
come from the same scores.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import time
import urllib.request


def judge_score(judge, query, hit):
    """Score one hit with the judge (url, model, key); return (score, input tokens)."""
    url, model, key = judge
    state = {'query': query, 'document': hit['title'], 'section': ' > '.join(hit['headings']), 'passage': hit['text']}
    body = {'model': model, 'state': state, 'questions': {
        'a': {'type': 'noul', 'instructions': 'The passage contains the information needed to answer the query'}}}
    headers = {'Content-Type': 'application/json', **({'Authorization': f'Bearer {key}'} if key else {})}
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers)
    with urllib.request.urlopen(req, timeout=15) as response:
        data = json.load(response)
    return float(data['answers']['a']['noul']), int(data['usage']['input_tokens'])


def local_scorer(model):
    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer

    tokenizer = Tokenizer.from_file(str(model / 'tokenizer.json'))
    tokenizer.enable_truncation(max_length=512, strategy='only_second')
    tokenizer.enable_padding(pad_id=tokenizer.token_to_id('<pad>'), pad_token='<pad>')
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    session = ort.InferenceSession(str(model / 'model.onnx'), sess_options=options, providers=['CPUExecutionProvider'])

    def score(query, hits):
        scores = []
        for i in range(0, len(hits), 8):
            pairs = [(query, '\n'.join([h['title'], ' > '.join(h['headings']), h['text']])) for h in hits[i:i+8]]
            batch = tokenizer.encode_batch(pairs)
            tensors = {'input_ids': [b.ids for b in batch], 'attention_mask': [b.attention_mask for b in batch],
                       'token_type_ids': [b.type_ids for b in batch]}
            inputs = {arg.name: np.asarray(tensors[arg.name], dtype=np.int64) for arg in session.get_inputs()}
            logits = session.run(None, inputs)[0].reshape(len(batch))
            scores.extend((float(v), 0) for v in logits)
        return scores

    return score


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('candidates', type=Path)
    parser.add_argument('output', type=Path)
    choice = parser.add_mutually_exclusive_group(required=True)
    choice.add_argument('--model', type=Path)
    choice.add_argument('--judge', action='store_true')
    parser.add_argument('--url', default=os.environ.get('EVAL_SCORE_URL'), help='judge endpoint, full URL')
    parser.add_argument('--judge-model', default=os.environ.get('EVAL_SCORE_MODEL'))
    parser.add_argument('--key-env', default='EVAL_SCORE_KEY', help='environment variable holding the bearer key')
    args = parser.parse_args()
    if args.judge and not (args.url and args.judge_model):
        parser.error('--judge needs --url (or EVAL_SCORE_URL) and --judge-model (or EVAL_SCORE_MODEL)')
    judge = (args.url, args.judge_model, os.environ.get(args.key_env))
    questions = json.loads(args.candidates.read_text())
    if not questions or any(len(q['hits']) > 50 for q in questions):
        raise ValueError('expected the candidates of at least one question, at most 50 hits each')
    prefix = os.environ.get('EVAL_SOURCE_PREFIX', '').strip('/') or parser.error('set EVAL_SOURCE_PREFIX')
    for q in questions:
        for h in q['hits']:
            if h['tier'] != 'open' or h['scope'] != 'user' or not h['source'].startswith(prefix + '/'):
                raise ValueError('only open user-scope documents under EVAL_SOURCE_PREFIX are accepted')
    local = local_scorer(args.model) if args.model else None
    with args.output.open('x') as out, ThreadPoolExecutor(max_workers=8) as pool:
        for q in questions:
            hits = q['hits']
            start = time.monotonic()
            scores = (local(q['question'], hits) if local else
                      list(pool.map(lambda h: judge_score(judge, q['question'], h), hits)))
            elapsed = time.monotonic() - start
            for depth in (10, 20, 50):
                order = sorted(range(min(depth, len(hits))), key=lambda i: -scores[i][0])
                matched = [r for r, i in enumerate(order, 1) if any(s[0] in hits[i]['text'] for s in q['spans'])]
                print(json.dumps({'id': q['id'], 'depth': depth, 'rank': min(matched, default=None),
                                  'indices': order[:8], 'calls': len(order),
                                  'input_tokens': sum(t for _, t in scores[:depth]),
                                  'elapsed_full': round(elapsed, 3)}), file=out, flush=True)


if __name__ == '__main__':
    main()
