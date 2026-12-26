# Baseline for project-start exploration: search installed agent-whisker with each question's English queries.
# Measure top-k gold-document coverage, document spread and bytes, plus recognition from read-only catalog titles.
# Usage: python3 -I evals/content/tools/explore_eval.py <output-json>
# Read private EVAL_CONTENT_DATA/explore.jsonl and explore_gold.jsonl. Use only read-only catalog/search commands.
# joint sends all queries together, taking 8/20 hits; each combines each query's top eight, as seen across agent calls.
# doc keeps the first block per document from joint's top 50, then takes 8/20 documents to assess document-grouped output.
# Gold coverage includes the document or any same copy; spread deduplicates by version (byte-identical copies count once).
# Footprint metrics add source concentration and duplicate-text bytes; each counts all returned blocks without changing coverage.
# EVAL_NAV_PATTERN (a Python regular expression searched in each hit's source label) names the library's navigation
# files, whose result slots are counted apart; it defaults to README.md files.
import json, os, subprocess, sys, collections, re
out = sys.argv[1]
HERE = os.environ.get('EVAL_CONTENT_DATA') or sys.exit('set EVAL_CONTENT_DATA to the absolute path of your evaluation data directory (the one holding explore.jsonl and explore_gold.jsonl)')
AS = os.path.expanduser('~/.local/bin/agent-whisker'); HOME = os.path.expanduser('~')
qs = [json.loads(l) for l in open(os.path.join(HERE, 'explore.jsonl'), encoding='utf-8')]
gold = {g['id']: g for g in (json.loads(l) for l in open(os.path.join(HERE, 'explore_gold.jsonl'), encoding='utf-8'))}

def run(args):
    r = subprocess.run([AS, *args, '--json', '--cwd', HOME], capture_output=True, timeout=60)
    if r.returncode != 0:
        raise SystemExit(f'agent-whisker {args[0]} exited {r.returncode}: {r.stderr.decode("utf-8", errors="replace").strip()}')
    try:
        return json.loads(r.stdout)
    except (ValueError, UnicodeDecodeError) as error:
        raise SystemExit(f'agent-whisker {args[0]} returned invalid JSON: {error}') from error

def catalog():
    docs, after = [], None
    for _ in range(50):  # At most 50 pages of 200: a bound on the loop, not on the library.
        d = run(['catalog', '--limit', '200'] + (['--after', after] if after else []))
        docs += d['documents']; after = d.get('next')
        if not after: break
    return docs

def search(queries, limit):
    result = run(['search', *queries, '--limit', str(limit)])
    if not isinstance(result, dict) or not isinstance(result.get('hits'), list):
        raise SystemExit('agent-whisker search returned invalid result: expected an object with a hits array')
    for i, hit in enumerate(result['hits']):
        if (not isinstance(hit, dict) or any(not isinstance(hit.get(field), str)
                for field in ('source', 'version', 'docId', 'text')) or type(hit.get('start')) is not int):
            raise SystemExit(f'agent-whisker search returned invalid hit at index {i}')
    return result['hits']

def footprint(hits):
    """Measure the largest source share and duplicate UTF-8 bytes in blocks entering context; both are zero for no hits."""
    srcs = collections.Counter(h['source'] for h in hits)
    seen = set(); duplicate_bytes = 0
    for h in hits:
        if h['text'] in seen: duplicate_bytes += len(h['text'].encode())
        seen.add(h['text'])
    return {'top_source_share': max(srcs.values(), default=0) / len(hits) if hits else 0,
            'dup_bytes': duplicate_bytes}

# Navigation files (contents, README, indexes) are not gold; count their occupied result slots separately.
NAV = re.compile(os.environ.get('EVAL_NAV_PATTERN') or r'(^|/)README\.md$')
STOP = set('the and for with from into what when which how does that this are not use using model models data based large language llm llms'.split())

def words(s):
    return {w for w in re.findall(r'[a-z0-9]+', s.lower().replace('_', ' ')) if len(w) >= 4 and w not in STOP}

def score(hits, g):
    """Measure gold coverage by tier, document spread, bytes, navigation hits and mean blocks per covered gold document."""
    srcs = collections.Counter(h['source'] for h in hits)
    res = {'hits': len(hits), 'docs': len({h['version'] for h in hits}), 'bytes': sum(len(h.get('text', '').encode()) for h in hits),
           'nav': sum(1 for h in hits if NAV.search(h['source']))}
    res.update(footprint(hits))
    gold_hits = 0
    for tier in ('core', 'related'):
        ds = [d for d in g['docs'] if d['tier'] == tier]; got = 0
        for d in ds:
            n = sum(srcs[s] for s in [d['source']] + d.get('same', []))
            if n: got += 1; gold_hits += n
        res[tier] = (got, len(ds))
    covered = res['core'][0] + res['related'][0]
    res['gold_hits'] = gold_hits
    res['chunks_per_gold_doc'] = round(gold_hits / covered, 2) if covered else None
    res['near'] = sum(1 for h in hits if h['source'] in g['near_miss'])
    return res

cat = catalog()
title_of = {d['source']: d['title'] for d in cat}
cat_bytes = len('\n'.join(f"{d['title']}\t{d['source']}" for d in cat).encode())
rows = []
for q in qs:
    g = gold[q['id']]
    j50 = search(q['agent'], 50); j20 = j50[:20]
    # Keep the first block per document in the top 50 to simulate listing documents before reading within them.
    folded, seen = [], set()
    for h in j50:
        if h['version'] not in seen: seen.add(h['version']); folded.append(h)
    each = [h for a in q['agent'] for h in search([a], 8)]
    each_u = list({(h['docId'], h['start']): h for h in each}.values())  # Count the same block once across searches.
    r = {'id': q['id'], 'type': q['type'], 'joint8': score(j20[:8], g), 'joint20': score(j20, g), 'each8': score(each_u, g),
         'doc8': score(folded[:8], g), 'doc20': score(folded[:20], g)}
    r['each8']['bytes'] = sum(len(h.get('text', '').encode()) for h in each)  # Repeated blocks also enter context.
    r['each8'].update(footprint(each))
    # Compare gold title-recognition tiers (annotated how) with mechanical title/query content-word overlap.
    qw = set().union(*(words(a) for a in q['agent']))
    for tier in ('core', 'related'):
        ds = [d for d in g['docs'] if d['tier'] == tier]
        r['title_' + tier] = (sum(1 for d in ds if d['how'] == 'title'), len(ds))
        r['match_' + tier] = (sum(1 for d in ds if any(qw & words(title_of.get(s, '') + ' ' + s.rsplit('/', 1)[-1]) for s in [d['source']] + d.get('same', []))), len(ds))
    r['match_all'] = sum(1 for d in cat if qw & words(d['title'] + ' ' + d['source'].rsplit('/', 1)[-1]))
    first = next((i for i, h in enumerate(j20, 1) if any(h['source'] in [d['source']] + d.get('same', []) for d in g['docs'] if d['tier'] == 'core')), None)
    r['first_core_rank'] = first
    rows.append(r)
json.dump({'catalog_docs': len(cat), 'catalog_bytes': cat_bytes, 'rows': rows}, open(out, 'w'), ensure_ascii=False, indent=1)

def tot(rs, f):
    got = sum(f(r)[0] for r in rs); n = sum(f(r)[1] for r in rs); return f'{got}/{n} ({got / n:.2f})' if n else '-'
def avg(rs, f):
    v = [f(r) for r in rs if f(r) is not None]; return f'{sum(v) / len(v):.1f}' if v else '-'

ans = [r for r in rows if r['type'] != 'none']; none = [r for r in rows if r['type'] == 'none']
print(f'catalog: {len(cat)} documents, titles+paths {cat_bytes} bytes')
print(f'\nanswerable questions: {len(ans)} ({sum(r["type"] == "collect" for r in ans)} collect, {sum(r["type"] == "find" for r in ans)} find)')
print(f'{"mode":8s} {"core":>16s} {"related":>16s} {"docs":>5s} {"gold/hit":>8s} {"chunks/doc":>10s} {"nav":>4s} {"bytes":>7s}')
for m in ('joint8', 'joint20', 'each8', 'doc8', 'doc20'):
    print(f'{m:8s} {tot(ans, lambda r: r[m]["core"]):>16s} {tot(ans, lambda r: r[m]["related"]):>16s} {avg(ans, lambda r: r[m]["docs"]):>5s} '
          f'{sum(r[m]["gold_hits"] for r in ans) / max(1, sum(r[m]["hits"] for r in ans)):8.2f} {avg(ans, lambda r: r[m]["chunks_per_gold_doc"]):>10s} '
          f'{avg(ans, lambda r: r[m]["nav"]):>4s} {avg(ans, lambda r: r[m]["bytes"]):>7s}')
print('\ncontext footprint by mode (all questions); per-row means')
print(f'{"mode":8s} {"hits":>8s} {"docs":>8s} {"bytes":>10s} {"core":>16s} {"top-src":>9s} {"dup-bytes":>10s}')
for m in ('joint8', 'joint20', 'each8', 'doc8', 'doc20'):
    share = sum(r[m]['top_source_share'] for r in rows) / len(rows) if rows else 0
    print(f'{m:8s} {avg(rows, lambda r: r[m]["hits"]):>8s} {avg(rows, lambda r: r[m]["docs"]):>8s} '
          f'{avg(rows, lambda r: r[m]["bytes"]):>10s} {tot(rows, lambda r: r[m]["core"]):>16s} '
          f'{share:9.3f} {avg(rows, lambda r: r[m]["dup_bytes"]):>10s}')
print(f'\ntitles (how the gold was found): core {tot(ans, lambda r: r["title_core"])}, related {tot(ans, lambda r: r["title_related"])}')
print(f'titles sharing a word with the queries: core {tot(ans, lambda r: r["match_core"])}, related {tot(ans, lambda r: r["match_related"])}; '
      f'catalog entries matched per question avg {avg(ans, lambda r: r["match_all"])}')
print(f'\n{"id":4s} {"type":7s} {"core@8":>7s} {"core@20":>7s} {"each":>7s} {"rel@20":>7s} {"docs20":>6s} {"1st":>4s} {"title":>6s}')
for r in ans:
    c = lambda k: f'{r[k]["core"][0]}/{r[k]["core"][1]}'
    print(f'{r["id"]:4s} {r["type"]:7s} {c("joint8"):>7s} {c("joint20"):>7s} {c("each8"):>7s} {r["joint20"]["related"][0]:>3d}/{r["joint20"]["related"][1]:<3d} '
          f'{r["joint20"]["docs"]:6d} {str(r["first_core_rank"]):>4s} {r["title_core"][0]}/{r["title_core"][1]:<4d}')
print(f'\nno-answer questions: {len(none)}')
for r in none:
    print(f'{r["id"]}: joint20 {r["joint20"]["hits"]} hits from {r["joint20"]["docs"]} docs, {r["joint20"]["bytes"]} bytes, near-miss hits {r["joint20"]["near"]}; '
          f'each8 {r["each8"]["hits"]} hits, {r["each8"]["bytes"]} bytes; catalog entries sharing a query word {r["match_all"]}')
