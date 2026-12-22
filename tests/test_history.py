"""Tests for the project history (history.py) and its routes: recording, grouping, who made each change, changes from
outside the editor, WebDAV and git, the changes view, labels, restoring, and pages left open on another project.
Standard library only:

    python3 -m unittest discover -s tests -v
"""
import io
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile
import zlib
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote, urlencode

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from offline_tex_editor import history, project, server, webdav  # noqa: E402
from test_server import ServerCase, write  # noqa: E402
from test_webdav import FakeDav  # noqa: E402

HAVE_GIT = shutil.which('git') is not None
GIT_ENV = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1')


def runs_text(runs, kinds):
    return ''.join(t for k, t, _ in runs if k in kinds)


class Clock:
    """history.now, moved by hand."""

    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t

    def tick(self, seconds):
        self.t += seconds


# ---------- comparing versions ----------

class Runs(unittest.TestCase):
    def apply(self, base, *versions):
        runs = [['eq', base, -1]] if base else []
        for n, v in enumerate(versions):
            runs = history.apply_step(runs, v, n)
        return runs

    def test_runs_spell_the_oldest_and_newest_versions(self):
        words = ['alpha', 'beta', ' ', '\n', 'gamma', '\\cite{x}', '%', '.', 'é', '\n\n', '\t']
        for seed in range(400):
            rng = random.Random(seed)
            base = ''.join(rng.choice(words) for _ in range(rng.randint(0, 50)))
            runs, cur = ([['eq', base, -1]] if base else []), base
            for step in range(rng.randint(1, 5)):
                i = rng.randint(0, len(cur))
                j = min(len(cur), i + rng.randint(0, 10))
                cur = cur[:i] + ''.join(rng.choice(words) for _ in range(rng.randint(0, 4))) + cur[j:]
                runs = history.apply_step(runs, cur, step)
                self.assertEqual(runs_text(runs, ('eq', 'add')), cur, seed)
                self.assertEqual(runs_text(runs, ('eq', 'del')), base, seed)
                self.assertTrue(all(t for _, t, _ in runs))
                self.assertTrue(all((k == 'eq') == (s == -1) for k, _, s in runs))

    def test_each_change_belongs_to_the_step_that_made_it(self):
        runs = self.apply('One two three.\n', 'One two three four.\n', 'One three four five.\n')
        self.assertEqual(runs, [['eq', 'One', -1], ['del', ' two', 1], ['eq', ' three', -1], ['add', ' four', 0],
                                ['add', ' five', 1], ['eq', '.\n', -1]])

    def test_text_added_and_deleted_again_is_left_out(self):
        runs = self.apply('Keep.\n', 'Keep. Gone soon.\n', 'Keep.\n')
        self.assertEqual(runs, [['eq', 'Keep.\n', -1]])
        self.assertEqual(history.count_changes(runs), 0)

    def test_words_with_only_spaces_between_are_one_change(self):
        runs = self.apply('about software testing.\n', 'about vulnerability detection.\n')
        self.assertEqual(runs, [['eq', 'about ', -1], ['del', 'software testing', 0],
                                ['add', 'vulnerability detection', 0], ['eq', '.\n', -1]])
        self.assertEqual(history.count_changes(runs), 1)

    def test_a_rewrite_is_one_replacement(self):
        runs = self.apply('abc def ghi\n', 'xyz uvw rst\n')
        self.assertEqual(runs, [['del', 'abc def ghi', 0], ['add', 'xyz uvw rst', 0], ['eq', '\n', -1]])

    def test_count_changes(self):
        self.assertEqual(history.count_changes([['add', 'a', 0], ['del', 'b', 1], ['eq', 'c', -1], ['del', 'd', 0]]), 2)
        self.assertEqual(history.count_changes([]), 0)

    def test_decode(self):
        self.assertEqual(history.decode(b'a\r\nb\rc'), 'a\nb\nc')
        self.assertEqual(history.decode('é'.encode('latin-1')), 'é')

    def test_valid_rel(self):
        for ok in ('main.tex', 'sections/a b.tex', '.latexmkrc', 'refs.bib'):
            self.assertTrue(history.valid_rel(ok), ok)
        for bad in ('', '../x.tex', '/etc/x.tex', 'a/../b.tex', 'build/x.tex', '.git/x.tex', 'a\\b.tex', 'x.png',
                    './x.tex', 'a//b.tex', 'a/', None, 3, 'x\0.tex'):
            self.assertFalse(history.valid_rel(bad), bad)

    def test_clean_name(self):
        self.assertEqual(history.clean_name('  Ada\tLovelace\n '), 'AdaLovelace')
        self.assertEqual(history.clean_name('x' * 300), 'x' * 100)
        self.assertEqual(history.clean_name(None), '')


# ---------- recording ----------

class HistoryCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve() / 'p'
        write(self.root, {'main.tex': 'Hello.\n', 'sec/intro.tex': 'Intro.\n'})
        self.clock = Clock()
        patcher = patch.object(history, 'now', self.clock)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.h = history.History(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def save(self, rel, text, who='Ada', h=None):
        """As the server saves: first what changed outside, then the save."""
        h = h or self.h
        h.track([rel], [], 'outside')
        write(self.root, {rel: text})
        os.utime(self.root / rel, (self.clock.t, self.clock.t))
        return h.track([rel], [who])

    def ids(self, h=None):
        return [e['id'] for e in (h or self.h).entries]

    def listed(self):
        """The entries of the list, oldest first."""
        return self.h.page(limit=500)['entries'][::-1]


class Recording(HistoryCase):
    def test_history_starts_with_the_project_as_it_was(self):
        e = self.save('main.tex', 'Hello world.\n')
        first, second = self.h.entries
        self.assertEqual((first['source'], first['authors']), ('start', []))
        self.assertEqual(sorted(first['files']), ['main.tex', 'sec/intro.tex'])
        self.assertIs(second, e)
        self.assertEqual((e['source'], e['authors'], list(e['files'])), ('edit', ['Ada'], ['main.tex']))
        start = self.h.changes(first['id'], first['id'], 'main.tex')
        self.assertEqual(start['runs'], [['eq', 'Hello.\n', -1]])   # not shown as added
        self.assertEqual(start['changes'], 0)

    def test_nothing_changed_records_nothing(self):
        self.h.track(None, source='outside')
        n = len(self.h.entries)
        self.assertIsNone(self.h.track(['main.tex'], ['Ada']))
        self.assertIsNone(self.h.scan())
        self.assertEqual(len(self.h.entries), n)

    def test_saves_a_few_minutes_apart_are_one_entry_of_the_list(self):
        first = self.save('main.tex', 'One.\n')
        self.clock.tick(240)
        self.save('sec/intro.tex', 'Intro, longer.\n')
        self.clock.tick(240)
        last = self.save('main.tex', 'One. Two.\n')
        self.assertEqual(len(self.h.entries), 4)   # each save is kept on its own
        e = self.listed()[-1]
        self.assertEqual((len(self.listed()), e['id'], e['last'], e['saves']), (2, first['id'], last['id'], 3))
        self.assertEqual(e['files'], [{'path': 'main.tex', 'op': 'edited'}, {'path': 'sec/intro.tex', 'op': 'edited'}])
        self.assertEqual(e['end'] - e['start'], 480)
        runs = self.h.changes(e['id'], e['last'], 'main.tex')['runs']
        self.assertEqual(runs_text(runs, ('eq', 'del')), 'Hello.\n')   # from before the first save of the group
        self.assertEqual(runs_text(runs, ('eq', 'add')), 'One. Two.\n')

    def test_a_version_shown_stays_the_same_when_the_entry_grows(self):
        a = self.save('main.tex', 'A.\n')
        shown = self.listed()[-1]
        self.clock.tick(60)
        self.save('main.tex', 'B.\n')   # joins the same entry of the list
        grown = self.listed()[-1]
        self.assertEqual((grown['id'], grown['saves']), (shown['id'], 2))
        self.assertEqual(shown['last'], a['id'])
        r = self.h.changes(shown['id'], shown['last'], 'main.tex')
        self.assertEqual(runs_text(r['runs'], ('eq', 'add')), 'A.\n')
        self.assertEqual((r['restore'], r['start'], r['end']),
                         ({'entry': a['id'], 'point': 'after', 'name': 'main.tex', 'time': a['end']}, a['start'], a['end']))
        self.assertEqual(self.h.content('main.tex', r['restore']['entry']), b'A.\n')
        again = history.History(self.root)   # also as the log has it
        self.assertEqual(again.content('main.tex', a['id']), b'A.\n')

    def test_a_pause_or_a_long_entry_starts_a_new_one(self):
        self.save('main.tex', 'One.\n')
        self.clock.tick(history.GROUP_GAP + 1)
        self.save('main.tex', 'Two.\n')
        self.assertEqual(len(self.listed()), 3)
        for _ in range(20):
            self.clock.tick(history.GROUP_GAP - 1)
            self.save('main.tex', f'{self.clock.t}\n')
        spans = [e['end'] - e['start'] for e in self.listed()[2:]]
        self.assertGreater(len(spans), 1)
        self.assertTrue(all(s <= history.GROUP_SPAN for s in spans))

    def test_another_person_or_a_label_starts_a_new_entry(self):
        self.save('main.tex', 'One.\n')
        self.save('main.tex', 'Two.\n', who='Alan')
        self.assertEqual([e['authors'] for e in self.listed()], [[], ['Ada'], ['Alan']])
        self.h.add_label(self.listed()[-1]['last'], 'Sent')
        self.save('main.tex', 'Three.\n', who='Alan')
        self.assertEqual(len(self.listed()), 4)   # the labelled version stays as it was labelled

    def test_creating_deleting_and_renaming_are_entries_of_their_own(self):
        self.save('main.tex', 'One.\n')
        self.save('new.tex', 'New.\n')
        (self.root / 'main.tex').unlink()
        self.h.track(['main.tex'], ['Ada'])
        (self.root / 'sec').rename(self.root / 'parts')
        self.h.track(['sec', 'parts'], ['Ada'], renames={'sec/intro.tex': 'parts/intro.tex'})
        ops = [history.History.ops(e) for e in self.h.entries[1:]]
        self.assertEqual(ops, [[{'path': 'main.tex', 'op': 'edited'}], [{'path': 'new.tex', 'op': 'created'}],
                               [{'path': 'main.tex', 'op': 'deleted'}],
                               [{'path': 'parts/intro.tex', 'op': 'renamed', 'from': 'sec/intro.tex'}]])
        self.assertEqual(sorted(self.h.head), ['new.tex', 'parts/intro.tex'])

    def test_changing_back_drops_the_file_and_an_empty_entry_from_the_list(self):
        self.save('main.tex', 'One.\n')
        self.save('sec/intro.tex', 'Other.\n')
        self.save('main.tex', 'Hello.\n')
        self.assertEqual(self.listed()[-1]['files'], [{'path': 'sec/intro.tex', 'op': 'edited'}])
        self.save('sec/intro.tex', 'Intro.\n')
        self.assertEqual([e['source'] for e in self.listed()], ['start'])
        self.assertEqual(len(self.h.entries), 5)   # the saves are still kept

    def test_a_change_outside_is_dated_by_the_file(self):
        self.h.scan()
        write(self.root, {'main.tex': 'Changed by a script.\n'})
        os.utime(self.root / 'main.tex', (self.clock.t - 100, self.clock.t - 100))
        self.clock.tick(1000)
        e = self.h.scan()
        self.assertEqual((e['source'], e['authors'], e['end']), ('outside', [], self.clock.t - 1000))
        write(self.root, {'main.tex': 'From the future.\n'})
        os.utime(self.root / 'main.tex', (self.clock.t + 5000, self.clock.t + 5000))
        self.assertEqual(self.h.scan()['end'], self.clock.t)   # never after now
        write(self.root, {'main.tex': 'Old.\n'})
        os.utime(self.root / 'main.tex', (1000, 1000))
        self.assertEqual(self.h.scan()['end'], self.clock.t)   # never before the entry before it

    def test_scans_wait_while_a_sync_runs(self):
        self.h.scan()
        with self.h.busy():
            write(self.root, {'main.tex': 'Half synced.\n'})
            self.assertIsNone(self.h.scan())
        self.assertEqual(self.h.track(None, [], 'webdav')['source'], 'webdav')

    def test_large_files_unreadable_ones_and_links_out_are_left_alone(self):
        outside = Path(self.tmp.name) / 'outside.tex'
        outside.write_text('secret')
        try:
            (self.root / 'link.tex').symlink_to(outside)
        except OSError:   # Windows, without the right to make links
            pass
        write(self.root, {'big.tex': b'x' * (history.MAX_FILE + 1), 'pic.png': b'\x89PNG'})
        self.h.scan()
        self.assertEqual(sorted(self.h.head), ['main.tex', 'sec/intro.tex'])
        self.assertFalse(self.h.matches('big.tex', None))

    def test_unchanged_files_are_not_read_again(self):
        self.h.scan()
        self.clock.tick(10)
        with patch.object(Path, 'read_bytes', side_effect=AssertionError('read')):
            self.assertIsNone(self.h.scan())

    def test_the_files_of_a_folder(self):
        self.h.scan()
        shutil.rmtree(self.root / 'sec')
        e = self.h.track(['sec'], ['Ada'])
        self.assertEqual(history.History.ops(e), [{'path': 'sec/intro.tex', 'op': 'deleted'}])


class TheLog(HistoryCase):
    def test_another_editor_on_the_same_project(self):
        other = history.History(self.root)
        self.save('main.tex', 'One.\n')
        self.save('sec/intro.tex', 'Two.\n', who='Alan', h=other)
        self.save('main.tex', 'Three.\n')
        self.assertEqual(len(set(self.ids())), 4)
        again = history.History(self.root)
        again._load()
        self.assertEqual(self.ids(), self.ids(again))
        self.assertEqual([e['authors'] for e in self.h.entries], [[], ['Ada'], ['Alan'], ['Ada']])

    def test_damaged_lines_are_skipped_and_a_cut_line_is_not_glued_to(self):
        self.save('main.tex', 'One.\n')
        with open(self.h.log, 'ab') as f:
            f.write(b'not json\n{"type": "entry"}\n[1, 2]\n{"type":"entry","id":"e-0000')   # cut short
        self.clock.tick(history.GROUP_GAP + 1)
        self.save('main.tex', 'Two.\n')
        again = history.History(self.root)
        again._load()
        self.assertEqual(len(again.entries), 3)
        self.assertEqual(again.head['main.tex'], history.sha(b'Two.\n'))

    def test_records_that_would_reach_outside_the_project_are_ignored(self):
        good = history.sha(b'x')
        bad = [{'..': 1}, {'/etc/passwd.tex': {}}, {'build/x.tex': {}}, {'a\\b.tex': {}}, {'x.png': {}},
               {'main.tex': {'after': '../../x'}}, {'main.tex': {'after': good, 'from': '../y.tex'}}]
        lines = [{'type': 'entry', 'id': f'e-{n:012x}', 'start': 1, 'end': 1, 'authors': [], 'source': 'edit',
                  'files': files} for n, files in enumerate(bad)]
        lines += [{'type': 'entry', 'id': 'e-ffffffffffff', 'start': 1, 'end': 1, 'authors': [], 'source': 'evil',
                   'files': {}},
                  {'type': 'entry', 'id': '../../x', 'start': 1, 'end': 1, 'authors': [], 'source': 'edit', 'files': {}},
                  {'type': 'entry', 'id': 'e-aaaaaaaaaaaa', 'start': 1, 'end': 1, 'authors': [], 'source': 'edit',
                   'files': {}, 'restored': 'x'}]
        self.h.dir.mkdir(parents=True)
        self.h.log.write_text(''.join(json.dumps(r) + '\n' for r in lines))
        self.h._load()
        self.assertEqual(self.h.entries, [])

    def test_missing_or_damaged_versions(self):
        e = self.save('main.tex', 'One.\n')
        h = e['files']['main.tex']['after']
        obj = self.h._object(h)
        obj.write_bytes(zlib.compress(b'Not one.\n'))
        with self.assertRaisesRegex(history.HistoryError, 'damaged'):
            self.h.changes(e['id'], e['id'], 'main.tex')
        obj.write_bytes(zlib.compress(b'x' * (history.MAX_FILE + 10)))
        with self.assertRaisesRegex(history.HistoryError, 'damaged'):
            self.h.data(h)
        obj.unlink()
        with self.assertRaisesRegex(history.HistoryError, 'missing'):
            self.h.data(h)
        with self.assertRaises(history.HistoryError):
            self.h.data('../../etc/passwd')

    def test_the_log_is_compacted_once_most_lines_are_replaced(self):
        self.save('main.tex', 'zero\n')
        self.h.add_label(self.h.entries[0]['id'], 'Start')
        for n in range(600):
            self.h.delete_label(self.h.add_label(self.h.entries[1]['id'], f'Try {n}')['id'])
        self.save('main.tex', 'one\n')
        self.assertLess(len(self.h.log.read_bytes().splitlines()), 1100)
        again = history.History(self.root)
        again._load()
        self.assertEqual((self.ids(again), list(again.labels)), (self.ids(), list(self.h.labels)))
        self.assertEqual(again.head['main.tex'], history.sha(b'one\n'))

    def test_an_older_log_with_replaced_entries(self):
        """Before each save had an entry of its own, a save a few minutes after the last one rewrote its entry."""
        e = self.save('main.tex', 'One.\n')
        with open(self.h.log, 'ab') as f:
            after = self.h._put(b'One. Two.\n')
            f.write(json.dumps(dict(e, end=e['end'] + 60, files={'main.tex': dict(e['files']['main.tex'], after=after)})).encode() + b'\n')
        again = history.History(self.root)
        self.assertEqual([x['saves'] for x in again.page()['entries']], [1, 1])
        self.assertEqual(again.content('main.tex', e['id']), b'One. Two.\n')

    def test_git_never_takes_the_history(self):
        self.save('main.tex', 'One.\n')
        self.assertEqual((self.h.dir / '.gitignore').read_text(), '*\n')
        if HAVE_GIT:
            subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True, env=GIT_ENV)
            out = subprocess.run(['git', 'status', '--porcelain', '--untracked-files=all'], cwd=self.root, check=True,
                                 capture_output=True, text=True, env=GIT_ENV).stdout
            self.assertNotIn('.editor-history', out)

    def test_kept_at_the_project_root_apart_from_the_files_and_build(self):
        self.save('main.tex', 'One.\n')
        self.assertEqual(self.h.dir, self.root / '.editor-history')
        write(self.root, {'build/main.pdf': b'%PDF', '.editor-history/stray.tex': 'Not a project file.\n'})
        shutil.rmtree(self.root / 'build')   # cleaning build/ keeps the history
        self.save('main.tex', 'Two.\n')
        self.assertEqual([e['source'] for e in self.h.entries], ['start', 'edit', 'edit'])
        self.assertEqual(sorted(rel for _, rel in project.walk(self.root)), ['main.tex', 'sec/intro.tex'])
        self.assertFalse(webdav.syncable('.editor-history/stray.tex'))
        self.assertFalse(history.valid_rel('.editor-history/stray.tex'))


class Reading(HistoryCase):
    def test_pages_newest_first(self):
        for n in range(7):
            self.clock.tick(history.GROUP_GAP + 1)
            self.save('main.tex', f'{n}\n')
        p = self.h.page(limit=3)
        self.assertEqual(([e['id'] for e in p['entries']], p['more'], p['total']), (self.ids()[::-1][:3], True, 8))
        p = self.h.page(before=p['entries'][-1]['id'], limit=10)
        self.assertEqual(([e['id'] for e in p['entries']], p['more']), (self.ids()[::-1][3:], False))
        self.h.add_label(self.ids()[2], 'Two')
        self.assertEqual([e['id'] for e in self.h.page(labelled=True)['entries']], [self.ids()[2]])
        with self.assertRaises(history.HistoryError):
            self.h.page(before='e-000000000000')

    def test_authors_keep_their_order(self):
        self.save('main.tex', 'a\n', who='Alan')
        self.save('main.tex', 'b\n', who='Ada')
        self.save('main.tex', 'c\n', who='Alan')
        self.assertEqual(self.h.authors(), ['Alan', 'Ada'])

    def test_a_range_shows_who_made_each_change(self):
        a = self.save('main.tex', 'Hello world.\n')
        b = self.save('main.tex', 'Hello big world.\n', who='Alan')
        r = self.h.changes(a['id'], b['id'], 'main.tex')
        self.assertEqual(r['runs'], [['eq', 'Hello', -1], ['add', ' big', 1], ['add', ' world', 0], ['eq', '.\n', -1]])
        self.assertEqual([s['authors'] for s in r['steps']], [['Ada'], ['Alan']])
        self.assertEqual((r['changes'], r['exists']), (1, True))
        self.assertEqual(self.h.changes(b['id'], a['id'], 'main.tex')['runs'], r['runs'])   # either order

    def test_a_range_follows_renames_and_lists_its_files(self):
        self.save('main.tex', 'One.\n')
        start = self.h.entries[1]['id']
        (self.root / 'sec').rename(self.root / 'parts')
        self.h.track(['sec', 'parts'], ['Ada'], renames={'sec/intro.tex': 'parts/intro.tex'})
        end = self.save('parts/intro.tex', 'Intro, more.\n')['id']
        r = self.h.changes(start, end, 'parts/intro.tex')
        self.assertEqual(r['files'], [{'path': 'main.tex', 'op': 'edited'},
                                      {'path': 'parts/intro.tex', 'op': 'renamed', 'from': 'sec/intro.tex'}])
        self.assertEqual(runs_text(r['runs'], ('eq', 'del')), 'Intro.\n')
        self.assertEqual(runs_text(r['runs'], ('eq', 'add')), 'Intro, more.\n')

    def test_a_deleted_file_can_be_restored_from_before_it_went(self):
        self.save('main.tex', 'Last words.\n')
        (self.root / 'main.tex').unlink()
        gone = self.h.track(['main.tex'], ['Ada'])
        r = self.h.changes(gone['id'], gone['id'], 'main.tex')
        self.assertEqual((r['exists'], r['runs']), (False, [['del', 'Last words.\n', 0]]))
        self.assertEqual(r['restore'], {'entry': gone['id'], 'point': 'before', 'name': 'main.tex', 'time': gone['end']})
        self.assertEqual(self.h.content('main.tex', gone['id'], 'before'), b'Last words.\n')
        self.assertIsNone(self.h.content('main.tex', gone['id'], 'after'))

    def test_files_made_and_deleted_again_in_a_range_are_not_listed(self):
        first = self.save('tmp.tex', 'x\n')
        (self.root / 'tmp.tex').unlink()
        last = self.h.track(['tmp.tex'], ['Ada'])
        self.assertEqual(self.h.changes(first['id'], last['id'])['files'], [])
        self.assertEqual(self.h.changes(first['id'], last['id'], 'tmp.tex')['path'], None)

    def test_labels(self):
        e = self.save('main.tex', 'One.\n')
        lb = self.h.add_label(e['id'], '  Submitted\n', 'Ada')
        self.assertEqual((lb['name'], lb['author']), ('Submitted', 'Ada'))
        self.assertEqual(self.h.page()['entries'][0]['labels'][0]['name'], 'Submitted')
        for bad in ('', '   ', None):
            with self.assertRaises(history.HistoryError):
                self.h.add_label(e['id'], bad)
        with self.assertRaises(history.HistoryError):
            self.h.add_label('e-000000000000', 'x')
        self.h.delete_label(lb['id'])
        self.assertEqual(history.History(self.root).page()['entries'][0]['labels'], [])
        with self.assertRaises(history.HistoryError):
            self.h.delete_label(lb['id'])


# ---------- through the server ----------

class HistoryServerCase(ServerCase):
    """The History panel's requests name the project the page shows."""

    def hget(self, route, **q):
        return self.get(f'{route}?' + urlencode({'root': str(self.root), **q}))

    def hpost(self, route, body, **kw):
        return self.post(route, {'root': str(self.root), **body}, **kw)

    def entries(self):
        code, r, _ = self.hget('/api/history')
        self.assertEqual(code, 200, r)
        return r['entries']


class HistoryApi(HistoryServerCase):
    files = {'main.tex': '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n',
             'sec/intro.tex': 'Intro.\n'}

    def setUp(self):
        super().setUp()
        server._fallback_author.clear()

    def save(self, rel, text, who=None):
        code, f, _ = self.get('/api/file?path=' + quote(rel))
        headers = {'X-Author': quote(who)} if who else {}
        code, r, _ = self.post('/api/file', {'path': rel, 'content': text, 'mtime': f.get('mtime')}, headers=headers)
        self.assertEqual(code, 200, r)
        return r

    def test_saves_are_signed_with_the_name_the_page_sends(self):
        self.save('main.tex', 'One.\n', who='রবীন্দ্রনাথ Tagore')
        self.save('sec/intro.tex', 'Two.\n', who='Alan Turing')
        e = self.entries()
        self.assertEqual([x['authors'] for x in e], [['Alan Turing'], ['রবীন্দ্রনাথ Tagore'], []])
        code, r, _ = self.hget('/api/history')
        self.assertEqual(code, 200)
        self.assertEqual(r['authors'], ['রবীন্দ্রনাথ Tagore', 'Alan Turing'])

    def test_without_a_name_git_user_name_or_the_login_name(self):
        with patch.object(server.getpass, 'getuser', return_value='login'), \
                patch.object(server.shutil, 'which', return_value=None):
            self.save('main.tex', 'One.\n')
        self.assertEqual(self.entries()[0]['authors'], ['login'])
        if HAVE_GIT:
            subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True, env=GIT_ENV)
            subprocess.run(['git', 'config', 'user.name', 'Git Name'], cwd=self.root, check=True, env=GIT_ENV)
            server._fallback_author.clear()
            with patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1'}):
                self.save('sec/intro.tex', 'Two.\n')
            self.assertEqual(self.entries()[0]['authors'], ['Git Name'])

    def test_a_change_outside_the_editor_before_a_save_is_kept_apart(self):
        self.entries()
        self.save('main.tex', 'Mine.\n', who='Ada')
        time.sleep(0.01)
        write(self.root, {'main.tex': 'Theirs.\n'})
        self.save('main.tex', 'Mine again.\n', who='Ada')
        e = self.entries()
        self.assertEqual([x['source'] for x in e[:3]], ['edit', 'outside', 'edit'])
        code, c, _ = self.hget('/api/history/changes', to=e[1]['id'])
        self.assertEqual(code, 200)
        self.assertEqual(runs_text(c['runs'], ('eq', 'add')), 'Theirs.\n')

    def test_opening_the_history_notices_changes_outside(self):
        self.entries()
        write(self.root, {'notes.md': '# Notes\n'})
        e = self.entries()
        self.assertEqual((e[0]['source'], e[0]['files']), ('outside', [{'path': 'notes.md', 'op': 'created'}]))

    def test_a_problem_with_the_history_never_fails_a_save(self):
        with patch.object(history.History, 'track', side_effect=OSError('disk full')), patch('builtins.print'):
            self.save('main.tex', 'Saved anyway.\n')
        self.assertEqual((self.root / 'main.tex').read_text(), 'Saved anyway.\n')

    def test_replace_all_is_one_entry(self):
        self.entries()
        write(self.root, {'a.tex': 'Hello.\n'})
        code, r, _ = self.post('/api/replace', {'q': 'Hello', 'replacement': 'Bye'}, headers={'X-Author': 'Ada'})
        self.assertEqual(code, 200, r)
        e = self.entries()
        self.assertEqual((e[0]['authors'], sorted(f['path'] for f in e[0]['files'])), (['Ada'], ['a.tex', 'main.tex']))
        self.assertEqual(e[1]['source'], 'outside')   # a.tex was new: made outside, before the replace

    def test_file_operations(self):
        self.entries()
        self.post('/api/fs/new', {'path': 'new.tex'})
        self.post('/api/fs/rename', {'from': 'sec', 'to': 'parts'})
        self.post('/api/fs/delete', {'path': 'new.tex'})
        self.post('/api/fs/upload', {'path': 'up.bib', 'data': 'QGJvb2t7a30K'})
        self.post('/api/fs/upload', {'path': 'pic.png', 'data': 'iVBORw=='})
        ops = [x['files'] for x in self.entries()[:-1]]
        self.assertEqual(ops, [[{'path': 'up.bib', 'op': 'created'}], [{'path': 'new.tex', 'op': 'deleted'}],
                               [{'path': 'parts/intro.tex', 'op': 'renamed', 'from': 'sec/intro.tex'}],
                               [{'path': 'new.tex', 'op': 'created'}]])

    def test_restore_a_file(self):
        self.save('main.tex', 'One.\n', who='Ada')
        one = self.entries()[0]['id']
        self.save('main.tex', 'Two.\n', who='Alan')
        code, c, _ = self.hget('/api/history/changes', to=one, path='main.tex')
        code, r, _ = self.hpost('/api/history/restore', {'path': 'main.tex', **c['restore']}, headers={'X-Author': 'Alan'})
        self.assertEqual((code, r['changed'], r['created']), (200, True, False))
        self.assertEqual((self.root / 'main.tex').read_text(), 'One.\n')
        e = self.entries()[0]
        self.assertEqual((e['source'], e['authors'], e['restored']['entry']), ('restore', ['Alan'], one))
        code, r, _ = self.hpost('/api/history/restore', {'path': 'main.tex', **c['restore']})
        self.assertEqual((code, r['changed']), (200, False))

    def test_restore_a_deleted_file_and_a_file_changed_outside_first(self):
        self.save('sec/intro.tex', 'Keep me.\n')
        self.post('/api/fs/delete', {'path': 'sec'})
        gone = self.entries()[0]['id']
        code, c, _ = self.hget('/api/history/changes', to=gone)
        self.assertEqual((c['path'], c['exists']), ('sec/intro.tex', False))
        code, r, _ = self.hpost('/api/history/restore', {'path': 'sec/intro.tex', **c['restore']})
        self.assertEqual((code, r['created']), (200, True))
        self.assertEqual((self.root / 'sec' / 'intro.tex').read_text(), 'Keep me.\n')
        write(self.root, {'sec/intro.tex': 'Changed outside.\n'})
        self.hpost('/api/history/restore', {'path': 'sec/intro.tex', 'entry': gone, 'point': 'before'})
        self.assertIn('outside', [x['source'] for x in self.entries()[:2]])   # what was there is kept

    def test_restore_refuses(self):
        self.save('main.tex', 'One.\n')
        one = self.entries()[0]['id']
        for body in ({'path': '../x.tex', 'entry': one}, {'path': 'build/x.tex', 'entry': one},
                     {'path': 'main.tex', 'entry': one, 'name': '../../x.tex'}, {'path': 'main.tex'},
                     {'path': 'main.tex', 'entry': one, 'point': 'sideways'},
                     {'path': 'pic.png', 'entry': one}, {'path': 'nothere.tex', 'entry': one}):
            code, r, _ = self.hpost('/api/history/restore', body)
            self.assertIn(code, (400, 403), (body, r))
        code, r, _ = self.hpost('/api/history/restore', {'path': 'main.tex', 'entry': 'e-000000000000'})
        self.assertEqual(code, 400)
        write(self.root, {'main.tex': b'x' * (history.MAX_FILE + 1)})
        code, r, _ = self.hpost('/api/history/restore', {'path': 'main.tex', 'entry': one})
        self.assertEqual(code, 400)
        self.assertIn('too large', r['error'])
        self.assertEqual((self.root / 'main.tex').stat().st_size, history.MAX_FILE + 1)

    def test_restore_the_project(self):
        self.save('main.tex', 'One.\n', who='Ada')
        point = self.entries()[0]['id']
        self.save('main.tex', 'Two.\n', who='Alan')   # (by the same person, it would join that entry)
        write(self.root, {'later.tex': 'Made later.\n'})
        self.post('/api/fs/delete', {'path': 'sec/intro.tex'})
        code, r, _ = self.hpost('/api/history/restore-project', {'entry': point}, headers={'X-Author': 'Ada'})
        self.assertEqual((code, r), (200, {'changed': ['main.tex'], 'created': ['sec/intro.tex'],
                                           'deleted': ['later.tex'], 'kept': []}))
        self.assertEqual((self.root / 'main.tex').read_text(), 'One.\n')
        self.assertFalse((self.root / 'later.tex').exists())
        self.assertTrue(list((self.root / 'build' / '.editor-trash').rglob('later.tex')))
        e = self.entries()[0]
        self.assertEqual((e['source'], e['authors']), ('restore', ['Ada']))
        # Back to the start: the main document stays, even though history started without it... here it was there.
        start = self.entries()[-1]['id']
        code, r, _ = self.hpost('/api/history/restore-project', {'entry': start})
        self.assertEqual((self.root / 'main.tex').read_text(), self.files['main.tex'])
        self.assertEqual(self.hpost('/api/history/restore-project', {'entry': 'nope'})[0], 400)

    def test_restore_the_project_keeps_the_main_document_and_files_it_cannot_have(self):
        write(self.root, {'big.tex': 'Small.\n'})
        start = self.entries()[-1]['id']
        write(self.root, {'big.tex': b'x' * (history.MAX_FILE + 1)})   # too large for the history now
        self.save('main.tex', 'Changed.\n')
        write(self.root, {'thesis.tex': '\\documentclass{book}\n'})
        server.MAIN = 'thesis.tex'
        code, r, _ = self.hpost('/api/history/restore-project', {'entry': start})
        self.assertEqual((code, r['changed'], r['kept']), (200, ['main.tex'], ['big.tex', 'thesis.tex']), r)
        self.assertTrue((self.root / 'thesis.tex').exists())
        self.assertEqual((self.root / 'big.tex').stat().st_size, history.MAX_FILE + 1)

    def test_restore_checks_the_backup_of_the_current_draft(self):
        start = self.entries()[0]['last']
        self.save('main.tex', 'Latest draft')
        h = history.of(self.root)
        obj = h._object(h.head['main.tex'])
        for route in ('restore', 'restore-project'):
            for damage in ('missing', 'damaged'):
                with self.subTest(route=route, damage=damage):
                    if damage == 'missing':
                        obj.unlink()
                    else:
                        obj.write_bytes(zlib.compress(b'Wrong content'))
                    code, r, _ = self.hpost('/api/history/' + route, {'path': 'main.tex', 'entry': start})
                    self.assertEqual(code, 400, r)
                    self.assertIn(damage, r['error'])
                    self.assertEqual((self.root / 'main.tex').read_bytes(), b'Latest draft')

    def test_restore_keeps_an_external_edit_with_unchanged_size_and_timestamp(self):
        start = self.entries()[0]['last']
        p = self.root / 'main.tex'
        for route in ('restore', 'restore-project'):
            with self.subTest(route=route):
                stamp = time.time_ns() - 10_000_000_000
                for draft in (b'Version B', b'Version C'):
                    p.write_bytes(draft)
                    os.utime(p, ns=(stamp, stamp))
                    if draft == b'Version B':
                        self.entries()   # cache B under the same size and timestamp C will have
                code, r, _ = self.hpost('/api/history/' + route, {'path': 'main.tex', 'entry': start})
                self.assertEqual(code, 200, r)
                self.assertEqual(p.read_text(), self.files['main.tex'])
                h = history.of(self.root)
                self.assertEqual(h.content('main.tex', h.entries[-1]['id'], 'before'), b'Version C')

    def test_restore_checks_all_targets_before_changing_any_files(self):
        start = self.entries()[0]['last']
        h = history.of(self.root)
        intro = h._object(h.head['sec/intro.tex'])
        self.save('main.tex', 'New main')
        self.save('sec/intro.tex', 'New intro')
        write(self.root, {'extra.tex': 'Keep me'})
        intro.unlink()
        code, r, _ = self.hpost('/api/history/restore-project', {'entry': start})
        self.assertEqual(code, 400, r)
        self.assertIn('sec/intro.tex', r['error'])
        self.assertEqual((self.root / 'extra.tex').read_text(), 'Keep me')
        self.assertEqual((self.root / 'main.tex').read_text(), 'New main')
        self.assertEqual((self.root / 'sec/intro.tex').read_text(), 'New intro')

    def test_restore_rolls_back_creates_deletes_and_edits_on_write_failure(self):
        write(self.root, {'a.tex': 'Original'})
        start = self.entries()[0]['last']
        (self.root / 'a.tex').unlink()
        write(self.root, {'extra.tex': 'Keep me', 'main.tex': 'New main', 'sec/intro.tex': 'New intro'})
        original = server.write_atomic

        def fail_last(p, data):
            if p.name == 'intro.tex':
                raise PermissionError('write failed')
            original(p, data)

        with patch.object(server, 'write_atomic', fail_last):
            code, r, _ = self.hpost('/api/history/restore-project', {'entry': start})
        self.assertEqual(code, 403, r)
        self.assertFalse((self.root / 'a.tex').exists())
        self.assertEqual((self.root / 'extra.tex').read_text(), 'Keep me')
        self.assertEqual((self.root / 'main.tex').read_text(), 'New main')
        self.assertEqual((self.root / 'sec/intro.tex').read_text(), 'New intro')
        self.assertNotEqual(self.entries()[0]['source'], 'restore')

    def test_labels_and_bad_requests(self):
        self.save('main.tex', 'One.\n')
        one = self.entries()[0]['id']
        code, r, _ = self.hpost('/api/history/label', {'entry': one, 'name': 'Sent'}, headers={'X-Author': 'Ada'})
        self.assertEqual((code, r['label']['name'], r['label']['author']), (200, 'Sent', 'Ada'))
        code, r, _ = self.hget('/api/history', labels=1)
        self.assertEqual([e['id'] for e in r['entries']], [one])
        self.assertEqual(self.hpost('/api/history/unlabel', {'id': r['entries'][0]['labels'][0]['id']})[0], 200)
        self.assertEqual(self.hpost('/api/history/unlabel', {'id': 'l-000000000000'})[0], 400)
        self.assertEqual(self.hpost('/api/history/label', {'entry': one, 'name': ''})[0], 400)
        self.assertEqual(self.hget('/api/history', limit='x')[0], 400)
        self.assertEqual(self.hget('/api/history', before='e-000000000000')[0], 400)
        self.assertEqual(self.hget('/api/history/changes', to=one, path='../x.tex')[0], 400)
        self.assertEqual(self.hget('/api/history/changes')[0], 400)
        self.assertEqual(self.request('POST', '/api/history/label', body=json.dumps({'entry': one, 'name': 'x'}),
                                      headers={'Content-Type': 'text/plain'})[0], 403)

    def test_a_restore_brings_back_the_save_that_was_shown(self):
        self.entries()
        self.save('main.tex', 'A.\n', who='Ada')
        shown = self.entries()[0]
        code, c, _ = self.hget('/api/history/changes', **{'from': shown['id'], 'to': shown['last'], 'path': 'main.tex'})
        self.save('main.tex', 'B.\n', who='Ada')   # soon after: the same entry of the list, which grows
        self.assertEqual([(e['id'], e['saves']) for e in self.entries()[:1]], [(shown['id'], 2)])
        code, r, _ = self.hpost('/api/history/restore', {'path': 'main.tex', **c['restore']})
        self.assertEqual((code, r['changed']), (200, True))
        self.assertEqual((self.root / 'main.tex').read_text(), 'A.\n')
        self.save('main.tex', 'C.\n', who='Ada')
        code, r, _ = self.hpost('/api/history/restore-project', {'entry': shown['last']})
        self.assertEqual((code, r['changed']), (200, ['main.tex']))
        self.assertEqual((self.root / 'main.tex').read_text(), 'A.\n')

    def test_a_page_left_open_on_another_project_changes_neither(self):
        self.save('main.tex', 'One.\n', who='Ada')
        self.save('main.tex', 'Two.\n', who='Alan')
        one = self.entries()[1]
        code, c, _ = self.hget('/api/history/changes', to=one['last'], path='main.tex')
        self.assertEqual(code, 200, c)
        lb = self.hpost('/api/history/label', {'entry': one['last'], 'name': 'Sent'})[1]['label']
        other = self.root.parent / 'other'
        shutil.copytree(self.root, other)   # with its history, so the same versions are there
        with patch.object(server, 'NO_INITIAL_COMPILE', True), patch.object(server, 'remember_project'):
            server.activate_project(other)
        logs = {root: (root / '.editor-history' / 'log.jsonl').read_bytes() for root in (self.root, other)}
        for path, body in (('/api/history/restore', {'path': 'main.tex', **c['restore']}),
                           ('/api/history/restore-project', {'entry': one['last']}),
                           ('/api/history/label', {'entry': one['last'], 'name': 'Sent again'}),
                           ('/api/history/unlabel', {'id': lb['id']})):
            code, r, _ = self.hpost(path, body)
            self.assertEqual((code, r.get('reload')), (409, True), path)
        for path, q in (('/api/history', {}), ('/api/history/changes', {'to': one['last']})):
            code, r, _ = self.hget(path, **q)
            self.assertEqual((code, r.get('reload')), (409, True), path)
        for root in (self.root, other):
            self.assertEqual((root / 'main.tex').read_text(), 'Two.\n')
            self.assertEqual((root / '.editor-history' / 'log.jsonl').read_bytes(), logs[root])

    def test_kept_out_of_exports(self):
        self.save('main.tex', 'One.\n')
        self.assertTrue((self.root / '.editor-history' / 'log.jsonl').exists())
        code, data, _ = self.get('/api/export')
        self.assertEqual(code, 200)
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            self.assertEqual(sorted(z.namelist()), ['main.tex', 'sec/intro.tex'])


class NoHistory(HistoryServerCase):
    files = {'main.tex': 'Hello.\n'}

    def test_started_with_no_history(self):
        with patch.object(server, 'HISTORY', False):
            code, f, _ = self.get('/api/file?path=main.tex')
            self.assertEqual(self.post('/api/file', {'path': 'main.tex', 'content': 'Saved.\n', 'mtime': f['mtime']})[0], 200)
            self.assertEqual(self.hget('/api/history')[:2], (200, {'off': True, 'root': str(self.root)}))
            code, r, _ = self.hpost('/api/history/restore-project', {'entry': 'e-000000000000'})
            self.assertEqual(code, 400)
            self.assertIn('--no-history', r['error'])
        self.assertFalse((self.root / '.editor-history').exists())


@unittest.skipUnless(HAVE_GIT, 'git not installed')
class GitPull(HistoryServerCase):
    files = {'main.tex': 'Hello.\n', 'other.tex': 'Other.\n'}

    def git(self, cwd, *args):
        return subprocess.run(['git', *args], cwd=cwd, check=True, capture_output=True, text=True, env=GIT_ENV)

    def test_changes_a_pull_brings_are_signed_by_the_commits_authors(self):
        origin = Path(self.tmp.name) / 'origin.git'
        self.git(self.tmp.name, 'init', '-q', '--bare', str(origin))
        for args in (('init', '-q', '-b', 'main'), ('config', 'user.name', 'Me'), ('config', 'user.email', 'me@x'),
                     ('add', '.'), ('commit', '-qm', 'one'), ('remote', 'add', 'origin', str(origin)),
                     ('push', '-q', 'origin', 'main'), ('branch', '-u', 'origin/main')):
            self.git(self.root, *args)
        mate = Path(self.tmp.name) / 'mate'
        self.git(self.tmp.name, 'clone', '-q', '-b', 'main', str(origin), str(mate))
        for name, rel, text in (('Grace Hopper', 'main.tex', 'Hello, from Grace.\n'), ('Katherine', 'other.tex', 'Katherine.\n')):
            (mate / rel).write_text(text)
            self.git(mate, '-c', f'user.name={name}', '-c', 'user.email=x@y', 'commit', '-qam', name)
        self.git(mate, 'push', '-q')
        self.hget('/api/history')
        with patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1'}):
            code, r, _ = self.post('/api/git/pull', {'mode': 'ff'})
        self.assertEqual(code, 200, r)
        e = self.entries()[0]
        self.assertEqual((e['source'], sorted(e['authors'])), ('git', ['Grace Hopper', 'Katherine']))
        code, c, _ = self.hget('/api/history/changes', to=e['id'], path='main.tex')
        self.assertEqual(c['steps'][0]['authors'], ['Grace Hopper'])   # each file by those who changed it


class WebDavSync(HistoryServerCase):
    files = {'main.tex': 'Hello.\n'}

    def setUp(self):
        super().setUp()
        webdav.passwords.clear()
        self.dav = FakeDav()

    def tearDown(self):
        self.dav.close()
        webdav.passwords.clear()
        super().tearDown()

    def test_what_a_sync_downloads_comes_from_the_webdav_folder(self):
        self.post('/api/webdav/connect', {'url': self.dav.url, 'user': 'alice', 'password': 's3cret'})
        self.post('/api/webdav/sync')
        self.dav.write('main.tex', b'Hello from a teammate.\n')
        self.dav.write('new.tex', b'New.\n')
        code, r, _ = self.post('/api/webdav/sync')
        self.assertEqual(code, 200, r)
        e = self.entries()[0]
        self.assertEqual((e['source'], e['authors'], [f['path'] for f in e['files']]), ('webdav', [], ['main.tex', 'new.tex']))


if __name__ == '__main__':
    unittest.main()
