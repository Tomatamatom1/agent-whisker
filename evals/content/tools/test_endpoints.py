# Synthetic tests for the settings of the content-eval scripts that call a model or read a pattern from the caller:
# rerank_eval.py and probe_rankers.py --judge (a judge endpoint), probe_tables.py --ask and probe_agent.py (a chat
# endpoint), and explore_eval.py's navigation-file pattern. None has a built-in endpoint, model or key: each refuses to
# run without them and sends to exactly what it is given. Also the environment probe_agent.py starts the MCP server
# with, which turns the server's optional extras off; that rerank_eval.py sends only open-tier passages, and that
# probe_agent.py sends nothing of collected sessions.
# Requests are caught by a patched urlopen and agent-whisker calls by a patched subprocess.run, except in one probe_agent.py
# test, which runs this checkout's CLI on made-up stores in a temporary home against a stub chat endpoint on 127.0.0.1.
# No real store, corpus, outside host or model is touched.
import contextlib
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import MagicMock, patch

sys.dont_write_bytecode = True  # Loading a script as a module must not leave __pycache__ in the checkout.
TOOLS = Path(__file__).resolve().parent
REPO = TOOLS.parents[2]
URL, MODEL, KEY = 'http://judge.invalid/v1/score', 'judge-1', 'k-1'
SETTINGS = ('EVAL_SCORE_URL', 'EVAL_SCORE_MODEL', 'EVAL_SCORE_KEY', 'EVAL_CHAT_URL', 'EVAL_CHAT_MODEL', 'EVAL_CHAT_KEY',
            'EVAL_NAV_PATTERN')
PREFIX = 'synthetic/eval-corpus'


def environment(**values):
    """os.environ without any endpoint or pattern setting, plus values."""
    env = {k: v for k, v in os.environ.items() if k not in SETTINGS}
    env.update(values)
    return patch.dict(os.environ, env, clear=True)


def answer(payload):
    """A urlopen stand-in whose response reads as payload (JSON)."""
    response = MagicMock()
    response.__enter__.return_value.read.return_value = json.dumps(payload).encode()
    response.__enter__.return_value.status = 200
    return response


def run_script(name, argv, urlopen=None, search=None):
    """Run a tool as __main__ with argv; return (exit code or None, stdout, stderr)."""
    stdout, stderr = io.StringIO(), io.StringIO()
    with patch.object(sys, 'argv', [str(TOOLS / name), *argv]), \
            patch('urllib.request.urlopen', urlopen or MagicMock(side_effect=AssertionError('no request expected'))), \
            patch('subprocess.run', search or MagicMock(side_effect=AssertionError('no agent-whisker call expected'))), \
            contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        try:
            runpy.run_path(str(TOOLS / name), run_name='__main__')
        except SystemExit as error:
            return error.code, stdout.getvalue(), stderr.getvalue()
    return None, stdout.getvalue(), stderr.getvalue()


def sent(urlopen):
    """The (url, body, headers) of every Request passed to a patched urlopen, headers with lower-case names."""
    out = []
    for call in urlopen.call_args_list:
        request = call.args[0]
        out.append((request.full_url, json.loads(request.data), {k.lower(): v for k, v in request.header_items()}))
    return out


class RerankEvalTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        (root / 'texts').mkdir()
        (root / 'texts' / 'doc.txt').write_text('evidence', encoding='utf-8')
        (root / 'manifest.json').write_text(json.dumps([
            {'n': 1, 'text': 'doc.txt', 'source': 'synthetic.txt', 'group': 'synthetic'}]), encoding='utf-8')
        (root / 'questions.jsonl').write_text(json.dumps({
            'id': 'q1', 'doc': 1, 'kind': 'prose', 'zh': '证据', 'en': 'proof', 'agent': ['evidence'],
            'evidence': [{'contains': 'evidence'}]}) + '\n', encoding='utf-8')
        self.argv = [str(root), str(root / 'out.json')]
        hits = {'hits': [{'tier': 'open', 'source': 'synthetic.txt', 'start': 0, 'end': 8, 'text': 'evidence',
                          'title': 'T', 'headings': ['H']}]}
        self.search = MagicMock(return_value=MagicMock(returncode=0, stdout=json.dumps(hits).encode(), stderr=b''))

    def tearDown(self):
        self.dir.cleanup()

    def test_refuses_without_an_endpoint(self):
        with environment():
            code, _, _ = run_script('rerank_eval.py', self.argv, search=self.search)
        self.assertNotIn(code, (None, 0))
        self.assertIn('EVAL_SCORE_URL', str(code))
        self.search.assert_not_called()

    def test_sends_to_the_configured_endpoint(self):
        for key, header in ((KEY, f'Bearer {KEY}'), (None, None)):
            with self.subTest(key=key):
                urlopen = MagicMock(return_value=answer({'answers': {'a': {'noul': 1}}, 'usage': {'input_tokens': 1}}))
                values = {'EVAL_SCORE_URL': URL, 'EVAL_SCORE_MODEL': MODEL, **({'EVAL_SCORE_KEY': key} if key else {})}
                with environment(**values):
                    code, _, _ = run_script('rerank_eval.py', self.argv, urlopen=urlopen, search=self.search)
                self.assertIsNone(code)
                (url, body, headers), = sent(urlopen)
                self.assertEqual((url, body['model']), (URL, MODEL))
                self.assertEqual(headers.get('authorization'), header)

    def test_only_open_passages_reach_the_judge(self):
        # As core's reranker and score_candidates.py: only open-tier passages are sent. A passage of any other tier is
        # not scored and keeps its lexical slot, as core keeps it, so the open ones are reordered around it.
        hit = {'start': 0, 'end': 8, 'title': 'T', 'headings': []}
        hits = {'hits': [{**hit, 'tier': 'personal', 'source': 'private.txt', 'text': 'made-up private passage'},
                         {**hit, 'tier': 'open', 'source': 'other.txt', 'text': 'unrelated'},
                         {**hit, 'tier': 'open', 'source': 'synthetic.txt', 'text': 'evidence'}]}
        search = MagicMock(return_value=MagicMock(returncode=0, stdout=json.dumps(hits).encode(), stderr=b''))
        scores = {'unrelated': 0.1, 'evidence': 0.9}

        def reply(request, timeout=None):
            return answer({'answers': {'a': {'noul': scores[json.loads(request.data)['state']['passage']]}}})

        urlopen = MagicMock(side_effect=reply)
        with environment(EVAL_SCORE_URL=URL, EVAL_SCORE_MODEL=MODEL):
            code, _, _ = run_script('rerank_eval.py', self.argv, urlopen=urlopen, search=search)
        self.assertIsNone(code)
        self.assertEqual(sorted(body['state']['passage'] for _, body, _ in sent(urlopen)), ['evidence', 'unrelated'])
        row, = json.loads(Path(self.argv[1]).read_text(encoding='utf-8'))
        self.assertEqual((row['base'], row['rerank']), (3, 2))


class ProbeRankersTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        hit = {'tier': 'open', 'scope': 'user', 'source': f'{PREFIX}/a.pdf', 'title': 'T', 'headings': ['H'],
               'text': 'the evidence line'}
        question = {'id': 'q1', 'question': '问题', 'source': f'{PREFIX}/a.pdf', 'spans': [['evidence line', 4, 17]],
                    'hits': [hit]}
        (root / 'candidates.json').write_text(json.dumps([question]), encoding='utf-8')
        self.root = root

    def tearDown(self):
        self.dir.cleanup()

    def argv(self, *extra):
        return [str(self.root / 'candidates.json'), str(self.root / f'out-{len(list(self.root.iterdir()))}.jsonl'),
                '--judge', *extra]

    def test_refuses_without_an_endpoint(self):
        with environment(EVAL_SOURCE_PREFIX=PREFIX):
            code, _, stderr = run_script('probe_rankers.py', self.argv())
        self.assertEqual(code, 2)
        self.assertIn('EVAL_SCORE_URL', stderr)

    def test_any_number_of_questions_reaches_the_configured_endpoint(self):
        urlopen = MagicMock(return_value=answer({'answers': {'a': {'noul': 0.7}}, 'usage': {'input_tokens': 3}}))
        with environment(EVAL_SOURCE_PREFIX=PREFIX, EVAL_SCORE_URL=URL, EVAL_SCORE_KEY=KEY):
            code, _, _ = run_script('probe_rankers.py', self.argv('--judge-model', MODEL), urlopen=urlopen)
        self.assertIsNone(code)
        self.assertTrue(urlopen.call_args_list)
        for url, body, headers in sent(urlopen):
            self.assertEqual((url, body['model'], headers.get('authorization')), (URL, MODEL, f'Bearer {KEY}'))


class ProbeTablesTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        work = root / 'work'
        (work / 'texts').mkdir(parents=True)
        (work / 'texts' / 'doc.txt').write_text('page one\n\fTable 2: rates by year\n', encoding='utf-8')
        (work / 'manifest.json').write_text(json.dumps([{'n': 1, 'text': 'doc.txt', 'source': f'{PREFIX}/a.pdf'}]),
                                            encoding='utf-8')
        (work / 'questions.jsonl').write_text(json.dumps({
            'id': 't1', 'doc': 1, 'zh': '表里的数是多少', 'evidence': [{'contains': 'Table 2: rates by year'}]}) + '\n',
            encoding='utf-8')
        corpus = root / 'corpus'
        corpus.mkdir()
        (corpus / 'a.pdf').write_bytes(b'%PDF-1.4\n')
        self.root, self.work, self.corpus = root, work, corpus

    def tearDown(self):
        self.dir.cleanup()

    def test_refuses_to_ask_without_an_endpoint(self):
        with environment(EVAL_SOURCE_PREFIX=PREFIX, EVAL_CORPUS_ROOT=str(self.corpus)):
            code, _, stderr = run_script('probe_tables.py', [str(self.work), str(self.root / 'out.jsonl'), '--ids',
                                                             't1', '--anchors-only', '--ask'])
        self.assertEqual(code, 2)
        self.assertIn('EVAL_CHAT_URL', stderr)

    def test_asks_the_configured_endpoint_about_the_given_ids(self):
        urlopen = MagicMock(return_value=answer({'choices': [{'message': {'content': '3.5%'}}], 'usage': {}}))
        with environment(EVAL_SOURCE_PREFIX=PREFIX, EVAL_CORPUS_ROOT=str(self.corpus), EVAL_CHAT_URL=URL,
                         EVAL_CHAT_MODEL=MODEL, EVAL_CHAT_KEY=KEY):
            code, _, _ = run_script('probe_tables.py', [str(self.work), str(self.root / 'out.jsonl'), '--ids', 't1',
                                                        '--anchors-only', '--ask'], urlopen=urlopen)
        self.assertIsNone(code)
        (url, body, headers), = sent(urlopen)
        self.assertEqual((url, body['model'], headers.get('authorization')), (URL, MODEL, f'Bearer {KEY}'))
        row = json.loads((self.root / 'out.jsonl').read_text(encoding='utf-8'))
        self.assertEqual((row['id'], row['answer']), ('t1', '3.5%'))


class ProbeAgentTests(unittest.TestCase):
    def test_refuses_without_an_endpoint(self):
        with tempfile.TemporaryDirectory() as directory, environment(EVAL_SOURCE_PREFIX=PREFIX,
                                                                     EVAL_CONTENT_DATA=directory):
            code, _, stderr = run_script('probe_agent.py', [str(Path(directory) / 'store'),
                                                            str(Path(directory) / 'out.jsonl')])
        self.assertEqual(code, 2)
        self.assertIn('EVAL_CHAT_URL', stderr)

    def test_a_chat_request_goes_to_the_configured_endpoint(self):
        spec = importlib.util.spec_from_file_location('probe_agent', TOOLS / 'probe_agent.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        for key, header in ((KEY, f'Bearer {KEY}'), (None, None)):
            with self.subTest(key=key):
                request = module.chat_request(URL, key, {'model': MODEL, 'messages': []})
                headers = {k.lower(): v for k, v in request.header_items()}
                self.assertEqual((request.full_url, json.loads(request.data)['model']), (URL, MODEL))
                self.assertEqual(headers.get('authorization'), header)

    def test_the_server_runs_without_optional_extras(self):
        spec = importlib.util.spec_from_file_location('probe_agent', TOOLS / 'probe_agent.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        reply = json.dumps({'jsonrpc': '2.0', 'id': 2, 'result': {'tools': []}}) + '\n'
        for given in ({}, {'AGENT_WHISKER_PRAISE': 'a line of the caller'}):
            with self.subTest(given=given), patch('subprocess.run', return_value=MagicMock(stdout=reply)) as run:
                self.assertEqual(module.rpc({'AGENT_WHISKER_HOME': '/w/store', **given}, 'tools/list', {}), {'tools': []})
                env = run.call_args.kwargs['env']
                self.assertEqual((env['AGENT_WHISKER_PRAISE'], env['AGENT_WHISKER_HOME']), ('off', '/w/store'))

    def made_up(self):
        """A temporary home with a corpus under PREFIX, a launcher of this checkout's CLI, probe_agent.json and a stub
        chat endpoint on 127.0.0.1 that asks for one library_search, then one library_read of the document found, then
        answers, recording every request. Returns (store maker, probe runner, the requests received)."""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name).resolve()
        self.assertTrue(str(root).startswith(str(Path(tempfile.gettempdir()).resolve())), root)
        home, data = root / 'home', root / 'data'
        corpus = home / PREFIX
        corpus.mkdir(parents=True)
        (corpus / 'lantern.md').write_text('# Lantern care\n\nThe brass lantern wick needs trimming every week.\n',
                                           encoding='utf-8')
        data.mkdir()
        (data / 'probe_agent.json').write_text(json.dumps([['q1', 'brass lantern wick']]), encoding='utf-8')
        launcher = home / '.local' / 'bin' / 'agent-whisker'
        launcher.parent.mkdir(parents=True)
        main = REPO / 'packages' / 'cli' / 'src' / 'main.ts'
        launcher.write_text(f'#!/bin/sh\nexec "{shutil.which("node")}" "{main}" "$@"\n', encoding='utf-8')
        launcher.chmod(0o755)
        base = {k: v for k, v in os.environ.items() if k not in SETTINGS and not k.startswith('AGENT_WHISKER_')}
        base.update({'HOME': str(home), 'AGENT_WHISKER_RERANK': 'off', 'no_proxy': '*', 'NO_PROXY': '*'})

        def made_store(name, session_text=None):
            """init and ingest the corpus; with session_text, one Claude Code session saying it, then sessions sync."""
            store = root / name
            env = {**base, 'AGENT_WHISKER_HOME': str(store), 'AGENT_WHISKER_KEYSTORE': f'file:{root / "keys"}'}
            for command in (['init'], ['ingest', str(corpus)]):
                subprocess.run([str(launcher), *command], env=env, check=True, capture_output=True, timeout=60)
            if session_text is not None:
                project = home / '.claude' / 'projects' / '-made-up'
                project.mkdir(parents=True, exist_ok=True)
                (project / 's1.jsonl').write_text(json.dumps({
                    'type': 'user', 'sessionId': 's1', 'timestamp': '2026-03-01T10:00:00.000Z', 'cwd': '/made/up',
                    'isSidechain': False, 'uuid': 's1-0', 'parentUuid': None, 'version': '2.1.328',
                    'message': {'role': 'user', 'content': session_text}}) + '\n', encoding='utf-8')
                subprocess.run([str(launcher), 'sessions', 'sync'], env=env, check=True, capture_output=True,
                               timeout=60)
            return store

        received = []

        class Chat(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers['Content-Length'])).decode('utf-8')
                received.append(body)
                tools = [m['content'] for m in json.loads(body)['messages'] if m['role'] == 'tool']
                found = re.search(r'"doc"\s*:\s*"([^"]+)"', tools[0]) if tools else None
                if not tools:
                    call = ('library_search', {'queries': ['brass lantern wick']})
                elif len(tools) == 1 and found:
                    call = ('library_read', {'doc': found.group(1)})
                else:
                    call = None
                message = ({'role': 'assistant', 'content': 'weekly'} if call is None else
                           {'role': 'assistant', 'content': None, 'tool_calls': [{
                               'id': f'c{len(tools)}', 'type': 'function',
                               'function': {'name': call[0], 'arguments': json.dumps(call[1])}}]})
                payload = json.dumps({'choices': [{'message': message}]}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Chat)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close(), thread.join(5)))

        def probe(store):
            received.clear()
            env = {**base, 'EVAL_CONTENT_DATA': str(data), 'EVAL_SOURCE_PREFIX': PREFIX}
            return subprocess.run([sys.executable, '-I', str(TOOLS / 'probe_agent.py'), str(store),
                                   str(root / f'{store.name}.jsonl'),
                                   '--url', f'http://127.0.0.1:{server.server_port}/v1/chat/completions',
                                   '--model', MODEL], env=env, capture_output=True, text=True, timeout=120)

        return made_store, probe, received

    @unittest.skipUnless(shutil.which('node'), 'node is needed to run the MCP server of this checkout')
    def test_no_session_text_reaches_the_chat_endpoint(self):
        # The server adds the store's collected sessions to library answers: a session whose words match the question
        # and name the document's file would reach the endpoint in library_search's session lines and library_read's
        # named_in. The probe refuses such a store before its first request.
        made_store, probe, received = self.made_up()
        result = probe(made_store('with-session', f'how often is the brass lantern wick trimmed? see {PREFIX}/lantern.md'
                                                  ' MADEUP-SESSION-MARK'))
        self.assertFalse(any('MADEUP-SESSION-MARK' in body for body in received), 'no session text is sent')
        self.assertFalse(any('named_in' in body for body in received), 'no count of sessions is sent')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('the store holds collected sessions', result.stderr)
        self.assertEqual(received, [], 'the probe stops before its first request')

    @unittest.skipUnless(shutil.which('node'), 'node is needed to run the MCP server of this checkout')
    def test_a_store_of_documents_alone_is_probed(self):
        made_store, probe, received = self.made_up()
        store = made_store('documents-only')
        try:
            db = sqlite3.connect((store / 'derived/state.db').as_uri() + '?mode=ro', uri=True)
            db.execute('SELECT 1')
            db.close()
        except sqlite3.OperationalError:
            # macOS's own python3 cannot open a WAL database read-only while its -shm file is absent, which is how
            # probe_agent.py reads derived/state.db; that limitation is the probe's, not this test's subject.
            self.skipTest("this Python's SQLite cannot open a WAL database read-only without its -shm file")
        result = probe(store)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(received), 3, 'search, read, answer')
        self.assertTrue(any('needs trimming every week' in body for body in received), 'the document is sent')
        self.assertFalse(any('named_in' in body for body in received))


class ExploreNavigationTests(unittest.TestCase):
    def run_explore(self, **env):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory)
            (data / 'explore.jsonl').write_text(json.dumps({'id': 'x1', 'type': 'collect', 'agent': ['kiln notes']})
                                                + '\n', encoding='utf-8')
            (data / 'explore_gold.jsonl').write_text(json.dumps({
                'id': 'x1', 'docs': [{'source': 'notes/kiln.md', 'tier': 'core', 'how': 'title'}],
                'near_miss': []}) + '\n', encoding='utf-8')
            hits = [{'source': s, 'version': s, 'docId': s, 'text': s, 'start': 0}
                    for s in ('notes/kiln.md', 'notes/README.md', 'notes/index.md')]

            def cli(args, **_):
                command = args[1]
                payload = ({'documents': [{'source': h['source'], 'title': h['source']} for h in hits], 'next': None}
                           if command == 'catalog' else {'hits': hits})
                return MagicMock(returncode=0, stdout=json.dumps(payload).encode(), stderr=b'')

            out = data / 'out.json'
            with environment(EVAL_CONTENT_DATA=directory, **env):
                code, _, _ = run_script('explore_eval.py', [str(out)], search=MagicMock(side_effect=cli))
            self.assertIsNone(code)
            return json.loads(out.read_text(encoding='utf-8'))['rows'][0]['joint8']['nav']

    def test_navigation_files_are_readme_by_default(self):
        self.assertEqual(self.run_explore(), 1)

    def test_navigation_pattern_comes_from_the_caller(self):
        self.assertEqual(self.run_explore(EVAL_NAV_PATTERN=r'(^|/)(README|index)\.md$'), 2)


if __name__ == '__main__':
    unittest.main()
