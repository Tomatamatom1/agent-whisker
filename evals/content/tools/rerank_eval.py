# Reranking experiment: retrieve 50 candidates with each question's own words and agent-written English queries.
# Ask a judge model whether each passage contains the information needed to answer, using the question's own words, in
# the judge gateway's request that core's rerank.ts sends (state and one noul question); compare original order,
# deduplication alone and deduplication plus reranking; record timing and tokens. Only open-tier passages are sent, as
# core's reranker and score_candidates.py send them; a passage of any other tier is not scored and keeps its slot.
# Usage: EVAL_SCORE_URL=<endpoint> EVAL_SCORE_MODEL=<model> [EVAL_SCORE_KEY=<bearer key>] \
#            python3 -I rerank_eval.py <eval-directory> <output-json> [--max N]
# There is no default endpoint or model: without both the run stops before the first search.
import json, os, subprocess, sys, hashlib, time, urllib.request, collections
from concurrent.futures import ThreadPoolExecutor
E, out = sys.argv[1], sys.argv[2]
maxq = int(sys.argv[sys.argv.index('--max') + 1]) if '--max' in sys.argv else 10**9
URL, MODEL, KEY = (os.environ.get(name) for name in ('EVAL_SCORE_URL', 'EVAL_SCORE_MODEL', 'EVAL_SCORE_KEY'))
if not (URL and MODEL):
    sys.exit('set EVAL_SCORE_URL (the judge endpoint) and EVAL_SCORE_MODEL; EVAL_SCORE_KEY may hold a bearer key')
manifest = {m['n']: m for m in json.load(open(os.path.join(E, 'manifest.json'), encoding='utf-8'))}
qs = [json.loads(l) for l in open(os.path.join(E, 'questions.jsonl'), encoding='utf-8')][:maxq]
texts = {}
def spans(q):
    n = q['doc']
    if n not in texts: texts[n] = open(os.path.join(E, 'texts', manifest[n]['text']), encoding='utf-8').read().encode()
    return [(a, a + len(e['contains'].encode())) for e in q['evidence'] for a in [texts[n].find(e['contains'].encode())] if a >= 0]
def search(queries):
    r = subprocess.run([os.path.expanduser('~/.local/bin/agent-whisker'), 'search', *queries, '--limit', '50', '--json', '--no-rerank', '--cwd', os.path.expanduser('~')], capture_output=True, timeout=60)
    if r.returncode != 0:
        raise SystemExit(f'agent-whisker search exited {r.returncode}: {r.stderr.decode("utf-8", errors="replace").strip()}')
    try:
        result = json.loads(r.stdout)
    except (ValueError, UnicodeDecodeError) as error:
        raise SystemExit(f'agent-whisker search returned invalid JSON: {error}') from error
    if not isinstance(result, dict) or not isinstance(result.get('hits'), list):
        raise SystemExit('agent-whisker search returned invalid result: expected an object with a hits array')
    for i, hit in enumerate(result['hits']):
        if (not isinstance(hit, dict) or not isinstance(hit.get('source'), str) or not isinstance(hit.get('tier'), str)
                or type(hit.get('start')) is not int or type(hit.get('end')) is not int
                or not isinstance(hit.get('text'), str) or not isinstance(hit.get('title', ''), str)
                or not isinstance(hit.get('headings', []), list)
                or not all(isinstance(heading, str) for heading in hit.get('headings', []))):
            raise SystemExit(f'agent-whisker search returned invalid hit at index {i}')
    return result['hits']
def judge_score(query, hit):
    body = {'model': MODEL, 'state': {'query': query, 'document': hit.get('title', ''), 'section': ' > '.join(hit.get('headings') or []), 'passage': hit.get('text', '')},
            'questions': {'a': {'type': 'noul', 'instructions': 'The passage contains the information needed to answer the query'}}}
    headers = {'Content-Type': 'application/json', **({'Authorization': f'Bearer {KEY}'} if KEY else {})}
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers=headers)
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=20) as r: o = json.loads(r.read())
            return o['answers']['a']['noul'], o.get('usage', {}).get('input_tokens', 0), None
        except Exception as e:
            err = str(e)[:80]; time.sleep(1 + attempt)
    return None, 0, err
def first_hit(hits, src, sp, ev=None):
        # With ev, allow any document block containing the exact evidence line, such as another compilation of the same standard.
    for i, h in enumerate(hits, 1):
        if h.get('source') == src and any(h['start'] < b and a < h['end'] for a, b in sp): return i
        if ev and any(c in h.get('text', '') for c in ev): return i
    return None
rows = []; errors = collections.Counter(); tokens = 0
pool = ThreadPoolExecutor(8)
for q in qs:
    src = manifest[q['doc']]['source']; sp = spans(q)
    hits = search([q['zh']] + q['agent'])
    seen = set(); uniq = []
    for h in hits:
        k = hashlib.sha1(h.get('text', '').encode()).hexdigest()
        if k not in seen: seen.add(k); uniq.append(h)
    sent = [i for i, h in enumerate(uniq) if h['tier'] == 'open']
    t = time.time()
    scored = [(None, 0, None)] * len(uniq)
    for i, s in zip(sent, pool.map(lambda i: judge_score(q['zh'], uniq[i]), sent)): scored[i] = s
    dt = time.time() - t
    for p, tok, err in scored:
        tokens += tok
        if err: errors[err] += 1
    # Open passages are reordered within the slots they held; the others stay where the search put them, as in core.
    order = list(range(len(uniq)))
    for slot, i in zip(sent, sorted(sent, key=lambda i: -(scored[i][0] if scored[i][0] is not None else -1))): order[slot] = i
    reranked = [uniq[i] for i in order]; probs = [scored[i][0] for i in order]
    r_re = first_hit(reranked, src, sp)
    ev = [e['contains'] for e in q['evidence']]
    rows.append({'id': q['id'], 'kind': q['kind'], 'group': manifest[q['doc']]['group'].split('/')[0], 'cands': len(hits), 'uniq': len(uniq),
                 'base': first_hit(hits, src, sp), 'dedup': first_hit(uniq, src, sp), 'rerank': r_re,
                 'base_any': first_hit(hits, src, sp, ev), 'dedup_any': first_hit(uniq, src, sp, ev), 'rerank_any': first_hit(reranked, src, sp, ev),
                 'p_hit': (lambda r_: probs[r_ - 1] if r_ else None)(first_hit(reranked, src, sp, ev)), 'n_ge_05': sum(1 for p in probs if p is not None and p >= 0.5), 'n_ge_08': sum(1 for p in probs if p is not None and p >= 0.8),
                 'p_top': probs[0] if probs else None, 'secs': round(dt, 2)})
    json.dump(rows, open(out, 'w'), ensure_ascii=False)
pool.shutdown()
n = len(rows)
print(f'questions {n}; judge input tokens {tokens}; errors {dict(errors)}; rerank secs per question avg {sum(r["secs"] for r in rows)/n:.2f} (8 at a time); candidates avg {sum(r["cands"] for r in rows)/n:.1f}, after dedupe {sum(r["uniq"] for r in rows)/n:.1f}')
print(f'{"order":10s} {"r@1":>6s} {"r@3":>6s} {"r@8":>6s} {"r@50":>6s} {"mrr@8":>6s}')
for name in ('base', 'dedup', 'rerank', 'base_any', 'dedup_any', 'rerank_any'):
    rk = [r[name] for r in rows]; f = lambda k: sum(1 for x in rk if x and x <= k) / n
    print(f'{name:10s} {f(1):6.3f} {f(3):6.3f} {f(8):6.3f} {f(50):6.3f} {sum(1/x for x in rk if x and x <= 8)/n:6.3f}')
print('rerank by kind and by group (lenient):'); g = collections.defaultdict(list)
for r in rows: g[r['kind']].append(r); g['~' + r['group']].append(r)
for k, v in sorted(g.items()):
    f = lambda name, kk: sum(1 for r in v if r[name] and r[name] <= kk) / len(v)
    print(f'  {k:11s} n={len(v):3d}  r@1 {f("base_any",1):.3f} -> {f("rerank_any",1):.3f}   r@3 {f("base_any",3):.3f} -> {f("rerank_any",3):.3f}   r@8 {f("base_any",8):.3f} -> {f("rerank_any",8):.3f}')
for tau, key in ((0.5, 'n_ge_05'), (0.8, 'n_ge_08')):
    kept = sum(1 for r in rows if r['rerank_any'] and r['p_hit'] is not None and r['p_hit'] >= tau and r['rerank_any'] <= 8) / n
    print(f'threshold {tau}: passages kept per question avg {sum(r[key] for r in rows)/n:.1f}; questions whose evidence is kept and in the top 8: {kept:.3f}')
