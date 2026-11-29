"""Score frozen candidates with one model arm and save every score, so thresholds can be tuned without new calls.

python3 -I score_candidates.py <freeze-dir> --name NAME --backend gateway|rerank --query zh|en|agent|both
    [--questions questions.jsonl] [--model MODEL] [--url URL] [--key-env VAR] [--concurrency 8] [--timeout 20]
    [--send --max-calls N]

freeze-dir is a freeze_candidates.py output directory. The default is a dry run: it counts the requests still to send
and estimates their input tokens, and sends nothing. Sending needs --send together with --max-calls N and stops after
N requests. Real sends use the owner's quota and need the owner's approval first.

Resumable: an (id, key) pair that already has a score in <freeze-dir>/scores-NAME.jsonl is never sent again. A failed
call is recorded with its reason and without a score, and the next run retries it. Every row of one file must share
backend, model and query form. Only open-tier passages are sent, as in packages/core/src/rerank.ts. The first request
goes alone; if the backend is unreachable or answers 4xx, the run stops there, as rerank.ts does.

Backends (URL and model from --url/--model or EVAL_SCORE_URL/EVAL_SCORE_MODEL):
  gateway    the judge gateway's request, as rerank.ts sends it byte for byte for one candidate: state {query,
             passages: {p0: {document, section, passage}}} and one noul question p0; reads answers.p0.noul (0 to 1)
             and usage.input_tokens. One candidate per request.
  rerank     {model, query, documents}; reads results[].index and results[].relevance_score (any finite number),
             and usage.input_tokens or usage.total_tokens. One request per question carrying all its open candidates;
             each document is title, section path and passage joined by newlines.
The bearer key is read only from the environment variable named by --key-env (default EVAL_SCORE_KEY), never from an
argument, and is never printed or saved; with no key no Authorization header is sent, as in rerank.ts.
Query forms: zh is the Chinese question; en is the English question; agent is the English keywords joined by '; ';
both is zh, a newline, agent. en needs --questions: the prepare.py questions.jsonl the freeze was made from, whose id,
zh and agent must match pools.jsonl.

Each output row: id, key, score, input_tokens (null when the backend reports none), ms, backend, model, query, call.
A failed row has error instead of score. Rows of one rerank request share call, input_tokens and ms.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import math
import os
from pathlib import Path
import re
import secrets
import sys
import time
import urllib.error
import urllib.request

# Single-candidate noul prompt in packages/core/src/rerank.ts; test_saved_scores.py compares whole request bodies.
JUDGE_QUESTION = 'Passage p0 in state.passages contains the information needed to answer state.query'
# The values of --backend and of a score row's backend; tune_threshold.py reads the same two.
BACKENDS = ('gateway', 'rerank')
NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
# Characters counted as one token each by the estimate: CJK ideographs, kana, Hangul and full-width forms.
WIDE = re.compile('[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\U00020000-\U0003ffff]')
ESTIMATE_METHOD = ('1 token per CJK, kana, Hangul or full-width character plus 1 per 4 other characters of the text '
                   'the model reads (gateway: query, title, section, passage, judge instruction; rerank: query and '
                   'documents); excludes JSON framing, the backend prompt template and retries, so treat it as a '
                   'lower bound')


def read_jsonl(path):
    """Read a JSON-lines file; exit with the line number when a line is not a JSON object."""
    rows = []
    with open(path, encoding='utf-8') as lines:
        for number, line in enumerate(lines, 1):
            try:
                row = json.loads(line)
            except ValueError as error:
                raise SystemExit(f'{path}:{number}: not JSON ({error})') from error
            if not isinstance(row, dict):
                raise SystemExit(f'{path}:{number}: not a JSON object')
            rows.append(row)
    return rows


def load_freeze(directory):
    """Return (candidates in file order, {question id: pool row}) from a freeze directory; exit on a bad shape."""
    pools = {}
    for row in read_jsonl(directory / 'pools.jsonl'):
        if not isinstance(row.get('id'), str) or not isinstance(row.get('zh'), str) or not (
                isinstance(row.get('agent'), list) and all(isinstance(a, str) for a in row['agent'])):
            raise SystemExit('pools.jsonl: every row needs id, zh and agent')
        pools[row['id']] = row
    candidates = read_jsonl(directory / 'candidates.jsonl')
    for row in candidates:
        if (row.get('id') not in pools or not isinstance(row.get('key'), str) or not isinstance(row.get('tier'), str)
                or not isinstance(row.get('title'), str) or not isinstance(row.get('text'), str)
                or not isinstance(row.get('headings'), list)):
            raise SystemExit('candidates.jsonl: every row needs a known id, key, tier, title, headings and text')
    return candidates, pools


def add_english(pools, path):
    """Copy each question's en from a prepare.py questions.jsonl into its pool; exit unless every pool has a question
    with the same zh and agent and a non-blank en, so a file from another evaluation cannot slip in."""
    questions = {row.get('id'): row for row in read_jsonl(path)}
    for qid, pool in pools.items():
        question = questions.get(qid, {})
        if question.get('zh') != pool['zh'] or question.get('agent') != pool['agent'] or not (
                isinstance(question.get('en'), str) and question['en'].strip()):
            raise SystemExit(f'{path.name}: question {qid} is missing, has no en, or differs from pools.jsonl')
        pool['en'] = question['en']


def query_text(pool, form):
    """The query string the model reads for one question in the chosen form."""
    keywords = '; '.join(pool['agent'])
    return {'zh': pool['zh'], 'en': pool.get('en'), 'agent': keywords, 'both': f"{pool['zh']}\n{keywords}"}[form]


def section(candidate):
    return ' > '.join(candidate['headings'])


def gateway_body(model, query, candidate):
    """Return the UTF-8 request body rerank.ts sends for one passage (JSON.stringify layout)."""
    body = {'model': model,
            'state': {'query': query,
                      'passages': {'p0': {'document': candidate['title'], 'section': section(candidate),
                                          'passage': candidate['text']}}},
            'questions': {'p0': {'type': 'noul', 'instructions': JUDGE_QUESTION}}}
    return json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def rerank_document(candidate):
    return '\n'.join([candidate['title'], section(candidate), candidate['text']])


def rerank_body(model, query, candidates):
    """Return the UTF-8 body of a {model, query, documents} rerank request."""
    body = {'model': model, 'query': query, 'documents': [rerank_document(c) for c in candidates]}
    return json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def estimate_tokens(texts):
    """Estimate input tokens for the given strings; see ESTIMATE_METHOD."""
    wide = sum(len(WIDE.findall(text)) for text in texts)
    return wide + math.ceil((sum(len(text) for text in texts) - wide) / 4)


def field(value, key):
    return value.get(key) if isinstance(value, dict) else None


def is_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def token_count(value):
    return int(value) if is_number(value) and value >= 0 else None


def parse_gateway(payload):
    """Return (score, input tokens or None) from a judge gateway answer, or an error string."""
    try:
        data = json.loads(payload)
    except (ValueError, UnicodeDecodeError):
        return 'malformed: not JSON'
    score = field(field(field(data, 'answers'), 'p0'), 'noul')
    if not is_number(score) or not 0 <= score <= 1:
        return 'malformed: no answers.p0.noul from 0 to 1'
    return float(score), token_count(field(field(data, 'usage'), 'input_tokens'))


def parse_rerank(payload, count):
    """Return ({document index: score}, input tokens or None) from a rerank answer, or an error string.

    Indexes must be distinct integers below count; an index left out leaves that candidate unscored.
    """
    try:
        data = json.loads(payload)
    except (ValueError, UnicodeDecodeError):
        return 'malformed: not JSON'
    results = field(data, 'results')
    if not isinstance(results, list):
        return 'malformed: no results list'
    scores = {}
    for item in results:
        index, value = field(item, 'index'), field(item, 'relevance_score')
        if type(index) is not int or not 0 <= index < count or index in scores or not is_number(value):
            return 'malformed: results need distinct in-range index and a numeric relevance_score'
        scores[index] = float(value)
    usage = field(data, 'usage')
    tokens = field(usage, 'input_tokens')
    return scores, token_count(tokens if tokens is not None else field(usage, 'total_tokens'))


def post(url, key, body, timeout):
    """POST body as JSON. Return (status or None, payload bytes, failure kind or None, milliseconds).

    Failure kinds are 'unreachable (<error class>)' and 'timeout'; their text never includes the URL, headers or key.
    """
    headers = {'content-type': 'application/json'}
    if key:
        headers['authorization'] = f'Bearer {key}'
    request = urllib.request.Request(url, data=body, headers=headers, method='POST')
    started = time.monotonic()
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status, payload, failure = response.status, response.read(), None
    except urllib.error.HTTPError as error:
        status, payload, failure = error.code, b'', None
        error.close()
    except (urllib.error.URLError, OSError) as error:
        reason = getattr(error, 'reason', error)
        timed_out = isinstance(error, TimeoutError) or isinstance(reason, TimeoutError)
        status, payload = None, b''
        failure = 'timeout' if timed_out else f'unreachable ({type(reason).__name__})'
    return status, payload, failure, round((time.monotonic() - started) * 1000)


def call(unit, settings):
    """Send one request for unit = (question id, candidates). Return (rows, stop, input tokens or None).

    Rows cover the unit's candidates not yet scored; nothing is written here. stop is true when the backend is
    unreachable or answered 4xx, which rerank.ts treats as a configuration failure.
    """
    qid, candidates = unit
    query = query_text(settings['pools'][qid], settings['query'])
    if settings['backend'] == 'gateway':
        body = gateway_body(settings['model'], query, candidates[0])
    else:
        body = rerank_body(settings['model'], query, candidates)
    status, payload, failure, ms = post(settings['url'], settings['key'], body, settings['timeout'])
    base = {'ms': ms, 'backend': settings['backend'], 'model': settings['model'], 'query': settings['query'],
            'call': f"{settings['run']}-{secrets.token_hex(4)}"}
    stop = (failure is not None and failure != 'timeout') or (status is not None and 400 <= status < 500)
    error = failure or (f'HTTP {status}' if status != 200 else None)
    scores, tokens = {}, None
    if error is None:
        parsed = (parse_gateway(payload) if settings['backend'] == 'gateway'
                  else parse_rerank(payload, len(candidates)))
        if isinstance(parsed, str):
            error = parsed
        elif settings['backend'] == 'gateway':
            scores, tokens = {0: parsed[0]}, parsed[1]
        else:
            scores, tokens = parsed
    rows = []
    for index, candidate in enumerate(candidates):
        if (qid, candidate['key']) in settings['done']:
            continue
        row = {'id': qid, 'key': candidate['key']}
        if error is not None:
            row['error'] = error
        elif index in scores:
            row.update(score=scores[index], input_tokens=tokens)
        else:
            row['error'] = 'missing from response'
        rows.append({**row, **base})
    return rows, stop, tokens


def existing_scores(path, candidates, backend, query, model):
    """Return the (id, key) pairs already scored in path; exit when a row names a backend not in BACKENDS or belongs
    to another arm or freeze."""
    if not path.exists():
        return set()
    known = {(c['id'], c['key']) for c in candidates}
    done = set()
    for number, row in enumerate(read_jsonl(path), 1):
        if row.get('backend') not in BACKENDS:
            raise SystemExit(f"{path.name}:{number}: backend {row.get('backend')!r} is not one this kit writes "
                             f"({' or '.join(BACKENDS)})")
        if (row.get('id'), row.get('key')) not in known:
            raise SystemExit(f'{path.name} has a row for a candidate this freeze does not hold')
        if row.get('backend') != backend or row.get('query') != query or (model and row.get('model') != model):
            raise SystemExit(f'{path.name} was written with another backend, model or query form; use another --name')
        if is_number(row.get('score')):
            done.add((row['id'], row['key']))
    return done


def plan(candidates, done, backend):
    """Return (units still to send, open candidate count, pending count). A unit is (question id, candidates)."""
    eligible = [c for c in candidates if c['tier'] == 'open']
    pending = [c for c in eligible if (c['id'], c['key']) not in done]
    if backend == 'gateway':
        return [(c['id'], [c]) for c in pending], len(eligible), len(pending)
    # A listwise model scores a candidate against the rest of its pool, so a request always carries the whole open pool.
    by_question = {}
    for c in eligible:
        by_question.setdefault(c['id'], []).append(c)
    waiting = {c['id'] for c in pending}
    return [(qid, pool) for qid, pool in by_question.items() if qid in waiting], len(eligible), len(pending)


def positive(text):
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError('must be a positive integer')
    return value


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('freeze_dir', type=Path)
    parser.add_argument('--name', required=True, help='arm name; scores go to <freeze-dir>/scores-NAME.jsonl')
    parser.add_argument('--backend', choices=BACKENDS, required=True)
    parser.add_argument('--query', choices=('zh', 'en', 'agent', 'both'), required=True,
                        help='query text given to the model')
    parser.add_argument('--questions', type=Path, help='prepare.py questions.jsonl of the freeze; supplies en')
    parser.add_argument('--model', default=os.environ.get('EVAL_SCORE_MODEL'))
    parser.add_argument('--url', default=os.environ.get('EVAL_SCORE_URL'), help='full endpoint URL')
    parser.add_argument('--key-env', default='EVAL_SCORE_KEY', help='environment variable holding the bearer key')
    parser.add_argument('--concurrency', type=positive, default=8)
    parser.add_argument('--timeout', type=float, default=20, help='seconds per request')
    parser.add_argument('--send', action='store_true', help='actually send requests (uses quota; ask the owner first)')
    parser.add_argument('--max-calls', type=positive, help='required with --send: stop after this many requests')
    args = parser.parse_args(argv)
    if not NAME.fullmatch(args.name):
        parser.error('--name takes letters, digits, dot, dash and underscore')
    if args.send and args.max_calls is None:
        parser.error('--send needs --max-calls N as an upper bound on requests')
    if args.send and not (args.url and args.model):
        parser.error('--send needs --url (or EVAL_SCORE_URL) and --model (or EVAL_SCORE_MODEL)')
    if args.concurrency > 32 or not args.timeout > 0:
        parser.error('--concurrency must be 1 to 32 and --timeout positive')
    if args.query == 'en' and args.questions is None:
        parser.error('--query en needs --questions (the prepare.py questions.jsonl of this freeze)')

    candidates, pools = load_freeze(args.freeze_dir)
    if args.questions is not None:
        add_english(pools, args.questions)
    path = args.freeze_dir / f'scores-{args.name}.jsonl'
    done = existing_scores(path, candidates, args.backend, args.query, args.model)
    units, eligible, pending = plan(candidates, done, args.backend)
    budget = units[:args.max_calls] if args.max_calls else units
    model = args.model or ''
    texts, body_bytes = [], 0
    for qid, unit in budget:
        query = query_text(pools[qid], args.query)
        if args.backend == 'gateway':
            texts += [query, unit[0]['title'], section(unit[0]), unit[0]['text'], JUDGE_QUESTION]
            body_bytes += len(gateway_body(model, query, unit[0]))
        else:
            texts += [query, *(rerank_document(c) for c in unit)]
            body_bytes += len(rerank_body(model, query, unit))
    print(f'arm {args.name}: backend {args.backend}, query {args.query}, model {args.model or "(unset)"}')
    print(f'candidates {len(candidates)} (open {eligible}, skipped (not open) {len(candidates) - eligible}); '
          f'already scored {len(done)}; pending {pending}')
    print(f'requests {len(budget)} of {len(units)} still to send; estimated input tokens {estimate_tokens(texts)}; '
          f'request bodies {body_bytes} bytes')
    print(f'estimate: {ESTIMATE_METHOD}')
    if not args.send:
        print('dry run: nothing sent. Sending uses the owner\'s quota: get approval, then add --send --max-calls N.')
        return 0
    if not budget:
        return 0

    settings = {'pools': pools, 'query': args.query, 'backend': args.backend, 'model': args.model, 'url': args.url,
                'key': os.environ.get(args.key_env, ''), 'timeout': args.timeout, 'done': done,
                'run': secrets.token_hex(4)}
    reasons, scored, tokens, started = {}, 0, 0, time.monotonic()
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(descriptor, 'a', encoding='utf-8') as out:

        def record(result):
            nonlocal scored, tokens
            rows, _, reported = result
            for row in rows:
                out.write(json.dumps(row, ensure_ascii=False) + '\n')
                if 'error' in row:
                    reasons[row['error']] = reasons.get(row['error'], 0) + 1
                else:
                    scored += 1
            out.flush()
            tokens += reported or 0

        first = call(budget[0], settings)
        record(first)
        sent = 1
        if first[1]:
            print(f'stopped after the first request: {first[0][0]["error"]}; check the URL, model and key')
        else:
            with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
                for future in as_completed([pool.submit(call, unit, settings) for unit in budget[1:]]):
                    record(future.result())
                    sent += 1
    left = len(units) - sent
    print(f'sent {sent} requests in {time.monotonic() - started:.1f} s: scored {scored}, failed '
          f'{sum(reasons.values())} {dict(sorted(reasons.items()))}; reported input tokens {tokens}; '
          f'requests left {left}')
    return 1 if reasons else 0


if __name__ == '__main__':
    sys.exit(main())
