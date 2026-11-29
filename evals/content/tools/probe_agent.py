"""Let a chat model choose tools through the real MCP entry point for four independent questions.
Use only the explicitly specified library copy, holding documents under EVAL_SOURCE_PREFIX and no collected sessions.

EVAL_CONTENT_DATA=<private-data-directory> EVAL_SOURCE_PREFIX=<corpus-path-relative-to-home> \
    python3 -I probe_agent.py <temporary-store-containing-only-that-directory> <temporary-results.jsonl> \
    [--url URL] [--model MODEL] [--key-env VAR]
Read questions from probe_agent.json in the data directory: [[question-id, question], ...].
Allow up to four tool rounds and one final answer per question, with at most two tools per round: at most five chat
calls per question, to an OpenAI-compatible chat completions endpoint with tool calls, --url (or EVAL_CHAT_URL) with
--model (or EVAL_CHAT_MODEL) and the bearer key in the variable --key-env names (default EVAL_CHAT_KEY). There is no
default endpoint or model.
"""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import urllib.request


SOURCE_PREFIX = os.environ.get('EVAL_SOURCE_PREFIX', '').strip('/')


def chat_request(url, key, body):
    """Return the POST of body (JSON) to url, with a bearer key when key is set."""
    headers = {'Content-Type': 'application/json', **({'Authorization': f'Bearer {key}'} if key else {})}
    return urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers)


def rpc(env, method, params):
    """Start the installed MCP server with env, send one request after initialize, and return its result.

    The probe turns the server's optional extras off, so the answers it measures are the plain ones.
    """
    env = {**env, 'AGENT_WHISKER_PRAISE': 'off'}
    init = {'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 'eval', 'version': '1'}}
    messages = [{'id': 1, 'method': 'initialize', 'params': init}, {'method': 'notifications/initialized'},
                {'id': 2, 'method': method, 'params': params}]
    lines = ''.join(json.dumps({'jsonrpc': '2.0', **m}) + '\n' for m in messages)
    cli = Path.home() / '.local/bin/agent-whisker'
    result = subprocess.run([str(cli), 'mcp', '--cwd', str(Path.home())], input=lines, capture_output=True,
                            text=True, env=env, check=True, timeout=15)
    return next(x['result'] for x in map(json.loads, result.stdout.splitlines()) if x.get('id') == 2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('store', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--url', default=os.environ.get('EVAL_CHAT_URL'), help='chat completions endpoint, full URL')
    parser.add_argument('--model', default=os.environ.get('EVAL_CHAT_MODEL'))
    parser.add_argument('--key-env', default='EVAL_CHAT_KEY', help='environment variable holding the bearer key')
    args = parser.parse_args()
    if not (args.url and args.model):
        parser.error('set --url (or EVAL_CHAT_URL) and --model (or EVAL_CHAT_MODEL)')
    key = os.environ.get(args.key_env)
    store = args.store.resolve()
    if store == (Path.home() / '.agent-whisker').resolve() or not (store / 'truth/journal.db').is_file():
        parser.error('give a temporary store holding only documents under EVAL_SOURCE_PREFIX')
    if not os.environ.get('EVAL_CONTENT_DATA') or not SOURCE_PREFIX:
        parser.error('set EVAL_CONTENT_DATA and EVAL_SOURCE_PREFIX')
    # Library answers carry what the store holds of collected sessions (library_search's session lines, library_read's
    # named_in), and AGENT_WHISKER_AGENTS cannot turn every program off. So a store with sessions is refused before any
    # request: what it does not hold, no field of an answer can carry, a later one included. The MCP server collects no
    # session files itself, and the probe offers no session tool.
    if (store / 'truth/sessions.db').exists() or (store / 'derived/sessions.db').exists():
        parser.error('the store holds collected sessions, which the MCP server adds to library answers; '
                     'give a store made with init and ingest alone')
    questions = json.loads((Path(os.environ['EVAL_CONTENT_DATA']) / 'probe_agent.json').read_text())
    env = {**os.environ, 'AGENT_WHISKER_HOME': str(store), 'AGENT_WHISKER_RERANK': 'off',
           'AGENT_WHISKER_KEYSTORE': f'file:{store.parent / "keys"}'}
# The experiment store contains only authorized global public documents. Use this snapshot alone after ingestion completes.
    state = store / 'derived/state.db'
    with sqlite3.connect(state.as_uri() + '?mode=ro', uri=True) as db:
        outside = db.execute("SELECT 1 FROM documents WHERE scope != 'user' OR tier != 'open' "
                             "OR source NOT GLOB ? LIMIT 1", (SOURCE_PREFIX + '/*',)).fetchone()
    if outside:
        parser.error('the store holds a document that is not an open user-scope document under EVAL_SOURCE_PREFIX')
    allowed = {'library_search', 'library_read', 'library_catalog'}
    tools = [{'type': 'function', 'function': {'name': t['name'], 'description': t['description'],
                                              'parameters': t['inputSchema']}}
             for t in rpc(env, 'tools/list', {})['tools'] if t['name'] in allowed]
    missing = sorted(allowed - {t['function']['name'] for t in tools})
    if missing:
        # An installed server from before the rename lists search/read/catalog; without this check the probe would
        # run every question with no tools at all.
        parser.error(f'the MCP server does not list {", ".join(missing)}; install a version with the library_ tool names')
    with args.output.open('x') as out:
        for qid, question in questions:
            messages = [{'role': 'system', 'content': '请根据个人文库回答，给出能复核的出处。证据不足就说明。'},
                        {'role': 'user', 'content': question}]
            trace, usage = [], []
            for turn in range(5):
                body = {'model': args.model, 'messages': messages, 'tools': tools,
                        'tool_choice': 'auto' if turn < 4 else 'none'}
                with urllib.request.urlopen(chat_request(args.url, key, body), timeout=90) as response:
                    data = json.load(response)
                usage.append(data.get('usage'))
                response = data['choices'][0]['message']
                calls = response.get('tool_calls') or []
                if not calls:
                    print(json.dumps({'id': qid, 'answer': response.get('content'), 'trace': trace, 'usage': usage},
                                     ensure_ascii=False), file=out, flush=True)
                    break
                messages.append({k: response[k] for k in ('role', 'content', 'tool_calls') if k in response})
                for index, call in enumerate(calls):
                    name = call['function']['name']
                    arguments = json.loads(call['function']['arguments'])
                    if name in allowed and index < 2 and turn < 4:
                        value = rpc(env, 'tools/call', {'name': name, 'arguments': arguments})['content'][0]['text']
                    else:
                        value = '本轮工具调用已到上限。'
                    trace.append({'name': name, 'arguments': arguments, 'bytes': len(value.encode())})
                    # Pass the tool output whole: tool responses have no hard ceiling, and a cut response would
                    # test a shape the server never sends. The trace records its size.
                    messages.append({'role': 'tool', 'tool_call_id': call['id'], 'content': value})
            else:
                raise RuntimeError('the last round still asked for tool calls')


if __name__ == '__main__':
    main()
