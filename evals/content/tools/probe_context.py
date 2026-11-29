"""Retest retrieval sensitivity to query wording and evidence criteria.
Call only the local CLI, using only the explicitly specified temporary store.

python3 -I probe_context.py <prepare.py-work-directory> <temporary-store> [--rows <output.jsonl>]
Sample every ninth question by ID. Write a second keyword set using only the Chinese question,
and fix it before the first search. Read these blind queries from probe_blind.json in the private
EVAL_CONTENT_DATA directory: {question-id: [query, ...]}.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys


BLIND = json.loads((Path(os.environ.get('EVAL_CONTENT_DATA') or sys.exit('set EVAL_CONTENT_DATA')) / 'probe_blind.json').read_text())
DEPTHS = (1, 3, 8, 20, 50)


def measure(hits, source, spans):
    """Measure legacy hits, literal matches and all evidence in the specified document; the last allows multiple blocks."""
    seen = set()
    ranks = dict.fromkeys(('legacy', 'literal', 'source_all'))
    for rank, hit in enumerate(hits, 1):
        same = hit['source'] == source
        intersects = any(hit['start'] < end and start < hit['end'] for _, start, end in spans)
        literal = any(text in hit['text'] for text, _, _ in spans)
        if same:
            seen.update(i for i, (text, _, _) in enumerate(spans) if text in hit['text'])
        if ranks['legacy'] is None and (same and intersects or literal):
            ranks['legacy'] = rank
        if ranks['literal'] is None and literal:
            ranks['literal'] = rank
        if ranks['source_all'] is None and len(seen) == len(spans):
            ranks['source_all'] = rank
    return ranks


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('work', type=Path)
    parser.add_argument('store', type=Path)
    parser.add_argument('--rows', type=Path)
    parser.add_argument('--candidates', type=Path,
                        help='write the deduplicated candidates of the blind questions here, for probe_rankers.py')
    args = parser.parse_args()
    store = args.store.resolve()
    if store == (Path.home() / '.agent-whisker').resolve() or not (store / 'truth/journal.db').is_file():
        parser.error('initialize a temporary store with AGENT_WHISKER_HOME and ingest into it first')
    env = {**os.environ, 'AGENT_WHISKER_HOME': str(store), 'AGENT_WHISKER_RERANK': 'off',
           'AGENT_WHISKER_KEYSTORE': f'file:{store.parent / "keys"}'}
    manifest = {m['n']: m for m in json.loads((args.work / 'manifest.json').read_text())}
    questions = [json.loads(line) for line in (args.work / 'questions.jsonl').read_text().splitlines()]
    rows = []
    candidates = []
    for q in questions:
        m = manifest[q['doc']]
        raw = (args.work / 'texts' / m['text']).read_bytes()
        spans = []
        for e in q['evidence']:
            text = e['contains']
            encoded = text.encode()
            if raw.count(encoded) != 1:
                raise ValueError(f"{q['id']}: an evidence line does not occur exactly once in its text")
            start = raw.index(encoded)
            spans.append((text, start, start + len(encoded)))
        modes = {'written': q['agent']}
        if q['id'] in BLIND:
            modes['blind'] = BLIND[q['id']]
        for mode, keywords in modes.items():
            cmd = [str(Path.home() / '.local/bin/agent-whisker'), 'search', q['zh'], *keywords,
                   '--limit', '50', '--cwd', str(Path.home()), '--json']
            result = subprocess.run(cmd, env=env, capture_output=True, check=True, timeout=25)
            result = json.loads(result.stdout)
            if result['stale'] or result['dropped']:
                raise RuntimeError(f"{q['id']}: the index was stale or dropped chunks in this search")
            if mode == 'blind' and args.candidates:
                seen = set()
                hits = []
                for hit in result['hits']:
                    if hit['text'] in seen:
                        continue
                    seen.add(hit['text'])
                    hits.append(hit)
                candidates.append({'id': q['id'], 'question': q['zh'], 'source': m['source'],
                                   'spans': spans, 'hits': hits})
            ranks = measure(result['hits'], m['source'], spans)
            rows.append({'id': q['id'], 'mode': mode, 'evidence_count': len(spans), **ranks})
    if args.candidates:
        with args.candidates.open('x') as out:
            json.dump(candidates, out, ensure_ascii=False)
    if args.rows:
        with args.rows.open('x') as out:
            for row in rows:
                print(json.dumps(row), file=out)
    print('group questions rule', *DEPTHS)
    for label, group in [('all', [r for r in rows if r['mode'] == 'written']),
                         ('two-evidence', [r for r in rows if r['mode'] == 'written' and r['evidence_count'] == 2]),
                         ('paired-written', [r for r in rows if r['mode'] == 'written' and r['id'] in BLIND]),
                         ('paired-blind', [r for r in rows if r['mode'] == 'blind'])]:
        for metric in ('legacy', 'literal', 'source_all'):
            print(label, len(group), metric, *(sum(r[metric] is not None and r[metric] <= k for r in group) for k in DEPTHS))


if __name__ == '__main__':
    main()
