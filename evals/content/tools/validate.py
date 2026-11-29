# Check questions.jsonl format, category counts and unique evidence occurrences in source text.
# Usage: python3 -I validate.py
import json, os, sys, collections, re
here = os.path.dirname(os.path.abspath(__file__))
manifest = {m['n']: m for m in json.load(open(os.path.join(here, 'manifest.json'), encoding='utf-8'))}
texts = {}
errors = []; kinds = collections.Counter(); per_doc = collections.Counter(); ids = set()
path = os.path.join(here, 'questions.jsonl')
for ln, line in enumerate(open(path, encoding='utf-8'), 1):
    try: q = json.loads(line)
    except Exception as e: errors.append(f'line {ln}: not JSON ({e})'); continue
    def bad(msg): errors.append(f'line {ln} ({q.get("id")}): {msg}')
    if set(q) != {'id', 'doc', 'kind', 'zh', 'en', 'agent', 'evidence'}: bad(f'fields are {sorted(q)}')
    if q.get('id') in ids: bad('duplicate id')
    ids.add(q.get('id'))
    if q.get('doc') not in manifest: bad('doc is not in the manifest'); continue
    if q.get('kind') not in ('prose', 'definition', 'number', 'table', 'formula'): bad('kind')
    zh, en, agent = q.get('zh'), q.get('en'), q.get('agent')
    if not isinstance(zh, str) or not re.search(r'[一-鿿]', zh) or len(zh) < 6: bad('zh must be a Chinese question')
    if not isinstance(en, str) or re.search(r'[一-鿿]', en) or len(en) < 12: bad('en must be an English question')
    if not (isinstance(agent, list) and 2 <= len(agent) <= 3 and all(isinstance(a, str) and 3 <= len(a) <= 80 and not re.search(r'[一-鿿]', a) for a in agent)): bad('agent must be 2-3 short English queries')
    ev = q.get('evidence')
    if not (isinstance(ev, list) and 1 <= len(ev) <= 2): bad('evidence must be 1-2 items'); continue
    n = q['doc']
    if n not in texts: texts[n] = open(os.path.join(here, 'texts', manifest[n]['text']), encoding='utf-8').read()
    for e in ev:
        c = e.get('contains') if isinstance(e, dict) else None
        if not isinstance(c, str) or '\n' in c or '\f' in c or not (30 <= len(c.encode()) <= 200): bad('contains must be one line of 30-200 bytes'); continue
        k = texts[n].count(c)
        if k != 1: bad(f'contains occurs {k} times in {manifest[n]["text"]}')
    kinds[q.get('kind')] += 1; per_doc[n] += 1
print('questions:', len(ids), dict(kinds))
print('docs covered:', len(per_doc), 'of', len(manifest), '; docs with none:', sorted(set(manifest) - set(per_doc)))
print('errors:', len(errors))
for e in errors[:40]: print('  ', e)
sys.exit(1 if errors else 0)
