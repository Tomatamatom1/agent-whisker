"""Freeze the lexical candidates of every question once, so each scoring arm and threshold analysis reuses them.

python3 -I freeze_candidates.py <eval-dir> <out-dir> --store <isolated-store> --mode agent|zh+agent|zh|en

eval-dir is a prepare.py work directory (questions.jsonl, manifest.json, texts/). Each question is searched once with
this checkout's CLI (node packages/cli/src/main.ts) on the isolated store given by --store (AGENT_WHISKER_HOME); the real
store ~/.agent-whisker is refused. Reranking is forced off twice, with --no-rerank and AGENT_WHISKER_RERANK=off, and the
reranking gateway variables are removed from the child environment. Hits are deduplicated by the SHA-256 of their text;
the first copy keeps its original rank. Labels use the rules of run_eval.py and rerank_eval.py:
  strict  same source as the gold document and the byte range overlaps an evidence line;
  any     strict, or the text contains an evidence line verbatim (the same passage in another compilation).
The CLI returns at most 50 hits (SEARCH_MAX_LIMIT in packages/core/src/search.ts), so the unanswerable pools cannot be
refilled from rank 51 on: each is the question's pool without its any-positives, and records its candidate count.

out-dir must lie outside the checkout because it holds private passage text; it is created with mode 0700 and each file
with 0600. Nothing is written unless every search succeeds:
  candidates.jsonl    one row per candidate: id, kind, mode, rank, key, docId, tier, source, start, end, title,
                      headings, text, strict, any
  pools.jsonl         one row per question: id, kind, mode, zh, agent, hits, candidates, duplicates, strict, any
  unanswerable.jsonl  one row per question: id, kind, mode, keys (rank order), candidates, refilled
  freeze.json         settings, checkout commit and the summary
Prints a summary of counts only. Search failures, malformed output, a stale index, dropped chunks or an applied rerank
abort with a diagnostic; they never become misses.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import time

REPO = Path(__file__).resolve().parents[3]
CLI = REPO / 'packages' / 'cli' / 'src' / 'main.ts'
# SEARCH_MAX_LIMIT in packages/core/src/search.ts: the CLI refuses a larger --limit, so no rank beyond 50 exists.
LIMIT = 50
SEARCH_TIMEOUT_SECONDS = 60
MODES = {'zh': lambda q: [q['zh']], 'en': lambda q: [q['en']], 'agent': lambda q: list(q['agent']),
         'zh+agent': lambda q: [q['zh'], *q['agent']]}
OUTPUTS = ('candidates.jsonl', 'pools.jsonl', 'unanswerable.jsonl', 'freeze.json')


def check_store(path):
    """Return the resolved isolated store; exit when it is the real store or not an initialised store."""
    store = path.resolve()
    if store == (Path.home() / '.agent-whisker').resolve():
        raise SystemExit('refusing the real store ~/.agent-whisker: point --store at an isolated copy')
    if not (store / 'truth' / 'journal.db').is_file():
        raise SystemExit(f'--store has no truth/journal.db: {store}')
    return store


def check_output(path):
    """Return the resolved output directory; exit when it is inside the checkout or already holds a freeze."""
    out = path.resolve()
    if out == REPO or out.is_relative_to(REPO):
        raise SystemExit('the output directory must be outside the checkout: it holds private passage text')
    for name in OUTPUTS:
        if (out / name).exists():
            raise SystemExit(f'{out / name} already exists: freeze into a new directory')
    return out


def evidence_spans(eval_dir, manifest, questions):
    """Return {question id: [(start, end), ...]} as UTF-8 byte ranges of each evidence line in its extracted text.

    Exit when a document is missing or an evidence line does not occur exactly once, before any search runs.
    """
    texts, spans = {}, {}
    for q in questions:
        doc = manifest.get(q['doc'])
        if doc is None:
            raise SystemExit(f"{q['id']}: document {q['doc']} is not in manifest.json")
        if q['doc'] not in texts:
            with open(eval_dir / 'texts' / doc['text'], encoding='utf-8') as text:
                texts[q['doc']] = text.read().encode()
        found = []
        for evidence in q['evidence']:
            line = evidence['contains'].encode()
            if texts[q['doc']].count(line) != 1:
                raise SystemExit(f"{q['id']}: an evidence line does not occur exactly once in its extracted text")
            start = texts[q['doc']].index(line)
            found.append((start, start + len(line)))
        spans[q['id']] = found
    return spans


def search(store, queries):
    """Run one search on the isolated store with reranking off; return (hits, seconds). Exit on any failure."""
    env = {key: value for key, value in os.environ.items() if not key.startswith('AGENT_WHISKER_RERANK')}
    env.update(AGENT_WHISKER_HOME=str(store), AGENT_WHISKER_RERANK='off')
    command = ['node', str(CLI), 'search', '--limit', str(LIMIT), '--json', '--no-rerank', '--cwd', str(Path.home()),
               '--', *queries]
    started = time.monotonic()
    try:
        result = subprocess.run(command, env=env, capture_output=True, timeout=SEARCH_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired as error:
        raise SystemExit(f'agent-whisker search timed out after {SEARCH_TIMEOUT_SECONDS} s') from error
    seconds = time.monotonic() - started
    if result.returncode != 0:
        raise SystemExit(f'agent-whisker search exited {result.returncode}: '
                         f'{result.stderr.decode("utf-8", errors="replace").strip()}')
    try:
        payload = json.loads(result.stdout)
    except (ValueError, UnicodeDecodeError) as error:
        raise SystemExit(f'agent-whisker search returned invalid JSON: {error}') from error
    if not isinstance(payload, dict) or not isinstance(payload.get('hits'), list):
        raise SystemExit('agent-whisker search returned an invalid result: expected an object with a hits array')
    rerank = payload.get('rerank')
    if not isinstance(rerank, dict) or rerank.get('applied') is not False:
        raise SystemExit('agent-whisker search did not report rerank.applied = false; candidates must be lexical')
    if payload.get('stale') is not False:
        raise SystemExit('agent-whisker search reported a stale index: catch the isolated store up first')
    if payload.get('dropped') != 0:
        raise SystemExit('agent-whisker search dropped unreadable chunks: the pool would be incomplete')
    for i, hit in enumerate(payload['hits']):
        if (not isinstance(hit, dict) or not isinstance(hit.get('source'), str) or not isinstance(hit.get('tier'), str)
                or type(hit.get('start')) is not int or type(hit.get('end')) is not int
                or not isinstance(hit.get('text'), str) or not isinstance(hit.get('title'), str)
                or not isinstance(hit.get('headings'), list)
                or not all(isinstance(heading, str) for heading in hit['headings'])):
            raise SystemExit(f'agent-whisker search returned an invalid hit at index {i}')
    return payload['hits'], seconds


def label(hit, source, spans, evidence):
    """Return (strict, any) for one hit; any includes strict, as in rerank_eval.py."""
    strict = hit['source'] == source and any(hit['start'] < end and start < hit['end'] for start, end in spans)
    return strict, strict or any(e['contains'] in hit['text'] for e in evidence)


def lexical_hits(pools, field, by_rank=False):
    """Count questions whose first candidate with row[field] true is within 3, 8 and the pool.

    Positions are places in the deduplicated list, or the original search ranks when by_rank is true.
    """
    firsts = [min((row['rank'] if by_rank else i for i, row in enumerate(rows, 1) if row[field]), default=None)
              for rows in pools]
    return {'top3': sum(1 for r in firsts if r is not None and r <= 3),
            'top8': sum(1 for r in firsts if r is not None and r <= 8),
            'pool': sum(1 for r in firsts if r is not None)}


def write_private(path, lines):
    """Create path with mode 0600 (never overwriting) and write the given text lines."""
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w', encoding='utf-8') as out:
        for line in lines:
            out.write(line + '\n')


def commit():
    """Return this checkout's HEAD commit, or None when git cannot tell."""
    try:
        result = subprocess.run(['git', '-C', str(REPO), 'rev-parse', 'HEAD'], capture_output=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    return result.stdout.decode('utf-8', errors='replace').strip() or None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('eval_dir', type=Path, help='prepare.py work directory')
    parser.add_argument('out_dir', type=Path, help='new directory outside the checkout')
    parser.add_argument('--store', type=Path, required=True, help='isolated store (AGENT_WHISKER_HOME) to search')
    parser.add_argument('--mode', choices=sorted(MODES), required=True, help='which query fields to search with')
    args = parser.parse_args(argv)
    store = check_store(args.store)
    out = check_output(args.out_dir)
    with open(args.eval_dir / 'manifest.json', encoding='utf-8') as manifest_file:
        manifest = {m['n']: m for m in json.load(manifest_file)}
    with open(args.eval_dir / 'questions.jsonl', encoding='utf-8') as lines:
        questions = [json.loads(line) for line in lines]
    spans = evidence_spans(args.eval_dir, manifest, questions)

    candidates, pools, unanswerable, seconds, per_question = [], [], [], [], []
    for q in questions:
        hits, elapsed = search(store, MODES[args.mode](q))
        seconds.append(elapsed)
        source = manifest[q['doc']]['source']
        seen, rows = set(), []
        for rank, hit in enumerate(hits, 1):
            key = hashlib.sha256(hit['text'].encode()).hexdigest()
            if key in seen:
                continue
            seen.add(key)
            strict, positive = label(hit, source, spans[q['id']], q['evidence'])
            rows.append({'id': q['id'], 'kind': q['kind'], 'mode': args.mode, 'rank': rank, 'key': key,
                         'docId': hit.get('docId'), 'tier': hit['tier'], 'source': hit['source'],
                         'start': hit['start'], 'end': hit['end'], 'title': hit['title'], 'headings': hit['headings'],
                         'text': hit['text'], 'strict': strict, 'any': positive})
        candidates += rows
        per_question.append(rows)
        pools.append({'id': q['id'], 'kind': q['kind'], 'mode': args.mode, 'zh': q['zh'], 'agent': q['agent'],
                      'hits': len(hits), 'candidates': len(rows), 'duplicates': len(hits) - len(rows),
                      'strict': sum(r['strict'] for r in rows), 'any': sum(r['any'] for r in rows)})
        keys = [r['key'] for r in rows if not r['any']]
        unanswerable.append({'id': q['id'], 'kind': q['kind'], 'mode': args.mode, 'keys': keys,
                             'candidates': len(keys), 'refilled': 0})

    sizes = [p['candidates'] for p in pools]
    empty = [u['candidates'] for u in unanswerable]
    summary = {
        'questions': len(questions), 'hits': sum(p['hits'] for p in pools), 'candidates': len(candidates),
        'duplicates': sum(p['duplicates'] for p in pools),
        'candidates_per_question': {'mean': statistics.fmean(sizes) if sizes else 0, 'min': min(sizes, default=0),
                                    'max': max(sizes, default=0)},
        'positives_any': sum(p['any'] for p in pools), 'positives_strict': sum(p['strict'] for p in pools),
        'no_positive_questions': sum(1 for p in pools if p['any'] == 0),
        'no_strict_questions': sum(1 for p in pools if p['strict'] == 0),
        'lexical_any': lexical_hits(per_question, 'any'),
        'lexical_strict': lexical_hits(per_question, 'strict'),
        'lexical_any_by_rank': lexical_hits(per_question, 'any', by_rank=True),
        'unanswerable_candidates': {'min': min(empty, default=0), 'max': max(empty, default=0),
                                    'mean': statistics.fmean(empty) if empty else 0},
        'search_seconds': {'total': round(sum(seconds), 3), 'mean': round(statistics.fmean(seconds), 3)
                           if seconds else 0, 'max': round(max(seconds, default=0), 3)},
    }
    meta = {'mode': args.mode, 'limit': LIMIT, 'refilled': 0,
            'refill_note': 'agent-whisker search returns at most 50 hits (SEARCH_MAX_LIMIT), so nothing past rank 50 '
                           'exists to refill the unanswerable pools from',
            'labels': {'strict': 'same source and byte overlap with an evidence line',
                       'any': 'strict, or the text contains an evidence line verbatim'},
            'commit': commit(), 'summary': summary}

    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    write_private(out / 'candidates.jsonl', (json.dumps(row, ensure_ascii=False) for row in candidates))
    write_private(out / 'pools.jsonl', (json.dumps(row, ensure_ascii=False) for row in pools))
    write_private(out / 'unanswerable.jsonl', (json.dumps(row, ensure_ascii=False) for row in unanswerable))
    write_private(out / 'freeze.json', [json.dumps(meta, ensure_ascii=False, indent=1)])

    s = summary
    print(f"mode {args.mode}: questions {s['questions']}; hits {s['hits']}; candidates {s['candidates']} "
          f"(duplicates removed {s['duplicates']}); per question mean {s['candidates_per_question']['mean']:.2f}, "
          f"min {s['candidates_per_question']['min']}, max {s['candidates_per_question']['max']}")
    print(f"positives: any {s['positives_any']}, strict {s['positives_strict']}; questions without a positive: "
          f"any {s['no_positive_questions']}, strict {s['no_strict_questions']}")
    for name in ('lexical_any', 'lexical_strict', 'lexical_any_by_rank'):
        print(f"{name}: top3 {s[name]['top3']}, top8 {s[name]['top8']}, pool {s[name]['pool']}")
    print(f"unanswerable pools: candidates min {s['unanswerable_candidates']['min']}, max "
          f"{s['unanswerable_candidates']['max']}, mean {s['unanswerable_candidates']['mean']:.2f}; refilled 0")
    print(f"search seconds: total {s['search_seconds']['total']}, mean {s['search_seconds']['mean']}, "
          f"max {s['search_seconds']['max']}")


if __name__ == '__main__':
    main()
