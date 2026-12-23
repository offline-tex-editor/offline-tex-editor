"""Let an AI agent work on the project open in the editor: a Model Context Protocol (MCP) server. Standard library only.

The agent's program (Claude Code, Codex, Cursor, VS Code, LM Studio, ...) starts `offline-tex-editor --mcp` and talks
MCP with it on stdin and stdout: JSON-RPC 2.0 messages, one per line. Every tool goes through the running editor's own
HTTP API, as the page does. So the agent gets the same checks on paths and saves, compiles one at a time with the
page, and the open page shows its edits and PDFs as they come. The tools read, search, edit and create sources,
compile, run the submission check, and read and write review comments. Edits, new files and comments are credited to
the agent's program, in History too. Nothing here commits, pushes, syncs, deletes or runs other programs.
"""
import http.client
import json
import os
import posixpath
import queue
import secrets
import sys
import threading
import time
import traceback
from pathlib import Path
from urllib.parse import quote, urlencode, urlsplit

from . import __version__, launcher

PROTOCOL_VERSIONS = ('2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05')   # newest first
PARSE_ERROR, INVALID_REQUEST, NO_METHOD, INVALID_PARAMS = -32700, -32600, -32601, -32602
CONTEXT = 32             # characters kept around commented text, as static/anchor.js keeps them
READ_LINES = 1000        # lines read_file returns at most at once
READ_CHARS = 100_000     # and characters: agents' programs cut off or refuse very long tool results
LIST_LIMIT = 200         # files, matches, labels or threads listed at most
COMPILE_WAIT = 3600      # seconds; the editor itself stops a compile after its --timeout (600 by default)
RUNS_CODE = {'latexmkrc', '.latexmkrc'}   # latexmk runs these files as Perl whenever it compiles
NOT_RUNNING = ('The Offline TeX Editor is not running. Ask the user to start it (from its shortcut, or with '
               '`offline-tex-editor --root <project folder>`) and to open the project in it.')
SWITCHED = ('The editor opened another project while this tool ran, so nothing was changed. Call project_info to '
            'see which project is open now.')
INSTRUCTIONS = (
    "These tools work on the LaTeX project open in the Offline TeX Editor on the user's computer, through the editor "
    'itself: the user sees your edits, compiles and comments there as you make them, and may be typing at the same '
    'time. Start with project_info. Read a file before you edit it, and change it with edit_file, which replaces '
    'exact text (not line numbers). Compile after editing to check that the document still builds. To raise a point '
    "with the authors instead of changing their text, add a review comment; comments are signed with your program's "
    'name. Paths are relative to the project folder and use /.')


class ToolError(Exception):
    """A failed tool call, worded so the agent can act on it (sent as a tool result with isError)."""


class EditorError(ToolError):
    """The editor refused a request; status is its HTTP status."""

    def __init__(self, status, data):
        super().__init__(data.get('error') or f'the editor answered with status {status}')
        self.status, self.data = status, data


class Editor:
    """The running editor's HTTP API, for this user (launcher.running_editor) or on a given port."""

    def __init__(self, host='127.0.0.1', port=None, root=None):
        self.host, self.port = host, port
        self.root = None if root is None else Path(root).resolve()
        self.author = agent_name(None)   # who History and comments credit: the agent's program, set at initialize

    def address(self):
        if self.port:
            return self.host, self.port
        url = launcher.running_editor(host=self.host)   # looked up for every call: the editor may have restarted
        if url is None:
            raise ToolError(NOT_RUNNING)
        u = urlsplit(url)
        return u.hostname, u.port

    def call(self, method, path, body=None, timeout=60):
        host, port = self.address()
        conn = http.client.HTTPConnection(host, port, timeout=timeout)   # http.client never goes through a proxy
        try:
            headers = {'X-Author': quote(self.author, safe='')}   # URI-encoded, as the page sends it
            if body is not None:
                headers['Content-Type'] = 'application/json'
            conn.request(method, path, None if body is None else json.dumps(body), headers)
            res = conn.getresponse()
            raw = res.read()
        except ConnectionRefusedError:
            raise ToolError(NOT_RUNNING) from None
        except (OSError, http.client.HTTPException) as e:
            raise ToolError(f'could not reach the editor: {e}') from None
        finally:
            conn.close()
        if not (res.getheader('Server') or '').startswith('OfflineTeXEditor/'):
            raise ToolError(f'the program on port {port} is not the Offline TeX Editor')
        try:
            data = json.loads(raw)
        except ValueError:
            raise ToolError(f'the editor answered {path} with something other than JSON') from None
        data = data if isinstance(data, dict) else {}
        if res.status == 404 and path.startswith('/api/mcp/') and data.get('error') == 'not found':
            raise ToolError('The running editor does not support this MCP operation. Ask the user to update and '
                            'restart the editor, then try again.')
        if res.status == 409 and data.get('reload'):   # the editor checked the project under its lock: another is open
            raise ToolError(SWITCHED)
        if res.status != 200:
            raise EditorError(res.status, data)
        return data

    def get(self, endpoint, **query):
        return self.call('GET', endpoint + ('?' + urlencode(query) if query else ''))

    def post(self, endpoint, body, timeout=60):
        return self.call('POST', endpoint, body, timeout)

    def project(self):
        """{root, main} of the project the editor has open; a ToolError when there is none, or not the one asked for."""
        p = self.get('/api/project/status')
        if not p.get('active'):
            raise ToolError('No project is open in the editor. Ask the user to open one (or to start one from a '
                            'template) in the editor.')
        if self.root is not None and not same_folder(p['root'], self.root):
            raise ToolError(f'The editor has {p["root"]} open, not {self.root}. Ask the user to open {self.root} '
                            'in the editor.')
        return p


def same_folder(a, b):
    return os.path.normcase(str(Path(a).resolve())) == os.path.normcase(str(Path(b).resolve()))


# ---------- tools ----------

def lf(text):
    return text.replace('\r\n', '\n')


def line_of(text, i):
    return text.count('\n', 0, i) + 1


def places(text, part):
    """Start of every place where part is in text, also overlapping ones."""
    out, i = [], text.find(part)
    while i >= 0:
        out.append(i)
        i = text.find(part, i + 1)
    return out


def listed(items, noun):
    more = len(items) - LIST_LIMIT
    return [f'... and {more} more {noun}'] if more > 0 else []


def still(s, root):
    """Refuse an answer read from another project: the user can open another one while a tool runs."""
    if s.editor.get('/api/project/status').get('root') != root:
        raise ToolError(SWITCHED)


def seen_key(root, path):
    return root, posixpath.normpath(path.replace('\\', '/'))


def read(s, root, path):
    """The file as the editor has it, from the project the tool started on (the editor checks it under its lock)."""
    d = s.editor.get('/api/file', path=path, root=root)
    if d.get('root') != root:   # an older editor ignores the root parameter
        raise ToolError(SWITCHED)
    return d


def project_info(s):
    p = s.editor.project()
    files = s.editor.get('/api/files')
    status = s.editor.get('/api/status')
    out = [f'Project folder: {p["root"]}', f'Main file: {p["main"]}']
    if status.get('running'):
        out.append('A compile is running now.')
    elif status.get('finished'):
        how = 'succeeded' if status.get('success') else 'was stopped' if status.get('stopped') else 'failed'
        out.append(f'Last compile {how} ({status.get("engine") or "engine from latexmkrc"}): '
                   f'{len(status.get("errors") or [])} errors, {len(status.get("warnings") or [])} warnings.')
    else:
        out.append('Not compiled since the editor started.')
    try:
        outline = s.editor.get('/api/outline')['entries']
    except EditorError:   # an outline is a convenience: a main file that cannot be read still leaves the rest
        outline = []
    if files.get('root') != p['root']:
        raise ToolError(SWITCHED)
    still(s, p['root'])
    if outline:
        top = min(e['level'] for e in outline)
        out += ['', 'Outline (from the main file):']
        out += [f'{"  " * (e["level"] - top)}{e["title"]}  ({e["file"]}:{e["line"]})' for e in outline[:LIST_LIMIT]]
        out += listed(outline, 'headings')
    out += ['', 'Source files:'] + [f'  {f}' for f in files['files'][:LIST_LIMIT]] + listed(files['files'], 'files')
    if files.get('assets'):
        out += ['', 'Images and other files:'] + [f'  {f}' for f in files['assets'][:50]]
        out += [f'... and {len(files["assets"]) - 50} more'] if len(files['assets']) > 50 else []
    return '\n'.join(out)


def read_file(s, path, start_line=1, end_line=None):
    root = s.editor.project()['root']
    d = read(s, root, path)
    result = numbered_lines(path, d['content'], start_line, end_line)
    # Only a successful read gives the agent a new revision to edit.
    s.seen[seen_key(root, path)] = d['version']
    return result


def numbered_lines(path, content, start_line, end_line):
    lines = lf(content).split('\n')
    if lines[-1] == '':
        lines.pop()
    if not lines:
        return f'{path} is empty.'
    start = max(1, start_line)
    if start > len(lines):
        raise ToolError(f'{path} has only {len(lines)} lines')
    want = min(len(lines), end_line or len(lines))
    if want < start:
        raise ToolError('end_line is before start_line')
    end = min(want, start + READ_LINES - 1)
    out, size = [], 0
    for n in range(start, end + 1):
        size += len(lines[n - 1]) + 8
        if size > READ_CHARS and out:
            end = n - 1
            break
        out.append(f'{n:>6}\t{lines[n - 1]}')
    head = f'{path}, lines {start}-{end} of {len(lines)} (the numbers are not part of the file):'
    tail = [f'(more: read on with start_line={end + 1})'] if end < want else []
    return '\n'.join([head, *out, *tail])


def writable(path):
    """Refuse what would let the agent's text run as a program on the user's computer when the project compiles."""
    if Path(path).name.lower() in RUNS_CODE:
        raise ToolError(f'{path} is a latexmk configuration file, which latexmk runs as a program when it compiles, '
                        'so the agent may not write it. Ask the user to change it in the editor.')


def save(s, root, path, content, **how):
    """Save under the editor's locks, in the project the tool started on; returns the new version."""
    try:
        r = s.editor.post('/api/mcp/file', dict(how, root=root, path=path, content=content))
    except EditorError as e:
        if e.status != 409:
            raise
        raise ToolError(f'{path} changed since you read it (the user may be typing in it); nothing was saved. Read '
                        'it again with read_file and redo the edit.') from None
    s.seen[seen_key(root, path)] = r['version']   # the agent knows what it wrote: it can edit on without rereading
    return r['version']


def edit_file(s, path, old_text, new_text, replace_all=False):
    writable(path)
    root = s.editor.project()['root']
    seen = s.seen.get(seen_key(root, path))
    if seen is None:
        raise ToolError(f'Read {path} with read_file before editing it.')
    d = read(s, root, path)
    if d['version'] != seen:   # saved by someone else since the agent read it: the agent's picture of it is old
        raise ToolError(f'{path} changed since you read it (the user may be typing in it); nothing was saved. Read '
                        'it again with read_file and redo the edit.')
    text = d['content']
    old, new = lf(old_text), lf(new_text)
    if d.get('eol') == '\r\n':   # the editor keeps a file's line endings; agents write \n
        old, new = old.replace('\n', '\r\n'), new.replace('\n', '\r\n')
    if not old:
        raise ToolError('old_text is empty. To add text, include the text next to where it goes in old_text and '
                        'new_text; to start a new file, use create_file.')
    if old == new:
        raise ToolError('old_text and new_text are the same')
    found = places(text, old)
    if not found:
        raise ToolError(f'old_text is not in {path}. Copy the text exactly as read_file showed it, without the line '
                        'numbers.')
    if len(found) > 1 and not replace_all:
        at = ', '.join(str(line_of(text, i)) for i in found[:10])
        raise ToolError(f'old_text is in {path} {len(found)} times (lines {at}). Include more of the text around it '
                        'to pick one, or set replace_all to change every one.')
    count = text.count(old) if replace_all else 1
    # The version the agent read: the editor refuses the save if the file changed even after the read above.
    save(s, root, path, text.replace(old, new, -1 if replace_all else 1), version=seen, encoding=d['encoding'])
    first = line_of(text, found[0])
    where = f'line {first}' if count == 1 else f'{count} places, the first at line {first}'
    return f'Saved {path}: replaced the text at {where}. Compile to check it.'


def create_file(s, path, content):
    writable(path)
    root = s.editor.project()['root']
    content = lf(content)
    if content and not content.endswith('\n'):
        content += '\n'
    # One request: the editor checks the project, refuses a file that exists and writes it under the same locks.
    save(s, root, path, content, create=True, encoding='utf-8')
    return (f'Created {path}. If it is part of the document, \\input or \\include it from the main file (or the '
            'file that should hold it).')


def search(s, query, regex=False, case_sensitive=False, whole_word=False):
    root = s.editor.project()['root']
    r = s.editor.get('/api/search', q=query, regex=int(regex), case=int(case_sensitive), word=int(whole_word))
    still(s, root)
    matches = r['matches']
    if not matches:
        return f'No matches for {query!r} in the source files.'
    out = [f'{len(matches)}{"+" if r.get("truncated") else ""} matches:']
    out += [f'{m["path"]}:{m["line"]}: {m["text"].strip()}' for m in matches[:LIST_LIMIT]] + listed(matches, 'matches')
    if r.get('truncated'):
        out.append('(stopped at the search limit: search for something more specific)')
    return '\n'.join(out)


def labels(s):
    root = s.editor.project()['root']
    r = s.editor.get('/api/labels')
    still(s, root)
    out = [f'Labels ({len(r["labels"])}), to use with \\ref, \\eqref, \\cref:']
    out += [f'  {x["key"]}  ({x["file"]}:{x["line"]})  {x.get("context") or ""}'.rstrip()
            for x in r['labels'][:LIST_LIMIT]]
    out += listed(r['labels'], 'labels')
    out += ['', f'Bibliography entries ({len(r["bib"])}), to use with \\cite:']
    out += [f'  {b["key"]}  ({b.get("type") or "entry"})  {b.get("title") or ""}'.rstrip()
            for b in r['bib'][:LIST_LIMIT]]
    out += listed(r['bib'], 'entries')
    return '\n'.join(out)


def compile_result(r):
    errors, warnings = r.get('errors') or [], r.get('warnings') or []
    how = 'was stopped' if r.get('stopped') else 'succeeded' if r.get('success') else 'failed'
    out = [f'Compile {how}: {r.get("main")} with {r.get("engine") or "the engine from latexmkrc"} in '
           f'{r.get("seconds")} s, {len(errors)} errors, {len(warnings)} warnings.']
    if r.get('success'):
        out.append('The editor shows the new PDF.')
    for e in errors[:30]:
        where = ':'.join(str(x) for x in (e.get('file'), e.get('line')) if x) or 'log'
        out.append(f'error {where}: {e["message"]}{" (in a package, not the project)" if e.get("external") else ""}')
        out += [f'  at: {e["context"].strip()[:300]}'] if (e.get('context') or '').strip() else []
        out += [f'  hint: {e["hint"]}'] if e.get('hint') else []
    out += [f'... and {len(errors) - 30} more errors'] if len(errors) > 30 else []
    for w in warnings[:30]:
        out.append(f'warning{" line " + str(w["line"]) if w.get("line") else ""}: {w["message"]}')
        out += [f'  hint: {w["hint"]}'] if w.get('hint') else []
    out += [f'... and {len(warnings) - 30} more warnings'] if len(warnings) > 30 else []
    if not r.get('success') and not errors and r.get('log_tail'):
        out += ['', 'The end of the output:', r['log_tail'][-4000:]]
    return '\n'.join(out)


def compile_project(s):
    root = s.editor.project()['root']
    token = secrets.token_hex(16)   # request ids can be the same in two agents
    for _ in range(2):
        with s.state_lock:
            if s.compile_cancelled.is_set():
                raise ToolError('Compile cancelled.')
            s.compile_token = token
        try:
            body = {'root': root, 'token': token}
            return compile_result(s.editor.post('/api/mcp/compile', body, timeout=COMPILE_WAIT))
        except EditorError as e:
            if e.status != 409:
                raise
            if e.data.get('shell_escape'):
                raise ToolError('Shell escape is on for this project: the document can run programs when it '
                                'compiles, so the agent may not compile it (text it wrote would run). Ask the user to '
                                'compile in the editor, or to turn shell escape off in its settings menu.') from None
        finally:
            with s.state_lock:
                s.compile_token = None
        # A compile the user (or the start-up) began: wait for it, then compile what is saved now.
        until = time.monotonic() + COMPILE_WAIT
        while s.editor.get('/api/status').get('running') and time.monotonic() < until:
            if s.compile_cancelled.wait(1):
                raise ToolError('Compile cancelled.')
    raise ToolError('Another compile is running; try again when it is done.')


def check_submission(s):
    root = s.editor.project()['root']
    r = s.editor.get('/api/check')
    still(s, root)
    if not r.get('compiled'):
        return 'Compile first: the check reads the last compile.'
    out = []
    if r.get('stale'):
        out.append('Sources changed since the last compile: compile again for an up-to-date check.')
    if r.get('errors'):
        out.append(f'The last compile had {r["errors"]} errors.')
    out += [f'Undefined reference: {k}' for k in r.get('undefined_refs', [])]
    out += [f'Undefined citation: {k}' for k in r.get('undefined_cites', [])]
    out += [f'Overfull line, {o["pt"]:.1f}pt into the margin: {o["file"]}:{o["line"]}' for o in r.get('overfull', [])
            if not o.get('external')]
    names = {'todo': 'To-do left', 'self_cite': 'Self-citation (check anonymity)', 'link': 'Personal link',
             'acks': 'Acknowledgements (check anonymity)'}
    for kind, name in names.items():
        out += [f'{name}: {x["file"]}:{x["line"]}: {x["text"]}' for x in r.get(kind, [])]
    if r.get('anonymous'):
        out.append('The document class has the anonymous option.')
    return '\n'.join(out) or 'Nothing to fix: no undefined references or citations, overfull lines or to-dos found.'


def list_comments(s, include_resolved=False, path=None):
    root = s.editor.project()['root']
    r = s.editor.get('/api/comments')
    if r.get('root') != root:
        raise ToolError(SWITCHED)
    threads = [t for t in r['threads']
               if (include_resolved or not t['resolved']) and (path is None or t['file'] == path)]
    if not threads:
        return 'No open review comments.' if not include_resolved else 'No review comments.'
    threads.sort(key=lambda t: (t['file'], t['anchor']['line']))
    out = []
    for t in threads[:LIST_LIMIT]:
        state = f'resolved by {t["resolved_by"]}' if t['resolved'] else 'open'
        made = f', made on PDF page {t["pdf"]["page"]}' if t.get('origin') == 'pdf' and t.get('pdf') else ''
        quote_ = t['anchor']['quote'].strip()
        out += ['', f'Thread {t["id"]}: {t["file"]}, line {t["anchor"]["line"]} ({state}{made})',
                f'  on: "{quote_[:300]}{"..." if len(quote_) > 300 else ""}"']
        out += [f'  {c["author"]} ({c["time"]}): {c["text"]}' for c in t['comments']]
    out += listed(threads, 'threads')
    return '\n'.join(out).lstrip()


def add_comment(s, path, quote, comment, line=None):
    root = s.editor.project()['root']
    d = read(s, root, path)
    text, quote = lf(d['content']), lf(quote)   # the page anchors comments in its text, which has \n line breaks
    if not quote.strip():
        raise ToolError('quote is empty: give a few words of the text the comment is about')
    found = places(text, quote)
    if not found:
        raise ToolError(f'quote is not in {path}: copy a few words of it exactly, without line numbers.')
    if len(found) > 1 and line is None:
        at = ', '.join(str(line_of(text, i)) for i in found[:10])
        raise ToolError(f'quote is in {path} {len(found)} times (lines {at}): give line, or quote more of the text.')
    i = min(found, key=lambda i: abs(line_of(text, i) - (line or 0)))
    end = i + len(quote)
    anchor = {'quote': quote, 'prefix': text[max(0, i - CONTEXT):i], 'suffix': text[end:end + CONTEXT],
              'line': line_of(text, i)}
    t = s.editor.post('/api/mcp/comments/new', {'root': root, 'file': path, 'anchor': anchor, 'text': comment,
                                                'author': s.author, 'origin': 'source'})
    return (f'Added thread {t["id"]} on {path}, line {anchor["line"]}, signed "{s.author}". The authors see it in the '
            "editor's Review panel.")


def reply_comment(s, thread, text=None, resolve=None):
    if text is None and resolve is None:
        raise ToolError('give text to reply, or resolve to resolve or reopen the thread, or both')
    root = s.editor.project()['root']
    done = []
    if text is not None:
        s.editor.post('/api/mcp/comments/reply', {'root': root, 'thread': thread, 'text': text, 'author': s.author})
        done.append('replied')
    if resolve is not None:
        try:
            s.editor.post('/api/mcp/comments/status', {'root': root, 'thread': thread, 'resolved': resolve,
                                                       'author': s.author})
        except ToolError as e:
            if done and str(e) == SWITCHED:   # the reply went in; say so rather than "nothing was changed"
                raise ToolError(f'Replied to thread {thread}, but the editor opened another project before the thread '
                                f'could be {"resolved" if resolve else "reopened"}.') from None
            raise
        done.append('resolved it' if resolve else 'reopened it')
    return f'Thread {thread}: {" and ".join(done)}, signed "{s.author}".'


def arg(kind, description, required=False):
    return {'type': kind, 'description': description, 'required': required}


READ = {'readOnlyHint': True, 'openWorldHint': False}
# name: (function, title, description, arguments, changes sources, MCP annotations)
TOOLS = {
    'project_info': (project_info, 'Project overview',
                     'Where the project is, its main file, the result of the last compile, the outline of the '
                     'document, and its source and image files. Call this first.', {}, False, READ),
    'read_file': (read_file, 'Read a file',
                  'Read a source file (.tex, .bib, .sty, ...), with line numbers. Long files come in parts: read on '
                  'with start_line.',
                  {'path': arg('string', 'the file, relative to the project folder, e.g. sections/intro.tex', True),
                   'start_line': arg('integer', 'first line to read, from 1 (default 1)'),
                   'end_line': arg('integer', 'last line to read (default: as many as fit)')}, False, READ),
    'search': (search, 'Search the sources',
               'Find text in all source files of the project. Gives file:line and the line for each match.',
               {'query': arg('string', 'the text to find (or a regular expression with regex)', True),
                'regex': arg('boolean', 'query is a Python regular expression'),
                'case_sensitive': arg('boolean', 'match upper and lower case exactly'),
                'whole_word': arg('boolean', 'match whole words only')}, False, READ),
    'labels': (labels, 'Labels and citations',
               'All \\label keys (for \\ref) and bibliography entries (for \\cite) of the project, with where they '
               'are.', {}, False, READ),
    'edit_file': (edit_file, 'Edit a file',
                  'Replace exact text in a source file and save it; the editor shows the change at once. Read the '
                  'file with read_file first: the edit is refused, with nothing saved, when the file changed after '
                  'you read it. old_text must be in the file exactly once (include surrounding text to make it '
                  'unique), or set replace_all.',
                  {'path': arg('string', 'the file, relative to the project folder', True),
                   'old_text': arg('string', 'the exact text to replace, as it is in the file', True),
                   'new_text': arg('string', 'the text to put in its place (empty to delete old_text)', True),
                   'replace_all': arg('boolean', 'replace every place old_text is in the file')}, True,
                  {'readOnlyHint': False, 'destructiveHint': True, 'openWorldHint': False}),
    'create_file': (create_file, 'Create a file',
                    'Create a new source file (.tex, .bib, ...) with this content. Refused if the file exists: '
                    'change an existing file with edit_file.',
                    {'path': arg('string', 'the new file, relative to the project folder, e.g. sections/method.tex',
                                 True),
                     'content': arg('string', 'the text of the new file', True)}, True,
                    {'readOnlyHint': False, 'destructiveHint': False, 'openWorldHint': False}),
    'compile': (compile_project, 'Compile',
                'Compile the document with latexmk, as the Compile button does, and give its errors and warnings '
                '(file:line, the message, and a hint). The editor shows the new PDF. Saved files only.', {}, False,
                {'readOnlyHint': False, 'destructiveHint': False, 'idempotentHint': True, 'openWorldHint': False}),
    'check_submission': (check_submission, 'Check before submitting',
                         'What to fix before submitting, from the last compile and the sources: undefined references '
                         'and citations, lines that stick out into the margin, to-dos left, and what could break '
                         'anonymity. Compile first.', {}, False, READ),
    'list_comments': (list_comments, 'Review comments',
                      "The review comments in the project (the editor's Review panel): each thread's file, line, the "
                      'text it is on, and its comments and replies.',
                      {'include_resolved': arg('boolean', 'also list resolved threads'),
                       'path': arg('string', 'only the threads on this file')}, False, READ),
    'add_comment': (add_comment, 'Add a review comment',
                    'Start a review comment thread on some text of a source file, for the authors to read in the '
                    'Review panel. Use it to raise a point instead of changing their text. Signed with your name.',
                    {'path': arg('string', 'the file, relative to the project folder', True),
                     'quote': arg('string', 'the exact text the comment is about, as it is in the file (a few words '
                                  'up to a paragraph)', True),
                     'comment': arg('string', 'the comment', True),
                     'line': arg('integer', 'the line of the quote, when the same text is in the file more than once')},
                    False, {'readOnlyHint': False, 'destructiveHint': False, 'openWorldHint': False}),
    'reply_comment': (reply_comment, 'Reply to a review comment',
                      'Reply to a review comment thread (its id is in list_comments), and/or resolve or reopen it. '
                      'Signed with your name.',
                      {'thread': arg('string', 'the thread id, e.g. 20261222-1a2b3c4d', True),
                       'text': arg('string', 'the reply'),
                       'resolve': arg('boolean', 'true to resolve the thread, false to reopen it')}, False,
                      {'readOnlyHint': False, 'destructiveHint': False, 'openWorldHint': False}),
}


def schema(args):
    props = {k: {'type': a['type'], 'description': a['description']} for k, a in args.items()}
    return {'type': 'object', 'properties': props, 'required': [k for k, a in args.items() if a['required']],
            'additionalProperties': False}


def checked(args, given):
    """The arguments of a call, checked against the tool's. Small local models send numbers and booleans as text."""
    if not isinstance(given, dict):
        raise ToolError('arguments must be an object')
    out, unknown = {}, sorted(set(given) - set(args))
    takes = f'this tool takes {", ".join(args) or "none"}'
    for name, a in args.items():
        v = given.get(name)
        if v is None:
            if a['required']:   # often a guess at the names, such as old_str for old_text: say what they are
                raise ToolError(f'{name} is missing' + (f' (unknown arguments: {", ".join(unknown)}; {takes})'
                                                         if unknown else ''))
            continue
        if a['type'] == 'integer':
            if isinstance(v, str) and v.strip().lstrip('-').isdigit():
                v = int(v)
            if isinstance(v, float) and v.is_integer():
                v = int(v)
            if not isinstance(v, int) or isinstance(v, bool):
                raise ToolError(f'{name} must be a whole number')
        elif a['type'] == 'boolean':
            v = {'true': True, 'false': False}.get(v.lower(), v) if isinstance(v, str) else v
            if not isinstance(v, bool):
                raise ToolError(f'{name} must be true or false')
        elif not isinstance(v, str):
            raise ToolError(f'{name} must be text')
        out[name] = v
    if unknown:
        raise ToolError(f'unknown arguments: {", ".join(unknown)}; {takes}')
    return out


# ---------- the protocol ----------

def agent_name(info):
    """How the agent signs review comments: its program's name, marked as AI, e.g. "claude-code (AI)"."""
    info = info if isinstance(info, dict) else {}
    name = next((v for v in (info.get('title'), info.get('name')) if isinstance(v, str) and v.strip()), 'AI agent')
    name = ' '.join(''.join(c if c.isprintable() else ' ' for c in name).split())[:80]
    return f'{name} (AI)'


def reply(ident, result):
    return {'jsonrpc': '2.0', 'id': ident, 'result': result}


def error(ident, code, message):
    return {'jsonrpc': '2.0', 'id': ident, 'error': {'code': code, 'message': message}}


class Server:
    """Answers one agent's program on a byte stream pair: requests in the order they come, a tool call at a time."""

    def __init__(self, editor, no_source_edits=False, out=None):
        self.editor, self.out = editor, out
        self.tools = {k: t for k, t in TOOLS.items() if not (no_source_edits and t[4])}
        self.seen = {}   # (project, path): the version of the file the agent last read or wrote
        self.send_lock, self.state_lock = threading.Lock(), threading.Lock()
        self.calls = queue.Queue()
        self.current = None        # (id, tool name) of the tool call being answered
        self.cancelled = set()
        self.compile_cancelled = threading.Event()
        self.compile_token = None   # set only while asking the editor to compile, never while waiting for its user

    @property
    def author(self):
        return self.editor.author

    @author.setter
    def author(self, name):
        self.editor.author = name

    def send(self, message):
        data = json.dumps(message).encode('utf-8') + b'\n'
        with self.send_lock:
            try:
                self.out.write(data)
                self.out.flush()
            except (BrokenPipeError, ValueError):   # the agent's program has gone
                pass

    def run(self, lines):
        worker = threading.Thread(target=self.work, daemon=True)
        worker.start()
        for raw in lines:
            if not raw.strip():
                continue
            try:
                message = json.loads(raw)
            except ValueError:
                self.send(error(None, PARSE_ERROR, 'not JSON'))
                continue
            self.receive(message)
        self.calls.put(None)   # end of input: answer what was asked, then stop
        worker.join()

    def receive(self, m):
        if not isinstance(m, dict) or m.get('jsonrpc') != '2.0':
            return self.send(error(m.get('id') if isinstance(m, dict) else None, INVALID_REQUEST,
                                   'expected a JSON-RPC 2.0 message (one object, not a batch)'))
        method, ident, params = m.get('method'), m.get('id'), m.get('params') or {}
        if not isinstance(method, str):
            return None   # a response: this server sends no requests, so there is nothing to match it with
        if 'id' not in m:   # a notification: never answered
            rid = params.get('requestId') if isinstance(params, dict) else None
            if method == 'notifications/cancelled' and isinstance(rid, (str, int)):
                self.cancel(rid)
            return None
        if not isinstance(ident, (str, int)) or isinstance(ident, bool):
            return self.send(error(None, INVALID_REQUEST, 'the id must be a string or a number'))
        if method == 'initialize':
            return self.send(reply(ident, self.initialize(params)))
        if method == 'ping':
            return self.send(reply(ident, {}))
        if method == 'tools/list':
            return self.send(reply(ident, {'tools': [
                {'name': k, 'title': t[1], 'description': t[2], 'inputSchema': schema(t[3]),
                 'annotations': dict(t[5], title=t[1])} for k, t in self.tools.items()]}))
        if method == 'tools/call':
            return self.calls.put((ident, params))
        return self.send(error(ident, NO_METHOD, f'method {method} is not supported'))

    def initialize(self, params):
        params = params if isinstance(params, dict) else {}
        self.author = agent_name(params.get('clientInfo'))
        asked = params.get('protocolVersion')
        return {'protocolVersion': asked if asked in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
                'capabilities': {'tools': {'listChanged': False}},
                'serverInfo': {'name': 'offline-tex-editor', 'title': 'Offline TeX Editor', 'version': __version__},
                'instructions': INSTRUCTIONS}

    def cancel(self, ident):
        with self.state_lock:
            self.cancelled.add(ident)
            if self.current != (ident, 'compile'):
                return
            self.compile_cancelled.set()
            token = self.compile_token
        if token:
            try:
                self.editor.post('/api/mcp/compile/stop', {'token': token})
            except ToolError:
                pass

    def work(self):
        while True:
            item = self.calls.get()
            if item is None:
                return
            ident, params = item
            name = params.get('name') if isinstance(params, dict) else None
            with self.state_lock:
                if ident in self.cancelled:
                    continue
                self.compile_cancelled.clear()
                self.current = (ident, name)
            answer = self.call(ident, name, params)
            with self.state_lock:
                self.current = None
                if ident in self.cancelled:   # a cancelled request is not answered
                    continue
            self.send(answer)

    def call(self, ident, name, params):
        tool = self.tools.get(name)
        if tool is None:
            return error(ident, INVALID_PARAMS, f'unknown tool {name!r}')
        try:
            text, failed = tool[0](self, **checked(tool[3], params.get('arguments') or {})), False
        except ToolError as e:
            text, failed = str(e), True
        except Exception as e:   # a bug here must not end the session: say it, and keep serving
            traceback.print_exc(file=sys.stderr)
            text, failed = f'internal error in the editor\'s MCP server: {e!r}', True
        return reply(ident, {'content': [{'type': 'text', 'text': text}], 'isError': failed})


def main(host='127.0.0.1', port=None, root=None, no_source_edits=False):
    """Serve MCP on stdin and stdout until the agent's program closes stdin."""
    Server(Editor(host, port, root), no_source_edits, sys.stdout.buffer).run(sys.stdin.buffer)
