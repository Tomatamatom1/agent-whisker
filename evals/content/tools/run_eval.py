# Evaluate real corpus retrieval with installed agent-whisker, searching each question's query variants.
# A hit must come from the evidence document and its byte range must cover the evidence line.
# Also score by original-file hash and measure top-eight context size; useful bytes proxy evidence coverage, not correctness.
# Read only the specified store's state snapshot; identical text does not imply identical original files.
# Usage and options: ../README.md.
import argparse, json, os, subprocess, collections, hashlib, time, sqlite3
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument('eval_dir')
parser.add_argument('output')
parser.add_argument('--state-db', required=True, help='derived/state.db of the searched store (read-only)')
parser.add_argument('--limit', type=int, choices=range(1, 51), default=50, metavar='1–50')
parser.add_argument('--reserve-per-query', type=int, choices=range(51), metavar='0–50',
                    help='compare a reserved-slot size, including 0 as the no-reservation control; disables reranking')
parser.add_argument('--checkout-cli', action='store_true', help='run this checkout’s CLI via node, not the installed CLI')
args = parser.parse_args()
E, out = args.eval_dir, args.output
cli = ['node', str(Path(__file__).resolve().parents[3] / 'packages/cli/src/main.ts')] if args.checkout_cli else [
    os.path.expanduser('~/.local/bin/agent-whisker')]
search_options = ['--limit', str(args.limit), '--json', '--cwd', os.path.expanduser('~')]
if args.reserve_per_query is not None:
    search_options += ['--eval-reserve-per-query', str(args.reserve_per_query), '--no-rerank']
hashes = None
def load_hashes():
    """Read every live document's original-file hashes from --state-db, read-only.

    Called after the first search, not before: right after an ingest the state may not yet hold the last document
    ingested, and a search brings it up to date.
    """
    try:
        state = Path(args.state_db).resolve()
        with sqlite3.connect(state.as_uri() + '?mode=ro', uri=True) as db:
            versions = db.execute('''SELECT d.source, v.source_hash FROM documents d JOIN versions v
                ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id
                AND v.version = d.current_version WHERE d.deleted = 0''').fetchall()
    except sqlite3.Error as error:
        raise SystemExit(f'cannot load original-file hashes: {error}') from error
    found = collections.defaultdict(set)
    for source, digest in versions:
        found[source].add(digest)
    return found
def source_hash(source):
    values = hashes.get(source, set())
    if len(values) != 1:
        raise SystemExit(f'original-file hash missing or ambiguous for source {source!r}; use a stable matching store')
    return next(iter(values))
manifest = {m['n']: m for m in json.load(open(os.path.join(E, 'manifest.json'), encoding='utf-8'))}
qs = [json.loads(l) for l in open(os.path.join(E, 'questions.jsonl'), encoding='utf-8')]
texts = {}
def spans(q):
    n = q['doc']
    if n not in texts: texts[n] = open(os.path.join(E, 'texts', manifest[n]['text']), encoding='utf-8').read().encode()
    res = []
    for e in q['evidence']:
        c = e['contains'].encode(); a = texts[n].find(c)
        if a >= 0: res.append((a, a + len(c)))
    return res
def search(queries):
    t = time.time()
    r = subprocess.run([*cli, 'search', *search_options, '--', *queries], capture_output=True, timeout=60)
    dt = time.time() - t
    if r.returncode != 0:
        raise SystemExit(f'agent-whisker search exited {r.returncode}: {r.stderr.decode("utf-8", errors="replace").strip()}')
    try:
        result = json.loads(r.stdout)
    except (ValueError, UnicodeDecodeError) as error:
        raise SystemExit(f'agent-whisker search returned invalid JSON: {error}') from error
    if not isinstance(result, dict) or not isinstance(result.get('hits'), list):
        raise SystemExit('agent-whisker search returned invalid result: expected an object with a hits array')
    for i, hit in enumerate(result['hits']):
        if (not isinstance(hit, dict) or not isinstance(hit.get('source'), str)
                or type(hit.get('start')) is not int or type(hit.get('end')) is not int
                or not isinstance(hit.get('text'), str) or not isinstance(hit.get('title', ''), str)
                or not isinstance(hit.get('headings', []), list)
                or not all(isinstance(heading, str) for heading in hit.get('headings', []))):
            raise SystemExit(f'agent-whisker search returned invalid hit at index {i}')
        if (not isinstance(hit.get('also', []), list) or any(
                not isinstance(copy, dict) or not isinstance(copy.get('source'), str)
                or not isinstance(copy.get('docId'), str) for copy in hit.get('also', []))):
            raise SystemExit(f'agent-whisker search returned invalid also at index {i}')
    return result['hits'], dt
MODES = {'zh': lambda q: [q['zh']], 'en': lambda q: [q['en']], 'agent': lambda q: q['agent'], 'zh+agent': lambda q: [q['zh']] + q['agent']}
rows = []
for q in qs:
    src = manifest[q['doc']]['source']; sp = spans(q)
    for mode, fn in MODES.items():
        hits, dt = search(fn(q))
        if hashes is None: hashes = load_hashes()
        gold_hash = source_hash(src)
        rank = None; same_doc_rank = None; hash_rank = None
        useful_hits8 = 0; useful_bytes8 = 0
        for i, h in enumerate(hits, 1):
            overlap = any(h['start'] < b and a < h['end'] for a, b in sp)
            equivalent = source_hash(h['source']) == gold_hash
            copies = [source_hash(copy['source']) for copy in h.get('also', [])]
        # also omits copy byte ranges; do not reuse the main block's offsets. Check evidence in returned text instead.
            copy_evidence = gold_hash in copies and any(e['contains'] in h['text'] for e in q['evidence'])
            useful = (equivalent and overlap) or copy_evidence
            if hash_rank is None and useful: hash_rank = i
            if i <= 8 and useful:
                useful_hits8 += 1; useful_bytes8 += len(h['text'].encode())
            if h.get('source') == src:
                if same_doc_rank is None: same_doc_rank = i
                if rank is None and overlap: rank = i
        top8 = hits[:8]
        dup = len(top8) - len({hashlib.sha1(h.get('text', '').encode()).hexdigest() for h in top8})
        sources = collections.Counter(h['source'] for h in top8)
        seen = set(); dup_bytes8 = 0
        for h in top8:
            if h['text'] in seen: dup_bytes8 += len(h['text'].encode())
            seen.add(h['text'])
        bytes8 = sum(len(h['text'].encode()) for h in top8)
        rows.append({'id': q['id'], 'kind': q['kind'], 'group': manifest[q['doc']]['group'].split('/')[0], 'mode': mode, 'rank': rank, 'doc_rank': same_doc_rank, 'hash_rank': hash_rank,
                     'bytes8': bytes8, 'dup8': dup, 'secs': round(dt, 3), 'n': len(hits),
                     'sources8': len(sources), 'hashes8': len({source_hash(h['source']) for h in top8}),
                     'top_source_share8': max(sources.values(), default=0) / len(top8) if top8 else 0,
                     'dup_bytes8': dup_bytes8, 'useful_hits8': useful_hits8, 'useful_bytes8': useful_bytes8,
                     'useful_fraction8': useful_bytes8 / bytes8 if bytes8 else 0})
json.dump(rows, open(out, 'w'), ensure_ascii=False)
def table(keyf, title):
    print(f'\n{title:22s} {"n":>4s} {"r@1":>6s} {"r@3":>6s} {"r@8":>6s} {"r@50":>6s} {"mrr@8":>6s} {"doc@8":>6s} {"hash@1":>7s} {"hash@3":>7s} {"hash@8":>7s} {"hash@50":>7s} {"hmrr@8":>7s}')
    g = collections.defaultdict(list)
    for r in rows: g[keyf(r)].append(r)
    for k in sorted(g):
        v = g[k]; n = len(v); rk = [r['rank'] for r in v]
        f = lambda k_: sum(1 for x in rk if x and x <= k_) / n
        mrr = sum(1 / x for x in rk if x and x <= 8) / n
        d8 = sum(1 for r in v if r['doc_rank'] and r['doc_rank'] <= 8) / n
        hr = [r['hash_rank'] for r in v]
        hf = lambda k_: sum(1 for x in hr if x and x <= k_) / n
        hmrr = sum(1 / x for x in hr if x and x <= 8) / n
        print(f'{str(k):22s} {n:4d} {f(1):6.3f} {f(3):6.3f} {f(8):6.3f} {f(50):6.3f} {mrr:6.3f} {d8:6.3f} {hf(1):7.3f} {hf(3):7.3f} {hf(8):7.3f} {hf(50):7.3f} {hmrr:7.3f}')
table(lambda r: r['mode'], 'by mode')
table(lambda r: (r['mode'], r['kind']) if r['mode'] in ('zh+agent',) else ('~other', ''), 'zh+agent by kind')
table(lambda r: (r['mode'], r['group']) if r['mode'] in ('zh+agent',) else ('~other', ''), 'zh+agent by group')
print('\ncontext footprint by mode (useful = proxy); per-row means')
footprint = [('candidates', 'n'), ('sources8', 'sources8'), ('hashes8', 'hashes8'),
             ('top-src8', 'top_source_share8'), ('dup8', 'dup8'), ('dup-bytes8', 'dup_bytes8'),
             ('body-bytes8', 'bytes8'), ('useful-hits8', 'useful_hits8'),
             ('useful-bytes8', 'useful_bytes8'), ('useful-frac8', 'useful_fraction8')]
print(f'{"mode":12s}' + ''.join(f' {label:>13s}' for label, _ in footprint))
for mode in MODES:
    values = [r for r in rows if r['mode'] == mode]
    print(f'{mode:12s}' + ''.join(f' {sum(r[field] for r in values) / len(values) if values else 0:13.3f}' for _, field in footprint))
z = [r for r in rows if r['mode'] == 'zh+agent']
print(f'\nzh+agent: top-8 text bytes avg {sum(r["bytes8"] for r in z)/len(z):.0f}; duplicate texts in top 8 avg {sum(r["dup8"] for r in z)/len(z):.2f}; search secs avg {sum(r["secs"] for r in z)/len(z):.2f}')
