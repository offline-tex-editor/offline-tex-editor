import test from 'node:test';
import assert from 'node:assert/strict';
import { HUES, hueOf, dayLabel, sameDay, viewTitle, names, sourceLabel, describe, whoText, tipText, layout } from '../offline_tex_editor/static/historyfmt.js';

test('people keep the colour of the order they first appear in', () => {
  const people = ['Ada', 'Alan', 'Grace'];
  assert.deepEqual(people.map(p => hueOf(p, people)), HUES.slice(0, 3));
  assert.equal(new Set(people.map(p => hueOf(p, people))).size, 3);
  assert.equal(hueOf('Someone else', people), null);
  const many = Array.from({ length: HUES.length + 1 }, (_, i) => `P${i}`);
  assert.equal(hueOf(many.at(-1), many), HUES[0]);   // colours repeat only after the whole palette
});

test('days', () => {
  const now = new Date(2026, 11, 16, 9, 0).getTime() / 1000;
  assert.equal(dayLabel(now - 3600, now), 'Today');
  assert.equal(dayLabel(new Date(2026, 11, 15, 23, 59).getTime() / 1000, now), 'Yesterday');
  assert.doesNotMatch(dayLabel(new Date(2026, 11, 1).getTime() / 1000, now), /2026/);
  assert.match(dayLabel(new Date(2025, 0, 1).getTime() / 1000, now), /2025/);
  assert.ok(sameDay(now, now + 60));
  assert.ok(!sameDay(now, now + 86400));
});

test('the heading of the changes view stays short', () => {
  const now = new Date(2026, 11, 16, 9, 0).getTime() / 1000, at = (...a) => new Date(...a).getTime() / 1000;
  assert.match(viewTitle(null, at(2026, 11, 13, 10, 21), now), /^Viewing \D*13\D/);
  assert.doesNotMatch(viewTitle(null, at(2026, 11, 13, 10, 21), now), /2026/);
  assert.match(viewTitle(null, at(2025, 11, 13, 10, 21), now), /2025/);
  const range = viewTitle(at(2026, 11, 13, 10, 21), at(2026, 11, 16, 8, 30), now);
  assert.match(range, /13.* – .*16/);
  assert.doesNotMatch(range, /2026/);
  const oneDay = viewTitle(at(2026, 11, 16, 7, 5), at(2026, 11, 16, 8, 30), now);
  assert.equal(oneDay.split(' – ')[1], new Date(2026, 11, 16, 8, 30).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
});

test('names', () => {
  assert.equal(names([]), '');
  assert.equal(names(['A']), 'A');
  assert.equal(names(['A', 'B']), 'A and B');
  assert.equal(names(['A', 'B', 'C']), 'A, B and C');
});

test('what an entry did', () => {
  const files = [{ path: 'a.tex', op: 'edited' }, { path: 'b.tex', op: 'edited' }, { path: 'c.tex', op: 'edited' },
    { path: 'd.tex', op: 'edited' }, { path: 'n.tex', op: 'created' }, { path: 'x.tex', op: 'deleted' },
    { path: 'new.tex', op: 'renamed', from: 'old.tex' }];
  assert.deepEqual(describe({ source: 'edit', files }, 3), [
    ['Edited', ['a.tex', 'b.tex', 'c.tex', 'd.tex'], ''],   // "and 1 more" would hide just one: it is shown instead
    ['Created', ['n.tex'], ''], ['Deleted', ['x.tex'], ''], ['Renamed', ['old.tex → new.tex'], '']]);
  assert.deepEqual(describe({ source: 'edit', files }, 2)[0], ['Edited', ['a.tex', 'b.tex'], 'and 2 more']);
  const eight = Array.from({ length: 8 }, (_, i) => ({ op: 'edited', path: `s${i}.tex` }));
  assert.deepEqual(describe({ source: 'edit', files: eight })[0], ['Edited', eight.slice(0, 5).map(f => f.path), 'and 3 more']);
  assert.equal(describe({ source: 'edit', files: eight }, Infinity)[0][1].length, 8);
  assert.deepEqual(describe({ source: 'start', files: files.slice(0, 1) }), [['History started with 1 file', [], '']]);
  assert.deepEqual(describe({ source: 'start', files }), [['History started with 7 files', [], '']]);
  assert.deepEqual(describe({ source: 'edit', files: [] }), [['No changes', [], '']]);
});

test('who made a change, when no person did', () => {
  assert.equal(sourceLabel('outside'), 'Changed outside the editor');
  assert.equal(sourceLabel('edit'), null);
  assert.equal(whoText({ authors: ['A', 'B'], source: 'git' }), 'by A and B');
  assert.equal(whoText({ authors: [], source: 'outside' }), 'outside the editor');
  assert.equal(whoText({ authors: [], source: 'webdav' }), 'by a WebDAV sync');
  assert.match(tipText('add', { authors: ['Ada Lovelace'], time: 1797420000 }), /^Added by Ada Lovelace on /);
  assert.match(tipText('del', { authors: [], source: 'git', time: 1797420000 }), /^Deleted by git on /);
});

test('layout: the text, its marks and the separate changes', () => {
  const { text, marks, groups } = layout([['eq', 'One ', -1], ['del', 'two', 1], ['add', '2', 1], ['eq', ' three ', -1],
    ['add', 'four', 0], ['eq', '.\n', -1]]);
  assert.equal(text, 'One two2 three four.\n');
  assert.deepEqual(marks, [{ from: 4, to: 7, kind: 'del', step: 1 }, { from: 7, to: 8, kind: 'add', step: 1 },
    { from: 15, to: 19, kind: 'add', step: 0 }]);
  assert.deepEqual(groups, [{ from: 4, to: 8 }, { from: 15, to: 19 }]);
  assert.deepEqual(layout([]), { text: '', marks: [], groups: [] });
});
