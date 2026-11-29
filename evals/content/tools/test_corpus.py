# Test how eval tools find original corpus files from store source labels, using synthetic directory trees only.
# No real PDFs: pdftotext is replaced by a stub that records the path it was asked to read.
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True  # Loading corpus.py must not leave __pycache__ in the checkout.
TOOLS = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('corpus', TOOLS / 'corpus.py')
corpus = importlib.util.module_from_spec(spec)
spec.loader.exec_module(corpus)

PREFIX = 'synthetic/eval-corpus'
TABLE_IDS = tuple(f't{i}' for i in range(1, 9))
TABLE_ARGS = ['--ids', ','.join(TABLE_IDS)]


class Tree:
    """A temporary home with the corpus at its labelled place and a moved copy elsewhere."""

    def __init__(self, root):
        self.root = Path(root)
        self.home = self.root / 'home'
        self.moved = self.root / 'moved'
        self.outside = self.root / 'outside'
        for base in (self.home / PREFIX, self.moved, self.outside):
            (base / 'sub').mkdir(parents=True)
            (base / 'sub' / 'a.pdf').write_bytes(b'%PDF synthetic')
        (self.outside / 'secret.pdf').write_bytes(b'%PDF outside')

    def env(self, **values):
        return {key: value for key, value in values.items() if value is not None}


class OriginalFileTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.tree = Tree(directory.name)

    def resolve(self, source, confine=False, **env):
        return corpus.original_file(source, confine=confine, env=self.tree.env(**env), home=self.tree.home)

    def test_unset_root_keeps_home_relative_paths(self):
        # Without EVAL_CORPUS_ROOT the label is a path under home, with no prefix or existence check.
        for env in ({}, {'EVAL_SOURCE_PREFIX': PREFIX}):
            with self.subTest(env=env):
                self.assertEqual(self.resolve(f'{PREFIX}/sub/a.pdf', **env), self.tree.home / PREFIX / 'sub/a.pdf')
                self.assertEqual(self.resolve('elsewhere/missing.pdf', **env), self.tree.home / 'elsewhere/missing.pdf')

    def test_unset_root_confined_to_prefix_under_home(self):
        path = self.resolve(f'{PREFIX}/sub/a.pdf', confine=True, EVAL_SOURCE_PREFIX=PREFIX + '/')
        self.assertEqual(path, (self.tree.home / PREFIX / 'sub/a.pdf').resolve())
        (self.tree.home / PREFIX / 'link.pdf').symlink_to(self.tree.outside / 'secret.pdf')
        for source in ('elsewhere/a.pdf', f'{PREFIX}/../x.pdf', f'{PREFIX}/link.pdf'):
            with self.subTest(source=source), self.assertRaises(corpus.CorpusPathError):
                self.resolve(source, confine=True, EVAL_SOURCE_PREFIX=PREFIX)
        with self.assertRaises(corpus.CorpusPathError):
            self.resolve(f'{PREFIX}/sub/a.pdf', confine=True)

    def test_root_maps_prefix_to_moved_directory(self):
        for confine in (False, True):
            with self.subTest(confine=confine):
                path = self.resolve(f'{PREFIX}/sub/a.pdf', confine=confine,
                                    EVAL_SOURCE_PREFIX='/' + PREFIX + '/', EVAL_CORPUS_ROOT=str(self.tree.moved))
                self.assertEqual(path, (self.tree.moved / 'sub/a.pdf').resolve())

    def test_root_through_symlinked_root_and_inner_symlink(self):
        alias = self.tree.root / 'alias'
        alias.symlink_to(self.tree.moved, target_is_directory=True)
        (self.tree.moved / 'inner.pdf').symlink_to(self.tree.moved / 'sub' / 'a.pdf')
        path = self.resolve(f'{PREFIX}/inner.pdf', EVAL_SOURCE_PREFIX=PREFIX, EVAL_CORPUS_ROOT=str(alias))
        self.assertEqual(path, (self.tree.moved / 'sub/a.pdf').resolve())

    def test_root_rejects_sources_outside_prefix(self):
        for source in ('elsewhere/sub/a.pdf', PREFIX, PREFIX + '/', PREFIX + 'x/sub/a.pdf', 'sub/a.pdf'):
            with self.subTest(source=source), self.assertRaisesRegex(corpus.CorpusPathError, 'EVAL_SOURCE_PREFIX'):
                self.resolve(source, EVAL_SOURCE_PREFIX=PREFIX, EVAL_CORPUS_ROOT=str(self.tree.moved))

    def test_root_rejects_escapes(self):
        (self.tree.moved / 'escape.pdf').symlink_to(self.tree.outside / 'secret.pdf')
        (self.tree.moved / 'escape-dir').symlink_to(self.tree.outside, target_is_directory=True)
        for source in (f'{PREFIX}/../outside/secret.pdf', f'{PREFIX}/sub/../sub/a.pdf', f'{PREFIX}//etc/hosts',
                       f'{PREFIX}/escape.pdf', f'{PREFIX}/escape-dir/secret.pdf'):
            with self.subTest(source=source), self.assertRaises(corpus.CorpusPathError):
                self.resolve(source, EVAL_SOURCE_PREFIX=PREFIX, EVAL_CORPUS_ROOT=str(self.tree.moved))

    def test_root_settings_and_missing_files(self):
        cases = [({'EVAL_CORPUS_ROOT': str(self.tree.moved)}, f'{PREFIX}/sub/a.pdf', 'EVAL_SOURCE_PREFIX'),
                 ({'EVAL_SOURCE_PREFIX': PREFIX, 'EVAL_CORPUS_ROOT': 'moved'}, f'{PREFIX}/sub/a.pdf', 'absolute'),
                 ({'EVAL_SOURCE_PREFIX': PREFIX, 'EVAL_CORPUS_ROOT': str(self.tree.root / 'none')},
                  f'{PREFIX}/sub/a.pdf', 'EVAL_CORPUS_ROOT'),
                 ({'EVAL_SOURCE_PREFIX': PREFIX, 'EVAL_CORPUS_ROOT': str(self.tree.moved)}, f'{PREFIX}/sub/b.pdf', 'not found'),
                 ({'EVAL_SOURCE_PREFIX': PREFIX, 'EVAL_CORPUS_ROOT': str(self.tree.moved)}, f'{PREFIX}/sub', 'not a file')]
        for env, source, message in cases:
            with self.subTest(env=env, source=source), self.assertRaisesRegex(corpus.CorpusPathError, message):
                self.resolve(source, **env)


class ScriptTests(unittest.TestCase):
    """Run prepare.py and probe_tables.py in-process with pdftotext stubbed, and check which files they read."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.tree = Tree(directory.name)
        self.data = self.tree.root / 'data'
        self.data.mkdir()

    def run_script(self, script, argv, env, extract=None):
        """Run script; return (exit message or None, pdftotext commands). Its stdout is kept in self.stdout.

        extract(command) gives pdftotext's result, or raises as subprocess.run would; by default every file extracts.
        """
        calls = []

        def pdftotext(command, **kwargs):
            self.assertEqual(command[0], 'pdftotext')
            calls.append(command)
            if extract is not None:
                return extract(command)
            return subprocess.CompletedProcess(command, 0, 'page text\fsecond page\n'.encode(), b'')

        environ = {key: value for key, value in os.environ.items()
                   if key not in ('EVAL_SOURCE_PREFIX', 'EVAL_CORPUS_ROOT')}
        environ.update(HOME=str(self.tree.home), EVAL_CONTENT_DATA=str(self.data), **env)
        path = str(TOOLS / script)
        self.stdout = io.StringIO()
        with patch.object(sys, 'argv', [path, *argv]), patch.dict(os.environ, environ, clear=True), \
                patch('subprocess.run', side_effect=pdftotext), contextlib.redirect_stdout(self.stdout):
            try:
                runpy.run_path(path, run_name='__main__')
            except SystemExit as error:
                if error.code not in (None, 0):
                    return str(error.code), calls
        return None, calls

    def rooted(self):
        """The settings that confine preparation to the moved corpus."""
        return {'EVAL_SOURCE_PREFIX': PREFIX, 'EVAL_CORPUS_ROOT': str(self.tree.moved)}

    def write_manifest(self, sources):
        with (self.data / 'manifest.jsonl').open('w', encoding='utf-8') as out:
            for n, source in enumerate(sources, 1):
                print(json.dumps({'n': n, 'source': source, 'group': 'synthetic'}), file=out)
        (self.data / 'questions.jsonl').write_text('', encoding='utf-8')

    def test_prepare_without_root_stops_before_reading_anything(self):
        # Without a root a label is any path under home, and an absolute one any path at all: nothing is read.
        self.write_manifest([f'{PREFIX}/sub/a.pdf', 'elsewhere/b.pdf', str(self.tree.outside / 'secret.pdf')])
        work = self.tree.root / 'work'
        for env in ({}, {'EVAL_SOURCE_PREFIX': PREFIX}):
            with self.subTest(env=env):
                error, calls = self.run_script('prepare.py', [str(work)], env)
                self.assertEqual(error, 'set EVAL_CORPUS_ROOT to the absolute path of the corpus folder and '
                                        'EVAL_SOURCE_PREFIX to the label prefix it was ingested under: prepare.py '
                                        'reads original files only inside EVAL_CORPUS_ROOT')
                self.assertEqual(calls, [])
                self.assertFalse(work.exists(), 'no work directory is made')

    def test_prepare_reads_from_moved_root(self):
        self.write_manifest([f'{PREFIX}/sub/a.pdf'])
        work = self.tree.root / 'work'
        error, calls = self.run_script('prepare.py', [str(work)], {
            'EVAL_SOURCE_PREFIX': PREFIX, 'EVAL_CORPUS_ROOT': str(self.tree.moved)})
        self.assertIsNone(error)
        self.assertEqual([Path(c[-2]) for c in calls], [(self.tree.moved / 'sub/a.pdf').resolve()])
        manifest = json.loads((work / 'manifest.json').read_text())
        self.assertEqual(manifest[0]['source'], f'{PREFIX}/sub/a.pdf', 'the label stays as ingested')
        self.assertEqual((work / 'texts' / '001.txt').read_text(), 'page text\fsecond page\n')

    def test_prepare_stops_before_extracting_when_a_source_cannot_resolve(self):
        (self.tree.moved / 'sub' / 'link.pdf').symlink_to(self.tree.outside / 'secret.pdf')
        for source in ('elsewhere/a.pdf', f'{PREFIX}/../outside/secret.pdf', f'{PREFIX}/sub/missing.pdf',
                       str(self.tree.outside / 'secret.pdf'), f'{PREFIX}/sub/link.pdf'):
            with self.subTest(source=source):
                self.write_manifest([f'{PREFIX}/sub/a.pdf', source])
                work = self.tree.root / 'work-fail'
                error, calls = self.run_script('prepare.py', [str(work)], self.rooted())
                self.assertIsNotNone(error)
                self.assertEqual(calls, [])
                self.assertFalse((work / 'manifest.json').exists())

    def test_prepare_without_questions_writes_the_texts_and_says_what_comes_next(self):
        (self.tree.moved / 'sub' / 'b.pdf').write_bytes(b'%PDF synthetic')
        self.write_manifest([f'{PREFIX}/sub/a.pdf', f'{PREFIX}/sub/b.pdf'])
        (self.data / 'questions.jsonl').unlink()
        work = self.tree.root / 'work'
        error, calls = self.run_script('prepare.py', [str(work)], self.rooted())
        self.assertIsNone(error)
        self.assertEqual(len(calls), 2)
        self.assertEqual(sorted(p.name for p in (work / 'texts').iterdir()), ['001.txt', '002.txt'])
        self.assertEqual(len(json.loads((work / 'manifest.json').read_text())), 2)
        self.assertTrue((work / 'validate.py').is_file())
        self.assertFalse((work / 'questions.jsonl').exists())
        self.assertIn('no questions yet', self.stdout.getvalue())
        self.assertIn('run prepare.py again', self.stdout.getvalue())

    def test_prepare_names_every_document_it_cannot_extract(self):
        (self.tree.moved / 'docs').mkdir()
        for name in ('broken.pdf', 'notes.md', 'locked.pdf'):
            (self.tree.moved / 'docs' / name).write_bytes(b'synthetic')
        self.write_manifest([f'{PREFIX}/docs/broken.pdf', f'{PREFIX}/sub/a.pdf', f'{PREFIX}/docs/notes.md',
                             f'{PREFIX}/docs/locked.pdf'])
        failing = {'broken.pdf': (1, b'Syntax Error: Couldn\'t find trailer dictionary\n'),
                   'locked.pdf': (3, b'Command Line Error: Incorrect password\n')}

        def extract(command):
            code, stderr = failing.get(Path(command[-2]).name, (0, b''))
            return subprocess.CompletedProcess(command, code, b'' if code else b'page text\n', stderr)

        work = self.tree.root / 'work'
        error, calls = self.run_script('prepare.py', [str(work)], self.rooted(), extract=extract)
        self.assertIsNotNone(error)
        self.assertEqual([Path(c[-2]).name for c in calls], ['broken.pdf', 'a.pdf', 'locked.pdf'],
                         'every PDF is tried; the Markdown file is not given to pdftotext')
        for line in (f'document 1 ({PREFIX}/docs/broken.pdf): pdftotext exited 1: '
                     'Syntax Error: Couldn\'t find trailer dictionary',
                     f'document 3 ({PREFIX}/docs/notes.md): not a PDF; this kit extracts PDF files only',
                     f'document 4 ({PREFIX}/docs/locked.pdf): pdftotext exited 3: Command Line Error: Incorrect password'):
            self.assertIn(line, error)
        self.assertNotIn('a.pdf', error)
        self.assertFalse((work / 'manifest.json').exists(), 'no manifest names an empty or missing text')

    def test_prepare_without_pdftotext_says_so_in_one_sentence(self):
        self.write_manifest([f'{PREFIX}/sub/a.pdf'])

        def extract(command):
            raise FileNotFoundError(2, 'No such file or directory', 'pdftotext')

        error, _ = self.run_script('prepare.py', [str(self.tree.root / 'work')], self.rooted(), extract=extract)
        self.assertEqual(error, 'pdftotext was not found: install poppler, which provides it, and run prepare.py again')

    def write_table_work(self, source):
        work = self.tree.root / 'tables'
        (work / 'texts').mkdir(parents=True)
        (work / 'texts' / '001.txt').write_text('first page\fanchor line for the synthetic table\n', encoding='utf-8')
        (work / 'manifest.json').write_text(json.dumps([{'n': 1, 'text': '001.txt', 'source': source}]), encoding='utf-8')
        with (work / 'questions.jsonl').open('w', encoding='utf-8') as out:
            for qid in TABLE_IDS:
                print(json.dumps({'id': qid, 'doc': 1, 'zh': '合成问题',
                                  'evidence': [{'contains': 'anchor line for the synthetic table'}]}), file=out)
        return work

    def test_probe_tables_reads_pages_from_home_or_root(self):
        for env, expected in (({}, self.tree.home / PREFIX / 'sub/a.pdf'),
                              ({'EVAL_CORPUS_ROOT': str(self.tree.moved)}, self.tree.moved / 'sub/a.pdf')):
            with self.subTest(env=env):
                work = self.write_table_work(f'{PREFIX}/sub/a.pdf')
                error, calls = self.run_script('probe_tables.py', [str(work), str(work / 'out.jsonl'), *TABLE_ARGS],
                                               {'EVAL_SOURCE_PREFIX': PREFIX, **env})
                self.assertIsNone(error)
                self.assertEqual(len(calls), 16)
                self.assertEqual({Path(c[-2]) for c in calls}, {expected.resolve()})
                self.assertTrue(all(c[c.index('-f') + 1] == '2' for c in calls))
                self.assertFalse((work / 'out.jsonl').exists(), 'without --ask nothing is written')
                for path in sorted(work.rglob('*'), reverse=True):
                    path.rmdir() if path.is_dir() else path.unlink()
                work.rmdir()

    def test_probe_tables_rejects_sources_outside_the_corpus(self):
        for env, source in (({}, 'elsewhere/a.pdf'),
                            ({'EVAL_CORPUS_ROOT': str(self.tree.moved)}, 'elsewhere/a.pdf'),
                            ({'EVAL_CORPUS_ROOT': str(self.tree.moved)}, f'{PREFIX}/../outside/secret.pdf')):
            with self.subTest(env=env, source=source):
                work = self.write_table_work(source)
                error, calls = self.run_script('probe_tables.py', [str(work), str(work / 'out.jsonl'), *TABLE_ARGS],
                                               {'EVAL_SOURCE_PREFIX': PREFIX, **env})
                self.assertIsNotNone(error)
                self.assertEqual(calls, [])
                for path in sorted(work.rglob('*'), reverse=True):
                    path.rmdir() if path.is_dir() else path.unlink()
                work.rmdir()


if __name__ == '__main__':
    unittest.main()
