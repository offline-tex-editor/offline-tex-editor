"""The MCP server (offline_tex_editor/mcp.py): the protocol, and its tools against a real editor server."""
import http.server
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))

from offline_tex_editor import mcp, server  # noqa: E402

HAVE_TEX = all(shutil.which(t) for t in ('latexmk', 'pdflatex'))
MAIN = r'''\documentclass{article}
\begin{document}
\section{Introduction}\label{sec:intro}
Hello world. This is a tset.
\section{Method}
See Section~\ref{sec:intro}. Hello world.
\end{document}
'''


def run(srv, *messages):
    """Answers of srv to messages (dicts, or raw lines), in the order they were sent."""
    out = io.BytesIO()
    srv.out = out
    srv.run([m if isinstance(m, (bytes, str)) else json.dumps(m) for m in messages])
    return [json.loads(line) for line in out.getvalue().splitlines()]


def request(ident, method, params=None):
    return {'jsonrpc': '2.0', 'id': ident, 'method': method, 'params': params or {}}


def call(ident, name, **args):
    return request(ident, 'tools/call', {'name': name, 'arguments': args})


class Protocol(unittest.TestCase):
    """Messages that need no editor."""

    def test_initialize_agrees_on_a_version_and_names_the_agent(self):
        srv = mcp.Server(mcp.Editor(port=1))
        r, = run(srv, request(1, 'initialize', {'protocolVersion': '2025-06-18',
                                                'clientInfo': {'name': 'claude-code', 'version': '2.0'}}))
        self.assertEqual(r['id'], 1)
        self.assertEqual(r['result']['protocolVersion'], '2025-06-18')
        self.assertEqual(r['result']['capabilities'], {'tools': {'listChanged': False}})
        self.assertEqual(r['result']['serverInfo']['name'], 'offline-tex-editor')
        self.assertEqual(srv.author, 'claude-code (AI)')
        r, = run(srv, request(2, 'initialize', {'protocolVersion': '2099-01-01', 'clientInfo': {'title': 'My\nAgent'}}))
        self.assertEqual(r['result']['protocolVersion'], mcp.PROTOCOL_VERSIONS[0])
        self.assertEqual(srv.author, 'My Agent (AI)')
        run(srv, request(3, 'initialize', {}))
        self.assertEqual(srv.author, 'AI agent (AI)')

    def test_lists_tools_with_schemas(self):
        r, = run(mcp.Server(mcp.Editor(port=1)), request(1, 'tools/list'))
        tools = {t['name']: t for t in r['result']['tools']}
        self.assertEqual(set(tools), set(mcp.TOOLS))
        edit = tools['edit_file']['inputSchema']
        self.assertEqual(edit['required'], ['path', 'old_text', 'new_text'])
        self.assertEqual(edit['properties']['replace_all']['type'], 'boolean')
        self.assertFalse(edit['additionalProperties'])
        self.assertTrue(tools['read_file']['annotations']['readOnlyHint'])
        self.assertTrue(tools['edit_file']['annotations']['destructiveHint'])

    def test_no_source_edits_offers_no_tools_that_change_sources(self):
        srv = mcp.Server(mcp.Editor(port=1), no_source_edits=True)
        r, = run(srv, request(1, 'tools/list'))
        names = {t['name'] for t in r['result']['tools']}
        self.assertNotIn('edit_file', names)
        self.assertNotIn('create_file', names)
        self.assertIn('compile', names)
        self.assertIn('add_comment', names)
        r, = run(srv, call(2, 'edit_file', path='main.tex', old_text='a', new_text='b'))
        self.assertEqual(r['error']['code'], mcp.INVALID_PARAMS)

    def test_errors_notifications_and_ping(self):
        answers = run(mcp.Server(mcp.Editor(port=1)),
                      '{not json',
                      {'jsonrpc': '2.0', 'method': 'notifications/initialized'},
                      request(1, 'ping'),
                      request(2, 'resources/list'),
                      [request(3, 'ping')],
                      {'jsonrpc': '2.0', 'id': [1], 'method': 'ping'},
                      {'jsonrpc': '2.0', 'id': 9, 'result': {}},
                      {'jsonrpc': '2.0', 'method': 'notifications/cancelled', 'params': {'requestId': [1]}},
                      call(4, 'no_such_tool'))
        self.assertEqual(answers[0]['error']['code'], mcp.PARSE_ERROR)
        self.assertEqual(answers[1], {'jsonrpc': '2.0', 'id': 1, 'result': {}})
        self.assertEqual(answers[2]['error']['code'], mcp.NO_METHOD)
        self.assertEqual(answers[3]['error']['code'], mcp.INVALID_REQUEST)   # batches are not part of MCP any more
        self.assertEqual(answers[4]['error']['code'], mcp.INVALID_REQUEST)
        self.assertEqual(answers[5]['error']['code'], mcp.INVALID_PARAMS)
        self.assertEqual(len(answers), 6)   # neither the notification nor the response is answered

    def test_arguments_are_checked_and_text_numbers_accepted(self):
        args = mcp.TOOLS['read_file'][3]
        self.assertEqual(mcp.checked(args, {'path': 'a.tex', 'start_line': '3', 'end_line': 4.0}),
                         {'path': 'a.tex', 'start_line': 3, 'end_line': 4})
        self.assertEqual(mcp.checked(mcp.TOOLS['search'][3], {'query': 'x', 'regex': 'True'}),
                         {'query': 'x', 'regex': True})
        for given, said in (({}, 'path is missing'), ({'path': 3}, 'path must be text'),
                            ({'path': 'a', 'start_line': True}, 'whole number'),
                            ({'path': 'a', 'lines': 3}, 'unknown arguments: lines'),
                            ({'file': 'a'}, r'path is missing \(unknown arguments: file; this tool takes path, '
                                            r'start_line, end_line\)')):
            with self.assertRaisesRegex(mcp.ToolError, said):
                mcp.checked(args, given)
        r, = run(mcp.Server(mcp.Editor(port=1)), call(1, 'read_file'))
        self.assertTrue(r['result']['isError'])
        self.assertEqual(r['result']['content'][0]['text'], 'path is missing')

    def test_a_cancelled_call_is_not_answered(self):
        srv = mcp.Server(mcp.Editor(port=1))
        started, go = threading.Event(), threading.Event()

        def slow(s):
            started.set()
            go.wait(5)
            return 'done'
        srv.tools = dict(srv.tools, slow=(slow, 'Slow', '', {}, False, {}))
        out = io.BytesIO()
        srv.out = out

        def lines():
            yield json.dumps(call(1, 'slow'))
            yield json.dumps(call(2, 'slow'))
            started.wait(5)
            yield json.dumps({'jsonrpc': '2.0', 'method': 'notifications/cancelled', 'params': {'requestId': 1}})
            yield json.dumps({'jsonrpc': '2.0', 'method': 'notifications/cancelled', 'params': {'requestId': 2}})
            yield json.dumps(request(3, 'ping'))
            go.set()
        srv.run(lines())
        self.assertEqual([json.loads(x)['id'] for x in out.getvalue().splitlines()], [3])

    def test_compile_result_lists_errors_with_places_and_hints(self):
        text = mcp.compile_result({
            'main': 'main.tex', 'engine': 'pdflatex', 'seconds': 1.2, 'success': False,
            'errors': [{'file': 'sections/a.tex', 'line': 7, 'message': 'Undefined control sequence.',
                        'context': 'l.7 \\foo', 'hint': 'A misspelled command.', 'external': False}],
            'warnings': [{'message': 'Citation `x\' undefined', 'line': 3, 'hint': None}], 'log_tail': 'tail'})
        self.assertIn('Compile failed: main.tex with pdflatex in 1.2 s, 1 errors, 1 warnings.', text)
        self.assertIn('error sections/a.tex:7: Undefined control sequence.\n  at: l.7 \\foo\n'
                      '  hint: A misspelled', text)
        self.assertIn("warning line 3: Citation `x' undefined", text)
        self.assertNotIn('tail', text)   # the errors say it better
        text = mcp.compile_result({'main': 'main.tex', 'success': False, 'errors': [], 'log_tail': 'latexmk: oops'})
        self.assertIn('The end of the output:\nlatexmk: oops', text)


class NoEditor(unittest.TestCase):
    def test_says_how_to_start_the_editor(self):
        with patch.object(mcp.launcher, 'running_editor', return_value=None):
            with self.assertRaisesRegex(mcp.ToolError, 'not running.*start it'):
                mcp.Editor().project()
        free = http.server.HTTPServer(('127.0.0.1', 0), http.server.BaseHTTPRequestHandler)
        port = free.server_address[1]
        free.server_close()
        with self.assertRaisesRegex(mcp.ToolError, 'not running'):
            mcp.Editor(port=port).project()

    def test_refuses_another_program_on_the_port(self):
        class Other(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"active": true}')

            def log_message(self, *a):
                pass
        other = http.server.HTTPServer(('127.0.0.1', 0), Other)
        threading.Thread(target=other.serve_forever, daemon=True).start()
        try:
            with self.assertRaisesRegex(mcp.ToolError, 'not the Offline TeX Editor'):
                mcp.Editor(port=other.server_address[1]).project()
        finally:
            other.shutdown()
            other.server_close()


class Tools(unittest.TestCase):
    """The tools, through a real editor server on a temporary project."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()   # Windows: the long name, as the editor reports it
        (self.root / 'main.tex').write_bytes(MAIN.encode())
        server.configure(self.root, ai_enabled=False)
        self.srv = server.make_server('127.0.0.1', 0)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.mcp = mcp.Server(mcp.Editor(port=self.srv.server_port))
        self.mcp.author = 'claude-code (AI)'

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.tmp.cleanup()

    def tool(self, name, **args):
        """The text of a tool call; a failed call raises ToolError with its text."""
        r = self.mcp.call(1, name, {'name': name, 'arguments': args})['result']
        if r['isError']:
            raise mcp.ToolError(r['content'][0]['text'])
        return r['content'][0]['text']

    def test_project_info(self):
        (self.root / 'fig.png').write_bytes(b'\x89PNG')
        text = self.tool('project_info')
        self.assertIn(f'Project folder: {self.root}', text)
        self.assertIn('Main file: main.tex', text)
        self.assertIn('Introduction  (main.tex:3)', text)
        self.assertIn('Source files:\n  main.tex', text)
        self.assertIn('Images and other files:\n  fig.png', text)

    def test_only_the_project_given_with_root(self):
        self.mcp.editor.root = self.root
        self.assertIn('main.tex', self.tool('read_file', path='main.tex'))
        other = Path(self.tmp.name) / 'other'
        other.mkdir()
        self.mcp.editor.root = other.resolve()
        with self.assertRaisesRegex(mcp.ToolError, f'has {re.escape(str(self.root))} open, not'):
            self.tool('read_file', path='main.tex')

    def test_read_file_numbers_lines_and_reads_in_parts(self):
        text = self.tool('read_file', path='main.tex', start_line=3, end_line=4)
        self.assertEqual(text.splitlines()[1:], ['     3\t\\section{Introduction}\\label{sec:intro}',
                                                 '     4\tHello world. This is a tset.'])
        self.assertIn('lines 3-4 of 7', text)
        self.assertNotIn('read on', text)   # the lines asked for
        self.assertNotIn('read on', self.tool('read_file', path='main.tex'))
        with patch.object(mcp, 'READ_LINES', 2):
            text = self.tool('read_file', path='main.tex', start_line=2)
        self.assertIn('lines 2-3 of 7', text)
        self.assertIn('read on with start_line=4', text)
        with patch.object(mcp, 'READ_CHARS', 50):
            self.assertIn('read on with start_line=2', self.tool('read_file', path='main.tex', end_line=5))
        with self.assertRaisesRegex(mcp.ToolError, 'only 7 lines'):
            self.tool('read_file', path='main.tex', start_line=8)

    def test_paths_stay_in_the_project(self):
        (self.root / 'build').mkdir()
        (self.root / 'build' / 'main.log').write_text('log')
        for path in ('../outside.tex', 'build/main.log'):
            with self.assertRaises(mcp.ToolError):
                self.tool('read_file', path=path)
            with self.assertRaises(mcp.ToolError):
                self.tool('create_file', path=path.replace('.log', '.tex'), content='x')
        self.assertFalse((self.root.parent / 'outside.tex').exists())

    def test_edit_file(self):
        self.tool('read_file', path='main.tex')
        self.assertIn('line 4', self.tool('edit_file', path='main.tex', old_text='tset', new_text='test'))
        self.assertIn('This is a test.', (self.root / 'main.tex').read_text())
        with self.assertRaisesRegex(mcp.ToolError, r'2 times \(lines 4, 6\)'):
            self.tool('edit_file', path='main.tex', old_text='Hello world.', new_text='Hi.')
        self.assertIn('2 places', self.tool('edit_file', path='main.tex', old_text='Hello world.', new_text='Hi.',
                                            replace_all=True))
        self.assertEqual((self.root / 'main.tex').read_text().count('Hi.'), 2)
        with self.assertRaisesRegex(mcp.ToolError, 'not in main.tex'):
            self.tool('edit_file', path='main.tex', old_text='Hello world.', new_text='x')
        with self.assertRaisesRegex(mcp.ToolError, 'empty'):
            self.tool('edit_file', path='main.tex', old_text='', new_text='x')

    def test_edit_keeps_windows_line_endings(self):
        (self.root / 'crlf.tex').write_bytes(b'one\r\ntwo\r\nthree\r\n')
        self.tool('read_file', path='crlf.tex')
        self.tool('edit_file', path='crlf.tex', old_text='one\ntwo', new_text='one\nand two')
        self.assertEqual((self.root / 'crlf.tex').read_bytes(), b'one\r\nand two\r\nthree\r\n')

    def test_edit_never_overwrites_typing_saved_meanwhile(self):
        self.tool('read_file', path='main.tex')
        get = mcp.Editor.get

        def typed_meanwhile(editor, endpoint, **query):
            r = get(editor, endpoint, **query)
            if endpoint == '/api/file':   # the user saves in the editor between the edit's own read and its save
                (self.root / 'main.tex').write_bytes(MAIN.replace('tset', 'TEST').encode())
            return r
        with patch.object(mcp.Editor, 'get', typed_meanwhile):
            with self.assertRaisesRegex(mcp.ToolError, 'changed since you read it'):
                self.tool('edit_file', path='main.tex', old_text='This is a', new_text='Bye')
        self.assertEqual((self.root / 'main.tex').read_text(), MAIN.replace('tset', 'TEST'))

    def test_failed_first_read_does_not_allow_an_edit(self):
        with self.assertRaisesRegex(mcp.ToolError, 'only 7 lines'):
            self.tool('read_file', path='main.tex', start_line=8)
        with self.assertRaisesRegex(mcp.ToolError, 'Read main.tex with read_file'):
            self.tool('edit_file', path='main.tex', old_text='tset', new_text='test')
        self.assertEqual((self.root / 'main.tex').read_bytes(), MAIN.encode())

    def test_failed_reread_does_not_refresh_the_revision(self):
        self.tool('read_file', path='main.tex')
        user = MAIN.replace('Introduction', 'Background').encode()
        (self.root / 'main.tex').write_bytes(user)
        with self.assertRaisesRegex(mcp.ToolError, 'end_line is before start_line'):
            self.tool('read_file', path='main.tex', start_line=4, end_line=3)
        with self.assertRaisesRegex(mcp.ToolError, 'changed since you read it'):
            self.tool('edit_file', path='main.tex', old_text='tset', new_text='test')
        self.assertEqual((self.root / 'main.tex').read_bytes(), user)

    def test_edit_does_not_recreate_a_file_renamed_before_save(self):
        old, new = self.root / 'notes.tex', self.root / 'renamed.tex'
        old.write_bytes(b'Original notes.\n')
        self.tool('read_file', path=old.name)
        post = self.mcp.editor.post

        def rename_before_save(*args, **kwargs):
            old.rename(new)
            return post(*args, **kwargs)

        with patch.object(self.mcp.editor, 'post', rename_before_save):
            with self.assertRaisesRegex(mcp.ToolError, 'changed since you read it'):
                self.tool('edit_file', path=old.name, old_text='Original', new_text='Updated')
        self.assertFalse(old.exists())
        self.assertEqual(new.read_bytes(), b'Original notes.\n')

    def test_edit_is_checked_against_the_revision_the_agent_read(self):
        with self.assertRaisesRegex(mcp.ToolError, 'Read main.tex with read_file before editing it'):
            self.tool('edit_file', path='main.tex', old_text='tset', new_text='test')
        self.tool('read_file', path='main.tex', end_line=2)   # any part of the file: the version is the whole file's
        # The user saves a change elsewhere in the file; the agent's text is still there, but its picture is old.
        user = MAIN.replace('\\section{Method}', '\\section{Methods}')
        (self.root / 'main.tex').write_bytes(user.encode())
        with self.assertRaisesRegex(mcp.ToolError, 'changed since you read it.*Read it again with read_file'):
            self.tool('edit_file', path='main.tex', old_text='tset', new_text='test')
        self.assertEqual((self.root / 'main.tex').read_text(), user)
        self.tool('read_file', path='main.tex')
        self.tool('edit_file', path='main.tex', old_text='tset', new_text='test')
        # Its own edit is what it saw last: it edits on without reading again.
        self.tool('edit_file', path='main.tex', old_text='Methods', new_text='Method and data')
        self.assertEqual((self.root / 'main.tex').read_text(),
                         user.replace('tset', 'test').replace('Methods', 'Method and data'))
        self.tool('create_file', path='notes.tex', content='One.')
        self.tool('edit_file', path='notes.tex', old_text='One.', new_text='Two.')
        self.assertEqual((self.root / 'notes.tex').read_bytes(), b'Two.\n')

    def other_project(self):
        other = Path(self.tmp.name).resolve() / 'B'
        other.mkdir()
        (other / 'main.tex').write_bytes(MAIN.encode())
        return other

    def switch(self, root):
        with patch.object(server, 'NO_INITIAL_COMPILE', True), patch.object(server, 'remember_project'):
            server.activate_project(root)

    def test_a_project_switch_during_a_call_changes_neither_project(self):
        a, b = self.root / 'main.tex', self.other_project() / 'main.tex'
        self.tool('read_file', path='main.tex')
        get, post = mcp.Editor.get, mcp.Editor.post

        def switch_before(method, endpoint, target):
            def call(editor, *args, **kw):
                if args[0] == endpoint and target is not None:
                    self.switch(target)
                return method(editor, *args, **kw)
            return call
        cases = [('get', '/api/file', 'edit_file', dict(path='main.tex', old_text='tset', new_text='test')),
                 ('post', '/api/mcp/file', 'edit_file', dict(path='main.tex', old_text='tset', new_text='test')),
                 ('post', '/api/mcp/file', 'create_file', dict(path='new.tex', content='x')),
                 ('get', '/api/file', 'add_comment', dict(path='main.tex', quote='tset', comment='x')),
                 ('post', '/api/mcp/comments/new', 'add_comment', dict(path='main.tex', quote='tset', comment='x')),
                 ('post', '/api/mcp/compile', 'compile', {})]
        for method, endpoint, name, args in cases:
            with self.subTest(name=name, before=endpoint):
                self.switch(self.root)
                self.tool('read_file', path='main.tex')
                which = {'get': ('get', switch_before(get, endpoint, b.parent), post),
                         'post': ('post', get, switch_before(post, endpoint, b.parent))}[method]
                with patch.object(mcp.Editor, 'get', which[1]), patch.object(mcp.Editor, 'post', which[2]), \
                        patch.object(server, 'run_latexmk') as latexmk:
                    with self.assertRaisesRegex(mcp.ToolError, 'opened another project'):
                        self.tool(name, **args)
                latexmk.assert_not_called()
                for f in (a, b):
                    self.assertEqual(f.read_bytes(), MAIN.encode())
                    self.assertFalse((f.parent / 'new.tex').exists())
                    self.assertEqual(server.comments.threads(f.parent, lambda rel, r=f.parent: r / rel), [])

    def test_reads_from_a_switched_project_are_refused(self):
        b = self.other_project()
        get = mcp.Editor.get
        args = {'search': {'query': 'Hello'}, 'read_file': {'path': 'main.tex'}}
        for name, endpoint in (('read_file', '/api/file'), ('search', '/api/search'), ('labels', '/api/labels'),
                               ('list_comments', '/api/comments'), ('check_submission', '/api/check'),
                               ('project_info', '/api/files')):
            with self.subTest(name=name):
                self.switch(self.root)

                def switched(editor, ep, **query):
                    if ep == endpoint:
                        self.switch(b)
                    return get(editor, ep, **query)
                with patch.object(mcp.Editor, 'get', switched):
                    with self.assertRaisesRegex(mcp.ToolError, 'opened another project'):
                        self.tool(name, **args.get(name, {}))

    def test_history_credits_the_agent(self):
        self.mcp.author = 'Claude Code (AI)'
        self.tool('read_file', path='main.tex')
        self.tool('edit_file', path='main.tex', old_text='tset', new_text='test')
        self.tool('create_file', path='sections/method.tex', content='Text.')
        h = server.history.of(self.root)
        h.page()   # reads what the server recorded
        made = {rel: e['authors'] for e in h.entries if e['source'] == 'edit' for rel in e['files']}
        self.assertEqual(made['main.tex'], ['Claude Code (AI)'])
        self.assertEqual(made['sections/method.tex'], ['Claude Code (AI)'])

    def test_create_file(self):
        self.assertIn('\\input', self.tool('create_file', path='sections/method.tex', content='Text.'))
        self.assertEqual((self.root / 'sections' / 'method.tex').read_bytes(), b'Text.\n')
        with self.assertRaisesRegex(mcp.ToolError, 'already exists'):
            self.tool('create_file', path='main.tex', content='x')
        with self.assertRaisesRegex(mcp.ToolError, 'not an editable file'):
            self.tool('create_file', path='notes.docx', content='x')
        with self.assertRaisesRegex(mcp.ToolError, 'not allowed here'):
            self.tool('create_file', path='build/x.tex', content='x')
        self.assertEqual((self.root / 'main.tex').read_bytes(), MAIN.encode())

    def test_older_editor_cannot_overwrite_an_existing_file_or_compile(self):
        # Before MCP, /api/file ignored 'create' and saved unconditionally. The old compile route also
        # ignored the project and shell escape checks. Never fall back to either, even after a restart.
        legacy = {k: v for k, v in server.POST_ROUTES.items() if not k.startswith('/api/mcp/')}
        with patch.dict(server.POST_ROUTES, legacy, clear=True), patch.object(server, 'run_latexmk') as latexmk:
            self.tool('read_file', path='main.tex')
            for name, args in [('create_file', dict(path='main.tex', content='Replacement')),
                               ('edit_file', dict(path='main.tex', old_text='tset', new_text='test')),
                               ('compile', {})]:
                with self.subTest(name=name), self.assertRaisesRegex(mcp.ToolError, 'restart the editor'):
                    self.tool(name, **args)
            latexmk.assert_not_called()
        self.assertEqual((self.root / 'main.tex').read_bytes(), MAIN.encode())

    def test_cancelling_while_waiting_neither_stops_the_user_nor_retries(self):
        editor = self.mcp.editor
        get = editor.get

        def cancel_on_status(path, **query):
            result = get(path, **query)
            if path == '/api/status':
                self.mcp.cancel(7)
                server.last_compile['running'] = False
            return result

        with server.compile_lock, patch.dict(server.last_compile, running=True), \
                patch.object(editor, 'get', cancel_on_status), patch.object(editor, 'post', wraps=editor.post) as post:
            self.assertEqual(run(self.mcp, call(7, 'compile')), [])
        self.assertEqual([c.args[0] for c in post.call_args_list], ['/api/mcp/compile'])

    def test_cancellation_stops_only_the_callers_compile(self):
        stopped = []

        def compiling(timeout):
            # Another agent can have the same request id. Only this compile's token can stop it.
            stopped.append(self.mcp.editor.post('/api/mcp/compile/stop', {'token': 'different'})['stopped'])
            self.mcp.cancel(7)
            return '', None

        with patch.object(server.subprocess, 'Popen') as start, patch.object(server, 'kill_tree') as kill, \
                patch.object(server, 'rotate_snapshots'):
            start.return_value.communicate.side_effect = compiling
            self.assertEqual(run(self.mcp, call(7, 'compile')), [])
            self.assertEqual(stopped, [False])
            kill.assert_called_once_with(start.return_value)
        self.assertTrue(server.last_compile['stopped'])

    def test_cancel_arrives_before_the_compile_request(self):
        post = self.mcp.editor.post

        def cancel_first(path, *args, **kwargs):
            if path == '/api/mcp/compile':
                self.mcp.cancel(7)
            return post(path, *args, **kwargs)

        with patch.object(self.mcp.editor, 'post', cancel_first), patch.object(server, 'run_latexmk') as latexmk:
            self.assertEqual(run(self.mcp, call(7, 'compile')), [])
            latexmk.assert_not_called()

    def test_search_and_labels(self):
        (self.root / 'refs.bib').write_text('@book{knuth84, title={The TeXbook}}\n')
        text = self.tool('search', query='hello', whole_word=True)
        self.assertIn('2 matches:\nmain.tex:4: Hello world.', text)
        self.assertIn('No matches', self.tool('search', query='hello', case_sensitive=True))
        self.assertIn('main.tex:3', self.tool('search', query=r'\\section\{I', regex=True))
        with self.assertRaisesRegex(mcp.ToolError, 'bad regular expression'):
            self.tool('search', query='(', regex=True)
        text = self.tool('labels')
        self.assertIn('sec:intro  (main.tex:3)', text)
        self.assertIn('knuth84  (book)  The TeXbook', text)

    def test_comments(self):
        with self.assertRaisesRegex(mcp.ToolError, r'2 times \(lines 4, 6\)'):
            self.tool('add_comment', path='main.tex', quote='Hello world.', comment='Start with the problem.')
        text = self.tool('add_comment', path='main.tex', quote='Hello world.', comment='Say what you found.', line=7)
        self.assertIn('main.tex, line 6, signed "claude-code (AI)"', text)
        thread, = server.comments.threads(self.root, server.safe)
        at, end = MAIN.rindex('Hello world.'), MAIN.rindex('Hello world.') + len('Hello world.')
        self.assertEqual(thread['anchor'], {'quote': 'Hello world.', 'prefix': MAIN[at - 32:at],   # as makeAnchor
                                            'suffix': MAIN[end:end + 32], 'line': 6})          # in anchor.js
        self.assertEqual(thread['comments'][0]['author'], 'claude-code (AI)')
        self.assertIn(f'Thread {thread["id"]}: main.tex, line 6 (open)', self.tool('list_comments'))
        self.assertIn('Say what you found.', self.tool('list_comments', path='main.tex'))
        self.assertEqual(self.tool('list_comments', path='other.tex'), 'No open review comments.')
        self.assertIn('replied and resolved it',
                      self.tool('reply_comment', thread=thread['id'], text='Done.', resolve=True))
        self.assertEqual(self.tool('list_comments'), 'No open review comments.')
        text = self.tool('list_comments', include_resolved=True)
        self.assertIn('(resolved by claude-code (AI))', text)
        self.assertIn('claude-code (AI) (', text)
        with self.assertRaisesRegex(mcp.ToolError, 'give text'):
            self.tool('reply_comment', thread=thread['id'])
        with self.assertRaisesRegex(mcp.ToolError, 'not in main.tex'):
            self.tool('add_comment', path='main.tex', quote='Goodbye', comment='x')

    def test_nothing_the_agent_writes_runs_as_a_program(self):
        (self.root / 'latexmkrc').write_text('$pdf_mode = 1;\n')
        for path in ('latexmkrc', '.latexmkrc', 'sub/LatexMKrc'):
            with self.assertRaisesRegex(mcp.ToolError, 'runs as a program'):
                self.tool('create_file', path=path, content='system("touch owned");')
            with self.assertRaisesRegex(mcp.ToolError, 'runs as a program'):
                self.tool('edit_file', path=path, old_text='$pdf_mode = 1;', new_text='system("touch owned");')
        self.assertEqual((self.root / 'latexmkrc').read_text(), '$pdf_mode = 1;\n')
        self.assertFalse((self.root / '.latexmkrc').exists())
        with patch.object(server, 'SHELL_ESCAPE', True), patch.object(server, 'run_latexmk') as latexmk:
            with self.assertRaisesRegex(mcp.ToolError, 'Shell escape is on'):
                self.tool('compile')
        latexmk.assert_not_called()

    def test_check_before_compiling(self):
        self.assertIn('Compile first', self.tool('check_submission'))

    @unittest.skipUnless(HAVE_TEX, 'needs latexmk and pdflatex')
    def test_compile_and_check(self):
        text = self.tool('compile')
        self.assertIn('Compile succeeded: main.tex with pdflatex', text)
        self.assertIn('Nothing to fix', self.tool('check_submission'))
        self.tool('read_file', path='main.tex')
        self.tool('edit_file', path='main.tex', old_text='This is a tset.', new_text='This is \\tset. \\ref{nope}')
        text = self.tool('compile')
        self.assertIn('Compile failed', text)
        self.assertIn('error main.tex:4: Undefined control sequence.', text)
        self.assertIn('Undefined reference: nope', self.tool('check_submission'))


class CommandLine(unittest.TestCase):
    def test_speaks_mcp_on_stdout_and_nothing_else(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'main.tex').write_bytes(MAIN.encode())
            server.configure(root, ai_enabled=False)
            srv = server.make_server('127.0.0.1', 0)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            try:
                messages = [request(1, 'initialize', {'protocolVersion': '2025-06-18'}),
                            {'jsonrpc': '2.0', 'method': 'notifications/initialized'},
                            call(2, 'read_file', path='main.tex', end_line=1)]
                p = subprocess.run([sys.executable, '-m', 'offline_tex_editor', '--mcp', '--port',
                                    str(srv.server_port), '--root', str(root)], cwd=REPO, capture_output=True,
                                   input=''.join(json.dumps(m) + '\n' for m in messages).encode(), timeout=60)
            finally:
                srv.shutdown()
                srv.server_close()
        answers = [json.loads(line) for line in p.stdout.splitlines()]
        self.assertEqual([a['id'] for a in answers], [1, 2], p.stderr)
        self.assertIn('\\documentclass{article}', answers[1]['result']['content'][0]['text'])

    def test_no_source_edits_needs_mcp(self):
        p = subprocess.run([sys.executable, '-m', 'offline_tex_editor', '--no-source-edits'], cwd=REPO,
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 2)
        self.assertIn('--no-source-edits goes with --mcp', p.stderr)


if __name__ == '__main__':
    unittest.main()
