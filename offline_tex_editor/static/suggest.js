// Suggesting mode (tracked changes). While it is on, edits to .tex files are written as \added, \deleted and
// \replaced of the LaTeX changes package (tracked.js decides what each edit becomes), so the PDF shows them and they
// travel with the text through git and WebDAV. The editor colours them, a click in one opens a card to accept or
// reject it, and the Review panel lists them all.
import { $, el, icon, app, state, project, store, pkey, api, post, setStatus, confirmClick, debounce } from './util.js';
import { parseChanges, authorsOf, authorId, preambleEdit, decide, planEdit } from './tracked.js';
import { avatar } from './comments.js';

const cm = app.cm;
const TEX = /\.tex$/i;
const VERB = { added: 'added', deleted: 'deleted', replaced: 'replaced' };
let on = false, me = '', applying = false, lastKey = '', pending = null, card = null, count = 0, listing = null;
let authors = new Map();      // author id -> name, from the main file's preamble
let marks = [];               // the colouring of the changes in the document on screen
const closed = new Map();     // path -> text (\n line breaks) of a file with changes that is not open, until a refresh
let found = null;             // the files with changes on disk, from the project search, until a refresh
const textOf = doc => doc.getValue('\n');
const pathOf = doc => project.files.find(p => app.docOf(p) === doc);
const nameOf = id => authors.get(id) || id || 'someone';
const short = s => s.length > 160 ? s.slice(0, 160) + '…' : s;
const note = text => { $('reviewNote').textContent = text || ''; };

// Line starts of a text, to go between {line, ch} and an index in it, both ways.
function lines(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return {
    index: p => starts[p.line] + p.ch,
    pos: i => {
      let lo = 0, hi = starts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= i) lo = mid; else hi = mid - 1; }
      return { line: lo, ch: i - starts[lo] };
    },
  };
}

// Where a file's document starts: changes cannot be marked before it. A file with no \begin{document} that loads
// packages is a preamble of its own (input before \begin{document}), so nothing in it can be marked.
function preambleEnd(text) {
  const begin = text.search(/\\begin\s*\{document\}/);
  if (begin >= 0) return begin;
  return /\\(documentclass|usepackage|RequirePackage|ProvidesPackage|ProvidesFile)(?![A-Za-z])/.test(text.replace(/(^|[^\\])%.*$/gm, '$1'))
    ? text.length : 0;
}

// ---------- every edit, while suggesting mode is on ----------
const hooked = new WeakSet();
const conflictNoted = new WeakSet();   // documents told that edits in their conflict blocks are not marked

function hook(doc) {
  if (hooked.has(doc)) return;
  hooked.add(doc);
  doc.on('beforeChange', beforeChange);
  doc.on('change', afterChange);
}
hook(cm.getDoc());
cm.on('swapDoc', () => { hook(cm.getDoc()); closeCard(); markChanges(); });
cm.on('keydown', (_cm, e) => { lastKey = e.key; });

function refused(why) {
  app.lastRefusal = why;
  setStatus(why, 'err');
}

// Undo and redo go back to texts the document had (they stop where suggesting began: see below), and loading a file
// from disk is not an edit: those pass.
function beforeChange(doc, change) {
  pending = null;
  if (!on || applying || !change.update || ['setValue', 'undo', 'redo'].includes(change.origin)) return;
  const path = pathOf(doc);
  if (!path) return;
  const stop = why => { change.cancel(); refused(why); };
  if (!TEX.test(path)) return stop(`Suggesting mode marks changes in .tex files only: turn it off to edit ${path}`);
  if (doc.listSelections().length > 1) return stop('Suggesting mode works with one cursor at a time');
  const text = textOf(doc), at = lines(text), from = at.index(change.from), to = at.index(change.to);
  const inserted = change.text.join('\n');
  if (from === to && !inserted) return;
  const direction = change.origin === '+delete' ? (lastKey === 'Delete' ? 'forward' : 'back') : null;
  const plan = planEdit(text, from, to, inserted, me, { direction, preambleEnd: preambleEnd(text) });
  if (plan.conflict && !conflictNoted.has(doc)) {
    conflictNoted.add(doc);
    setStatus('Edits in a merge conflict (<<<<<<< … >>>>>>>) are not marked as suggestions: keep the right side, and suggesting goes on as before', 'ok');
  }
  if (plan.kind === 'allow') return;
  if (plan.kind === 'refuse') return stop(plan.reason);
  const start = at.pos(plan.from);
  change.update(start, at.pos(plan.to), plan.text.split('\n'));
  pending = { doc, start, text: plan.text, offset: plan.cursor - plan.from };
}

// The cursor goes where the plan put it (inside the markup while you type, after it when you delete forwards).
function afterChange(doc, change) {
  if (on && change.origin === 'setValue') setFloor(doc, 'disk');
  else if (on && change.origin !== 'undo' && change.origin !== 'redo' && floors.has(doc)) floors.get(doc).redo = 0;
  if (pending?.doc === doc) {
    const p = pending, head = p.text.slice(0, p.offset).split('\n'), last = head[head.length - 1];
    pending = null;
    const pos = head.length === 1 ? { line: p.start.line, ch: p.start.ch + last.length }
                                  : { line: p.start.line + head.length - 1, ch: last.length };
    if (p.offset > p.text.length) pos.ch += p.offset - p.text.length;   // a } typed over the one that was there
    doc.setCursor(pos);
  }
  if (doc === cm.getDoc()) markSoon();
  listSoon();
}

// ---------- undo and redo, where suggesting began ----------
// What is in a document's undo history from before suggesting mode was turned on (the lines it added to the preamble
// too), or from before the file was loaded from disk while it was on, is not a suggestion: undoing or redoing it
// would change the text unmarked. So undo and redo stop there and say so, and doing it again turns suggesting mode
// off first. (Cancelling the undo in beforeChange would make CodeMirror drop the whole undo history.)
const floors = new WeakMap();   // doc -> { undo, redo, why }: the sizes of its undo and redo histories to stop at
let stopped = null;             // the undo or redo just stopped, which goes through when done again

function setFloor(doc, why) {
  const size = doc.historySize();
  floors.set(doc, { undo: size.undo, redo: size.redo, why });
  doc.changeGeneration(true);   // the next edit is an undo step of its own, not merged into the one before
}

function stops(doc, dir) {
  const f = on && floors.get(doc), size = doc.historySize();
  if (!f || !size[dir] || size[dir] > f[dir]) { stopped = null; return false; }
  const Dir = dir === 'undo' ? 'Undo' : 'Redo';
  if (stopped?.doc === doc && stopped.dir === dir && stopped.undo === size.undo && stopped.redo === size.redo
      && Date.now() - stopped.at < 15000) {
    stopped = null;
    setOn(false, '', true);
    note(`Suggesting mode is off, so that ${dir} was not marked. Turn it on again to go on suggesting.`);
    setStatus(`suggesting mode is off: the ${dir} is not marked as a suggestion`, 'ok');
    return false;
  }
  stopped = { doc, dir, undo: size.undo, redo: size.redo, at: Date.now() };
  const where = f.why === 'disk' ? `${pathOf(doc) || 'the file'} was loaded from disk`
                                 : 'suggesting mode was turned on';
  const next = dir === 'redo' ? 'the next redo brings back an edit that is not marked as a suggestion'
             : f.why === 'preamble' ? 'the next undo takes out the lines it added to the preamble'
             : 'undoing further is not marked as a suggestion';
  refused(`${Dir} stops where ${where}: ${next}. ${Dir} again to turn suggesting mode off and go on.`);
  return true;
}
// Ctrl+Z, Ctrl+Y and the rest call these (the selection ones can undo an edit too).
for (const [name, dir] of [['undo', 'undo'], ['redo', 'redo'], ['undoSelection', 'undo'], ['redoSelection', 'redo']]) {
  const own = cm[name];
  cm[name] = function (...args) { if (!stops(cm.getDoc(), dir)) return own.apply(this, args); };
}

// ---------- turning it on and off ----------
// The main file's text: from its open document, else from disk (as it is there, with its line breaks).
async function mainText() {
  const doc = app.docOf(project.main);
  if (doc) return { doc, text: textOf(doc) };
  const r = await api('/api/file?path=' + encodeURIComponent(project.main));
  return r.ok ? { text: r.content, mtime: r.mtime, encoding: r.encoding, eol: r.eol || '\n' } : null;
}

async function turnOn(quiet = false) {
  const name = app.reviewerName?.() || '';
  const fail = why => { setOn(false, '', quiet); if (!quiet) note(why); };
  if (!name) { fail('Write your name first: it goes with your suggestions.'); if (!quiet) $('reviewName').focus(); return; }
  const main = await mainText();
  if (!main) return fail(`${project.main} could not be read.`);
  authors = authorsOf(main.text);
  const id = authorId(name, authors), edit = preambleEdit(main.text, name, id);
  if (edit?.error) return fail(`Suggesting mode needs ${edit.error}.`);
  if (!edit) { setOn(true, id, quiet); return; }
  if (quiet) return fail('');   // after a reload, the preamble lost the lines: ask again next time
  $('suggestSetup').replaceChildren(
    el('div', { className: 'rvText' }, 'Suggestions are written with the LaTeX changes package. ',
       `${project.main} needs ${edit.text.trim().split('\n').length === 1 ? 'this line' : 'these lines'} before \\begin{document}:`),
    el('blockquote', {}, edit.text.trim()),
    el('div', { className: 'rvActions' },
      el('button', { className: 'primary', onclick: () => addPreamble(name, id) }, 'Add and turn on'),
      el('button', { onclick: () => { $('suggestSetup').hidden = true; setOn(false); } }, 'Cancel')));
  $('suggestSetup').hidden = false;
}

// Put the lines in the main file (they may have changed since they were shown, so work them out again).
async function addPreamble(name, id) {
  $('suggestSetup').hidden = true;
  const main = await mainText();
  if (!main) return note(`${project.main} could not be read.`);
  const edit = preambleEdit(main.text, name, id);
  if (edit?.error) return note(`Suggesting mode needs ${edit.error}.`);
  if (edit && main.doc) {
    const clean = !app.isDirty(project.main);
    applying = true;
    try { main.doc.replaceRange(edit.text, lines(main.text).pos(edit.at), undefined, '+suggest'); } finally { applying = false; }
    if (clean && !(await app.save(project.main, { compile: false }))) return note(`Save ${project.main} to keep the new lines.`);
    if (!clean) note(`Added the lines to ${project.main}: save it to keep them.`);
  } else if (edit) {
    const content = main.text.slice(0, edit.at) + edit.text.replace(/\n/g, main.eol) + main.text.slice(edit.at);
    const r = await post('/api/file', { path: project.main, content, mtime: main.mtime, encoding: main.encoding });
    if (!r.ok) return note(`${project.main} could not be saved: ${r.error || r.status}`);
    app.filesChanged?.();
  }
  authors = authorsOf((await mainText())?.text || '');
  setOn(true, id);
  if (on && edit && main.doc) floors.get(main.doc).why = 'preamble';
}

function setOn(value, id = '', quiet = false) {
  on = value && !!id; me = on ? id : '';
  $('suggestToggle').checked = on;
  $('suggestPill').hidden = !on;
  $('editorWrap').classList.toggle('suggesting', on);
  if (!on) $('suggestSetup').hidden = true;
  else for (const p of project.files) { const doc = app.docOf(p); if (doc) setFloor(doc, 'on'); }
  store.set(pkey('suggesting'), on);
  if (!quiet) {
    note('');
    setStatus(on ? `suggesting: your edits are marked as suggestions by ${nameOf(me)}` : 'suggesting mode is off', 'ok');
  }
  markChanges();
}

$('suggestToggle').onchange = () => { if ($('suggestToggle').checked) turnOn(); else setOn(false); };
$('suggestPill').onclick = () => setOn(false);
// A new name is a new author: turn suggesting on again for it.
$('reviewName').addEventListener('change', () => {
  if (on && authorId(app.reviewerName?.() || '', authors) !== me) {
    setOn(false); note('Your name changed: turn suggesting on again to suggest under the new name.');
  }
});

// After a reload, suggesting mode comes back on when the main file still declares this author.
async function resumeSuggesting() {
  if (store.get(pkey('suggesting'), false)) await turnOn(true);
  refreshChanges();
}

// ---------- the changes in the editor ----------
const markSoon = debounce(markChanges, 60);
function markChanges() {
  cm.operation(() => {
    for (const m of marks) m.clear();
    marks = [];
    const doc = cm.getDoc();
    if (!state.current || !TEX.test(state.current)) return;
    const text = textOf(doc), at = lines(text);
    for (const c of parseChanges(text)) {
      const title = `${nameOf(c.id)} ${VERB[c.kind]} this: click to accept or reject it`;
      const span = (a, b, className) => { if (a < b) marks.push(doc.markText(at.pos(a), at.pos(b), { className, title })); };
      const [body, old] = c.parts;
      span(c.from, body.from, 'cm-chg-cmd');
      span(body.from, body.to, c.kind === 'deleted' ? 'cm-chg-del' : 'cm-chg-add');
      if (old) { span(body.to, old.from, 'cm-chg-cmd'); span(old.from, old.to, 'cm-chg-del'); span(old.to, c.to, 'cm-chg-cmd'); }
      else span(body.to, c.to, 'cm-chg-cmd');
    }
  });
  if (card && !changeAt(card.doc, card.from)) closeCard();
}

// The change at index i of the document, or null.
function changeAt(doc, i) {
  const all = parseChanges(textOf(doc));
  return all.find(c => c.from < i && i < c.to) || all.find(c => c.from <= i && i <= c.to) || null;
}

// What a change does, in short: the old text struck through, the new text underlined.
function summary(text, c) {
  const part = i => short(text.slice(c.parts[i].from, c.parts[i].to));
  return el('div', { className: 'chgText' },
    c.kind === 'added' ? el('ins', {}, part(0)) : c.kind === 'deleted' ? el('del', {}, part(0)) : el('del', {}, part(1)),
    c.kind === 'replaced' ? el('span', { className: 'muted' }, ' → ') : null,
    c.kind === 'replaced' ? el('ins', {}, part(0)) : null);
}

function decisionButtons(onDecide) {
  return [el('button', { className: 'rvIcon done', title: 'Accept', ariaLabel: 'Accept', onclick: () => onDecide(true) }, icon('check')),
          el('button', { className: 'rvIcon', title: 'Reject', ariaLabel: 'Reject', onclick: () => onDecide(false) }, icon('x'))];
}

// Accept or reject the change of doc that starts at `from` (as it is now). False when it is no longer there.
function settle(doc, from, kind, accept) {
  const text = textOf(doc), c = parseChanges(text).find(x => x.from === from && x.kind === kind);
  if (!c) { setStatus('that change is no longer there', 'err'); markChanges(); return false; }
  const d = decide(text, c, accept), at = lines(text);
  applying = true;
  try { doc.replaceRange(d.text, at.pos(d.from), at.pos(d.to), '+review'); } finally { applying = false; }
  closeCard(); markChanges(); listSoon();
  return true;
}

// ---------- the card at a change: opened by a click in it, as for comments ----------
function openCard(doc, c) {
  closeCard();
  const text = textOf(doc), at = lines(text), who = nameOf(c.id);
  const node = el('div', { className: 'rvCard chgCard', role: 'dialog', ariaLabel: 'Suggested change' },
    el('div', { className: 'rvCardHead' },
      el('span', { className: 'rvCardWho' }, avatar(who), el('b', {}, who), VERB[c.kind]),
      ...decisionButtons(accept => { settle(doc, c.from, c.kind, accept); cm.focus(); })),
    summary(text, c));
  node.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); closeCard(); cm.focus(); } };
  card = { node, doc, from: c.from };
  const start = at.pos(c.from), end = at.pos(c.to);
  cm.addWidget({ line: end.line, ch: start.line === end.line ? start.ch : 0 }, node, false);
}
function closeCard() { card?.node.remove(); card = null; }

cm.getWrapperElement().addEventListener('mouseup', e => {
  if (e.button !== 0 || e.target.closest('.rvCard, .CodeMirror-gutters')) return;
  setTimeout(() => {   // after CodeMirror has placed the cursor
    const doc = cm.getDoc(), cursor = doc.getCursor();
    if (doc.somethingSelected() || !state.current || !TEX.test(state.current)) return;
    if (doc.findMarksAt(cursor).some(m => m.className === 'cm-review')) return;   // the comment's card opens there
    const c = changeAt(doc, lines(textOf(doc)).index(cursor));
    if (c && !(card && card.doc === doc && card.from === c.from)) openCard(doc, c);
  }, 0);
});
cm.on('keydown', (_cm, e) => { if (e.key === 'Escape' && card) closeCard(); });
cm.on('cursorActivity', () => {
  if (!card) return;
  const doc = cm.getDoc(), c = card.doc === doc && changeAt(doc, lines(textOf(doc)).index(doc.getCursor()));
  if (!c || c.from !== card.from) closeCard();
});

// ---------- the Review panel's list ----------
// The texts of the .tex files with changes: open documents as they are, other files as saved (the project search
// finds which ones have any).
async function texts() {
  const out = new Map();
  if (!found) {
    const r = await api('/api/search?' + new URLSearchParams({ q: '\\\\(added|deleted|replaced)\\b', regex: 1, case: 1 }));
    found = r.ok && !r.truncated ? new Set(r.matches.map(m => m.path)) : 'all';
  }
  const paths = project.files.filter(p => TEX.test(p) && (found === 'all' || found.has(p) || app.docOf(p)));
  for (const p of paths) {
    const doc = app.docOf(p);
    if (doc) { out.set(p, textOf(doc)); continue; }
    if (!closed.has(p)) {
      const f = await api('/api/file?path=' + encodeURIComponent(p));
      closed.set(p, f.ok ? f.content.replace(/\r\n?/g, '\n') : '');
    }
    out.set(p, closed.get(p));
  }
  return out;
}

export function refreshChanges() {
  closed.clear(); found = null;
  return list();
}
const listSoon = debounce(() => list(), 400);

function list() {
  listing ??= (async () => {
    const all = await texts(), rows = [];
    authors = authorsOf(all.get(project.main) ?? (await mainText())?.text ?? '');   // teammates' names come with syncs
    count = 0;
    for (const [path, text] of all) {
      const changes = parseChanges(text);
      if (!changes.length) continue;
      count += changes.length;
      const at = lines(text);
      const allButton = (label, accept) => el('button', { className: 'link', onclick: e => confirmClick(e.currentTarget, `${label}?`, () => settleAll(path, accept)) }, label);
      rows.push(el('div', { className: 'gsec chgFile' }, el('span', {}, path), allButton('Accept all', true), allButton('Reject all', false)));
      for (const c of changes) {
        const who = nameOf(c.id);
        rows.push(el('article', { className: 'rvThread chg', dataset: { file: path, from: String(c.from) } },
          el('div', { className: 'rvHead' },
            el('span', { className: 'rvCardWho' }, avatar(who), el('b', { title: who }, who)),
            ...decisionButtons(accept => settleIn(path, c, accept))),
          el('div', { className: 'rvMeta' }, el('span', {}, VERB[c.kind]), el('span', { ariaHidden: 'true' }, '·'),
            el('button', { className: 'link rvWhere', title: `Show it in ${path}`, onclick: () => go(path, c) },
              `line ${at.pos(c.from).line + 1}`)),
          summary(text, c)));
      }
    }
    $('changesList').replaceChildren(...(rows.length ? [el('div', { className: 'chgHead' }, `Suggested changes (${count})`), ...rows] : []));
    app.reviewBadge?.();
  })().finally(() => { listing = null; });
  return listing;
}

// Open the file of a change and put the cursor in it.
async function go(path, c) {
  if (!(await app.openFile(path))) return null;
  const doc = cm.getDoc(), text = textOf(doc), now = parseChanges(text).find(x => x.from === c.from && x.kind === c.kind);
  if (!now) { setStatus(`that change is no longer in ${path}`, 'err'); list(); return null; }
  const at = lines(text);
  cm.setSelection(at.pos(now.from), at.pos(now.to));
  cm.scrollIntoView(at.pos(now.from), 80);
  return doc;
}

async function settleIn(path, c, accept) {
  const doc = await go(path, c);
  if (doc) settle(doc, c.from, c.kind, accept);
}

// Every change of a file, from the last one back (so earlier places stay where they are), as one undo step.
async function settleAll(path, accept) {
  if (!(await app.openFile(path))) return;
  const doc = cm.getDoc();
  applying = true;
  try {
    cm.operation(() => {
      for (let n = parseChanges(textOf(doc)).length; n > 0; n--) {
        const text = textOf(doc), last = parseChanges(text).pop(), d = decide(text, last, accept), at = lines(text);
        doc.replaceRange(d.text, at.pos(d.from), at.pos(d.to), '+review');
      }
    });
  } finally { applying = false; }
  closeCard(); markChanges(); list();
  setStatus(`${accept ? 'accepted' : 'rejected'} the changes in ${path}: save to keep this`, 'ok');
}

// Why suggesting mode would refuse to put `text` in place of doc's from..to, or null (also when it is off).
function suggestRefusal(doc, from, to, text) {
  const path = on && pathOf(doc);
  if (!path) return null;
  if (!TEX.test(path)) return `Suggesting mode marks changes in .tex files only: turn it off to edit ${path}`;
  const all = textOf(doc), at = lines(all);
  const plan = planEdit(all, at.index(from), at.index(to), text.replace(/\r\n?/g, '\n'), me, { preambleEnd: preambleEnd(all) });
  return plan.kind === 'refuse' ? plan.reason : null;
}

Object.assign(app, { refreshChanges, resumeSuggesting, markChanges, suggestRefusal, changeCount: () => count, suggesting: () => on });
