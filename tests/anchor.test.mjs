// Tests for finding commented text again after edits (offline_tex_editor/static/anchor.js). Run with:
// node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeAnchor, findAnchor, posOf } from '../offline_tex_editor/static/anchor.js';

const TEXT = 'This is a small project for trying the editor.\nIt has a section in its own file.\n';
const at = (text, quote, n = 0) => { let i = -1; for (let k = 0; k <= n; k++) i = text.indexOf(quote, i + 1); return [i, i + quote.length]; };
const found = (text, anchor) => { const r = findAnchor(text, anchor); return r && text.slice(r.from, r.to); };

test('an anchor keeps the text, some context and the line', () => {
  const [from, to] = at(TEXT, 'section');
  assert.deepEqual(makeAnchor(TEXT, from, to),
    { quote: 'section', prefix: 'for trying the editor.\nIt has a ', suffix: ' in its own file.\n', line: 2 });
  assert.deepEqual(makeAnchor(TEXT, 0, 4), { quote: 'This', prefix: '', suffix: ' is a small project for trying t', line: 1 });
  assert.deepEqual(posOf(TEXT, from), { line: 1, ch: 9 });
  assert.deepEqual(posOf(TEXT, 0), { line: 0, ch: 0 });
});

test('found again after text before it changed', () => {
  const a = makeAnchor(TEXT, ...at(TEXT, 'small project'));
  const edited = '% A new first line.\n\nThis is a small project for trying the editor.\nIt has a section in its own file.\n';
  const r = findAnchor(edited, a);
  assert.deepEqual([r.from, r.to], at(edited, 'small project'));
});

test('of several places with the same text, the one with the same surroundings, then the nearest line', () => {
  const text = 'We use the method.\nLater, we use the method again.\nFinally the method.\n';
  const a = makeAnchor(text, ...at(text, 'the method', 1));
  const r = findAnchor('Intro.\n' + text, a);
  assert.deepEqual([r.from, r.to], at('Intro.\n' + text, 'the method', 1));
  // without matching surroundings, the nearest line wins (a long quote, so it is not too short to trust)
  const long = 'the very same long sentence';
  const lines = `x ${long}\ny\nz ${long}\nw\n`;
  const b = { quote: long, prefix: 'nothing alike', suffix: 'nor this', line: 3 };
  assert.deepEqual(Object.values(findAnchor(lines, b)), at(lines, long, 1));
});

test('a rewrapped paragraph still has the text', () => {
  const a = makeAnchor(TEXT, ...at(TEXT, 'small project for trying'));
  const rewrapped = 'This is a small\nproject  for\ttrying the editor.\n';
  assert.equal(found(rewrapped, a), 'small\nproject  for\ttrying');
});

test('detached when the text is gone, or short and moved away from all its context', () => {
  const a = makeAnchor(TEXT, ...at(TEXT, 'small project'));
  assert.equal(findAnchor('This is a tiny example for trying the editor.\n', a), null);
  const word = makeAnchor(TEXT, ...at(TEXT, 'section'));
  assert.equal(findAnchor('Completely different text with a section elsewhere.\n', word), null);
  // with some of its context it is the same place
  assert.equal(found('It has a section, rewritten.\n', word), 'section');
  // a short quote at the very start of the file has no context to match, and is still found
  const start = makeAnchor('Abstract here.', 0, 8);
  assert.equal(found('Abstract here, longer now.', start), 'Abstract');
  assert.equal(findAnchor('', a), null);
});

test('special characters in the text are not patterns', () => {
  const text = 'Costs $5 (or more) in \\LaTeX{} [1].\n';
  const a = makeAnchor(text, ...at(text, '$5 (or more) in \\LaTeX{} [1]'));
  assert.equal(found('Costs $5 (or more)\nin \\LaTeX{} [1].\n', a), '$5 (or more)\nin \\LaTeX{} [1]');
});
