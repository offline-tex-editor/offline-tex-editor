"""Review comments: threads of comments on parts of the sources, kept in the project's .comments/ folder.

Each thread is a folder, .comments/<date>-<8 hex digits>/. Its thread.json says which file the thread is about and
where in it (an anchor: the commented text, a little of the text around it, and its line). Every action adds a file
of its own, named after the time it was made: a comment or reply, resolving or reopening the thread, or moving its
anchor after the text was edited. Files are written once and never changed, so two people commenting at the same time
never write the same file: a WebDAV sync uploads both, and git merges both. The state of a thread is folded from its
files. Deleting a comment or a thread moves its file or folder to build/.editor-trash/, as other deletes do.

The folder is hidden, so the downloaded .zip files leave it out.
"""
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone

from . import project

DIR = project.COMMENTS_DIR
THREAD = re.compile(r'\d{8}-[0-9a-f]{8}')
EVENT = re.compile(r'\d{8}T\d{9}Z-[0-9a-f]{4}')   # UTC date, time with milliseconds, random
KINDS = ('comment', 'resolve', 'reopen', 'anchor')
ORIGINS = ('source', 'pdf')
MAX_TEXT = 10_000
MAX_AUTHOR = 100
MAX_QUOTE = 10_000
MAX_CONTEXT = 64
MAX_THREADS = 5_000


class CommentError(ValueError):
    """A request the user can fix (answered with 400)."""


def text_field(value, name, limit):
    if not isinstance(value, str) or not value.strip():
        raise CommentError(f'{name} is empty')
    if len(value) > limit:
        raise CommentError(f'{name} is longer than {limit:,} characters')
    return value


def anchor_field(value):
    """An anchor as the editor sends it: {quote, prefix, suffix, line}."""
    if not isinstance(value, dict):
        raise CommentError('the place of the comment is missing')
    quote = text_field(value.get('quote'), 'the commented text', MAX_QUOTE)
    prefix, suffix, line = value.get('prefix', ''), value.get('suffix', ''), value.get('line')
    if not isinstance(prefix, str) or not isinstance(suffix, str) or len(prefix) > MAX_CONTEXT or \
            len(suffix) > MAX_CONTEXT:
        raise CommentError('the text around the comment is not valid')
    if not isinstance(line, int) or isinstance(line, bool) or line < 1:
        raise CommentError('the line of the comment is not valid')
    return {'quote': quote, 'prefix': prefix, 'suffix': suffix, 'line': line}


def pdf_field(value):
    """Where a comment made on the PDF was made: {page, text} (the page from 1, the text selected there), and
    whole_line: true when the selected words were not found in the source, so the comment is on their whole line."""
    if not isinstance(value, dict) or not isinstance(value.get('page'), int) or isinstance(value.get('page'), bool) or \
            value['page'] < 1:
        raise CommentError('the PDF page of the comment is not valid')
    if not isinstance(value.get('whole_line', False), bool):
        raise CommentError('whole_line of the PDF comment must be true or false')
    pdf = {'page': value['page'], 'text': text_field(value.get('text'), 'the text selected in the PDF', MAX_QUOTE)}
    if value.get('whole_line'):
        pdf['whole_line'] = True
    return pdf


def now():
    return datetime.now(timezone.utc)


def write_once(path, data):
    """Write a new JSON file. It appears whole (written beside it, then renamed), and never replaces another one."""
    tmp = path.with_name(f'.{path.name}.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding='utf-8')
    if path.exists():
        tmp.unlink()
        raise FileExistsError(path.name)
    os.replace(tmp, path)


def thread_dir(root, thread, safe):
    """The folder of an existing thread; `safe` resolves a project path and refuses one outside the project."""
    if not isinstance(thread, str) or not THREAD.fullmatch(thread):
        raise CommentError('not a comment thread')
    d = safe(f'{DIR}/{thread}')
    if not (d / 'thread.json').is_file():
        raise FileNotFoundError('that comment thread is gone (deleted, or not synced yet)')
    return d


def add(root, thread, kind, author, safe, **fields):
    """Add a comment, a reply or a change of state to a thread. Returns the new file's id."""
    d = thread_dir(root, thread, safe)
    when = now()
    # The random suffix must not put a reply before its comment, or a reopen before its resolve.
    # Take the first free millisecond, ignoring unrelated future dates from a teammate's clock.
    used = {p.stem.partition('-')[0] for p in d.glob('*.json') if EVENT.fullmatch(p.stem)}
    while True:
        stamp = f'{when:%Y%m%dT%H%M%S}{when.microsecond // 1000:03d}Z'
        if stamp not in used:
            break
        when += timedelta(milliseconds=1)
    for _ in range(20):
        event = f'{stamp}-{secrets.token_hex(2)}'
        try:
            write_once(d / f'{event}.json', {'type': kind, 'author': author,
                                             'time': when.isoformat(timespec='seconds'), **fields})
            return event
        except FileExistsError:
            continue
    raise CommentError('could not save the comment; try again')


def create(root, file, anchor, text, author, safe, origin='source', pdf=None):
    """Start a thread on `file` (a project path) with its first comment. Returns the thread, folded."""
    for _ in range(20):
        thread = f'{now():%Y%m%d}-{secrets.token_hex(4)}'
        d = safe(f'{DIR}/{thread}')
        try:
            d.mkdir(parents=True)
            break
        except FileExistsError:
            continue
    else:
        raise CommentError('could not save the comment; try again')
    info = {'v': 1, 'file': file, 'anchor': anchor, 'origin': origin}
    if pdf is not None:
        info['pdf'] = pdf
    write_once(d / 'thread.json', info)
    add(root, thread, 'comment', author, safe, text=text)
    return load(root, thread, safe)


def read(path):
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def load(root, thread, safe):
    """A thread, folded from its files: {id, file, anchor, origin, pdf, resolved, resolved_by, resolved_at,
    comments: [{id, author, time, text}]}, or None when it is unreadable."""
    d = thread_dir(root, thread, safe)
    info = read(d / 'thread.json')
    if not info or not isinstance(info.get('file'), str):
        return None
    try:
        anchor = anchor_field(info.get('anchor'))
    except CommentError:
        return None
    out = {'id': thread, 'file': info['file'], 'anchor': anchor,
           'origin': info.get('origin') if info.get('origin') in ORIGINS else 'source',
           'pdf': info.get('pdf') if isinstance(info.get('pdf'), dict) else None,
           'resolved': False, 'resolved_by': None, 'resolved_at': None, 'comments': []}
    for event, data in sorted((p.stem, read(p)) for p in d.glob('*.json') if EVENT.fullmatch(p.stem)):
        if not data or data.get('type') not in KINDS or not isinstance(data.get('author'), str) or \
                not isinstance(data.get('time'), str):
            continue
        if data['type'] == 'comment' and isinstance(data.get('text'), str):
            out['comments'].append({'id': event, 'author': data['author'], 'time': data['time'], 'text': data['text']})
        elif data['type'] in ('resolve', 'reopen'):
            resolved = data['type'] == 'resolve'
            out.update(resolved=resolved, resolved_by=data['author'] if resolved else None,
                       resolved_at=data['time'] if resolved else None)
        elif data['type'] == 'anchor':
            try:
                out['anchor'] = anchor_field(data.get('anchor'))
            except CommentError:
                pass
    return out if out['comments'] else None


def threads(root, safe):
    """Every readable thread with at least one comment, oldest first."""
    base = root / DIR
    if not base.is_dir():
        return []
    out = []
    for d in sorted(base.iterdir()):
        if len(out) >= MAX_THREADS:
            break
        if d.is_dir() and THREAD.fullmatch(d.name) and (d / 'thread.json').is_file():
            t = load(root, d.name, safe)
            if t:
                out.append(t)
    return out


def delete(root, thread, safe, event=None):
    """Delete a comment (by its id) or, without one, the whole thread; to build/.editor-trash/. A thread whose last
    comment is deleted goes too. Returns {'deleted': 'comment' | 'thread'}."""
    d = thread_dir(root, thread, safe)
    if event is not None:
        if not isinstance(event, str) or not EVENT.fullmatch(event) or not (d / f'{event}.json').is_file():
            raise CommentError('that comment is gone (deleted, or not synced yet)')
        data = read(d / f'{event}.json')
        if not data or data.get('type') != 'comment':
            raise CommentError('only comments can be deleted')
        others = [p for p in d.glob('*.json') if EVENT.fullmatch(p.stem) and p.stem != event
                  and (read(p) or {}).get('type') == 'comment']
        if others:
            project.trash(root, d / f'{event}.json')
            return {'deleted': 'comment'}
    project.trash(root, d)
    return {'deleted': 'thread'}
