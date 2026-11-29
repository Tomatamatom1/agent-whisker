# Resolve where a content-eval corpus file is on disk from the source label the store and manifest keep for it.
# A label is the file's path relative to the home directory at ingestion time; the eval corpus sits under the label
# prefix EVAL_SOURCE_PREFIX. Labels do not change when the corpus folder moves, so tools that read an original file
# map "<EVAL_SOURCE_PREFIX>/<rest>" to "<EVAL_CORPUS_ROOT>/<rest>" when EVAL_CORPUS_ROOT is set, and read
# "~/<label>" as before when it is not. Label checks elsewhere keep using the prefix alone.
# Every tool that opens an original corpus file goes through original_file(); keep the rule in this one place.
import os
from pathlib import Path, PurePosixPath

PREFIX_ENV = 'EVAL_SOURCE_PREFIX'
ROOT_ENV = 'EVAL_CORPUS_ROOT'


class CorpusPathError(ValueError):
    """A corpus setting or source label that does not lead to a file inside the permitted corpus directory."""


def source_prefix(env=None):
    """Return EVAL_SOURCE_PREFIX from env (default os.environ) without surrounding slashes.

    Raise CorpusPathError when it is unset or blank. Reads nothing from disk.
    """
    prefix = (os.environ if env is None else env).get(PREFIX_ENV, '').strip('/')
    if not prefix:
        raise CorpusPathError(f'set {PREFIX_ENV} to the source label prefix the eval corpus was ingested under')
    return prefix


def original_file(source, *, confine=False, env=None, home=None):
    """Return the on-disk path of the original file behind a source label.

    source: the label from manifest.jsonl or a search hit. env: environment mapping (default os.environ).
    home: the home directory (default Path.home()).

    Without EVAL_CORPUS_ROOT the label is read as a path under home, exactly as the tools always did: no prefix,
    containment or existence check unless confine is true, in which case EVAL_SOURCE_PREFIX is required and the
    resolved file must lie inside the resolved ~/<prefix> directory.

    With EVAL_CORPUS_ROOT (an absolute path) EVAL_SOURCE_PREFIX is required, the label must be "<prefix>/<rest>",
    and the result is "<root>/<rest>" with symlinks resolved. confine has no further effect: the result must be an
    existing regular file inside the resolved root. A rest that is absolute or contains "..", and a symlink that
    leads out of the root, are refused even when the target exists.

    Raise CorpusPathError for any of the failures above. Reads the file system only (path resolution); no writes.
    """
    env = os.environ if env is None else env
    home = Path.home() if home is None else Path(home)
    root = env.get(ROOT_ENV, '')
    if not root:
        path = home / source
        if not confine:
            return path
        content = (home / source_prefix(env)).resolve()
        resolved = path.resolve()
        if not resolved.is_relative_to(content):
            raise CorpusPathError(f'{source!r} is not inside ~/{PREFIX_ENV}')
        return resolved
    if not os.path.isabs(root):
        raise CorpusPathError(f'{ROOT_ENV} must be an absolute path')
    prefix = source_prefix(env)
    if not source.startswith(prefix + '/') or source == prefix + '/':
        raise CorpusPathError(f'{source!r} names no file under {PREFIX_ENV}')
    rest = PurePosixPath(source[len(prefix) + 1:])
    # Refuse ".." even when it would land back inside: a label is a plain path below the prefix, nothing else.
    if rest.is_absolute() or '..' in rest.parts:
        raise CorpusPathError(f'{source!r} leaves {ROOT_ENV}')
    try:
        base = Path(root).resolve(strict=True)
    except OSError as error:
        raise CorpusPathError(f'{ROOT_ENV} cannot be opened: {error.strerror}') from error
    try:
        resolved = (Path(root) / rest).resolve(strict=True)
    except OSError as error:
        raise CorpusPathError(f'{source!r} not found under {ROOT_ENV}: {error.strerror}') from error
    if not resolved.is_relative_to(base):
        raise CorpusPathError(f'{source!r} resolves outside {ROOT_ENV}')
    if not resolved.is_file():
        raise CorpusPathError(f'{source!r} is not a file under {ROOT_ENV}')
    return resolved
