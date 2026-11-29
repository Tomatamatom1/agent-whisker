# Prepare an evaluation work directory outside the repository from private EVAL_CONTENT_DATA/manifest.jsonl.
# Extract the manifest's documents with the same commands as ingestion and copy the questions alongside them.
# Original files are found through corpus.original_file() inside EVAL_CORPUS_ROOT only, with EVAL_SOURCE_PREFIX naming
# the label prefix: the texts land in the work directory, so a manifest must not be able to name any other readable
# file. Without EVAL_CORPUS_ROOT the run stops before reading anything. Every source is resolved before the first
# extraction, so a label outside the corpus or a missing file stops the run without a partial work directory.
# A document that is not a PDF, or that pdftotext cannot extract, is named after every other one has been tried, and
# the run exits 1 without writing manifest.json, so no question is scored against an empty text. Without
# questions.jsonl yet, the texts and manifest are written and the run says so: the texts are what questions quote.
# Usage: python3 -I prepare.py <work-directory>; texts are <work-directory>/texts/<n>.txt, n zero-padded to 3 digits.
# Then run a copied validate.py there, run_eval.py <work-directory> <output.json>, or rerank_eval.py with the same arguments.
import json, os, shutil, subprocess, sys
tools = os.path.dirname(os.path.abspath(__file__))
# python3 -I leaves the script directory off sys.path; corpus.py lives beside this file. Write no __pycache__ into the checkout.
sys.path.insert(0, tools)
sys.dont_write_bytecode = True
from corpus import PREFIX_ENV, ROOT_ENV, CorpusPathError, original_file
data = os.environ.get('EVAL_CONTENT_DATA') or sys.exit('set EVAL_CONTENT_DATA to the absolute path of your evaluation data directory (the one holding manifest.jsonl and questions.jsonl)')
if not os.environ.get(ROOT_ENV):
    sys.exit(f'set {ROOT_ENV} to the absolute path of the corpus folder and {PREFIX_ENV} to the label prefix it was '
             f'ingested under: prepare.py reads original files only inside {ROOT_ENV}')
work = sys.argv[1]
with open(os.path.join(data, 'manifest.jsonl'), encoding='utf-8') as lines:
    entries = [json.loads(line) for line in lines]
try:
    sources = [original_file(m['source']) for m in entries]
except CorpusPathError as error:
    sys.exit(f'cannot locate an original file: {error}')
os.makedirs(os.path.join(work, 'texts'), exist_ok=True)
manifest, failed = [], []
for m, src in zip(entries, sources):
    name = f"document {m['n']} ({m['source']})"
    if src.suffix.lower() != '.pdf':
        failed.append(f'{name}: not a PDF; this kit extracts PDF files only')
        continue
    try:
        result = subprocess.run(['pdftotext', '-enc', 'UTF-8', str(src), '-'], capture_output=True, timeout=180)
    except FileNotFoundError:
        sys.exit('pdftotext was not found: install poppler, which provides it, and run prepare.py again')
    except subprocess.TimeoutExpired:
        failed.append(f'{name}: pdftotext did not finish within 180 seconds')
        continue
    if result.returncode != 0:
        reason = result.stderr.decode('utf-8', errors='replace').strip().splitlines()
        failed.append(f'{name}: pdftotext exited {result.returncode}' + (f': {reason[-1]}' if reason else ''))
        continue
    text = result.stdout.decode('utf-8').replace('\r\n', '\n').replace('\r', '\n')
    m['text'] = f"{m['n']:03d}.txt"
    with open(os.path.join(work, 'texts', m['text']), 'w', encoding='utf-8') as out_file:
        out_file.write(text)
    manifest.append(m)
if failed:
    sys.exit(f'{len(failed)} of {len(entries)} documents could not be extracted, so manifest.json was not written:\n'
             + '\n'.join(f'  {line}' for line in failed))
with open(os.path.join(work, 'manifest.json'), 'w', encoding='utf-8') as out_file:
    json.dump(manifest, out_file, ensure_ascii=False, indent=1)
shutil.copy(os.path.join(tools, 'validate.py'), os.path.join(work, 'validate.py'))
questions = os.path.join(data, 'questions.jsonl')
if not os.path.isfile(questions):
    print(f'{len(manifest)} documents prepared in {work}, with no questions yet: write {questions} from the texts in '
          f'{os.path.join(work, "texts")}, then run prepare.py again.')
    sys.exit(0)
shutil.copy(questions, os.path.join(work, 'questions.jsonl'))
print(len(manifest), 'documents prepared in', work)
