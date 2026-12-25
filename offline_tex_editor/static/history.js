// The History panel: every recorded version of the project's text files, newest first, with who changed what. Click
// an entry to see its changes over the editor (Shift+click another to see a range), hover a change to see who made it
// and when, restore a file or the whole project, and label versions.
// An entry of the list is a group of saves (the server's `id` is its first save, `last` its newest one). What is shown
// and restored is pinned to the saves it had when it was clicked, so a save made meanwhile never changes it.
import { $, el, icon, app, state, project, author, api, post, setStatus, cancelConfirm, confirmClick, debounce } from './util.js';
import { hueOf, dayLabel, timeLabel, fullTime, shortTime, sameDay, viewTitle, names, sourceLabel, describe, tipText, layout } from './historyfmt.js';
import { modeFor } from './editor.js';

let entries = [], people = [], more = false, labelsOnly = false, me = '', stale = true;
let elsewhere = false, off = false;   // the page shows another project than the open one; started with --no-history
let sel = null;       // { anchor, from, to }: entry ids, from the older to the newer; revs: the saves they had then
const opened = new Set();   // entries whose whole list of files is shown
let view = null;      // the changes shown: the server's reply, plus its layout
let cm = null, menu = null, loadSeq = 0, previewSeq = 0;

const isOpen = () => !$('historyView').hidden;
const paneShown = () => !$('historyPane').hidden;
const pos = id => entries.findIndex(e => e.id === id);   // entries are newest first
// el() sets properties; ARIA and role need attributes.
const attrs = (e, a) => { for (const [k, v] of Object.entries(a)) e.setAttribute(k, v); return e; };

// ---------- the list ----------

// Every request names the project the page shows: the server refuses it (409, reload) when another one is open now.
const get = (path, q) => api(`${path}?` + new URLSearchParams({ root: project.root, ...q }));
const send = (path, body) => post(path, { root: project.root, ...body });
function refused(r) {
  if (r.status !== 409 || !r.reload) return false;
  elsewhere = true; sel = null; closeHistory(); render();
  return true;
}

async function load(append = false) {
  const seq = ++loadSeq;
  const r = await get('/api/history', { limit: 100, ...(labelsOnly ? { labels: 1 } : {}),
                                        ...(append && entries.length ? { before: entries[entries.length - 1].id } : {}) });
  if (seq !== loadSeq || refused(r)) return;
  if (!r.ok) { $('histOut').textContent = r.error || 'the history could not be read'; $('histOut').className = 'err'; return; }
  $('histOut').textContent = ''; $('histOut').className = '';
  off = !!r.off;
  entries = off ? [] : append ? entries.concat(r.entries) : r.entries;
  people = r.authors || []; more = !!r.more; me = r.me || ''; stale = false;
  if (sel && (pos(sel.from) < 0 || pos(sel.to) < 0) && !append) { sel = null; closeHistory(); }
  renderWho(); render();
}

function personChip(name) {
  const h = hueOf(name, people);
  return el('span', { className: 'who', style: h === null ? '' : `--h: ${h}` }, name);
}

function render() {
  $('histWho').hidden = elsewhere || off;
  if (elsewhere || off) {
    $('histList').replaceChildren(el('p', { className: 'note histEmpty' }, ...(off
      ? ['The history is off: the editor was started with --no-history.']
      : ['This page shows another project than the one the editor has open now. ',
         el('button', { onclick: () => location.reload() }, 'Reload')])));
    return;
  }
  const rows = [];
  let lastDay = null;
  const [lo, hi] = sel ? [pos(sel.to), pos(sel.from)] : [-1, -1];
  entries.forEach((e, i) => {
    if (lastDay === null || !sameDay(lastDay, e.end)) rows.push(el('div', { className: 'hday' }, dayLabel(e.end)));
    lastDay = e.end;
    // Each file on a line of its own; past a few, "and 3 more" shows the rest.
    const what = describe(e, opened.has(e.id) ? Infinity : undefined).map(([verb, files, extra]) =>
      el('div', { className: 'heOp' + (files.length > 1 ? ' many' : '') }, verb + ' ',
        ...files.flatMap((f, n) => [n ? ' ' : '', el('span', { className: 'path' }, f)]),
        extra ? el('button', { className: 'link heAll', onclick: ev => { ev.stopPropagation(); opened.add(e.id); render(); } }, extra) : ''));
    const who = e.authors.length ? e.authors.map(personChip)
      : [el('span', { className: 'who anon' }, e.source === 'start' ? 'The project as it was' : sourceLabel(e.source) || '')];
    const restored = e.restored ? el('div', { className: 'heNote' }, `Restored to the version of ${shortTime(e.restored.time)}`) : null;
    const labels = e.labels.map(l => el('span', { className: 'hlabel', title: `${l.author ? l.author + ', ' : ''}${fullTime(l.time)}` },
      icon('tag'), l.name, attrs(el('button', { className: 'link', title: 'Delete this label',
        onclick: ev => { ev.stopPropagation(); unlabel(l); } }, icon('x')), { 'aria-label': `Delete the label ${l.name}` })));
    const row = el('div', { className: 'he' + (i >= lo && i <= hi && lo >= 0 ? (lo === hi || i === lo || i === hi ? ' on' : ' in') : ''),
                            tabIndex: 0, dataset: { id: e.id },
                            onclick: ev => pick(e.id, ev.shiftKey),
                            onkeydown: ev => {   // (not for the buttons in it: their own click)
                              if (ev.target === ev.currentTarget && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); pick(e.id, ev.shiftKey); } } },
      el('div', { className: 'heTop' }, el('span', { className: 'heTime', title: fullTime(e.end) }, timeLabel(e.end)),
        attrs(el('button', { className: 'icon heMenu', title: 'More',
                             onclick: ev => { ev.stopPropagation(); openMenu(e, ev.currentTarget); } }, icon('more')),
              { 'aria-label': 'More for this version', 'aria-haspopup': 'menu' })),
      el('div', { className: 'heWhat' }, ...what), restored, el('div', { className: 'heWho' }, ...who),
      labels.length ? el('div', { className: 'heLabels' }, ...labels) : null);
    rows.push(attrs(row, { role: 'button' }));
  });
  if (!entries.length) rows.push(el('p', { className: 'note histEmpty' }, labelsOnly
    ? 'No labels yet. Use ⋮ on a version to label it, for example "Submitted to the journal".'
    : 'No history yet. Every save is recorded here, with who made it.'));
  if (more) rows.push(el('button', { className: 'histMore', onclick: () => load(true) }, 'Show older versions'));
  $('histList').replaceChildren(...rows);
}

function renderWho() {
  const name = author.name || me;
  $('histWho').replaceChildren('Your edits are recorded as ', personChip(name), ' ',
    el('button', { className: 'link', onclick: editName }, 'Change'));
}
// The name written in the Review panel is the same one (unless it is being changed here).
$('reviewName').addEventListener('input', () => {
  author.name = $('reviewName').value;
  if (!$('histWho').querySelector('input')) renderWho();
});

function editName() {
  const input = attrs(el('input', { value: author.name || me, maxLength: 100, spellcheck: false }), { 'aria-label': 'Your name' });
  const done = keep => {
    if (keep) {
      author.name = input.value; $('reviewName').value = author.name;
      // As when it is changed in the Review panel: suggesting mode turns off until it is set up for the new name.
      $('reviewName').dispatchEvent(new Event('change'));
    }
    renderWho();
  };
  input.onkeydown = e => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); };
  $('histWho').replaceChildren(el('label', { className: 'field' }, 'Your name', input),
    el('div', { className: 'row' }, el('button', { className: 'primary', onclick: () => done(true) }, 'Save'),
       el('button', { onclick: () => done(false) }, 'Cancel')),
    el('p', { className: 'note' }, 'It also signs your review comments. Leave it empty to use your git user.name (or login name).'));
  input.focus(); input.select();
}

// ---------- the ⋮ menu: labels, comparing with now, restoring the project ----------

function closeMenu() { menu?.remove(); menu = null; document.removeEventListener('mousedown', outside, true); }
const outside = e => { if (menu && !menu.contains(e.target)) closeMenu(); };

function openMenu(entry, button) {
  closeMenu();
  const i = pos(entry.id);
  const item = (props, label) => attrs(el('button', props, label), { role: 'menuitem' });
  const restoreAll = item({ className: 'restoreAll', title: 'Every text file goes back to how it was then; files made since then go to the trash',
    onclick: () => confirmClick(restoreAll, 'Restore every file? Click again', () => { closeMenu(); restoreProject(entry); }) },
    'Restore all files to this version');
  menu = attrs(el('div', { className: 'histMenu' },
    item({ onclick: () => labelForm(entry) }, 'Label this version…'),
    i > 0 ? item({ title: 'Everything changed after this version, up to now',
      onclick: () => { closeMenu(); select(entries[i - 1].id, entries[i - 1].id, entries[0].id); } },
      'Compare with now') : null,
    restoreAll), { role: 'menu' });
  document.body.append(menu);
  const r = button.getBoundingClientRect();
  menu.style.top = Math.min(r.bottom + 4, innerHeight - menu.offsetHeight - 8) + 'px';
  menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.querySelector('button').focus();
  // Esc closes only the menu, not the changes view behind it too.
  menu.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); closeMenu(); button.focus(); } };
  document.addEventListener('mousedown', outside, true);
}

function labelForm(entry) {
  const input = attrs(el('input', { placeholder: 'For example: Submitted to ISSTA', maxLength: 200 }), { 'aria-label': 'Label' });
  const add = async () => {
    const name = input.value.trim(); if (!name) return input.focus();
    const r = await send('/api/history/label', { entry: entry.last, name });   // the version the list showed
    closeMenu();
    if (refused(r)) return;
    if (!r.ok) return setStatus('could not add the label: ' + r.error, 'err');
    setStatus(`labelled the version "${name}"`, 'ok');
    load();
  };
  input.onkeydown = e => { if (e.key === 'Enter') add(); if (e.key === 'Escape') closeMenu(); };
  menu.replaceChildren(input, el('div', { className: 'row' }, el('button', { className: 'primary', onclick: add }, 'Add label'),
    el('button', { onclick: closeMenu }, 'Cancel')));
  input.focus();
}

async function unlabel(label) {
  const r = await send('/api/history/unlabel', { id: label.id });
  if (refused(r)) return;
  if (!r.ok) return setStatus('could not delete the label: ' + r.error, 'err');
  setStatus(`deleted the label "${label.name}"`, 'ok');
  load();
}

// ---------- the changes over the editor ----------

function pick(id, extend) {
  if (extend && sel) {
    const a = pos(sel.anchor), b = pos(id);
    select(sel.anchor, entries[Math.max(a, b)].id, entries[Math.min(a, b)].id);
  } else select(id, id, id);
}
function select(anchor, from, to) {
  sel = { anchor, from, to, revs: { from: entries[pos(from)].id, to: entries[pos(to)].last } };
  render(); show();
}

function editorFor() {
  if (cm) return cm;
  cm = CodeMirror.fromTextArea($('hvText'), { readOnly: true, lineNumbers: true, lineWrapping: true, mode: 'stex' });
  const wrap = cm.getWrapperElement();
  wrap.addEventListener('mouseover', e => tip(e.target.closest('.hx-add, .hx-del')));
  wrap.addEventListener('mouseleave', () => tip(null));
  cm.on('scroll', debounce(moreButtons, 60));
  return cm;
}

// Show the changes of the selected entries in one file (by default the one being edited, else the first one).
async function show(path) {
  if (!sel) return;
  // The button is reused across versions and files. A confirmation belongs only to the visible preview.
  const seq = ++previewSeq;
  cancelConfirm($('hvRestore'));
  $('hvRestore').hidden = true;
  const shown = sel, { from, to } = sel.revs, want = path || view?.path || state.current;
  const q = p => get('/api/history/changes', { from, to, ...(p ? { path: p } : {}) });
  let r = await q(want);
  if (r.ok && !r.path && want) r = await q(null);   // that file did not change here: show the first one that did
  if (seq !== previewSeq || sel !== shown || refused(r)) return;
  if (!r.ok) return setStatus('cannot show that version: ' + r.error, 'err');
  view = { ...r, from, to, ...layout(r.runs) };
  open();
  const ed = editorFor();
  const newer = entries[pos(sel.to)];
  const single = sel.from === sel.to;
  $('hvTitle').textContent = viewTitle(single ? null : r.start, r.end);
  $('hvTitle').title = single ? fullTime(r.end) : `${fullTime(r.start)} – ${fullTime(r.end)}`;
  $('hvFile').replaceChildren(...r.files.map(f => el('option', { value: f.path, selected: f.path === r.path },
    f.path + (f.op === 'renamed' ? ` (renamed from ${f.from})` : f.op === 'edited' ? '' : ` (${f.op})`))));
  $('hvFile').hidden = !r.files.length;
  const start = newer?.source === 'start' && single;
  $('hvCount').textContent = !r.path ? 'No text files changed here' : start ? 'The project when its history started'
    : r.changes ? `${r.changes} change${r.changes === 1 ? '' : 's'} in ${r.path}` : `No changes left in ${r.path}`;
  const deleted = r.path && !r.exists;
  $('hvRestore').hidden = !r.restore;
  $('hvRestore').textContent = deleted ? 'Restore this file' : 'Restore this version';
  $('hvRestore').title = deleted ? `Bring ${r.path} back as it was before it was deleted` : `Make ${r.path} as it is shown here (your current version stays in the history)`;
  $('hvOpen').hidden = !r.path || !r.exists || !app.project.files.includes(r.path);
  $('hvNote').hidden = !deleted;
  $('hvNote').textContent = deleted ? `${r.path} was deleted.` : '';
  ed.setOption('mode', r.path ? modeFor(r.path) : 'text/plain');
  ed.setValue(view.text);
  ed.operation(() => view.marks.forEach(m => {
    const step = r.steps[m.step], h = step?.authors.length ? hueOf(step.authors[0], people) : null;
    ed.markText(ed.posFromIndex(m.from), ed.posFromIndex(m.to), { className: `hx-${m.kind}${h === null ? ' hx-anon' : ''}`,
      css: h === null ? '' : `--h: ${h}`, attributes: { 'data-step': String(m.step) } });
  }));
  ed.refresh();
  const first = view.groups[0];
  if (first) ed.scrollIntoView(ed.posFromIndex(first.from), ed.getScrollInfo().clientHeight / 3);
  else ed.scrollTo(0, 0);
  moreButtons();
}

function open() {
  if (!isOpen()) { app.closeDiff?.(); app.closePreview?.(); }
  app.showEditor?.();
  $('historyView').hidden = false;
}

export function closeHistory() {
  ++previewSeq;
  cancelConfirm($('hvRestore'));
  if (!isOpen()) return;
  $('historyView').hidden = true; tip(null); view = null;
  app.cm.refresh();
}

// The hover note on a change: who made it and when.
function tip(span) {
  const t = $('hvTip');
  const step = span && view?.steps[+span.getAttribute('data-step')];
  if (!step) { t.hidden = true; return; }
  const h = step.authors.length ? hueOf(step.authors[0], people) : null;
  t.textContent = tipText(span.classList.contains('hx-add') ? 'add' : 'del', step);
  t.className = h === null ? 'anon' : ''; t.style.cssText = h === null ? '' : `--h: ${h}`;
  t.hidden = false;
  const box = $('historyView').getBoundingClientRect(), r = span.getBoundingClientRect();
  const left = Math.max(4, Math.min(r.left - box.left, box.width - t.offsetWidth - 4));
  const above = r.top - box.top - t.offsetHeight - 6;
  t.style.left = left + 'px';
  t.style.top = (above > 36 ? above : r.bottom - box.top + 6) + 'px';
}

// "N more changes above / below", and jumping to the next one.
function groupTops() { return view ? view.groups.map(g => cm.charCoords(cm.posFromIndex(g.from), 'local').top) : []; }
function moreButtons() {
  if (!view || !cm) { $('hvAbove').hidden = $('hvBelow').hidden = true; return; }
  const s = cm.getScrollInfo(), tops = groupTops();
  const above = tops.filter(y => y < s.top - 2).length, below = tops.filter(y => y > s.top + s.clientHeight - 18).length;
  $('hvAbove').hidden = !above; $('hvBelow').hidden = !below;
  $('hvAbove').textContent = `↑ ${above} more change${above === 1 ? '' : 's'} above`;
  $('hvBelow').textContent = `↓ ${below} more change${below === 1 ? '' : 's'} below`;
}
function jump(dir) {
  const s = cm.getScrollInfo(), tops = groupTops();
  const i = dir > 0 ? tops.findIndex(t => t > s.top + s.clientHeight - 18) : tops.findLastIndex(t => t < s.top - 2);
  if (i < 0) return;
  // Lines not drawn yet have estimated heights: bring the change into view first, then measure it to centre it.
  const at = cm.posFromIndex(view.groups[i].from);
  cm.scrollIntoView(at);
  cm.scrollTo(null, Math.max(0, cm.charCoords(at, 'local').top - s.clientHeight / 3));
  moreButtons();
}

// ---------- restoring ----------

async function restoreFile() {
  if (!view?.restore) return;
  const path = view.path, { time: when, ...point } = view.restore;
  if (app.isDirty(path) && !(await app.save(path, { compile: false }))) return;   // keep unsaved edits in the history too
  const r = await send('/api/history/restore', { path, ...point });
  if (refused(r)) return;
  if (!r.ok) return setStatus(`could not restore ${path}: ${r.error}`, 'err');
  if (r.created) await app.loadFiles();
  closeHistory(); $('histList').scrollTop = 0; load();   // the new entry is at the top
  if (app.docOf(path)) await app.reloadFromDisk(path);
  await app.openFile(path);
  setStatus(r.changed ? `restored ${path}${when ? ' to the version of ' + shortTime(when) : ''}` : `${path} is already like that`, 'ok');
  app.filesChanged?.();
  if (r.changed && $('auto').checked) app.compile();
}

async function restoreProject(entry) {
  if (!(await app.saveAll())) return setStatus('not restored: an open file could not be saved', 'err');
  const r = await send('/api/history/restore-project', { entry: entry.last });   // the version the list showed
  if (refused(r)) return;
  if (!r.ok) return setStatus('could not restore the project: ' + r.error, 'err');
  closeHistory(); $('histList').scrollTop = 0; load();   // the new entry is at the top
  r.deleted.forEach(p => app.dropDoc(p));
  await app.loadFiles(); await app.reloadClean();
  const n = r.changed.length + r.created.length + r.deleted.length;
  setStatus(n ? `restored ${n} file${n === 1 ? '' : 's'} to the version of ${shortTime(entry.end)}` + (r.kept.length ? `; kept ${r.kept.join(', ')}` : '')
    : 'every file is already like that', r.kept.length ? 'err' : 'ok', r.kept.length ? `Kept as they are: ${r.kept.join(', ')}` : undefined);
  app.filesChanged?.();
  if (n && $('auto').checked) app.compile();
}

// ---------- wiring ----------

export const historyOpen = () => load();   // also notices files changed outside the editor
// After a save, a sync or a pull: the list is read again when it is on screen, else the next time it is shown. The
// changes on screen stay as they are: they show the saves that were picked.
export const historySoon = debounce(() => {
  stale = true;
  if (paneShown()) load();
}, 400);

$('histRefresh').onclick = () => load();
$('histAll').onclick = () => { labelsOnly = false; $('histAll').classList.add('on'); $('histLabels').classList.remove('on');
  $('histAll').setAttribute('aria-selected', 'true'); $('histLabels').setAttribute('aria-selected', 'false'); load(); };
$('histLabels').onclick = () => { labelsOnly = true; $('histLabels').classList.add('on'); $('histAll').classList.remove('on');
  $('histLabels').setAttribute('aria-selected', 'true'); $('histAll').setAttribute('aria-selected', 'false'); load(); };
$('hvClose').onclick = closeHistory;
$('hvFile').onchange = () => show($('hvFile').value);
$('hvOpen').onclick = () => { const p = view?.path; closeHistory(); if (p) app.openFile(p); };
$('hvRestore').onclick = () => confirmClick($('hvRestore'), 'Restore? Click again', restoreFile);
$('hvAbove').onclick = () => jump(-1);
$('hvBelow').onclick = () => jump(1);
window.addEventListener('resize', debounce(moreButtons, 100));

Object.assign(app, { historyOpen, historySoon, closeHistory, isHistoryOpen: isOpen });
