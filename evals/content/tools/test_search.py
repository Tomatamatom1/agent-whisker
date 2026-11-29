# Test both evaluation entry points with synthetic questions/process results; no user corpus, CLI or gateway access.
import contextlib
import builtins
import io
import json
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


class SearchResultTests(unittest.TestCase):
    scripts = ('run_eval.py', 'rerank_eval.py')
    hit = {'tier': 'open', 'source': 'synthetic.txt', 'start': 0, 'end': 8, 'text': 'evidence',
           'title': 'Synthetic', 'headings': []}

    def evaluate(self, script, result, hashes=None, options=(), late=None):
        """late: {source: hash} the first search adds to the state, as the CLI's first search after an ingest does."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'texts').mkdir()
            (root / 'texts' / 'doc.txt').write_text('evidence', encoding='utf-8')
            (root / 'manifest.json').write_text(json.dumps([
                {'n': 1, 'text': 'doc.txt', 'source': 'synthetic.txt', 'group': 'synthetic'}
            ]), encoding='utf-8')
            (root / 'questions.jsonl').write_text(json.dumps({
                'id': 'synthetic', 'doc': 1, 'kind': 'prose', 'zh': '证据', 'en': 'proof',
                'agent': ['evidence'], 'evidence': [{'contains': 'evidence'}]
            }) + '\n', encoding='utf-8')
            output = root / 'results.json'
            argv = [str(Path(__file__).with_name(script)), str(root), str(output)]
            if script == 'run_eval.py':
                state = root / 'state.db'
                with sqlite3.connect(state) as db:
                    db.executescript('''
                        CREATE TABLE documents(max_tier TEXT, scope TEXT, doc_id TEXT, source TEXT,
                                               current_version TEXT, deleted INTEGER) STRICT;
                        CREATE TABLE versions(max_tier TEXT, scope TEXT, doc_id TEXT, version TEXT,
                                              source_hash TEXT) STRICT;
                    ''')
                    for i, (source, digest) in enumerate((hashes if hashes is not None else {'synthetic.txt': 'a' * 64}).items()):
                        db.execute('INSERT INTO documents VALUES (?, ?, ?, ?, ?, 0)',
                                   ('open', 'user', str(i), source, 'v1'))
                        db.execute('INSERT INTO versions VALUES (?, ?, ?, ?, ?)',
                                   ('open', 'user', str(i), 'v1', digest))
                argv += ['--state-db', str(state)]
            response = unittest.mock.MagicMock()
            response.__enter__.return_value.read.return_value = b'{"answers":{"a":{"noul":1}},"usage":{"input_tokens":1}}'
            argv += options
            # rerank_eval.py has no default judge; these tests are about scoring, so any endpoint will do.
            judge = {'EVAL_SCORE_URL': 'http://judge.invalid/v1/score', 'EVAL_SCORE_MODEL': 'judge-1'}
            def run(command, **kwargs):
                if late and script == 'run_eval.py':
                    with sqlite3.connect(root / 'state.db') as db:
                        for source, digest in late.items():
                            db.execute('INSERT INTO documents VALUES (?, ?, ?, ?, ?, 0)',
                                       ('open', 'user', source, source, 'v1'))
                            db.execute('INSERT INTO versions VALUES (?, ?, ?, ?, ?)',
                                       ('open', 'user', source, 'v1', digest))
                    late.clear()
                return result

            with patch.object(sys, 'argv', argv), patch('subprocess.run', side_effect=run) as search, \
                    patch('urllib.request.urlopen', return_value=response), patch.dict('os.environ', judge), \
                    contextlib.redirect_stdout(io.StringIO()) as stdout:
                try:
                    runpy.run_path(argv[0], run_name='__main__')
                except SystemExit as error:
                    self.assertNotEqual(error.code, 0)
                    self.assertFalse(output.exists(), 'failed searches must not produce scores')
                    return str(error.code), None
            if script == 'rerank_eval.py':
                self.assertTrue(all('--no-rerank' in call.args[0] for call in search.call_args_list))
            if script == 'run_eval.py':
                if '--reserve-per-query' in options:
                    for call in search.call_args_list:
                        command = call.args[0]
                        index = command.index('--eval-reserve-per-query')
                        self.assertEqual(command[index + 1], options[options.index('--reserve-per-query') + 1])
                        self.assertIn('--no-rerank', command[:command.index('--')])
                        if '--checkout-cli' in options:
                            self.assertEqual(command[0], 'node')
                            self.assertTrue(command[1].endswith('/packages/cli/src/main.ts'))
                else:
                    self.assertTrue(all('--eval-reserve-per-query' not in call.args[0] for call in search.call_args_list))
                self.assertIn('hash@1', stdout.getvalue())
                self.assertIn('hash@50', stdout.getvalue())
                self.assertIn('hmrr@8', stdout.getvalue())
                self.assertIn('context footprint by mode (useful = proxy)', stdout.getvalue())
            return None, json.loads(output.read_text(encoding='utf-8'))

    def test_opt_in_reservation_and_zero_control(self):
        result = subprocess.CompletedProcess([], 0, json.dumps({'hits': [self.hit]}).encode(), b'')
        for slots in ('0', '5', '10', '15'):
            with self.subTest(slots=slots):
                error, rows = self.evaluate('run_eval.py', result, options=('--reserve-per-query', slots, '--checkout-cli'))
                self.assertIsNone(error)
                self.assertEqual([row['hash_rank'] for row in rows], [1] * 4)

    def test_valid_hits_are_scored(self):
        for script in self.scripts:
            with self.subTest(script=script):
                error, rows = self.evaluate(script, subprocess.CompletedProcess([], 0, json.dumps({'hits': [self.hit]}).encode(), b''))
                self.assertIsNone(error)
                self.assertTrue(rows)
                for row in rows:
                    self.assertEqual(row['rank' if script == 'run_eval.py' else 'base'], 1)

    def test_empty_hits_are_misses(self):
        for script in self.scripts:
            with self.subTest(script=script):
                error, rows = self.evaluate(script, subprocess.CompletedProcess([], 0, b'{"hits":[]}', b''))
                self.assertIsNone(error)
                self.assertTrue(rows)
                for row in rows:
                    self.assertIsNone(row['rank' if script == 'run_eval.py' else 'base'])
                    if script == 'run_eval.py':
                        self.assertIsNone(row['hash_rank'])
                        for field in ('sources8', 'hashes8', 'top_source_share8', 'dup_bytes8',
                                      'useful_hits8', 'useful_bytes8', 'useful_fraction8'):
                            self.assertEqual(row[field], 0)

    def test_context_footprint(self):
        hashes = {'synthetic.txt': 'a' * 64, 'copy.pdf': 'a' * 64, 'other.pdf': 'b' * 64}
        hits = [self.hit, {**self.hit, 'source': 'copy.pdf'},
                {**self.hit, 'source': 'other.pdf', 'start': 30, 'end': 33, 'text': '字'},
                {**self.hit, 'source': 'other.pdf', 'start': 40, 'end': 43, 'text': '字'},
                {**self.hit, 'source': 'other.pdf', 'start': 50, 'end': 58,
                 'also': [{'docId': 'gold', 'source': 'synthetic.txt'}]}]
    # Exclude the ninth hit from all top-eight footprint metrics; count repeated text each time it is returned.
        hits += [{**self.hit, 'source': 'other.pdf', 'start': 60, 'end': 61, 'text': ''}] * 3
        hits += [self.hit]
        error, rows = self.evaluate('run_eval.py', subprocess.CompletedProcess([], 0, json.dumps({'hits': hits}).encode(), b''), hashes)
        self.assertIsNone(error)
        for row in rows:
            for field, expected in {'n': 9, 'sources8': 3, 'hashes8': 2, 'top_source_share8': 6 / 8,
                                    'dup8': 5, 'dup_bytes8': 19, 'bytes8': 30, 'useful_hits8': 3,
                                    'useful_bytes8': 24, 'useful_fraction8': 24 / 30}.items():
                self.assertEqual(row[field], expected, field)

    def test_zero_body_bytes(self):
        error, rows = self.evaluate('run_eval.py', subprocess.CompletedProcess([], 0, json.dumps({
            'hits': [{**self.hit, 'text': ''}]
        }).encode(), b''))
        self.assertIsNone(error)
        for row in rows:
            self.assertEqual(row['useful_fraction8'], 0)
            self.assertEqual(row['top_source_share8'], 1)

    def test_hash_equivalent_hits(self):
        hashes = {'synthetic.txt': 'a' * 64, 'copy.pdf': 'a' * 64, 'other.pdf': 'b' * 64}
        cases = [
            ([self.hit], 1, 1),
            ([{**self.hit, 'source': 'copy.pdf'}], None, 1),
            ([{**self.hit, 'source': 'other.pdf'}], None, None),
            ([{**self.hit, 'source': 'copy.pdf', 'start': 80, 'end': 88, 'text': 'unrelated'}], None, None),
            ([{**self.hit, 'source': 'other.pdf', 'also': [{'docId': '0', 'source': 'synthetic.txt'}]}], None, 1),
            ([{**self.hit, 'source': 'other.pdf', 'also': [{'docId': '1', 'source': 'copy.pdf'}]}], None, 1),
            ([{**self.hit, 'source': 'other.pdf', 'text': 'unrelated', 'also': [{'docId': '0', 'source': 'synthetic.txt'}]}], None, None),
            ([{**self.hit, 'source': 'other.pdf'}, {**self.hit, 'source': 'copy.pdf'}], None, 2),
        ]
        for hits, strict, equivalent in cases:
            with self.subTest(hits=hits):
                error, rows = self.evaluate('run_eval.py', subprocess.CompletedProcess([], 0, json.dumps({'hits': hits}).encode(), b''), hashes)
                self.assertIsNone(error)
                for row in rows:
                    self.assertEqual(row['rank'], strict)
                    self.assertEqual(row['hash_rank'], equivalent)

    def test_the_state_is_read_after_the_first_search(self):
        result = subprocess.CompletedProcess([], 0, json.dumps({'hits': [self.hit]}).encode(), b'')
        error, rows = self.evaluate('run_eval.py', result, hashes={}, late={'synthetic.txt': 'a' * 64})
        self.assertIsNone(error)
        self.assertEqual([row['hash_rank'] for row in rows], [1] * 4)

    def test_hash_lookup_failures_abort(self):
        for hashes in ({}, {'synthetic.txt': 'a' * 64}):
            error, rows = self.evaluate('run_eval.py', subprocess.CompletedProcess([], 0, json.dumps({
                'hits': [{**self.hit, 'source': 'unknown.pdf'}]
            }).encode(), b''), hashes)
            self.assertIsNone(rows)
            self.assertIn('hash', error)

    def test_invalid_also_aborts(self):
        for also in (None, {}, [None], [{}], [{'source': 3}]):
            error, rows = self.evaluate('run_eval.py', subprocess.CompletedProcess([], 0, json.dumps({
                'hits': [{**self.hit, 'also': also}]
            }).encode(), b''))
            self.assertIsNone(rows)
            self.assertIn('invalid', error)

    def test_nonzero_exit_aborts_even_with_valid_empty_json(self):
        for script in self.scripts:
            with self.subTest(script=script):
                error, rows = self.evaluate(script, subprocess.CompletedProcess([], 7, b'{"hits":[]}', b'synthetic failure'))
                self.assertIsNone(rows)
                self.assertIn('exited 7', error)
                self.assertIn('synthetic failure', error)

    def test_invalid_json_aborts(self):
        for script in self.scripts:
            for stdout in (b'not json', b'', b'\xff'):
                with self.subTest(script=script, stdout=stdout):
                    error, rows = self.evaluate(script, subprocess.CompletedProcess([], 0, stdout, b''))
                    self.assertIsNone(rows)
                    self.assertIn('invalid JSON', error)

    def test_wrong_shape_aborts(self):
        invalid = [None, [], {}, {'hits': None}, {'hits': {}}, {'hits': 'empty'},
                   {'hits': [None]}, {'hits': [{}]}]
        for field, value in (('source', None), ('start', True), ('end', '8'), ('text', None),
                             ('title', 3), ('headings', [3])):
            invalid.append({'hits': [{**self.hit, field: value}]})
        for script in self.scripts:
            for payload in invalid:
                with self.subTest(script=script, payload=payload):
                    error, rows = self.evaluate(script, subprocess.CompletedProcess([], 0, json.dumps(payload).encode(), b''))
                    self.assertIsNone(rows)
                    self.assertIn('invalid', error)
        # rerank_eval.py sends a passage only when its tier is open, so a hit without a tier is a wrong shape there.
        for tier in (None, 3):
            with self.subTest(tier=tier):
                error, rows = self.evaluate('rerank_eval.py', subprocess.CompletedProcess(
                    [], 0, json.dumps({'hits': [{**self.hit, 'tier': tier}]}).encode(), b''))
                self.assertIsNone(rows)
                self.assertIn('invalid', error)


class ExploreFootprintTests(unittest.TestCase):
    def evaluate(self, result):
        real_open = builtins.open
        fixtures = {
            'explore.jsonl': json.dumps({'id': 'synthetic', 'type': 'collect', 'agent': ['proof', 'evidence']}),
            'explore_gold.jsonl': json.dumps({'id': 'synthetic', 'docs': [
                {'source': 'synthetic.txt', 'tier': 'core', 'how': 'title'}], 'near_miss': []})
        }
        def synthetic_open(path, *args, **kwargs):
            if Path(path).name in fixtures:
                return io.StringIO(fixtures[Path(path).name] + '\n')
            return real_open(path, *args, **kwargs)
        def run(args, **kwargs):
            if args[1] == 'catalog':
                return subprocess.CompletedProcess([], 0, b'{"documents":[]}', b'')
            return result
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / 'result.json'
            script = str(Path(__file__).with_name('explore_eval.py'))
            with patch.object(sys, 'argv', [script, str(output)]), patch('builtins.open', side_effect=synthetic_open), \
                    patch.dict('os.environ', {'EVAL_CONTENT_DATA': directory}), \
                    patch('subprocess.run', side_effect=run), contextlib.redirect_stdout(io.StringIO()) as stdout:
                try:
                    runpy.run_path(script, run_name='__main__')
                except SystemExit as error:
                    self.assertNotEqual(error.code, 0)
                    self.assertFalse(output.exists())
                    return str(error.code), None
            self.assertIn('context footprint by mode', stdout.getvalue())
            self.assertIn('top-src', stdout.getvalue())
            self.assertIn('dup-bytes', stdout.getvalue())
            return None, json.loads(output.read_text())['rows'][0]

    def test_explore_footprint(self):
        hits = [{**SearchResultTests.hit, 'docId': 'one', 'version': 'v1'},
                {**SearchResultTests.hit, 'docId': 'one', 'version': 'v1', 'start': 9},
                {**SearchResultTests.hit, 'source': 'other.pdf', 'docId': 'two', 'version': 'v2', 'text': '字'}]
        error, row = self.evaluate(subprocess.CompletedProcess([], 0, json.dumps({'hits': hits}).encode(), b''))
        self.assertIsNone(error)
        self.assertEqual(row['joint8']['top_source_share'], 2 / 3)
        self.assertEqual(row['joint8']['dup_bytes'], 8)
        self.assertEqual(row['joint8']['bytes'], 19)
        self.assertEqual(row['joint8']['core'], [1, 1])
        self.assertEqual(row['each8']['dup_bytes'], 27)
        self.assertEqual(row['each8']['bytes'], 38)

    def test_explore_empty(self):
        error, row = self.evaluate(subprocess.CompletedProcess([], 0, b'{"hits":[]}', b''))
        self.assertIsNone(error)
        for mode in ('joint8', 'joint20', 'each8', 'doc8', 'doc20'):
            self.assertEqual(row[mode]['top_source_share'], 0)
            self.assertEqual(row[mode]['dup_bytes'], 0)

    def test_explore_bad_search_aborts(self):
        for result in (subprocess.CompletedProcess([], 7, b'{"hits":[]}', b'synthetic failure'),
                       subprocess.CompletedProcess([], 0, b'not json', b''),
                       subprocess.CompletedProcess([], 0, b'{}', b''),
                       subprocess.CompletedProcess([], 0, b'{"hits":[{}]}', b'')):
            error, row = self.evaluate(result)
            self.assertIsNone(row)
            self.assertTrue(error)


if __name__ == '__main__':
    unittest.main()
