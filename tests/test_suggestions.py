"""Tests for suggesting mode in a team (offline_tex_editor/suggestions.py, and its use by the WebDAV sync and the Git
panel). Standard library only:

    python3 -m unittest discover -s tests -v
"""
import functools
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from offline_tex_editor import gitapi, suggestions, webdav  # noqa: E402
from test_webdav import DavCase  # noqa: E402

MAIN = ('\\documentclass{article}\n\\usepackage{hyperref}\n\\begin{document}\n'
        'The cat sat on the mat.\n\nA second paragraph.\n\nThe old dog slept.\n\\end{document}\n')


def suggesting(text, name, id, old, new):
    """The text after `name` turned suggesting mode on for the first time (static/tracked.js preambleEdit) and made
    one suggestion: `new` in place of `old`."""
    if '\\usepackage{changes}' not in text:
        text = text.replace('\\begin{document}', '\\usepackage{changes}\n\\begin{document}')
    text = text.replace('\\begin{document}', f'\\definechangesauthor[name={{{name}}}]{{{id}}}\n\\begin{{document}}')
    assert old in text
    return text.replace(old, new.replace('ID', id))


def put(path, text):
    """Write text with \\n line breaks on every system (write_text writes \\r\\n on Windows)."""
    path.write_bytes(text.encode())


@functools.lru_cache(maxsize=None)
def have_changes():
    """Whether pdflatex and the changes package are installed (on Debian and Ubuntu: texlive-latex-extra)."""
    if shutil.which('pdflatex') is None or shutil.which('kpsewhich') is None:
        return False
    return bool(subprocess.run(['kpsewhich', 'changes.sty'], capture_output=True, text=True).stdout.strip())


def compiles(test, text):
    """Check that the text builds with pdflatex (twice, so a broken .aux shows), when it and the changes package
    are installed."""
    if not have_changes():
        return
    with tempfile.TemporaryDirectory() as d:
        put(Path(d, 'main.tex'), text)
        for _ in range(2):
            p = subprocess.run(['pdflatex', '-halt-on-error', '-interaction=nonstopmode', 'main.tex'], cwd=d,
                               capture_output=True, text=True, timeout=300)
            test.assertEqual(p.returncode, 0, p.stdout[-1500:])


AL = '\\definechangesauthor[name={Ada Lovelace}]{AL}'
BB = '\\definechangesauthor[name={Bob Brown}]{BB}'
PKG = '\\usepackage{changes}'


class Merging(unittest.TestCase):
    """suggestions.merge, with the three-way merge the WebDAV sync uses (git merge-file)."""

    def setUp(self):
        if shutil.which('git') is None:
            self.skipTest('git is not installed')

    def merge(self, mine, base, theirs):
        r = suggestions.merge(mine.encode(), base.encode(), theirs.encode(), webdav.merge)
        return r and (r[0].decode(), r[1])

    def test_both_authors_lines_are_kept(self):
        ada = suggesting(MAIN, 'Ada Lovelace', 'AL', 'The cat', 'The \\added[id=ID]{big }cat')
        bob = suggesting(MAIN, 'Bob Brown', 'BB', 'old ', '\\deleted[id=ID]{old }')
        self.assertEqual(webdav.merge(ada.encode(), MAIN.encode(), bob.encode())[1], 1)   # a conflict for git
        merged, conflicts = self.merge(ada, MAIN, bob)
        self.assertEqual(conflicts, 0)
        self.assertEqual(merged, MAIN.replace('\\begin{document}', f'{PKG}\n{AL}\n{BB}\n\\begin{{document}}')
                         .replace('The cat', 'The \\added[id=AL]{big }cat').replace('old ', '\\deleted[id=BB]{old }'))
        # a third person, once both lines are in: the lines that were there stay where they are
        carol = suggesting(merged, 'Carol Chen', 'CC', 'mat', '\\added[id=ID]{rug}')
        dave = suggesting(merged, 'Dave Doe', 'DD', 'second', '\\added[id=ID]{2nd}')
        got, conflicts = self.merge(carol, merged, dave)
        self.assertEqual(conflicts, 0)
        self.assertIn(f'{PKG}\n{AL}\n{BB}\n\\definechangesauthor[name={{Carol Chen}}]{{CC}}\n'
                      f'\\definechangesauthor[name={{Dave Doe}}]{{DD}}\n\\begin{{document}}', got)
        # Windows line endings stay
        crlf = [x.replace('\n', '\r\n') for x in (ada, MAIN, bob)]
        self.assertEqual(self.merge(*crlf), (merged.replace('\n', '\r\n'), 0))

    def test_an_edit_next_to_the_author_lines(self):
        # Ada's first suggestion is on the line after \begin{document}: git sees one conflict with Bob's lines
        ada = suggesting(MAIN, 'Ada Lovelace', 'AL', 'The cat', 'The \\added[id=ID]{big }cat')
        bob = suggesting(MAIN, 'Bob Brown', 'BB', 'A second', 'A \\added[id=ID]{2nd}')
        merged, conflicts = self.merge(ada, MAIN, bob)
        self.assertEqual(conflicts, 0)
        self.assertIn(f'{PKG}\n{AL}\n{BB}\n\\begin{{document}}\nThe \\added[id=AL]{{big }}cat', merged)

    def test_a_real_conflict_stays_without_the_author_lines(self):
        ada = suggesting(MAIN, 'Ada Lovelace', 'AL', 'old', '\\replaced[id=ID]{young}{old}')
        bob = suggesting(MAIN, 'Bob Brown', 'BB', 'old', '\\replaced[id=ID]{grey}{old}')
        merged, conflicts = self.merge(ada, MAIN, bob)
        self.assertEqual(conflicts, 1)
        self.assertIn(f'{PKG}\n{AL}\n{BB}\n\\begin{{document}}', merged)
        self.assertIn('<<<<<<< this computer\nThe \\replaced[id=AL]{young}{old} dog slept.\n=======\n'
                      'The \\replaced[id=BB]{grey}{old} dog slept.\n>>>>>>> server\n', merged)

    def test_left_to_the_plain_merge(self):
        ada = suggesting(MAIN, 'Ada Lovelace', 'AL', 'cat', '\\added[id=ID]{big }cat')
        alan = suggesting(MAIN, 'Alan Lee', 'AL', 'dog', '\\added[id=ID]{grey }dog')
        self.assertIsNone(self.merge(ada, MAIN, alan))                    # one id, two people
        final = suggesting(MAIN, 'Bob Brown', 'BB', 'dog', 'cow').replace(PKG, '\\usepackage[final]{changes}')
        self.assertIsNone(self.merge(ada, MAIN, final))                   # the package options would clash
        self.assertIsNone(self.merge(MAIN.replace('mat', 'sofa'), MAIN, MAIN.replace('mat', 'rug')))   # no lines added
        self.assertIsNone(self.merge(ada, MAIN.replace('\\begin{document}', ''), ada))   # no \begin{document}
        latin = suggestions.merge(ada.encode() + b'caf\xe9\n', MAIN.encode(), ada.encode(), webdav.merge)
        self.assertIsNone(latin)                                           # not UTF-8


class TeamDav(DavCase):
    """Ada (A) and Bob (B) suggest changes in their own copies and sync through WebDAV."""

    def setUp(self):
        super().setUp()
        put(self.a / 'main.tex', MAIN)
        self.both()

    def text(self, root):
        return (root / 'main.tex').read_text()

    def test_starting_to_suggest_at_the_same_time(self):
        put(self.a / 'main.tex', suggesting(MAIN, 'Ada Lovelace', 'AL', 'The cat', 'The \\added[id=ID]{big }cat'))
        put(self.b / 'main.tex', suggesting(MAIN, 'Bob Brown', 'BB', 'old ', '\\deleted[id=ID]{old }'))
        self.assertEqual(self.sync(self.a)['uploaded'], ['main.tex'])
        r = self.sync(self.b)
        self.assertEqual((r['merged'], r['conflicts']), (['main.tex'], []))
        merged = self.text(self.b)
        self.assertEqual(merged.count(PKG), 1)
        self.assertIn(f'{PKG}\n{BB}\n{AL}\n\\begin{{document}}', merged)
        self.assertIn('The \\added[id=AL]{big }cat', merged)
        self.assertIn('The \\deleted[id=BB]{old }dog', merged)
        self.assertEqual(self.dav.text('main.tex'), merged)
        self.assertEqual(self.sync(self.a)['downloaded'], ['main.tex'])
        self.assertEqual(self.text(self.a), merged)
        compiles(self, merged)

        # Bob accepts Ada's suggestion while Ada suggests something else; then a third person joins
        put(self.b / 'main.tex', merged.replace('\\added[id=AL]{big }', 'big '))
        put(self.a / 'main.tex', merged.replace('second', '\\replaced[id=AL]{next}{second}'))
        self.sync(self.a)
        self.assertEqual(self.sync(self.b)['merged'], ['main.tex'])
        self.sync(self.a)
        both = self.text(self.a)
        self.assertEqual(both, self.text(self.b))
        self.assertIn('The big cat', both)
        self.assertIn('A \\replaced[id=AL]{next}{second} paragraph', both)
        compiles(self, both)

    def test_two_people_with_the_same_id_keep_the_conflict(self):
        put(self.a / 'main.tex', suggesting(MAIN, 'Ada Lovelace', 'AL', 'cat', '\\added[id=ID]{big }cat'))
        put(self.b / 'main.tex', suggesting(MAIN, 'Alan Lee', 'AL', 'dog', '\\added[id=ID]{grey }dog'))
        self.sync(self.a)
        r = self.sync(self.b)
        self.assertEqual(r['conflicts'], ['main.tex'])
        self.assertIn('<<<<<<< this computer\n\\definechangesauthor[name={Alan Lee}]{AL}\n=======\n'
                      '\\definechangesauthor[name={Ada Lovelace}]{AL}\n>>>>>>> server\n', self.text(self.b))
        self.assertEqual(self.sync(self.b)['blocked'], [{'path': 'main.tex', 'why': 'conflict markers'}])

    def test_suggestions_on_the_same_words_conflict_as_edits_do(self):
        put(self.a / 'main.tex', suggesting(MAIN, 'Ada Lovelace', 'AL', 'cat', '\\added[id=ID]{big }cat'))
        self.sync(self.a)
        self.sync(self.b)
        base = self.text(self.b)
        put(self.a / 'main.tex', base.replace('mat', '\\replaced[id=AL]{rug}{mat}'))
        put(self.b / 'main.tex', base.replace('\\added[id=AL]{big }', ''))   # Bob rejects it
        self.sync(self.a)
        r = self.sync(self.b)
        self.assertEqual(r['conflicts'], ['main.tex'])
        self.assertNotIn('<<<<<<<', self.dav.text('main.tex'))


class TeamGit(unittest.TestCase):
    """Ada and Bob suggest changes in their own clones of one repository and sync with the Git panel."""

    def git(self, cwd, *args):
        return subprocess.run(['git', *args], cwd=cwd, check=True, capture_output=True, text=True).stdout

    def setUp(self):
        if shutil.which('git') is None:
            self.skipTest('git is not installed')
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name).resolve()
        remote, self.a, self.b = base / 'remote.git', base / 'ada', base / 'bob'
        self.git(base, 'init', '-q', '--bare', '-b', 'main', str(remote))
        self.a.mkdir()
        put(self.a / 'main.tex', MAIN)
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

    def save_and_commit(self, root, text, message):
        put(root / 'main.tex', text)
        gitapi.stage(root, [], everything=True)
        gitapi.commit(root, message)

    def start_at_the_same_time(self, bob_name='Bob Brown', bob_id='BB'):
        self.save_and_commit(self.a, suggesting(MAIN, 'Ada Lovelace', 'AL', 'The cat', 'The \\added[id=ID]{big }cat'),
                             'ada')
        self.save_and_commit(self.b, suggesting(MAIN, bob_name, bob_id, 'old ', '\\deleted[id=ID]{old }'), 'bob')
        self.assertEqual(gitapi.sync(self.a)['ahead'], 0)

    def check(self, mode):
        self.start_at_the_same_time()
        self.assertTrue(gitapi.sync(self.b).get('diverged'))   # the panel asks how to combine them
        r = gitapi.sync(self.b, mode)
        self.assertFalse(r.get('conflict'), r)
        self.assertEqual((r['state'], r['ahead'], r['behind'], r['files']), (None, 0, 0, []), r)
        self.assertIn("Kept both co-authors' suggesting-mode author lines in main.tex", r['output'])
        merged = (self.b / 'main.tex').read_text()
        self.assertEqual(merged.count(PKG), 1)
        self.assertIn(AL, merged)
        self.assertIn(BB, merged)
        self.assertNotIn('<<<<<<<', merged)
        self.assertEqual(gitapi.sync(self.a)['behind'], 0)
        self.assertEqual((self.a / 'main.tex').read_text(), merged)
        compiles(self, merged)
        return merged

    def test_merge(self):
        self.check('merge')
        self.assertEqual(self.git(self.b, 'log', '-1', '--format=%P').count(' '), 1)   # a merge commit

    def test_rebase(self):
        self.check('rebase')
        self.assertEqual([c['subject'] for c in gitapi.log(self.b)['commits']], ['bob', 'ada', 'base'])

    def test_two_people_with_the_same_id_keep_the_conflict(self):
        self.start_at_the_same_time('Alan Lee', 'AL')
        r = gitapi.sync(self.b, 'merge')
        self.assertTrue(r['conflict'])
        self.assertEqual([f['path'] for f in r['files'] if f['conflict']], ['main.tex'])
        self.assertIn('<<<<<<<', (self.b / 'main.tex').read_text())
        gitapi.abort(self.b)

    def test_an_edit_next_to_the_author_lines(self):
        self.save_and_commit(self.a, suggesting(MAIN, 'Ada Lovelace', 'AL', 'The cat', 'The \\added[id=ID]{big }cat'),
                             'ada')
        self.save_and_commit(self.b, suggesting(MAIN, 'Bob Brown', 'BB', 'A second', 'A \\added[id=ID]{2nd}'), 'bob')
        gitapi.sync(self.a)
        r = gitapi.sync(self.b, 'merge')
        self.assertEqual((r.get('conflict'), r['state'], r['ahead']), (None, None, 0), r)
        compiles(self, (self.b / 'main.tex').read_text())

    def test_other_conflicts_are_left_to_the_user(self):
        # their author lines would merge, but the same words were changed on both sides too
        self.save_and_commit(self.a, suggesting(MAIN, 'Ada Lovelace', 'AL', 'mat', '\\added[id=ID]{rug}'), 'ada')
        self.save_and_commit(self.b, suggesting(MAIN, 'Bob Brown', 'BB', 'mat', '\\added[id=ID]{sofa}'), 'bob')
        gitapi.sync(self.a)
        r = gitapi.sync(self.b, 'merge')
        self.assertTrue(r['conflict'])
        self.assertIn('<<<<<<<', (self.b / 'main.tex').read_text())   # as git left it, for the user to resolve
        self.assertNotIn('Kept both', r['output'])
        self.assertEqual(r['state'], 'merging')


if __name__ == '__main__':
    unittest.main()
