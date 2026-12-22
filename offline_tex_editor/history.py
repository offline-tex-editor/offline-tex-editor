"""Project history: the versions of the project's text files, recorded as they change, so any of them can be looked
at, compared and restored, with who made each change.

Everything is kept in .editor-history/ at the project root, so cleaning build/ keeps it. It has a .gitignore of its
own, so git leaves it out, and the file list, WebDAV syncs and exports skip it (project.SKIP_DIRS):

- objects/ab/cdef…: each version of a file, once, compressed with zlib and named by the SHA-256 of its bytes;
- log.jsonl: one JSON object per line, only ever appended to: entries (what changed in which files, when, by whom)
  and labels. Each save is an entry of its own, with an id that never changes, so a restore brings back exactly the
  version that was shown. The list groups saves a few minutes apart by the same person, as Overleaf does (see
  groups()). Logs written before then can have a line with the id of an earlier entry, which replaces it.

Entries come from saves in the editor, project-wide replace, new, renamed, deleted and added files, restores, WebDAV
syncs and git pulls. A change made outside the editor (another editor, a script) is noticed the next time the file is
compared: before each save of it, and on every look at the history. The first entry records the project as it was
when history started; it is shown as the starting point, not as text that was added.

Only editable text files up to MAX_FILE bytes are kept. Paths and hashes read from the log are checked, so a log that
came with a project (say, in a git repository) cannot make a restore write outside it. Two editors on the same
project both append to the log; each reloads it when it grew.
"""
import contextlib
import difflib
import hashlib
import json
import os
import re
import secrets
import stat
import threading
import time
import zlib
from pathlib import Path, PurePosixPath

from . import project

MAX_FILE = project.MAX_SCAN
GROUP_GAP = 5 * 60       # a save this soon after the last one by the same person joins its group in the list…
GROUP_SPAN = 60 * 60     # …while the group spans at most this long
MAX_NAME = 100
MAX_LABEL = 200
SOURCES = ('start', 'edit', 'outside', 'webdav', 'git', 'restore')
HASH = re.compile(r'[0-9a-f]{64}')
ID = re.compile(r'[el]-[0-9a-f]{12}')
TOKEN = re.compile(r'\s+|\w+|[^\w\s]')

now = time.time   # the tests replace it
_open = {}
_open_lock = threading.Lock()


class HistoryError(Exception):
    """A request about the history that cannot be answered: an unknown entry, a version whose content is gone."""


def of(root):
    """The history of the project in `root` (one object per project, shared by the server's threads)."""
    root = Path(root).resolve()
    with _open_lock:
        if root not in _open:
            _open[root] = History(root)
        return _open[root]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def clean_name(value, limit=MAX_NAME):
    """A person's name or a label as given, without control characters, or '' when there is none."""
    if not isinstance(value, str):
        return ''
    return ''.join(c for c in value if c.isprintable()).strip()[:limit]


def valid_rel(rel):
    """A path inside the project the history may keep: relative, POSIX, no '..', not in build/ or .git/."""
    if not isinstance(rel, str) or not rel or '\\' in rel or '\0' in rel:
        return False
    p = PurePosixPath(rel)
    return (not p.is_absolute() and p.as_posix() == rel and all(part not in ('', '.', '..') for part in p.parts)
            and not project.skipped(rel) and project.is_editable(p))


def decode(data):
    """Text for showing a version: UTF-8, else Latin-1 (as the editor opens files), with \\n line ends."""
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError:
        text = data.decode('latin-1')
    return text.replace('\r\n', '\n').replace('\r', '\n')


# ---------- comparing versions ----------

def _offsets(parts, start=0):
    out = [start]
    for s in parts:
        out.append(out[-1] + len(s))
    return out


def char_ops(a, b):
    """Opcodes (tag, i1, i2, j1, j2), in characters, turning a into b: line by line, then word by word inside lines
    that changed. A near-total rewrite of a block is one replacement."""
    al, bl = a.splitlines(keepends=True), b.splitlines(keepends=True)
    ao, bo = _offsets(al), _offsets(bl)
    out = []
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, al, bl, autojunk=False).get_opcodes():
        a0, a1, b0, b1 = ao[i1], ao[i2], bo[j1], bo[j2]
        if tag != 'replace':
            out.append((tag, a0, a1, b0, b1))
            continue
        ta, tb = TOKEN.findall(a[a0:a1]), TOKEN.findall(b[b0:b1])
        sm = difflib.SequenceMatcher(None, ta, tb, autojunk=False)
        if sm.ratio() < 0.3:
            out.append(('replace', a0, a1, b0, b1))
            continue
        tao, tbo = _offsets(ta, a0), _offsets(tb, b0)
        out.extend((t, tao[x1], tao[x2], tbo[y1], tbo[y2]) for t, x1, x2, y1, y2 in _join_words(sm.get_opcodes(), ta))
    return out


def _join_words(ops, tokens):
    """Token opcodes where only spaces stay between two changes made one change: "software testing" replaced by
    "vulnerability detection" is one change, not two around a space that stayed."""
    out = []
    for op in ops:
        if (op[0] != 'equal' and len(out) >= 2 and out[-1][0] == 'equal' and out[-2][0] != 'equal'
                and ''.join(tokens[out[-1][1]:out[-1][2]]).strip(' \t') == ''):
            out.pop()
            prev = out.pop()
            out.append(('replace', prev[1], op[2], prev[3], op[4]))
        else:
            out.append(op)
    return out


def _push(out, kind, text, step):
    if not text:
        return
    if out and out[-1][0] == kind and out[-1][2] == step:
        out[-1][1] += text
    else:
        out.append([kind, text, step])


def apply_step(runs, new, step):
    """The runs after one more version. Runs are [kind, text, step]: 'eq' text was there at the start, 'add' text was
    added by that step and is still there, 'del' text was there at the start and that step deleted it. Text added and
    deleted again within the steps is left out. eq + add runs spell the newest version, eq + del runs the oldest."""
    visible = ''.join(t for k, t, _ in runs if k != 'del')
    out, ri, ro = [], 0, 0

    def take(n, keep):
        nonlocal ri, ro
        while ri < len(runs) and (n > 0 or (ro == 0 and runs[ri][0] == 'del' and keep is None)):
            kind, text, s = runs[ri]
            if kind == 'del':
                _push(out, kind, text, s)
                ri += 1
                continue
            m = min(n, len(text) - ro)
            piece = text[ro:ro + m]
            if keep:
                _push(out, kind, piece, s)
            elif kind == 'eq':
                _push(out, 'del', piece, step)
            ro, n = ro + m, n - m
            if ro == len(text):
                ri, ro = ri + 1, 0

    for tag, i1, i2, j1, j2 in char_ops(visible, new):
        if tag == 'equal':
            take(i2 - i1, True)
            continue
        take(i2 - i1, False)
        take(0, None)   # deletions already there come before the new text
        _push(out, 'add', new[j1:j2], step)
    while ri < len(runs):
        kind, text, s = runs[ri]
        _push(out, kind, text[ro:], s)
        ri, ro = ri + 1, 0
    return out


def count_changes(runs):
    """How many separate changes the runs show: stretches of added or deleted text between unchanged text."""
    n, inside = 0, False
    for kind, _, _ in runs:
        if kind == 'eq':
            inside = False
        elif not inside:
            n, inside = n + 1, True
    return n


# ---------- the history of one project ----------

class History:
    def __init__(self, root):
        self.root = Path(root)
        self.dir = self.root / project.HISTORY_DIR
        self.lock = threading.RLock()
        self._busy = 0
        self._stats = {}     # rel -> (size, mtime_ns, hash) of the file when last read, so unchanged files are not read
        self._key = None     # (size, mtime_ns) of log.jsonl when it was read
        self._lines = 0
        self.entries, self.labels, self.head = [], {}, {}

    # ----- the log -----

    @property
    def log(self):
        return self.dir / 'log.jsonl'

    def _check(self, rec):
        """rec when it is a well-formed log record, else None."""
        if not isinstance(rec, dict) or not isinstance(rec.get('id'), str) or not ID.fullmatch(rec['id']):
            return None
        if rec.get('deleted') is True:
            return rec
        num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and abs(v) < 1e11  # noqa: E731
        if rec.get('type') == 'label':
            ok = (isinstance(rec.get('entry'), str) and num(rec.get('time')) and clean_name(rec.get('name'), MAX_LABEL)
                  and isinstance(rec.get('author', ''), str))
            return rec if ok else None
        if rec.get('type') != 'entry' or rec.get('source') not in SOURCES or not num(rec.get('start')) or \
                not num(rec.get('end')) or not isinstance(rec.get('files'), dict):
            return None
        restored = rec.get('restored')
        if restored is not None and not (isinstance(restored, dict) and isinstance(restored.get('entry'), str)
                                         and num(restored.get('time'))):
            return None
        if 'note' in rec and not (isinstance(rec['note'], str) and len(rec['note']) <= 300):
            return None
        authors = rec.get('authors')
        if not isinstance(authors, list) or not all(isinstance(a, str) and a for a in authors):
            return None
        for rel, f in rec['files'].items():
            if not valid_rel(rel) or not isinstance(f, dict):
                return None
            if any(f.get(k) is not None and not (isinstance(f[k], str) and HASH.fullmatch(f[k]))
                   for k in ('before', 'after')):
                return None
            if 'from' in f and not valid_rel(f['from']):
                return None
            if 'authors' in f and not (isinstance(f['authors'], list) and all(isinstance(a, str) for a in f['authors'])):
                return None
        return rec

    def _load(self):
        """Read log.jsonl again when it changed (here, or in another editor on the same project)."""
        try:
            st = self.log.stat()
            key = (st.st_size, st.st_mtime_ns)
        except OSError:
            key = None
        if key == self._key and key is not None:
            return
        entries, labels, lines = {}, {}, 0
        if key is not None:
            with open(self.log, 'rb') as f:
                for raw in f:
                    lines += 1
                    try:
                        rec = self._check(json.loads(raw))
                    except ValueError:
                        continue
                    if rec is None:
                        continue
                    table = labels if rec['id'].startswith('l-') else entries
                    if rec.get('deleted'):
                        table.pop(rec['id'], None)
                    else:
                        table[rec['id']] = rec   # a later version of an entry keeps the entry's place
        self.entries = list(entries.values())
        self.labels = labels
        self.head = {}
        for e in self.entries:
            for rel, f in e['files'].items():
                if f.get('after'):
                    self.head[rel] = f['after']
                else:
                    self.head.pop(rel, None)
        self._key, self._lines = key, lines

    def _made(self):
        ignore = self.dir / '.gitignore'
        if not ignore.exists():
            self.dir.mkdir(parents=True, exist_ok=True)
            ignore.write_text('*\n')   # never committed, also where build/ is not ignored

    def _append(self, recs):
        self._made()
        known = self._key[0] if self._key else 0
        with open(self.log, 'a+b') as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            if size:
                f.seek(size - 1)
                if f.read(1) != b'\n':   # an earlier write was cut short: never glue a record to it
                    f.write(b'\n')
            f.write(b''.join(json.dumps(r, separators=(',', ':')).encode() + b'\n' for r in recs))
        self._lines += len(recs)
        st = self.log.stat()
        self._key = (st.st_size, st.st_mtime_ns) if size == known else None   # someone else wrote too: reload

    def _compact(self):
        """Rewrite the log with only the records that count, once most of its lines are replaced ones."""
        if self._key is None or self._lines <= 2 * (len(self.entries) + len(self.labels)) + 1000:
            return
        tmp = self.log.with_name(f'log.{os.getpid()}.tmp')
        recs = self.entries + list(self.labels.values())
        tmp.write_bytes(b''.join(json.dumps(r, separators=(',', ':')).encode() + b'\n' for r in recs))
        os.replace(tmp, self.log)
        st = self.log.stat()
        self._key, self._lines = (st.st_size, st.st_mtime_ns), len(recs)

    # ----- file versions -----

    def _object(self, h):
        return self.dir / 'objects' / h[:2] / h[2:]

    def _put(self, data, h=None):
        h = h or sha(data)
        p = self._object(h)
        if not p.exists():
            self._made()
            p.parent.mkdir(parents=True, exist_ok=True)
            tmp = p.with_name(f'{p.name}.{os.getpid()}.{threading.get_ident()}.tmp')
            tmp.write_bytes(zlib.compress(data, 6))
            os.replace(tmp, p)
        return h

    def data(self, h):
        """The bytes of a version, checked against its hash."""
        if not isinstance(h, str) or not HASH.fullmatch(h):
            raise HistoryError('bad version')
        try:
            packed = self._object(h).read_bytes()
            d = zlib.decompressobj()
            data = d.decompress(packed, MAX_FILE + 1)
        except (OSError, zlib.error):
            raise HistoryError('the content of this version is missing from .editor-history')
        if len(data) > MAX_FILE or d.unconsumed_tail or sha(data) != h:
            raise HistoryError('the content of this version is damaged in .editor-history')
        return data

    def text(self, h):
        return decode(self.data(h)) if h else ''

    # ----- the project's files now -----

    def _tracked(self):
        """{rel: path} of the text files in the project now."""
        return {rel: p for p, rel in project.walk(self.root) if valid_rel(rel)}

    def _read(self, rel):
        """(hash, bytes or None, mtime) of the file now; hash None when it is not there; None when it cannot be kept
        (too large, unreadable, or a link that leads out of the project)."""
        p = self.root / rel
        try:
            if self.root not in p.resolve().parents:
                return None
            st = p.stat()
        except FileNotFoundError:
            return None, None, None
        except (OSError, RuntimeError):
            return None
        if stat.S_ISDIR(st.st_mode):
            return None, None, None
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_FILE:
            return None
        known = self._stats.get(rel)
        # A change in the same clock tick would not show in the mtime, so recent files are always read.
        if known and known[:2] == (st.st_size, st.st_mtime_ns) and now() - st.st_mtime > 2:
            return known[2], None, st.st_mtime
        try:
            data = p.read_bytes()
        except FileNotFoundError:
            return None, None, None
        except OSError:
            return None
        if len(data) > MAX_FILE:
            return None
        h = sha(data)
        self._stats[rel] = (st.st_size, st.st_mtime_ns, h)
        return h, data, st.st_mtime

    def snapshot(self, paths):
        """Before restoring, record even edits made with the same size and timestamp as a cached version."""
        with self.lock:
            if paths is None:
                self._stats.clear()
            else:
                for rel in paths:
                    self._stats.pop(rel, None)
            self.track(paths, [], 'outside')

    def matches(self, rel, h):
        """Whether the file is exactly version h now (h None: it is not there). False for a file the history cannot
        keep."""
        with self.lock:
            self._stats.pop(rel, None)   # a destructive operation must check the bytes on disk
            now_ = self._read(rel)
            return now_ is not None and now_[0] == h

    def _candidates(self, paths):
        if paths is None:
            return sorted(set(self._tracked()) | set(self.head))
        out, walked = set(), None
        folders = {str(parent) for r in self.head for parent in PurePosixPath(r).parents}
        for rel in paths:
            if not isinstance(rel, str):
                continue
            rel = rel.strip('/')
            out.add(rel)
            if rel in folders or (self.root / rel).is_dir():   # a folder: every file in it, now or before
                walked = self._tracked() if walked is None else walked
                out.update(r for r in [*self.head, *walked] if r.startswith(rel + '/'))
        return sorted(r for r in out if valid_rel(r))

    def _changes(self, paths):
        """{rel: (before, after, bytes or None, mtime)} of the files that differ from what the history has."""
        out = {}
        for rel in self._candidates(paths):
            now_ = self._read(rel)
            if now_ is None:
                continue
            h, data, mtime = now_
            if h != self.head.get(rel):
                if h is not None and data is None and not self._object(h).exists():
                    data = (self.root / rel).read_bytes()
                    if sha(data) != h:
                        continue   # changed while being read: the next look records it
                out[rel] = (self.head.get(rel), h, data, mtime)
        return out

    # ----- recording -----

    @contextlib.contextmanager
    def busy(self):
        """While a sync or a git operation changes files, looks at the history do not record what it did so far as
        changed outside the editor."""
        with self.lock:
            self._busy += 1
        try:
            yield
        finally:
            with self.lock:
                self._busy -= 1

    def track(self, paths=None, authors=(), source='edit', when=None, renames=None, file_authors=None, extra=None):
        """Record how the files in `paths` (files or folders; None: the whole project) differ from the history, as
        one entry by `authors` (names; none for changes from outside the editor). Returns the entry, or None when
        nothing changed."""
        with self.lock:
            self._load()
            if not self.entries and source != 'start':
                self.track(None, source='start')
            changes = self._changes(paths)
            if not changes:
                return None
            t = now() if when is None else when
            last = self.entries[-1] if self.entries else None
            if source == 'outside' and when is None:
                # When the files were changed, as far as it can be told, but never before the entry before it.
                mtimes = [m for _, _, _, m in changes.values() if m]
                t = min(t, max(mtimes)) if mtimes else t
                t = max(t, last['end']) if last else t
            files = {}
            for rel, (before, after, data, _) in changes.items():
                if data is not None:
                    self._put(data, after)
                files[rel] = {'before': before, 'after': after}
            for old, new in (renames or {}).items():
                if old in files and new in files and files[old]['after'] is None and files[new]['before'] is None:
                    files[new]['from'] = old
            for rel, names in (file_authors or {}).items():
                if rel in files and names:
                    files[rel]['authors'] = list(names)
            authors = [a for a in dict.fromkeys(authors) if a]
            entry = {'type': 'entry', 'id': 'e-' + secrets.token_hex(6), 'start': t, 'end': t,
                     'authors': authors, 'source': source, 'files': files, **(extra or {})}
            self._append([entry])
            self.entries.append(entry)
            for rel, f in files.items():
                if f['after']:
                    self.head[rel] = f['after']
                else:
                    self.head.pop(rel, None)
            self._compact()
            return entry

    def scan(self, source='outside', authors=(), file_authors=None):
        """Record changes made to any file since the history last looked (unless a sync or git operation is
        running). Returns the entry or None."""
        with self.lock:
            if self._busy and source == 'outside':
                return None
            return self.track(None, authors, source, file_authors=file_authors)

    # ----- reading -----

    def index(self, entry_id):
        with self.lock:
            self._load()
            for i, e in enumerate(self.entries):
                if e['id'] == entry_id:
                    return i
        raise HistoryError('that version is not in the history (any more)')

    def state(self, upto):
        """{rel: hash} of the files after entries[0..upto] (upto -1: before the first one)."""
        out = {}
        for e in self.entries[:upto + 1]:
            for rel, f in e['files'].items():
                if f.get('after'):
                    out[rel] = f['after']
                else:
                    out.pop(rel, None)
        return out

    @staticmethod
    def ops(e):
        """[{path, op, from?}] of an entry: created, edited, renamed or deleted (a rename's old name is left out)."""
        sources = {f['from'] for f in e['files'].values() if f.get('from')}
        out = []
        for rel in sorted(e['files']):
            f = e['files'][rel]
            if f.get('from'):
                out.append({'path': rel, 'op': 'renamed', 'from': f['from']})
            elif rel in sources and not f['after']:
                continue
            else:
                out.append({'path': rel, 'op': 'created' if not f['before'] else 'deleted' if not f['after'] else 'edited'})
        return out

    def groups(self):
        """The entries as the list shows them, oldest first: [(first index, last index)]. A save joins the group
        before it when the same people saved it, no more than GROUP_GAP after the group's last save and GROUP_SPAN
        after its first, it only edited files the group has, and the group's last save has no label. Each save keeps
        its own entry, so a group that grew still shows, and restores, the saves it had."""
        labelled = {lb['entry'] for lb in self.labels.values()}
        out = []
        for k, e in enumerate(self.entries):
            if out:
                i, j = out[-1]
                first, last = self.entries[i], self.entries[j]
                plain = all(f['before'] and f['after'] and 'from' not in f for f in e['files'].values())
                if (e['source'] == 'edit' and first['source'] == 'edit' and plain and e['authors'] == first['authors']
                        and last['id'] not in labelled and not any(x in e for x in ('restored', 'note'))
                        and 0 <= e['end'] - last['end'] <= GROUP_GAP and e['end'] - first['start'] <= GROUP_SPAN):
                    out[-1] = (i, k)
                    continue
            out.append((k, k))
        return out

    def _view(self, i, j):
        """A group of entries as the list shows it: `id` is its first entry's (the same as it grows), `last` its last
        entry's (the version it shows). None when its saves changed every file back."""
        first, last = self.entries[i], self.entries[j]
        files = {rel: dict(f) for rel, f in first['files'].items()}
        for e in self.entries[i + 1:j + 1]:   # saves that joined a group only edit files
            for rel, f in e['files'].items():
                files.setdefault(rel, dict(f))['after'] = f['after']
        files = {rel: f for rel, f in files.items() if f['before'] != f['after'] or 'from' in f}
        if not files:
            return None
        authors = list(first['authors'])
        for f in files.values():
            authors += [a for a in f.get('authors', []) if a not in authors]
        ids = {e['id'] for e in self.entries[i:j + 1]}
        labels = sorted((lb for lb in self.labels.values() if lb['entry'] in ids), key=lambda lb: lb['time'])
        return {'id': first['id'], 'last': last['id'], 'saves': j - i + 1, 'start': first['start'], 'end': last['end'],
                'authors': authors, 'source': first['source'], 'files': self.ops({'files': files}),
                'labels': [{k: lb.get(k) for k in ('id', 'name', 'time', 'author')} for lb in labels],
                **{k: last[k] for k in ('restored', 'note') if k in last}}

    def authors(self):
        """Every name in the history, in the order they first appear (so colours stay the same)."""
        seen = {}
        for e in self.entries:
            for a in e['authors']:
                seen.setdefault(a, None)
            for f in e['files'].values():
                for a in f.get('authors', []):
                    seen.setdefault(a, None)
        for lb in sorted(self.labels.values(), key=lambda lb: lb['time']):
            if lb.get('author'):
                seen.setdefault(lb['author'], None)
        return list(seen)

    def page(self, before=None, limit=100, labelled=False):
        """Groups of entries (see groups()), newest first: `limit` of them, older than the group `before` when
        given."""
        with self.lock:
            self._load()
            views = [v for v in (self._view(i, j) for i, j in self.groups()) if v]
            total = len(views)
            if labelled:
                views = [v for v in views if v['labels']]
            end = len(views)
            if before:
                end = next((i for i, v in enumerate(views) if v['id'] == before), None)
                if end is None:
                    raise HistoryError('that version is not in the history (any more)')
            return {'entries': views[max(0, end - limit):end][::-1], 'more': end > limit, 'authors': self.authors(),
                    'total': total}

    def _names(self, i, j, path):
        """The name `path` had after each entry i..j, going back through renames, and the name before entry i."""
        names, name = {}, path
        for k in range(j, i - 1, -1):
            names[k] = name
            f = self.entries[k]['files'].get(name)
            if f and f.get('from'):
                name = f['from']
        return names, name

    def range_files(self, i, j):
        """[{path, op, from?}] of the files changed in entries i..j, by their name after j."""
        before, after = self.state(i - 1), self.state(j)
        touched, renamed_away = [], set()
        for k in range(i, j + 1):
            for rel, f in self.entries[k]['files'].items():
                if rel not in touched:
                    touched.append(rel)
                if f.get('from'):
                    renamed_away.add(f['from'])
        out = []
        for rel in sorted(touched):
            _, first = self._names(i, j, rel)
            if rel in renamed_away and rel not in after:
                continue
            existed, exists = first in before, rel in after
            if not existed and not exists:
                continue
            item = {'path': rel, 'op': 'created' if not existed else 'deleted' if not exists else 'edited'}
            if first != rel and existed:
                item.update(op='renamed', **{'from': first})
            out.append(item)
        return out

    def changes(self, from_id, to_id, path=None):
        """The changes made to one file in entries from_id..to_id: runs (see apply_step) with the step that made
        each, the steps (who and when), and the files changed in those entries."""
        with self.lock:
            i, j = self.index(from_id), self.index(to_id)
            if i > j:
                i, j = j, i
            files = self.range_files(i, j)
            span = {'start': self.entries[i]['start'], 'end': self.entries[j]['end']}
            if path is None and files:
                path = files[0]['path']
            if path not in {f['path'] for f in files}:
                return {'files': files, 'path': None, 'runs': [], 'steps': [], 'changes': 0, **span}
            names, first = self._names(i, j, path)
            base = self.state(i - 1).get(first)
            runs = [['eq', self.text(base), -1]] if base else []
            steps, last_seen = [], None
            for k in range(i, j + 1):
                e = self.entries[k]
                f = e['files'].get(names[k])
                if not f:
                    continue
                new = self.text(f['after'])
                if f['after']:
                    last_seen = (e['id'], 'after', names[k])
                elif f['before']:
                    last_seen = (e['id'], 'before', names[k])   # deleted here: what it was just before
                if e['source'] == 'start':
                    runs = [['eq', new, -1]] if new else []
                    continue
                steps.append({'authors': f.get('authors') or e['authors'], 'time': e['end'], 'source': e['source']})
                runs = apply_step(runs, new, len(steps) - 1)
            exists = path in self.state(j)
            # What "restore" brings back: the file as shown, or for a deleted one, its last content.
            point = (self.entries[j]['id'], 'after', path) if exists else last_seen
            restore = dict(zip(('entry', 'point', 'name'), point)) if point else None
            if restore:
                restore['time'] = self.entries[self.index(restore['entry'])]['end']
            return {'files': files, 'path': path, 'runs': runs, 'steps': steps, 'changes': count_changes(runs),
                    'exists': exists, 'restore': restore, **span}

    def content(self, rel, entry_id, point='after'):
        """The bytes of `rel` just after (or before) an entry, or None when it did not exist then."""
        with self.lock:
            i = self.index(entry_id)
            h = self.state(i if point == 'after' else i - 1).get(rel)
            return self.data(h) if h else None

    # ----- labels -----

    def add_label(self, entry_id, name, author=''):
        name = clean_name(name, MAX_LABEL)
        if not name:
            raise HistoryError('give the label a name')
        with self.lock:
            self.index(entry_id)
            rec = {'type': 'label', 'id': 'l-' + secrets.token_hex(6), 'entry': entry_id, 'name': name, 'time': now(),
                   'author': clean_name(author)}
            self._append([rec])
            self.labels[rec['id']] = rec
            self._compact()
            return {k: rec[k] for k in ('id', 'name', 'time', 'author')}

    def delete_label(self, label_id):
        with self.lock:
            self._load()
            if label_id not in self.labels:
                raise HistoryError('that label is not there (any more)')
            self._append([{'type': 'label', 'id': label_id, 'deleted': True}])
            del self.labels[label_id]
            self._compact()
