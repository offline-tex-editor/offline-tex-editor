"""Tests for review comments (offline_tex_editor/comments.py and its routes). Standard library only:

    python3 -m unittest discover -s tests -v
"""
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from offline_tex_editor import comments, gitapi, project, server  # noqa: E402
from test_server import ServerCase, write  # noqa: E402

ANCHOR = {'quote': 'small project', 'prefix': 'This is a ', 'suffix': ' for trying the editor.', 'line': 3}


class Comments(ServerCase):
    def post(self, path, body=None, **kw):
        body = dict(body or {})
        body.setdefault('root', str(self.root))
        return super().post(path, body, **kw)

    def new(self, text='Is this too informal?', author='Ada', **kw):
        code, t, _ = self.post('/api/comments/new', dict(file='sections/introduction.tex', anchor=ANCHOR,
                                                         text=text, author=author, **kw))
        self.assertEqual(code, 200, t)
        return t

    def thread_files(self, thread):
        d = self.root / '.comments' / thread
        return {p.name: p.read_bytes() for p in sorted(d.iterdir())}

    def test_a_thread_with_replies_resolved_and_reopened(self):
        self.assertEqual(self.get('/api/comments')[1]['threads'], [])
        t = self.new()
        self.assertRegex(t['id'], r'^\d{8}-[0-9a-f]{8}$')
        self.assertEqual((t['file'], t['anchor'], t['origin'], t['resolved']),
                         ('sections/introduction.tex', ANCHOR, 'source', False))
        self.assertEqual([(c['author'], c['text']) for c in t['comments']], [('Ada', 'Is this too informal?')])
        before = self.thread_files(t['id'])
        code, t2, _ = self.post('/api/comments/reply', {'thread': t['id'], 'text': 'Fine for a workshop.',
                                                        'author': ' Grace '})
        self.assertEqual(code, 200, t2)
        self.assertEqual([(c['author'], c['text']) for c in t2['comments']],
                         [('Ada', 'Is this too informal?'), ('Grace', 'Fine for a workshop.')])
        after = self.thread_files(t['id'])
        self.assertEqual({k: after[k] for k in before}, before)   # nothing is rewritten, one file is added
        self.assertEqual(len(after), len(before) + 1)

        code, t3, _ = self.post('/api/comments/status', {'thread': t['id'], 'resolved': True, 'author': 'Ada'})
        self.assertEqual((code, t3['resolved'], t3['resolved_by']), (200, True, 'Ada'))
        code, t4, _ = self.post('/api/comments/status', {'thread': t['id'], 'resolved': False, 'author': 'Grace'})
        self.assertEqual((t4['resolved'], t4['resolved_by']), (False, None))
        moved = dict(ANCHOR, prefix='This is a tiny ', line=4)
        code, t5, _ = self.post('/api/comments/anchor', {'thread': t['id'], 'anchor': moved, 'author': 'Ada'})
        self.assertEqual((code, t5['anchor']), (200, moved))
        listed = self.get('/api/comments')[1]
        self.assertEqual((listed['root'], listed['threads']), (str(self.root), [t5]))

    def test_events_in_one_millisecond_keep_their_order(self):
        # Force the random parts of the file names to sort in reverse, even across a second boundary.
        when = comments.now().replace(microsecond=999000)
        with patch.object(comments, 'now', return_value=when), \
                patch.object(comments.secrets, 'token_hex', side_effect=['12345678', 'ffff', 'eeee', 'dddd', 'cccc']):
            t = self.new('First')
            self.post('/api/comments/reply', {'thread': t['id'], 'text': 'Reply', 'author': 'Ada'})
            for resolved in (True, False):
                self.post('/api/comments/status', {'thread': t['id'], 'resolved': resolved, 'author': 'Ada'})
        got = self.get('/api/comments')[1]['threads'][0]
        self.assertEqual([c['text'] for c in got['comments']], ['First', 'Reply'])
        self.assertFalse(got['resolved'])

    def test_a_teammates_comments_arrive_as_files(self):
        t = self.new()
        d = self.root / '.comments' / t['id']
        # Written elsewhere at the same time and synced here: both replies are kept, in time order.
        write(d, {'29991231T235959000Z-beef.json': json.dumps({'type': 'comment', 'author': 'Grace',
                                                               'time': '2999-12-31T23:59:59+00:00', 'text': 'Later'}),
                  '20000101T000000000Z-0001.json': json.dumps({'type': 'resolve', 'author': 'Grace',
                                                               'time': '2000-01-01T00:00:00+00:00'}),
                  'notes.txt': 'not a comment', '20000101T000000000Z-0002.json': '{broken'})
        self.post('/api/comments/reply', {'thread': t['id'], 'text': 'Now', 'author': 'Ada'})
        got = self.get('/api/comments')[1]['threads'][0]
        self.assertEqual([c['text'] for c in got['comments']], ['Is this too informal?', 'Now', 'Later'])
        self.assertTrue(got['resolved'])   # the resolve file, however old, is the only change of state
        # an unreadable thread is left out rather than breaking the list
        write(self.root / '.comments' / '20261211-0000000a', {'thread.json': '[not an object]'})
        write(self.root / '.comments' / 'not-a-thread', {'thread.json': '{}'})
        self.assertEqual([x['id'] for x in self.get('/api/comments')[1]['threads']], [t['id']])

    def test_delete_comments_and_threads_to_the_trash(self):
        t = self.new()
        r = self.post('/api/comments/reply', {'thread': t['id'], 'text': 'Reply', 'author': 'Grace'})[1]
        code, d, _ = self.post('/api/comments/delete', {'thread': t['id'], 'comment': r['comments'][1]['id']})
        self.assertEqual((code, d), (200, {'deleted': 'comment'}))
        self.assertEqual([c['text'] for c in self.get('/api/comments')[1]['threads'][0]['comments']],
                         ['Is this too informal?'])
        # the last comment takes its thread with it; everything can be found in the trash
        code, d, _ = self.post('/api/comments/delete', {'thread': t['id'], 'comment': t['comments'][0]['id']})
        self.assertEqual(d, {'deleted': 'thread'})
        self.assertEqual(self.get('/api/comments')[1]['threads'], [])
        trashed = sorted(p.name for p in (self.root / 'build' / '.editor-trash').rglob('*.json'))
        self.assertEqual(len(trashed), 3)   # thread.json and both comments
        t = self.new()
        self.assertEqual(self.post('/api/comments/delete', {'thread': t['id']})[1], {'deleted': 'thread'})
        self.assertFalse((self.root / '.comments' / t['id']).exists())
        code, d, _ = self.post('/api/comments/delete', {'thread': t['id']})
        self.assertEqual(code, 404)

    def test_refused(self):
        t = self.new()
        bad = [
            ('/api/comments/new', dict(file='sections/introduction.tex', anchor=ANCHOR, text='  ', author='Ada'), 400),
            ('/api/comments/new', dict(file='sections/introduction.tex', anchor=ANCHOR, text='x' * 10_001,
                                       author='Ada'), 400),
            ('/api/comments/new', dict(file='sections/introduction.tex', anchor=ANCHOR, text='Hi', author=''), 400),
            ('/api/comments/new', dict(file='sections/introduction.tex', anchor=dict(ANCHOR, line=0), text='Hi',
                                       author='Ada'), 400),
            ('/api/comments/new', dict(file='sections/introduction.tex', anchor=dict(ANCHOR, quote=''), text='Hi',
                                       author='Ada'), 400),
            ('/api/comments/new', dict(file='sections/introduction.tex', anchor=dict(ANCHOR, prefix='x' * 65),
                                       text='Hi', author='Ada'), 400),
            ('/api/comments/new', dict(file='missing.tex', anchor=ANCHOR, text='Hi', author='Ada'), 404),
            ('/api/comments/new', dict(file='../outside.tex', anchor=ANCHOR, text='Hi', author='Ada'), 403),
            ('/api/comments/new', dict(file='figures/plot.png', anchor=ANCHOR, text='Hi', author='Ada'), 403),
            ('/api/comments/reply', dict(thread='../../x', text='Hi', author='Ada'), 400),
            ('/api/comments/reply', dict(thread='20261211-ffffffff', text='Hi', author='Ada'), 404),
            ('/api/comments/status', dict(thread=t['id'], resolved='yes', author='Ada'), 400),
            ('/api/comments/delete', dict(thread=t['id'], comment='../thread'), 400),
            # a tab still showing another project must not write into this one
            ('/api/comments/reply', dict(thread=t['id'], text='Hi', author='Ada', root='/somewhere/else'), 409),
        ]
        for path, body, status in bad:
            with self.subTest(path=path, body=body):
                code, r, _ = self.post(path, body)
                self.assertEqual(code, status, r)
        self.assertTrue(self.post('/api/comments/reply', dict(thread=t['id'], text='Hi', author='Ada',
                                                              root='/x'))[1]['reload'])
        self.assertEqual(len(self.get('/api/comments')[1]['threads'][0]['comments']), 1)

    def test_comment_made_on_the_pdf(self):
        t = self.new(origin='pdf', pdf={'page': 1, 'text': 'small project for trying'})
        self.assertEqual((t['origin'], t['pdf']), ('pdf', {'page': 1, 'text': 'small project for trying'}))
        self.assertEqual(self.get('/api/comments')[1]['threads'][0]['pdf'], {'page': 1, 'text': 'small project for trying'})
        base = dict(file='sections/introduction.tex', anchor=ANCHOR, text='Hi', author='Ada')
        # The selected words were not found in the source: the comment is on their whole line, and says so.
        line = self.new(origin='pdf', pdf={'page': 2, 'text': 'December 16, 2026', 'whole_line': True})
        self.assertEqual(line['pdf'], {'page': 2, 'text': 'December 16, 2026', 'whole_line': True})
        self.assertNotIn('whole_line', self.new(origin='pdf', pdf={'page': 2, 'text': 'x', 'whole_line': False})['pdf'])
        for extra in ({'origin': 'email'}, {'origin': 'pdf'}, {'origin': 'pdf', 'pdf': {'page': 0, 'text': 'x'}},
                      {'origin': 'pdf', 'pdf': {'page': True, 'text': 'x'}}, {'origin': 'pdf', 'pdf': {'page': 1, 'text': ' '}},
                      {'origin': 'pdf', 'pdf': {'page': 1, 'text': 'x', 'whole_line': 1}},
                      {'origin': 'pdf', 'pdf': {'page': 1, 'text': 'x', 'whole_line': 'yes'}}):
            with self.subTest(extra=extra):
                self.assertEqual(self.post('/api/comments/new', dict(base, **extra))[0], 400)
        self.assertIsNone(self.new()['pdf'])   # a comment on the source has no PDF place

    @unittest.skipIf(os.name == 'nt', 'symbolic links need extra rights on Windows')
    def test_comments_folder_linked_outside_the_project(self):
        outside = Path(self.tmp.name).resolve() / 'elsewhere'
        outside.mkdir()
        (self.root / '.comments').symlink_to(outside, target_is_directory=True)
        code, r, _ = self.post('/api/comments/new', dict(file='sections/introduction.tex', anchor=ANCHOR, text='Hi',
                                                         author='Ada'))
        self.assertEqual(code, 403, r)
        self.assertEqual(list(outside.iterdir()), [])

    def test_kept_out_of_the_file_list_and_downloads(self):
        t = self.new()
        # Also files that are no comment's, of kinds the file list shows elsewhere.
        write(self.root, {f'.comments/{t["id"]}/notes.txt': 'x', f'.comments/{t["id"]}/plot.png': b'\x89PNG'})
        files = self.get('/api/files')[1]
        self.assertFalse(any('.comments' in x for x in files['files'] + files['assets'] + files['dirs']))
        for kind in ('sources', 'submission'):
            code, data, _ = self.get(f'/api/export?kind={kind}')
            self.assertEqual(code, 200)
            self.assertFalse(any('.comments' in n for n in zipfile.ZipFile(io.BytesIO(data)).namelist()))

    @unittest.skipUnless(shutil.which('git'), 'git not installed')
    def test_through_the_git_panel(self):
        """Comments are ordinary files to git: listed, staged and committed with the sources, and deleted too."""
        git = lambda *a: subprocess.run(['git', *a], cwd=self.root, check=True, capture_output=True)
        git('init', '-q')
        # In the repository's config, not -c: the Git panel's commit below runs git itself (CI has no identity).
        for k, v in (('user.name', 'Test'), ('user.email', 'test@example.invalid'), ('commit.gpgsign', 'false')):
            git('config', k, v)
        git('add', '.')
        git('commit', '-q', '-m', 'Paper')
        t = self.new()
        files = {f['path']: f for f in self.get('/api/git/status')[1]['files']}
        names = sorted(p for p in files if p.startswith('.comments/'))
        self.assertEqual(len(names), 2)
        self.assertTrue(all(files[p]['untracked'] for p in names))
        self.assertEqual(self.post('/api/git/stage', {'all': True})[0], 200)
        code, r, _ = self.post('/api/git/commit', {'message': 'Review comments'})
        self.assertEqual(code, 200, r)
        self.assertEqual(self.get('/api/git/status')[1]['files'], [])
        code, d, _ = self.get('/api/git/diff?path=' + names[0] + '&staged=0')
        self.assertEqual(code, 200, d)
        self.post('/api/comments/delete', {'thread': t['id']})
        # (deleted files go to build/.editor-trash/, which a project usually keeps out of git)
        deleted = [f['path'] for f in self.get('/api/git/status')[1]['files'] if f['y'] == 'D']
        self.assertEqual(sorted(deleted), names)
        self.assertEqual(self.get('/api/comments')[1]['threads'], [])

    @unittest.skipUnless(shutil.which('git'), 'git not installed')
    def test_name_from_git(self):
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        subprocess.run(['git', 'config', 'user.name', 'Ada Lovelace'], cwd=self.root, check=True)
        self.assertEqual(self.get('/api/comments')[1]['author'], 'Ada Lovelace')


class TeamGit(unittest.TestCase):
    """Two co-authors commenting in their own clones of one repository, and syncing with the Git panel (gitapi.sync).
    Every action is a new file, so their commits never conflict, whichever way the histories are combined."""

    def git(self, cwd, *args):
        return subprocess.run(['git', *args], cwd=cwd, check=True, capture_output=True, text=True).stdout

    def setUp(self):
        if shutil.which('git') is None:
            self.skipTest('git is not installed')
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name).resolve()
        remote, self.a, self.b = base / 'remote.git', base / 'ada', base / 'bob'
        self.git(base, 'init', '-q', '--bare', '-b', 'main', str(remote))
        shutil.copytree(Path(__file__).resolve().parent.parent / 'example', self.a)
        (self.a / '.gitignore').write_text('build/\n')
        self.git(self.a, 'init', '-q', '-b', 'main')
        self.identity(self.a)
        self.git(self.a, 'add', '-A')
        self.git(self.a, 'commit', '-qm', 'base')
        self.git(self.a, 'remote', 'add', 'origin', str(remote))
        self.git(self.a, 'push', '-q', '-u', 'origin', 'main')
        self.git(base, 'clone', '-q', str(remote), str(self.b))
        self.identity(self.b)

    def tearDown(self):
        self.tmp.cleanup()

    def identity(self, repo):
        for k, v in (('user.name', 'Test'), ('user.email', 'test@example.invalid'), ('commit.gpgsign', 'false')):
            self.git(repo, 'config', k, v)

    def safe(self, root):
        def resolve(rel):
            p = (root / rel).resolve()
            if root not in p.parents:
                raise PermissionError(rel)
            return p
        return resolve

    def commit(self, root, message):
        gitapi.stage(root, [], everything=True)
        gitapi.commit(root, message)

    def threads(self, root):
        return {t['id']: (sorted(c['text'] for c in t['comments']), t['resolved'])
                for t in comments.threads(root, self.safe(root))}

    def both_sync(self, mode):
        """Ada pushes first; Bob then combines both histories with `mode` and pushes; Ada pulls the result."""
        self.assertFalse(gitapi.sync(self.a, mode).get('conflict'))
        r = gitapi.sync(self.b, mode)
        self.assertFalse(r.get('conflict') or r.get('diverged'), r)
        self.assertEqual((r['ahead'], r['behind'], r['state']), (0, 0, None), r)
        r = gitapi.sync(self.a, mode)
        self.assertEqual((r['ahead'], r['behind'], r['state']), (0, 0, None), r)

    def check_merged(self, mode):
        t = comments.create(self.a, 'sections/introduction.tex', ANCHOR, 'Too informal?', 'Ada', self.safe(self.a))
        self.commit(self.a, 'a comment')
        self.both_sync(mode)
        self.assertEqual(self.threads(self.b), {t['id']: (['Too informal?'], False)})
        # at the same time: both reply to the thread, Bob resolves it, and each starts a thread of their own
        comments.add(self.a, t['id'], 'comment', 'Ada', self.safe(self.a), text='Or is it fine?')
        mine = comments.create(self.a, 'main.tex', {**ANCHOR, 'line': 1}, 'Title?', 'Ada', self.safe(self.a))
        comments.add(self.b, t['id'], 'comment', 'Bob', self.safe(self.b), text='Reworded it.')
        comments.add(self.b, t['id'], 'resolve', 'Bob', self.safe(self.b))
        theirs = comments.create(self.b, 'refs.bib', {**ANCHOR, 'line': 2}, 'Year?', 'Bob', self.safe(self.b))
        self.commit(self.a, 'ada')
        self.commit(self.b, 'bob')
        self.both_sync(mode)
        want = {t['id']: (['Or is it fine?', 'Reworded it.', 'Too informal?'], True),
                mine['id']: (['Title?'], False), theirs['id']: (['Year?'], False)}
        for root in (self.a, self.b):
            self.assertEqual(self.threads(root), want)
            self.assertEqual(gitapi.status(root)['files'], [])
        self.assertEqual(self.git(self.a, 'rev-parse', 'HEAD'), self.git(self.b, 'rev-parse', 'HEAD'))

    def test_merge(self):
        self.check_merged('merge')

    def test_rebase(self):
        self.check_merged('rebase')

    def test_a_reply_to_a_thread_deleted_meanwhile_goes_with_it(self):
        t = comments.create(self.a, 'sections/introduction.tex', ANCHOR, 'Too informal?', 'Ada', self.safe(self.a))
        self.commit(self.a, 'a comment')
        self.both_sync('merge')
        comments.delete(self.a, t['id'], self.safe(self.a))
        comments.add(self.b, t['id'], 'comment', 'Bob', self.safe(self.b), text='Reworded it.')
        self.commit(self.a, 'deleted')
        self.commit(self.b, 'replied')
        self.both_sync('merge')
        for root in (self.a, self.b):   # no conflict; Bob's reply stays as a file, in a folder that is no thread
            self.assertEqual(self.threads(root), {})
            left = [json.loads(p.read_text()) for p in (root / '.comments' / t['id']).iterdir()]
            self.assertEqual([(x['type'], x['text']) for x in left], [('comment', 'Reworded it.')])


class CommentFiles(unittest.TestCase):
    def test_names(self):
        ok = ['.comments/20261211-3f9a1c2e/thread.json', '.comments/20261211-3f9a1c2e/20261211T101502123Z-8d1e.json']
        bad = ['.comments/20261211-3f9a1c2e/.thread.json.tmp', '.comments/x/thread.json',
               '.comments/20261211-3f9a1c2e/notes.txt', 'sections/.comments/20261211-3f9a1c2e/thread.json',
               '.comments/20261211-3f9a1c2e/../../main.tex', '.comments/20261211-3F9A1C2E/thread.json']
        self.assertEqual([project.is_comment_file(x) for x in ok + bad], [True] * 2 + [False] * len(bad))
        inside = ['.comments', '.comments/notes.txt', '.Comments/x/plot.png']
        outside = ['sections/.comments/a.txt', '.commentsx/a.txt']
        self.assertEqual([project.in_comments(x) for x in inside + outside], [True] * 3 + [False] * 2)
        with tempfile.TemporaryDirectory() as d:
            root = Path(d).resolve()
            write(root, {'main.tex': 'x', '.comments/20261211-3f9a1c2e/thread.json': '{}',
                         '.comments/20261211-3f9a1c2e/.20261211T101502123Z-8d1e.json.tmp': '{}'})
            self.assertEqual(project.comment_files(root), ['.comments/20261211-3f9a1c2e/thread.json'])
            self.assertEqual(project.list_dirs(root), [])


if __name__ == '__main__':
    unittest.main()
