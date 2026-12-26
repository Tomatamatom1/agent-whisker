"""Single-page reading experiment for table-location questions: does the page that holds the evidence answer them?
Annotations specify the pages; no retrieval is involved. Ask about the two versions separately.

python3 -I probe_tables.py <prepare.py-work-directory> <temporary-output.jsonl> --ids ID,ID,... [--ask]
    [--anchors-only] [--url URL] [--model MODEL] [--key-env VAR]
--ids names the questions of the work directory to use. By default, print only page numbers and byte counts. --ask
sends two chat requests per question (the page as pdftotext gives it, plain and with -layout); adding --anchors-only
supplies only the annotated lines, one request per question. Requests go to an OpenAI-compatible chat completions
endpoint, --url (or EVAL_CHAT_URL) with --model (or EVAL_CHAT_MODEL) and the bearer key in the variable --key-env
names (default EVAL_CHAT_KEY); there is no default endpoint or model.
EVAL_SOURCE_PREFIX names the approved corpus label prefix; each PDF must carry a label under it. The PDF is read
through corpus.original_file(): ~/<label> by default, or under EVAL_CORPUS_ROOT when the corpus has moved.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.request

# python3 -I leaves the script directory off sys.path; corpus.py lives beside this file. Write no __pycache__ into the checkout.
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.dont_write_bytecode = True
from corpus import CorpusPathError, original_file  # noqa: E402


PROMPT = ('只根据所给的一页回答。写出答案、单位和支持该答案的行列标签。'
          '无法从这一页确定就写“证据不足”。请用中文，最多两句话。')


def answer(chat, case):
    """Ask the chat endpoint (url, model, key) one case; return the output row, with the answer or the error class."""
    url, model, key = chat
    qid, arm, page, question, passage = case
    label = '标注行' if arm == 'anchors' else f'PDF 第 {page} 页'
    body = {'model': model, 'messages': [
        {'role': 'system', 'content': PROMPT},
        {'role': 'user', 'content': f'{question}\n\n{label}\n{passage}'}]}
    headers = {'Content-Type': 'application/json', **({'Authorization': f'Bearer {key}'} if key else {})}
    request = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers)
    row = {'id': qid, 'arm': arm, 'page': page}
    try:
        with urllib.request.urlopen(request, timeout=100) as response:
            data = json.load(response)
        row.update(answer=data['choices'][0]['message']['content'], usage=data.get('usage'))
    except (OSError, KeyError, IndexError, ValueError) as error:
        row['error'] = type(error).__name__
    return row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('work', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--ids', required=True, help='comma-separated ids of the table questions')
    parser.add_argument('--ask', action='store_true')
    parser.add_argument('--anchors-only', action='store_true')
    parser.add_argument('--url', default=os.environ.get('EVAL_CHAT_URL'), help='chat completions endpoint, full URL')
    parser.add_argument('--model', default=os.environ.get('EVAL_CHAT_MODEL'))
    parser.add_argument('--key-env', default='EVAL_CHAT_KEY', help='environment variable holding the bearer key')
    args = parser.parse_args()
    ids = {i for i in args.ids.split(',') if i}
    if args.ask and not (args.url and args.model):
        parser.error('--ask needs --url (or EVAL_CHAT_URL) and --model (or EVAL_CHAT_MODEL)')
    chat = (args.url, args.model, os.environ.get(args.key_env))
    manifest = {m['n']: m for m in json.loads((args.work / 'manifest.json').read_text())}
    cases = []
    if not os.environ.get('EVAL_SOURCE_PREFIX', '').strip('/'):
        parser.error('set EVAL_SOURCE_PREFIX')
    for line in (args.work / 'questions.jsonl').read_text().splitlines():
        q = json.loads(line)
        if q['id'] not in ids:
            continue
        m = manifest[q['doc']]
        text = (args.work / 'texts' / m['text']).read_text()
        anchor = q['evidence'][0]['contains']
        if text.count(anchor) != 1:
            raise ValueError(q['id'])
        page = text[:text.index(anchor)].count('\f') + 1
        try:
            pdf = original_file(m['source'], confine=True)
        except CorpusPathError as error:
            raise SystemExit(f"{q['id']}: cannot use the PDF: {error}") from error
        if args.anchors_only:
            passage = '\n'.join(e['contains'] for e in q['evidence'])
            cases.append((q['id'], 'anchors', page, q['zh'], passage))
            continue
        for arm, flags in [('plain', []), ('layout', ['-layout'])]:
            cmd = ['pdftotext', *flags, '-enc', 'UTF-8', '-f', str(page), '-l', str(page), str(pdf), '-']
            passage = subprocess.run(cmd, capture_output=True, check=True, timeout=10).stdout.decode()
            print(q['id'], arm, page, len(passage.encode()), flush=True)
            cases.append((q['id'], arm, page, q['zh'], passage))
    if len(cases) != len(ids) * (1 if args.anchors_only else 2) or {case[0] for case in cases} != ids:
        raise ValueError('every id in --ids must name one question of the work directory')
    if args.ask:
        with args.output.open('x') as out, ThreadPoolExecutor(max_workers=3) as pool:
            for row in pool.map(lambda case: answer(chat, case), cases):
                print(json.dumps(row, ensure_ascii=False), file=out, flush=True)


if __name__ == '__main__':
    main()
