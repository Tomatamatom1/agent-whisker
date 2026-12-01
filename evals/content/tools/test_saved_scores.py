# Synthetic tests for freeze_candidates.py, score_candidates.py and tune_threshold.py.
# Everything runs on temporary directories: the CLI search is a stub, and the scoring backend is an HTTP server bound
# to an ephemeral 127.0.0.1 port inside this process. No corpus, store, gateway or model is touched.
import contextlib
import hashlib
import http.server
import importlib.util
import io
import json
import math
import os
from pathlib import Path
import random
import runpy
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True  # Loading the tools must not leave __pycache__ in the checkout.
TOOLS = Path(__file__).resolve().parent
REPO = TOOLS.parents[2]


def load(name):
    spec = importlib.util.spec_from_file_location(name, TOOLS / f'{name}.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


freeze = load('freeze_candidates')
score = load('score_candidates')
tune = load('tune_threshold')


def key_of(text):
    return hashlib.sha256(text.encode()).hexdigest()


def write_jsonl(path, rows):
    with open(path, 'w', encoding='utf-8') as out:
        for row in rows:
            print(json.dumps(row, ensure_ascii=False), file=out)


def read_jsonl(path):
    with open(path, encoding='utf-8') as lines:
        return [json.loads(line) for line in lines]


# ---------------------------------------------------------------------------------------------------------------------
# freeze_candidates.py
# ---------------------------------------------------------------------------------------------------------------------

DOC_ONE = 'alpha intro\nthe first evidence line sits here\nmore text after it\n'
DOC_TWO = 'beta heading\nsecond evidence line is in doc two\n'
EVIDENCE_ONE = 'the first evidence line sits here'
EVIDENCE_TWO = 'second evidence line is in doc two'


def hit(source, start, end, text, tier='open', title='Synthetic', headings=()):
    return {'docId': 'do_' + key_of(source)[:8], 'version': 'v' * 64, 'scope': 'user', 'tier': tier, 'title': title,
            'source': source, 'headings': list(headings), 'start': start, 'end': end, 'text': text, 'score': 0.01,
            'matchedQueries': [0]}


START_ONE = len(b'alpha intro\n')
START_TWO = len(b'beta heading\n')
HITS = {
    # Strict: same source, overlapping the evidence but without its full line. Any: another copy with the full line.
    'first': [hit('corpus/one.pdf', 0, START_ONE + 9, 'alpha intro\nthe first'),
              hit('corpus/copy.pdf', 100, 140, 'copy: ' + EVIDENCE_ONE, title='Copy', headings=['Part', 'Sub']),
              hit('corpus/third.pdf', 0, 40, 'copy: ' + EVIDENCE_ONE),
              hit('corpus/one.pdf', START_ONE + len(EVIDENCE_ONE) + 1, START_ONE + len(EVIDENCE_ONE) + 19,
                  'more text after it')],
    'second': [hit('corpus/two.pdf', 0, START_TWO - 1, 'beta heading'),
               hit('corpus/two.pdf', START_TWO, START_TWO + len(EVIDENCE_TWO), EVIDENCE_TWO)],
    'nothing': [hit('corpus/other.pdf', 0, 5, 'other', tier='personal'), hit('corpus/two.pdf', 0, 12, 'beta heading')],
}


class FreezeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.home = self.root / 'home'
        self.home.mkdir()
        self.store = self.root / 'store'
        (self.store / 'truth').mkdir(parents=True)
        (self.store / 'truth' / 'journal.db').write_bytes(b'')
        self.eval = self.root / 'w'
        (self.eval / 'texts').mkdir(parents=True)
        (self.eval / 'texts' / '001.txt').write_text(DOC_ONE, encoding='utf-8')
        (self.eval / 'texts' / '002.txt').write_text(DOC_TWO, encoding='utf-8')
        (self.eval / 'manifest.json').write_text(json.dumps([
            {'n': 1, 'text': '001.txt', 'source': 'corpus/one.pdf', 'group': 'g'},
            {'n': 2, 'text': '002.txt', 'source': 'corpus/two.pdf', 'group': 'g'}]), encoding='utf-8')
        write_jsonl(self.eval / 'questions.jsonl', [
            {'id': 'r001', 'doc': 1, 'kind': 'prose', 'zh': '第一题', 'en': 'one', 'agent': ['first', 'a'],
             'evidence': [{'contains': EVIDENCE_ONE}]},
            {'id': 'r002', 'doc': 2, 'kind': 'table', 'zh': '第二题', 'en': 'two', 'agent': ['second', 'b'],
             'evidence': [{'contains': EVIDENCE_TWO}]},
            {'id': 'r003', 'doc': 1, 'kind': 'prose', 'zh': '第三题', 'en': 'three', 'agent': ['nothing', 'c'],
             'evidence': [{'contains': EVIDENCE_ONE}]}])

    def run_freeze(self, argv, respond=None):
        """Run freeze_candidates.py in-process with the CLI stubbed; return (error, calls, stdout)."""
        calls = []

        def run(command, **kwargs):
            calls.append((command, kwargs))
            if command[0] == 'git':
                return subprocess.CompletedProcess(command, 0, b'0123abcd\n', b'')
            queries = command[command.index('--') + 1:]
            agent = queries[-2]
            if respond is not None:
                return respond(command, queries)
            payload = {'hits': HITS[agent], 'rerank': {'applied': False, 'reason': 'switched off'},
                       'stale': False, 'dropped': 0, 'project': None}
            return subprocess.CompletedProcess(command, 0, json.dumps(payload).encode(), b'')

        path = str(TOOLS / 'freeze_candidates.py')
        env = {**os.environ, 'HOME': str(self.home)}
        with patch.object(sys, 'argv', [path, *argv]), patch.dict(os.environ, env, clear=True), \
                patch('subprocess.run', side_effect=run), contextlib.redirect_stdout(io.StringIO()) as stdout, \
                contextlib.redirect_stderr(io.StringIO()):
            try:
                runpy.run_path(path, run_name='__main__')
            except SystemExit as error:
                if error.code not in (None, 0):
                    return str(error.code), calls, stdout.getvalue()
        return None, calls, stdout.getvalue()

    def test_labels_dedupe_and_unanswerable_pools(self):
        out = self.root / 'frozen'
        error, calls, stdout = self.run_freeze([str(self.eval), str(out), '--store', str(self.store), '--mode', 'agent'])
        self.assertIsNone(error)
        rows = read_jsonl(out / 'candidates.jsonl')
        by_question = {}
        for row in rows:
            by_question.setdefault(row['id'], []).append(row)
        first = by_question['r001']
        self.assertEqual([r['rank'] for r in first], [1, 2, 4], 'the third hit repeats the second text')
        self.assertEqual([(r['strict'], r['any']) for r in first], [(True, True), (False, True), (False, False)])
        self.assertEqual(first[1]['key'], key_of('copy: ' + EVIDENCE_ONE))
        self.assertEqual(first[1]['headings'], ['Part', 'Sub'])
        self.assertEqual(first[1]['title'], 'Copy')
        for field in ('id', 'mode', 'rank', 'key', 'source', 'start', 'end', 'title', 'headings', 'text', 'strict',
                      'any', 'kind', 'tier'):
            self.assertIn(field, first[0])
        self.assertEqual([(r['strict'], r['any']) for r in by_question['r002']], [(False, False), (True, True)])
        self.assertEqual([(r['strict'], r['any'], r['tier']) for r in by_question['r003']],
                         [(False, False, 'personal'), (False, False, 'open')])
        unanswerable = {row['id']: row for row in read_jsonl(out / 'unanswerable.jsonl')}
        self.assertEqual(unanswerable['r001']['keys'], [first[2]['key']])
        self.assertEqual(unanswerable['r002']['keys'], [by_question['r002'][0]['key']])
        self.assertEqual(unanswerable['r003']['candidates'], 2)
        self.assertTrue(all(row['refilled'] == 0 for row in unanswerable.values()))
        pools = {row['id']: row for row in read_jsonl(out / 'pools.jsonl')}
        self.assertEqual((pools['r001']['hits'], pools['r001']['candidates'], pools['r001']['duplicates']), (4, 3, 1))
        self.assertEqual(pools['r001']['zh'], '第一题')
        self.assertEqual(pools['r001']['agent'], ['first', 'a'])
        meta = json.loads((out / 'freeze.json').read_text())
        self.assertEqual(meta['mode'], 'agent')
        self.assertEqual(meta['limit'], 50)
        self.assertEqual(meta['refilled'], 0)
        self.assertEqual(meta['summary']['questions'], 3)
        self.assertEqual(meta['summary']['candidates'], 7)
        self.assertEqual(meta['summary']['positives_any'], 3)
        self.assertEqual(meta['summary']['positives_strict'], 2)
        self.assertEqual(meta['summary']['no_positive_questions'], 1)
        self.assertEqual(meta['summary']['lexical_any'], {'top3': 2, 'top8': 2, 'pool': 2})
        self.assertIn('questions 3', stdout)
        self.assertNotIn('第一题', stdout, 'the summary holds numbers only')
        self.assertNotIn(EVIDENCE_ONE, stdout)
        self.assertEqual(oct(out.stat().st_mode & 0o777), oct(0o700))

    def test_search_command_forces_rerank_off_on_the_isolated_store(self):
        for mode, expected in (('agent', ['first', 'a']), ('zh+agent', ['第一题', 'first', 'a'])):
            with self.subTest(mode=mode):
                out = self.root / f'frozen-{mode}'
                error, calls, _ = self.run_freeze([str(self.eval), str(out), '--store', str(self.store), '--mode', mode])
                self.assertIsNone(error)
                searches = [(c, k) for c, k in calls if c[0] != 'git']
                self.assertEqual(len(searches), 3)
                command, kwargs = searches[0]
                self.assertEqual(command[:2], ['node', str(REPO / 'packages/cli/src/main.ts')])
                self.assertEqual(command[2], 'search')
                options = command[:command.index('--')]
                self.assertIn('--no-rerank', options)
                self.assertEqual(options[options.index('--limit') + 1], '50')
                self.assertEqual(command[command.index('--') + 1:], expected)
                self.assertEqual(kwargs['env']['AGENT_WHISKER_HOME'], str(self.store.resolve()))
                self.assertEqual(kwargs['env']['AGENT_WHISKER_RERANK'], 'off')
                self.assertIn('timeout', kwargs)

    def test_refuses_real_store_missing_store_and_output_inside_checkout(self):
        real = self.home / '.agent-whisker'
        (real / 'truth').mkdir(parents=True)
        (real / 'truth' / 'journal.db').write_bytes(b'')
        inside = REPO / 'evals' / 'content' / 'tools' / 'frozen-by-test'
        cases = [([str(self.eval), str(self.root / 'a'), '--store', str(real), '--mode', 'agent'], 'real store'),
                 ([str(self.eval), str(self.root / 'b'), '--store', str(self.root / 'nowhere'), '--mode', 'agent'],
                  'journal'),
                 ([str(self.eval), str(inside), '--store', str(self.store), '--mode', 'agent'], 'checkout')]
        for argv, message in cases:
            with self.subTest(message=message):
                error, calls, _ = self.run_freeze(argv)
                self.assertIsNotNone(error)
                self.assertIn(message, error)
                self.assertEqual([c for c, _ in calls if c[0] != 'git'], [])
        self.assertFalse(inside.exists())
        self.assertFalse((self.root / 'a').exists())

    def test_refuses_to_overwrite_a_freeze(self):
        out = self.root / 'frozen'
        argv = [str(self.eval), str(out), '--store', str(self.store), '--mode', 'agent']
        self.assertIsNone(self.run_freeze(argv)[0])
        error, calls, _ = self.run_freeze(argv)
        self.assertIn('exists', error)
        self.assertEqual([c for c, _ in calls if c[0] != 'git'], [])

    def test_bad_searches_abort_without_output(self):
        good = {'hits': HITS['first'], 'rerank': {'applied': False, 'reason': 'switched off'}, 'stale': False,
                'dropped': 0}
        bad = [(7, json.dumps(good).encode(), 'exited 7'), (0, b'not json', 'invalid JSON'),
               (0, json.dumps({**good, 'hits': None}).encode(), 'invalid'),
               (0, json.dumps({**good, 'hits': [{**HITS['first'][0], 'start': '0'}]}).encode(), 'invalid'),
               (0, json.dumps({**good, 'hits': [{k: v for k, v in HITS['first'][0].items() if k != 'tier'}]}).encode(),
                'invalid'),
               (0, json.dumps({**good, 'stale': True}).encode(), 'stale'),
               (0, json.dumps({**good, 'dropped': 2}).encode(), 'dropped'),
               (0, json.dumps({**good, 'rerank': {'applied': True}}).encode(), 'rerank')]
        for code, stdout, message in bad:
            with self.subTest(message=message, stdout=stdout[:40]):
                out = self.root / 'frozen-bad'
                error, _, _ = self.run_freeze(
                    [str(self.eval), str(out), '--store', str(self.store), '--mode', 'agent'],
                    respond=lambda command, queries: subprocess.CompletedProcess(command, code, stdout, b'synthetic'))
                self.assertIsNotNone(error)
                self.assertIn(message, error)
                self.assertFalse((out / 'candidates.jsonl').exists())

    def test_evidence_must_occur_exactly_once(self):
        (self.eval / 'texts' / '002.txt').write_text(DOC_TWO + EVIDENCE_TWO + '\n', encoding='utf-8')
        error, calls, _ = self.run_freeze([str(self.eval), str(self.root / 'f'), '--store', str(self.store),
                                           '--mode', 'agent'])
        self.assertIn('r002', error)
        self.assertEqual([c for c, _ in calls if c[0] != 'git'], [])


# ---------------------------------------------------------------------------------------------------------------------
# Synthetic freeze directories for scoring and tuning
# ---------------------------------------------------------------------------------------------------------------------

def write_freeze(directory, pools, kinds=None):
    """Write a freeze directory. pools: {question id: [(key, positive, tier or None), ...]} in lexical order."""
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    candidates, questions, unanswerable = [], [], []
    for qid, pool in pools.items():
        kind = (kinds or {}).get(qid, 'prose')
        for rank, (key, positive, *rest) in enumerate(pool, 1):
            tier = rest[0] if rest and rest[0] else 'open'
            candidates.append({'id': qid, 'kind': kind, 'mode': 'agent', 'rank': rank, 'key': key, 'docId': 'do_x',
                               'tier': tier, 'source': 'corpus/x.pdf', 'start': rank * 10, 'end': rank * 10 + 5,
                               'title': f'Title {key}', 'headings': ['H1', key], 'text': f'passage {key} 中文',
                               'strict': positive, 'any': positive})
        questions.append({'id': qid, 'kind': kind, 'mode': 'agent', 'zh': f'问题 {qid}', 'agent': [f'kw {qid}', 'b'],
                          'hits': len(pool), 'candidates': len(pool), 'duplicates': 0,
                          'strict': sum(p for _, p, *_ in pool), 'any': sum(p for _, p, *_ in pool)})
        keys = [k for k, p, *_ in pool if not p]
        unanswerable.append({'id': qid, 'kind': kind, 'mode': 'agent', 'keys': keys, 'candidates': len(keys),
                             'refilled': 0})
    write_jsonl(directory / 'candidates.jsonl', candidates)
    write_jsonl(directory / 'pools.jsonl', questions)
    write_jsonl(directory / 'unanswerable.jsonl', unanswerable)
    (directory / 'freeze.json').write_text(json.dumps({'mode': 'agent', 'limit': 50, 'refilled': 0}))
    return directory


def write_scores(path, values, model='m-1', backend='gateway', query='zh'):
    """values: {(question id, key): score or an error string}."""
    rows = []
    for n, ((qid, key), value) in enumerate(values.items()):
        row = {'id': qid, 'key': key, 'input_tokens': 100, 'ms': 50, 'backend': backend, 'model': model,
               'query': query, 'call': f'c{n}'}
        row.update({'error': value} if isinstance(value, str) else {'score': value})
        rows.append(row)
    write_jsonl(path, rows)
    return path


# ---------------------------------------------------------------------------------------------------------------------
# score_candidates.py
# ---------------------------------------------------------------------------------------------------------------------

class FakeBackend:
    """An HTTP server on an ephemeral 127.0.0.1 port that records every request and answers through respond()."""

    def __init__(self, respond):
        self.requests = []
        backend = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers['Content-Length']))
                backend.requests.append({'path': self.path, 'headers': {k.lower(): v for k, v in self.headers.items()},
                                         'body': body})
                status, payload = respond(self.path, body)
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()
        self.url = f'http://127.0.0.1:{self.server.server_port}'

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)


SECRET = 'sentinel-key-6f1d'


def gateway_answer(path, body):
    """Score a passage by its key so tests know every expected score."""
    passage = json.loads(body)['state']['passages']['p0']['passage']
    key = passage.split()[1]
    return 200, json.dumps({'answers': {'p0': {'noul': int(key[1:]) / 10}}, 'usage': {'input_tokens': 321}}).encode()


class ScoreTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.freeze = write_freeze(self.root / 'frozen', {
            'r001': [('k1', True), ('k2', False), ('k9', False, 'personal')],
            'r002': [('k3', False), ('k4', True)]})
        self.scores = self.freeze / 'scores-arm.jsonl'

    def backend(self, respond=gateway_answer):
        server = FakeBackend(respond)
        self.addCleanup(server.close)
        return server

    def run_score(self, *argv, url=None, env=None):
        command = [sys.executable, '-I', str(TOOLS / 'score_candidates.py'), str(self.freeze), '--name', 'arm',
                   '--backend', 'gateway', '--query', 'zh', '--model', 'judge-1', *argv]
        if url:
            command += ['--url', url]
        environ = {k: v for k, v in os.environ.items() if not k.startswith('EVAL_SCORE')}
        environ.update({'EVAL_SCORE_KEY': SECRET, 'no_proxy': '*', 'NO_PROXY': '*', **(env or {})})
        result = subprocess.run(command, capture_output=True, text=True, env=environ, timeout=60)
        self.assertNotIn(SECRET, result.stdout + result.stderr)
        if self.scores.exists():
            self.assertNotIn(SECRET, self.scores.read_text())
        return result

    def test_dry_run_sends_nothing(self):
        server = self.backend()
        result = self.run_score(url=server.url + '/v1/judge')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(server.requests, [])
        self.assertFalse(self.scores.exists())
        self.assertIn('dry run', result.stdout)
        self.assertIn('requests 4', result.stdout, 'four open candidates, one request each')
        self.assertIn('skipped (not open) 1', result.stdout)
        self.assertIn('estimated input tokens', result.stdout)
        self.assertIn('estimate:', result.stdout, 'the estimate states its method')
        rerank = self.run_score('--backend', 'rerank')
        self.assertIn('requests 2', rerank.stdout, 'one request per question')

    def test_send_requires_max_calls(self):
        server = self.backend()
        for argv in (('--send',), ('--send', '--max-calls', '0')):
            with self.subTest(argv=argv):
                result = self.run_score(*argv, url=server.url + '/v1/judge')
                self.assertEqual(result.returncode, 2)
                self.assertIn('--max-calls', result.stderr)
        self.assertEqual(server.requests, [])
        self.assertFalse(self.scores.exists())

    def test_cap_and_resume(self):
        server = self.backend()
        url = server.url + '/v1/judge'
        result = self.run_score('--send', '--max-calls', '2', url=url)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(server.requests), 2)
        self.assertEqual(len(read_jsonl(self.scores)), 2)
        result = self.run_score('--send', '--max-calls', '10', url=url)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(server.requests), 4)
        rows = read_jsonl(self.scores)
        self.assertEqual(sorted((r['id'], r['key']) for r in rows),
                         [('r001', 'k1'), ('r001', 'k2'), ('r002', 'k3'), ('r002', 'k4')])
        self.assertEqual({(r['key'], r['score']) for r in rows}, {('k1', 0.1), ('k2', 0.2), ('k3', 0.3), ('k4', 0.4)})
        for row in rows:
            self.assertEqual((row['backend'], row['model'], row['query'], row['input_tokens']),
                             ('gateway', 'judge-1', 'zh', 321))
            self.assertIsInstance(row['ms'], int)
        result = self.run_score('--send', '--max-calls', '10', url=url)
        self.assertEqual(len(server.requests), 4, 'scored candidates are never sent again')
        self.assertIn('requests 0', result.stdout)
        self.assertNotIn('k9', {r['key'] for r in rows}, 'only open passages are sent')

    def test_resume_refuses_a_different_arm_configuration(self):
        server = self.backend()
        url = server.url + '/v1/judge'
        self.run_score('--send', '--max-calls', '1', url=url)
        result = self.run_score('--send', '--max-calls', '5', '--model', 'judge-2', url=url)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(len(server.requests), 1)

    def test_resume_refuses_a_saved_backend_the_kit_does_not_write(self):
        server = self.backend()
        write_scores(self.scores, {('r001', 'k1'): 0.5}, model='judge-1', backend='retired')
        result = self.run_score('--send', '--max-calls', '5', url=server.url + '/v1/judge')
        self.assertEqual(result.returncode, 1)
        self.assertIn("scores-arm.jsonl:1: backend 'retired' is not one this kit writes (gateway or rerank)",
                      result.stderr)
        self.assertEqual(server.requests, [])

    def test_gateway_request_and_key(self):
        server = self.backend()
        self.run_score('--send', '--max-calls', '1', url=server.url + '/v1/judge')
        request = server.requests[0]
        self.assertEqual(request['path'], '/v1/judge')
        self.assertEqual(request['headers']['authorization'], f'Bearer {SECRET}')
        self.assertEqual(request['headers']['content-type'], 'application/json')
        body = json.loads(request['body'])
        self.assertEqual(body, {'model': 'judge-1',
                                'state': {'query': '问题 r001',
                                          'passages': {'p0': {'document': 'Title k1', 'section': 'H1 > k1',
                                                              'passage': 'passage k1 中文'}}},
                                'questions': {'p0': {'type': 'noul', 'instructions': score.JUDGE_QUESTION}}})

    def questions_file(self, change=None):
        """Write a questions.jsonl matching the freeze, with en 'English <id>'; change(rows) edits it first."""
        rows = [{'id': p['id'], 'zh': p['zh'], 'en': f"English {p['id']}", 'agent': p['agent']}
                for p in read_jsonl(self.freeze / 'pools.jsonl')]
        if change:
            change(rows)
        write_jsonl(self.root / 'questions.jsonl', rows)
        return str(self.root / 'questions.jsonl')

    def test_query_forms(self):
        questions = self.questions_file()
        for form, expected in (('zh', '问题 r001'), ('agent', 'kw r001; b'), ('both', '问题 r001\nkw r001; b'),
                               ('en', 'English r001')):
            with self.subTest(form=form):
                server = self.backend()
                self.scores.unlink(missing_ok=True)
                self.run_score('--send', '--max-calls', '1', '--query', form, '--questions', questions, url=server.url)
                self.assertEqual(json.loads(server.requests[0]['body'])['state']['query'], expected)
                self.assertEqual(read_jsonl(self.scores)[0]['query'], form)

    def test_query_en_needs_a_matching_questions_file(self):
        server = self.backend()
        result = self.run_score('--send', '--max-calls', '1', '--query', 'en', url=server.url)
        self.assertEqual(result.returncode, 2)
        self.assertIn('--questions', result.stderr)
        for change in (lambda rows: rows[0].update(zh='另一题'), lambda rows: rows[0].update(agent=['other']),
                       lambda rows: rows[0].pop('en'), lambda rows: rows[0].update(en=' '), lambda rows: rows.pop(1)):
            result = self.run_score('--send', '--max-calls', '1', '--query', 'en', '--questions',
                                    self.questions_file(change), url=server.url)
            self.assertEqual(result.returncode, 1)
            self.assertIn('differs from pools.jsonl', result.stderr)
        self.assertEqual(server.requests, [])
        self.assertFalse(self.scores.exists())

    def test_no_key_sends_no_authorization(self):
        server = self.backend()
        self.run_score('--send', '--max-calls', '1', url=server.url, env={'EVAL_SCORE_KEY': ''})
        self.assertNotIn('authorization', server.requests[0]['headers'])

    @unittest.skipUnless(shutil.which('node'), 'node is needed to run rerank.ts')
    def test_body_matches_rerank_ts_byte_for_byte(self):
        tricky = {'tier': 'open', 'title': 'T "q" \\ </>', 'headings': ['A', 'B\tC'],
                  'text': 'x\f\x01y   \U0001F600 <&> 中文\n\x7f end'}
        query = '问题 "q" \\ 末'
        script = (
            f'import {{ finishLibrarySearch }} from {json.dumps((REPO / "packages/core/src/rerank.ts").as_uri())};\n'
            'let input = ""; for await (const chunk of process.stdin) input += chunk;\n'
            'const { query, hit } = JSON.parse(input); const seen = [];\n'
            'const found = { hits: [hit], stale: false, dropped: 0 };\n'
            'await finishLibrarySearch({ found, fallback: found, limit: 8, query, wanted: true }, {\n'
            '  env: { AGENT_WHISKER_RERANK_URL: "http://synthetic.invalid/v1/judge",\n'
            '         AGENT_WHISKER_RERANK_MODEL: "judge-1", AGENT_WHISKER_RERANK_KEY: "k" }, now: () => 0,\n'
            '  fetch: async (url, init) => { seen.push(init.body);\n'
            '    return { status: 200, text: async () => \'{"answers":{"p0":{"noul":0.5}}}\' }; } });\n'
            'process.stdout.write(seen[0]);\n')
        node = subprocess.run(['node', '--input-type=module', '-e', script], input=json.dumps({'query': query, 'hit': tricky}),
                              capture_output=True, encoding='utf-8', timeout=60, cwd=REPO)
        self.assertEqual(node.returncode, 0, node.stderr)
        candidate = {'title': tricky['title'], 'headings': tricky['headings'], 'text': tricky['text']}
        self.assertEqual(score.gateway_body('judge-1', query, candidate), node.stdout.encode('utf-8'))

    def test_rerank_protocol(self):
        def answer(path, body):
            request = json.loads(body)
            results = [{'index': i, 'relevance_score': 5.0 - i} for i in reversed(range(len(request['documents'])))]
            return 200, json.dumps({'results': results, 'usage': {'input_tokens': 77}}).encode()

        server = self.backend(answer)
        result = self.run_score('--send', '--max-calls', '5', '--backend', 'rerank', url=server.url + '/v1/rerank')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(server.requests), 2)
        body = json.loads(server.requests[0]['body'])
        self.assertEqual(set(body), {'model', 'query', 'documents'})
        self.assertEqual(body['documents'], ['Title k1\nH1 > k1\npassage k1 中文', 'Title k2\nH1 > k2\npassage k2 中文'])
        rows = {r['key']: r for r in read_jsonl(self.scores)}
        self.assertEqual({k: r['score'] for k, r in rows.items()}, {'k1': 5.0, 'k2': 4.0, 'k3': 5.0, 'k4': 4.0})
        self.assertEqual(rows['k1']['call'], rows['k2']['call'])
        self.assertEqual(rows['k1']['backend'], 'rerank')

    def test_failures_are_recorded_without_scores_and_retried(self):
        broken = {'k1': (500, b'{}'), 'k2': (200, b'not json'), 'k3': (200, b'{"answers":{"p0":{"noul":1.5}}}')}

        def answer(path, body):
            key = json.loads(body)['state']['passages']['p0']['passage'].split()[1]
            return broken.get(key) or gateway_answer(path, body)

        server = self.backend(answer)
        url = server.url
        # The first request alone fails with a server error, which is not a configuration failure: keep going.
        result = self.run_score('--send', '--max-calls', '10', '--concurrency', '2', url=url)
        self.assertEqual(result.returncode, 1)
        rows = {r['key']: r for r in read_jsonl(self.scores)}
        self.assertEqual(rows['k1']['error'], 'HTTP 500')
        self.assertTrue(rows['k2']['error'].startswith('malformed'))
        self.assertTrue(rows['k3']['error'].startswith('malformed'))
        for key in ('k1', 'k2', 'k3'):
            self.assertNotIn('score', rows[key])
        self.assertEqual(rows['k4']['score'], 0.4)
        broken.clear()
        result = self.run_score('--send', '--max-calls', '10', url=url)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(server.requests), 7, 'only the three failures are sent again')
        scored = {r['key']: r['score'] for r in read_jsonl(self.scores) if 'score' in r}
        self.assertEqual(scored, {'k1': 0.1, 'k2': 0.2, 'k3': 0.3, 'k4': 0.4})

    def test_rerank_malformed_results(self):
        bodies = [{'results': [{'index': 0, 'relevance_score': 1}, {'index': 0, 'relevance_score': 2}]},
                  {'results': [{'index': 5, 'relevance_score': 1}]}, {'results': [{'index': 0, 'relevance_score': 'x'}]},
                  {'data': []}]
        for payload in bodies:
            with self.subTest(payload=payload):
                server = self.backend(lambda path, body, p=payload: (200, json.dumps(p).encode()))
                self.scores.unlink(missing_ok=True)
                result = self.run_score('--send', '--max-calls', '1', '--backend', 'rerank', url=server.url)
                self.assertEqual(result.returncode, 1)
                rows = read_jsonl(self.scores)
                self.assertTrue(rows)
                self.assertTrue(all('score' not in r and r['error'].startswith('malformed') for r in rows))
        server = self.backend(lambda path, body: (200, json.dumps({'results': [{'index': 1, 'relevance_score': 0.3}]}).encode()))
        self.scores.unlink()
        self.run_score('--send', '--max-calls', '1', '--backend', 'rerank', url=server.url)
        rows = {r['key']: r for r in read_jsonl(self.scores)}
        self.assertEqual(rows['k2']['score'], 0.3)
        self.assertEqual(rows['k1']['error'], 'missing from response')

    def test_first_call_configuration_failure_stops_the_run(self):
        server = self.backend(lambda path, body: (401, b'{}'))
        result = self.run_score('--send', '--max-calls', '10', url=server.url)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(server.requests), 1)
        self.assertIn('HTTP 401', result.stdout + result.stderr)

    def test_send_needs_url_and_model(self):
        for argv in (('--send', '--max-calls', '1'), ('--send', '--max-calls', '1', '--url', 'http://127.0.0.1:9')):
            with self.subTest(argv=argv):
                command = [sys.executable, '-I', str(TOOLS / 'score_candidates.py'), str(self.freeze), '--name', 'arm',
                           '--backend', 'gateway', '--query', 'zh', *argv]
                environ = {k: v for k, v in os.environ.items() if not k.startswith('EVAL_SCORE')}
                result = subprocess.run(command, capture_output=True, text=True, env=environ, timeout=60)
                self.assertEqual(result.returncode, 2)


# ---------------------------------------------------------------------------------------------------------------------
# tune_threshold.py
# ---------------------------------------------------------------------------------------------------------------------

KINDS = ('prose', 'definition', 'number', 'table', 'formula')


def article_pools(questions=50, positives=2, negatives=8):
    pools, kinds = {}, {}
    for n in range(questions):
        qid = f'r{n + 1:03d}'
        kinds[qid] = KINDS[n % len(KINDS)]
        pool = [(f'{qid}n{i}', False) for i in range(negatives)]
        for i in range(positives):
            pool.insert(2 + i * 3, (f'{qid}p{i}', True))
        pools[qid] = pool
    return pools, kinds


class TuneTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def analyse(self, pools, kinds, arms, **settings):
        frozen = write_freeze(self.root / 'frozen', pools, kinds)
        paths = [write_scores(self.root / f'scores-{name}.jsonl', values) for name, values in arms.items()]
        options = {'repeats': 4, 'seed': 7, 'recall_floor': 0.95, 'max_false_refusal': 3 / 124,
                   'min_refusal': 0.8, 'review': 5, 'price_per_mtok': None, 'final': False}
        options.update(settings)
        data = tune.load_freeze(frozen)
        return tune.analyse(data, [tune.load_arm(path, data) for path in paths], **options)

    def test_article_example(self):
        pools, kinds = article_pools()
        values = {(q, k): (0.40 if p else 0.10) for q, pool in pools.items() for k, p in pool}
        report = self.analyse(pools, kinds, {'judge': values})
        keep = report['arms']['judge']['keep']
        self.assertEqual(keep['threshold'], 0.40)
        self.assertEqual(keep['infeasible'], 0)
        self.assertEqual(keep['tuned']['recall'], 1.0)
        self.assertEqual(keep['tuned']['precision'], 1.0)
        self.assertEqual(keep['at_0_50']['recall'], 0.0)
        self.assertIsNone(keep['at_0_50']['precision'], 'nothing is kept at 0.50')
        self.assertEqual(keep['tuned']['evidence_dropped'], 0)
        self.assertEqual(keep['at_0_50']['evidence_dropped'], keep['at_0_50']['questions_with_evidence'])
        abstain = report['arms']['judge']['abstain']
        self.assertEqual(abstain['threshold'], 0.40)
        self.assertEqual(abstain['tuned']['false_refusal'], 0.0)
        self.assertEqual(abstain['tuned']['refusal'], 1.0)
        self.assertEqual(abstain['at_0_50']['false_refusal'], 1.0)

    def test_splits_keep_questions_whole_and_are_shared_and_reproducible(self):
        pools, kinds = article_pools()
        values = {(q, k): (0.40 if p else 0.10) for q, pool in pools.items() for k, p in pool}
        other = {key: random.Random(str(key)).random() for key in values}
        report = self.analyse(pools, kinds, {'a': values, 'b': other})
        splits = report['splits']
        tuning = set(splits['tuning'])
        self.assertEqual(len(splits['folds']), 4)
        for fold_of in splits['folds']:
            self.assertEqual(set(fold_of), tuning, 'every tuning question sits in exactly one fold')
            self.assertEqual(set(fold_of.values()), set(range(5)))
        data = tune.load_freeze(self.root / 'frozen')
        arm = tune.load_arm(self.root / 'scores-a.jsonl', data)
        for fold_of in splits['folds']:
            for fold in range(5):
                train = [q for q, f in fold_of.items() if f != fold]
                test = [q for q, f in fold_of.items() if f == fold]
                train_questions = {qid for qid, _, _ in tune.passage_samples(data, arm, train)}
                test_questions = {qid for qid, _, _ in tune.passage_samples(data, arm, test)}
                self.assertFalse(train_questions & test_questions)
        self.assertEqual(report['arms']['a']['splits'], splits['fingerprint'])
        self.assertEqual(report['arms']['b']['splits'], splits['fingerprint'])
        again = self.analyse(pools, kinds, {'a': values, 'b': other})
        self.assertEqual(json.dumps(report, sort_keys=True), json.dumps(again, sort_keys=True))
        changed = self.analyse(pools, kinds, {'a': values}, seed=8)
        self.assertNotEqual(changed['splits']['fingerprint'], splits['fingerprint'])

    def test_unreachable_floors_are_infeasible_not_relaxed(self):
        pools, kinds = article_pools()
        # Every pool's best passage is a negative at 0.60, so refusing unanswerable pools refuses answerable ones too.
        values = {(q, k): (0.40 if p else 0.60) for q, pool in pools.items() for k, p in pool}
        report = self.analyse(pools, kinds, {'judge': values})
        abstain = report['arms']['judge']['abstain']
        self.assertEqual(abstain['infeasible'], abstain['splits'])
        self.assertIsNone(abstain['threshold'])
        self.assertFalse(abstain['feasible'])
        self.assertIsNone(abstain['tuned']['refusal'])
        self.assertEqual(abstain['at_0_50'], {'false_refusal': 0.0, 'refusal': 0.0}, '0.50 needs no training')
        # With no scored evidence passage, no keep threshold can reach the recall floor.
        unscored = {key: value for key, value in values.items() if 'p' not in key[1]}
        keep = self.analyse(pools, kinds, {'judge': unscored})['arms']['judge']['keep']
        self.assertEqual(keep['infeasible'], keep['splits'])
        self.assertIsNone(keep['threshold'])
        self.assertIsNone(keep['tuned']['recall'])

    def test_missing_scores_are_neither_negatives_nor_zero(self):
        pools = {'r001': [('n1', False), ('p1', True), ('n2', False), ('p2', True)]}
        scores = {('r001', 'n1'): 0.9, ('r001', 'n2'): 0.1, ('r001', 'p2'): 0.95}
        self.assertEqual([c['key'] for c in tune.rerank_order(
            [{'key': k, 'any': p} for k, p in pools['r001']], {k: v for (_, k), v in scores.items()})],
            ['p2', 'p1', 'n1', 'n2'], 'the unscored passage keeps its slot')
        pools, kinds = article_pools()
        values = {(q, k): (0.40 if p else 0.10) for q, pool in pools.items() for k, p in pool}
        # Drop the score of every first evidence passage and of one negative; record a failure for another.
        partial = {key: value for key, value in values.items() if not key[1].endswith('p0') and not key[1].endswith('n0')}
        partial[('r001', 'r001n1')] = 'HTTP 500'
        report = self.analyse(pools, kinds, {'judge': partial})
        arm = report['arms']['judge']
        self.assertEqual(arm['scored'], len(values) - 2 * len(pools) - 1)
        self.assertEqual(arm['failed'], 1)
        self.assertEqual(arm['keep']['tuned']['recall'], 1.0, 'unscored evidence is not counted as dropped')
        self.assertEqual(arm['keep']['tuned']['evidence_dropped'], 0)
        self.assertEqual(arm['keep']['threshold'], 0.40)
        self.assertEqual(arm['calibration']['n'], arm['scored'] - sum(1 for q in report['splits']['holdout']
                                                                       for k, _ in pools[q]
                                                                       if isinstance(partial.get((q, k)), float)))
        self.assertEqual(arm['ranking']['top3'], len(pools), 'unscored evidence stays in its lexical slot')

    def test_holdout_is_left_out_of_tuning(self):
        pools, kinds = article_pools()
        holdout = tune.holdout_ids(list(pools), kinds, 7)
        self.assertEqual(len(holdout), 10)
        self.assertEqual({kinds[q] for q in holdout}, set(KINDS), 'stratified by kind')
        values = {(q, k): ((0.05 if q in holdout else 0.40) if p else 0.10) for q, pool in pools.items() for k, p in pool}
        report = self.analyse(pools, kinds, {'judge': values})
        self.assertEqual(set(report['splits']['holdout']), holdout)
        for fold_of in report['splits']['folds']:
            self.assertFalse(set(fold_of) & holdout)
        keep = report['arms']['judge']['keep']
        self.assertEqual(keep['threshold'], 0.40, 'holdout evidence at 0.05 would have pulled the threshold down')
        self.assertEqual(keep['thresholds']['min'], 0.40)
        self.assertNotIn('final', keep)
        final = self.analyse(pools, kinds, {'judge': values}, final=True)['arms']['judge']['keep']['final']
        self.assertEqual(final['recall'], 0.0)
        self.assertEqual(final['questions'], 10)

    def calibration(self, transform, seed=3):
        rng = random.Random(seed)
        pools, values, kinds = {}, {}, {}
        for n in range(200):
            qid = f'r{n + 1:03d}'
            kinds[qid] = KINDS[n % len(KINDS)]
            pool = []
            for i in range(10):
                p = rng.uniform(0.02, 0.98)
                positive = rng.random() < p
                pool.append((f'{qid}c{i}', positive))
                values[(qid, f'{qid}c{i}')] = transform(p)
            pools[qid] = pool
        return self.analyse(pools, kinds, {'judge': values}, repeats=2)['arms']['judge']['calibration']

    def test_platt_scaling_fixes_known_bias_and_keeps_calibrated_scores(self):
        def biased(p):
            return 1 / (1 + math.exp(-(3 * math.log(p / (1 - p)) + 1.5)))

        skewed = self.calibration(biased)
        self.assertLess(skewed['brier_platt'], skewed['brier'] - 0.01)
        calibrated = self.calibration(lambda p: p)
        self.assertLess(calibrated['brier_platt'], calibrated['brier'] + 0.005)
        self.assertEqual(len(calibrated['groups']), 5)
        self.assertEqual(sum(g['n'] for g in calibrated['groups']), calibrated['n'])

    def test_platt_fit_recovers_parameters(self):
        rng = random.Random(1)
        xs, ys = [], []
        for _ in range(4000):
            x = rng.uniform(-4, 4)
            xs.append(x)
            ys.append(rng.random() < 1 / (1 + math.exp(-(0.5 * x - 1))))
        a, b = tune.fit_platt(xs, ys)
        self.assertAlmostEqual(a, 0.5, delta=0.1)
        self.assertAlmostEqual(b, -1, delta=0.15)

    def test_ranking_against_lexical_order(self):
        pools = {'r001': [('n1', False), ('n2', False), ('n3', False), ('p1', True)],
                 'r002': [('p2', True), ('n4', False), ('n5', False), ('n6', False)]}
        values = {('r001', 'p1'): 0.9, ('r001', 'n1'): 0.1, ('r001', 'n2'): 0.2, ('r001', 'n3'): 0.3,
                  ('r002', 'p2'): 0.1, ('r002', 'n4'): 0.9, ('r002', 'n5'): 0.8, ('r002', 'n6'): 0.7}
        ranking = self.analyse(pools, {'r001': 'prose', 'r002': 'prose'}, {'judge': values}, repeats=1)
        ranking = ranking['arms']['judge']['ranking']
        self.assertEqual((ranking['lexical_top3'], ranking['top3'], ranking['top8']), (1, 1, 2))
        self.assertEqual(ranking['vs_lexical_top3'], {'wins': 1, 'losses': 1, 'ties': 0})
        self.assertEqual(ranking['losses_top3'], ['r002'])

    def test_end_to_end_outputs(self):
        pools, kinds = article_pools()
        frozen = write_freeze(self.root / 'frozen', pools, kinds)
        values = {(q, k): (0.40 if p else 0.10) for q, pool in pools.items() for k, p in pool}
        values[('r001', 'r001n0')] = 0.99
        a = write_scores(frozen / 'scores-a.jsonl', values)
        b = write_scores(frozen / 'scores-b.jsonl', {k: v / 2 for k, v in values.items()}, model='m-2')
        out = self.root / 'report'
        result = subprocess.run([sys.executable, '-I', str(TOOLS / 'tune_threshold.py'), str(frozen), str(a), str(b),
                                 '--out', str(out), '--repeats', '3', '--price-per-mtok', '0.042'],
                                capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads((out / 'report.json').read_text())
        self.assertEqual(set(report['arms']), {'a', 'b'})
        # 500 calls of 100 input tokens over 50 questions: 1000 tokens per search.
        self.assertAlmostEqual(report['arms']['a']['cost']['price_per_search'], 1000 / 1e6 * 0.042, places=12)
        review = read_jsonl(out / 'review-labels.jsonl')
        self.assertEqual(review[0], {**review[0], 'arm': 'a', 'id': 'r001', 'key': 'r001n0', 'score': 0.99})
        self.assertTrue(all(set(row) <= {'arm', 'id', 'key', 'score', 'rank', 'holdout'} for row in review))
        text = (out / 'report.txt').read_text()
        self.assertIn('side by side', text)
        self.assertNotIn('passage', text)
        self.assertNotIn('问题', text)
        self.assertEqual(text.strip(), result.stdout.strip())

    def test_score_rows_must_match_the_freeze(self):
        pools, kinds = article_pools(questions=5)
        frozen = write_freeze(self.root / 'frozen', pools, kinds)
        data = tune.load_freeze(frozen)
        bad = [{('r001', 'nope'): 0.5},
               {('r001', 'r001n0'): 0.5, ('r001', 'r001n1'): 0.5}]
        write_scores(self.root / 'scores-x.jsonl', bad[0])
        with self.assertRaises(SystemExit):
            tune.load_arm(self.root / 'scores-x.jsonl', data)
        rows = read_jsonl(write_scores(self.root / 'scores-y.jsonl', bad[1]))
        rows[1]['model'] = 'other'
        write_jsonl(self.root / 'scores-y.jsonl', rows)
        with self.assertRaises(SystemExit):
            tune.load_arm(self.root / 'scores-y.jsonl', data)
        rows[1]['model'] = rows[0]['model']
        rows[1]['key'] = rows[0]['key']
        write_jsonl(self.root / 'scores-y.jsonl', rows)
        with self.assertRaises(SystemExit):
            tune.load_arm(self.root / 'scores-y.jsonl', data)

    def test_a_saved_backend_the_kit_does_not_write_is_refused(self):
        pools, kinds = article_pools(questions=5)
        data = tune.load_freeze(write_freeze(self.root / 'frozen', pools, kinds))
        path = write_scores(self.root / 'scores-x.jsonl', {('r001', 'r001n0'): 0.5}, backend='retired')
        with self.assertRaises(SystemExit) as raised:
            tune.load_arm(path, data)
        self.assertEqual(str(raised.exception),
                         "scores-x.jsonl:1: backend 'retired' is not one this kit writes (gateway or rerank)")
        self.assertEqual(tune.BACKENDS, score.BACKENDS)

    def test_a_scores_file_that_does_not_exist_is_refused_in_one_line(self):
        frozen = write_freeze(self.root / 'frozen', *article_pools(questions=5))
        missing = self.root / 'scores-missing.jsonl'
        result = subprocess.run([sys.executable, '-I', str(TOOLS / 'tune_threshold.py'), str(frozen), str(missing),
                                 '--out', str(self.root / 'report')], capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 1)
        lines = result.stderr.splitlines()
        self.assertEqual(len(lines), 1, result.stderr)
        self.assertTrue(lines[0].startswith(f'{missing}: '), lines[0])
        self.assertFalse((self.root / 'report').exists())


if __name__ == '__main__':
    unittest.main()
