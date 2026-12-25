// Review comments: threads of comments on parts of the sources, kept in the project's .comments/ folder (see
// comments.py). The Review panel lists them; the commented text is underlined in the editor and found again after
// edits (anchor.js). Teammates' comments arrive with a WebDAV sync or a git pull.
import { $, el, icon, app, state, project, store, api, post, setStatus, confirmClick, debounce } from './util.js';
import { makeAnchor, findAnchor, posOf } from './anchor.js';
import { sourceRange, textLine } from './pdfanchor.js';

const cm = app.cm;
let threads = [], gitName = '', draft = null, focused = null, stale = false, refreshing = null;
let inline = null;              // { id, node }: the thread's card open at its text in the editor
let lastPlaces = new Map();      // thread id -> {line} or null, from the last render
const GUTTER = 'cm-review-gutter';
const marks = new Map();       // thread id -> { doc, mark, key }: the underline of an open thread in an open document
const watched = new WeakSet(); // documents whose reloads from disk put the underlines back
const saved = new Map();       // path -> text (\n line breaks) of a file with threads that is not open, until the next refresh
// thread id -> a reply typed but not sent yet. The panel and the card are drawn again after edits, syncs and tab
// switches, so the text lives here rather than in their text boxes.
const unsent = new Map();

// Comments compare texts with \n line breaks, whatever the file uses, so everyone finds the same places.
const textOf = doc => doc.getValue('\n');
const indexOf = (doc, pos) => doc.getRange({ line: 0, ch: 0 }, pos, '\n').length;
const keyOf = t => JSON.stringify(t.anchor);
const myName = () => (store.get('reviewName', '') || gitName).trim();
// "Dec 11, 6:43 PM", with the year only when it is not this year (the panel is narrow).
const when = iso => {
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
                                       ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
};
const short = s => s.length > 160 ? s.slice(0, 160) + '…' : s;
const note = text => { $('reviewNote').textContent = text || ''; };

// A round badge with the first letter of a name, in a colour that is always the same for that name.
export function avatar(name) {
  const hue = [...name].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 360, 7);
  return el('span', { className: 'rvAvatar', ariaHidden: 'true', style: `--h:${hue}` }, ([...name.trim()][0] || '?').toUpperCase());
}

// An icon button that asks for a second click before it deletes (it has no text for confirmClick to change).
function armClick(button, action) {
  if (button.classList.contains('armed')) { button.classList.remove('armed'); action(); return; }
  button.classList.add('armed'); button.title = 'Click again to delete';
  setTimeout(() => { button.classList.remove('armed'); button.title = button.dataset.title; }, 4000);
}

// ---------- the server ----------
export function refreshComments() {
  refreshing ??= (async () => {
    const r = await api('/api/comments');
    if (r.ok) {
      stale = r.root !== project.root;   // opened elsewhere: this page shows another project
      if (!stale) { threads = r.threads; gitName = r.author || ''; saved.clear(); }
      markAll(); await render();
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

async function send(path, body) {
  const r = await post(path, { root: project.root, ...body });
  if (r.ok) { note(''); return r; }
  if (r.status === 409 && r.reload) { stale = true; render(); }
  else note(r.error || 'The comment could not be saved.');
  return null;
}

function replace(t) {
  const i = threads.findIndex(x => x.id === t.id);
  if (i < 0) threads.push(t); else threads[i] = t;
  markAll(); render();
}

// ---------- underlines in the editor ----------
function watch(doc) {
  if (watched.has(doc)) return;
  watched.add(doc);
  // Loading the file again from disk (after a git pull, or a change by another program) drops every mark.
  doc.on('change', (_doc, change) => { if (change.origin === 'setValue') queueMicrotask(markAll); });
}

function markAll() {
  const keep = new Set();
  for (const t of threads) {
    const doc = !t.resolved && app.docOf(t.file);
    if (!doc) continue;
    watch(doc);
    const old = marks.get(t.id);
    if (old && old.doc === doc && old.key === keyOf(t) && old.mark.find()) { keep.add(t.id); continue; }
    old?.mark.clear();
    const text = textOf(doc), at = findAnchor(text, t.anchor);
    if (!at || at.from === at.to) { marks.delete(t.id); continue; }
    marks.set(t.id, { doc, key: keyOf(t), mark: doc.markText(posOf(text, at.from), posOf(text, at.to), { className: 'cm-review' }) });
    keep.add(t.id);
  }
  for (const [id, m] of marks) if (!keep.has(id)) { m.mark.clear(); marks.delete(id); }
  showFocus(); updateGutter(); updateInline();
}

// ---------- the gutter: an icon on each line where an open thread starts ----------
cm.setOption('gutters', ['CodeMirror-linenumbers', GUTTER]);
function updateGutter() {
  const doc = cm.getDoc(), lines = new Map();
  for (const [id, m] of marks) {
    const pos = m.doc === doc && m.mark.find();
    if (pos && !lines.has(pos.from.line)) lines.set(pos.from.line, id);
  }
  cm.clearGutter(GUTTER);
  for (const [line, id] of lines)
    cm.setGutterMarker(line, GUTTER, el('div', { className: 'rvGutter', title: 'Comments: click to open', dataset: { thread: id } }, icon('comment')));
}
cm.on('gutterClick', (_cm, line, gutter) => {
  if (gutter !== GUTTER) return;
  const doc = cm.getDoc(), hit = [...marks].find(([, m]) => m.doc === doc && m.mark.find()?.from.line === line);
  if (hit) openInline(hit[0]);
});

// Where a comment made on the PDF was made. On the whole line: the words selected there are not in the source as
// written, so they are quoted, as the underline in the source covers the whole line.
const pdfMeta = t => t.pdf && el('div', { className: 'rvMeta' }, t.pdf.whole_line
  ? `From the PDF, page ${t.pdf.page}, on the whole line: “${short(t.pdf.text)}”` : `From the PDF, page ${t.pdf.page}`);

// ---------- the thread's card at its text, as in Overleaf: opened by a click, never by typing ----------
function openInline(id) {
  closeInline();
  inline = { id, node: el('div', { className: 'rvCard', role: 'dialog', ariaLabel: 'Comments on this text' }) };
  focusThread(id);
  updateInline(true);
}
function closeInline() { inline?.node.remove(); inline = null; }
function updateInline(scroll = false) {
  if (!inline) return;
  const t = threads.find(x => x.id === inline.id), m = marks.get(inline.id), pos = m?.doc === cm.getDoc() && m.mark.find();
  if (!t || t.resolved || !pos) { closeInline(); return; }
  const node = inline.node, typing = typingIn(node);
  node.replaceChildren(
    el('div', { className: 'rvCardHead' }, el('span', { className: 'rvCardWho' }, avatar(t.comments[0].author),
        el('b', {}, t.comments[0].author), el('time', { dateTime: t.comments[0].time }, when(t.comments[0].time))),
      resolveButton(t),
      el('button', { className: 'rvIcon', title: 'Close (Esc)', ariaLabel: 'Close', onclick: () => { closeInline(); cm.focus(); } }, icon('x'))),
    pdfMeta(t),
    el('div', { className: 'rvText' }, t.comments[0].text),
    ...t.comments.slice(1).map(c => commentRow(c)),
    replyBox(t));
  node.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); closeInline(); cm.focus(); } };
  keepTyping(node, typing);   // also after a reply, so Escape still closes the card
  const at = { line: pos.to.line, ch: pos.from.line === pos.to.line ? pos.from.ch : 0 };
  if (!node.parentNode || scroll) cm.addWidget(at, node, scroll);
}
// A click in commented text opens its card; moving the cursor out of the text, or to another file, closes it.
// Mouse-up, not click: picking out the thread redraws the line under the pointer, and then no click follows.
cm.getWrapperElement().addEventListener('mouseup', e => {
  if (e.button !== 0 || e.target.closest('.rvCard, .CodeMirror-gutters')) return;
  setTimeout(() => {   // after CodeMirror has placed the cursor
    const doc = cm.getDoc();
    if (doc.somethingSelected()) return;
    const here = doc.findMarksAt(doc.getCursor());
    const hit = [...marks].find(([, m]) => m.doc === doc && here.includes(m.mark));
    if (hit && hit[0] !== inline?.id) openInline(hit[0]);
  }, 0);
});
cm.on('keydown', (_cm, e) => { if (e.key === 'Escape' && inline) closeInline(); });
cm.on('swapDoc', () => { closeInline(); queueMicrotask(updateGutter); });

// The thread at the cursor is picked out in the panel only: marking it in the editor would redraw the line under the
// pointer in the middle of a click, which CodeMirror can take for a selection.
function showFocus() {
  document.querySelectorAll('#reviewList .rvThread').forEach(e => e.classList.toggle('on', e.dataset.thread === focused));
}

function focusThread(id, scroll = true) {
  focused = id; showFocus();
  const card = document.querySelector(`#reviewList .rvThread[data-thread="${CSS.escape(id || '')}"]`);
  if (card && scroll && !$('reviewPane').hidden) card.scrollIntoView({ block: 'nearest' });
}

// The cursor in commented text shows its thread in the panel; out of it, no thread is picked out.
cm.on('cursorActivity', () => {
  const doc = cm.getDoc(), here = doc.findMarksAt(doc.getCursor());
  const hit = [...marks].find(([, m]) => m.doc === doc && here.includes(m.mark));
  if (inline && hit?.[0] !== inline.id) closeInline();
  if (hit ? hit[0] !== focused : focused && marks.get(focused)?.doc === doc) focusThread(hit ? hit[0] : null);
});

// After a save: a thread whose stored anchor no longer finds its underlined text gets the new place, so the anchor
// follows edits from then on (for teammates too).
export async function reviewSaved(path) {
  const doc = app.docOf(path);
  if (!doc) return;
  const text = textOf(doc);
  for (const t of threads.filter(x => x.file === path)) {
    const m = marks.get(t.id), pos = m?.doc === doc && m.mark.find();
    if (!pos) continue;
    const from = indexOf(doc, pos.from), to = indexOf(doc, pos.to), at = findAnchor(text, t.anchor);
    if (from === to || (at && at.from === from && at.to === to)) continue;
    const r = await send('/api/comments/anchor', { thread: t.id, anchor: makeAnchor(text, from, to), author: myName() || 'someone' });
    if (r) { m.key = keyOf(r); replace(r); }
  }
}

// ---------- adding a comment ----------
export function startComment() {
  const path = state.current;
  if (!path || stale) return;
  const doc = cm.getDoc();
  let from = doc.getCursor('from'), to = doc.getCursor('to');
  if (from.line === to.line && from.ch === to.ch) { from = { line: from.line, ch: 0 }; to = { line: from.line, ch: doc.getLine(from.line).length }; }
  beginDraft(path, doc, from, to);
}

// A comment to write on doc's text from..to; `pdf` ({page, text}) when it was selected in the PDF.
function beginDraft(path, doc, from, to, pdf = null) {
  if (!doc.getRange(from, to).trim()) { setStatus('select the text to comment on', 'err'); return; }
  cancelDraft();
  draft = { path, doc, pdf, mark: doc.markText(from, to, { className: 'cm-review-draft' }) };
  app.showTab('review');
  renderDraft();
  render();
  $('reviewText').focus();
}

// ---------- comments made on the PDF ----------
// Selecting text in the PDF shows a Comment button; SyncTeX gives the source line where the selection starts, and its
// words are found in the source around that line (pdfanchor.js), or the whole line is used.
const pdfButton = el('button', { id: 'pdfComment', className: 'primary', hidden: true, title: 'Comment on the selected text' },
  icon('comment'), 'Comment');
$('pdfWrap').append(pdfButton);
const hidePdfButton = () => { pdfButton.hidden = true; };

function pdfSelection() {
  const sel = getSelection();
  if (!sel.rangeCount || sel.isCollapsed || !sel.toString().trim()) return null;
  const range = sel.getRangeAt(0), start = range.startContainer.parentElement?.closest('#pdf .page');
  return start && $('pdf').contains(range.endContainer) ? { range, page: start, text: sel.toString() } : null;
}

$('pdf').addEventListener('mouseup', () => setTimeout(() => {
  const s = pdfSelection();
  if (!s || stale) return hidePdfButton();
  const rects = [...s.range.getClientRects()].filter(r => r.width), last = rects[rects.length - 1], wrap = $('pdfWrap');
  if (!last) return hidePdfButton();
  const box = wrap.getBoundingClientRect();
  pdfButton.style.left = `${Math.min(last.right - box.left + wrap.scrollLeft + 4, wrap.scrollWidth - 110)}px`;
  pdfButton.style.top = `${last.bottom - box.top + wrap.scrollTop + 4}px`;
  pdfButton.hidden = false;
}, 0));
$('pdfWrap').addEventListener('mousedown', e => { if (e.target !== pdfButton && !pdfButton.contains(e.target)) hidePdfButton(); });
pdfButton.addEventListener('mousedown', e => e.preventDefault());   // keep the selection

pdfButton.onclick = async () => {
  const s = pdfSelection(), pages = app.pdfPages?.();
  hidePdfButton();
  if (!s || !pages) return;
  const i = +s.page.dataset.page, scale = pages.scales[i - 1], at = s.page.getBoundingClientRect();
  const first = [...s.range.getClientRects()].find(r => r.width);
  const x = (first.left + 1 - at.left) / scale, y = (first.top + first.height / 2 - at.top) / scale;
  const r = await api(`/api/synctex/edit?page=${i}&x=${x.toFixed(1)}&y=${y.toFixed(1)}`);
  if (!r.ok || !r.path) { setStatus(r.error || 'no source for that text in the PDF (compile again?)', 'err'); return; }
  if (!(await app.openFile(r.path, r.line))) return;
  const doc = cm.getDoc(), text = textOf(doc), found = sourceRange(text, r.line, s.text);
  // The words are not in the source as such (math, a macro, the date of \maketitle): the whole line, said so.
  const line = found ? 0 : textLine(text, Math.min(r.line, doc.lineCount()));
  if (!found && !line) { setStatus('no source text for that place in the PDF (compile again?)', 'err'); return; }
  const [from, to] = found ? [posOf(text, found.from), posOf(text, found.to)]
                           : [{ line: line - 1, ch: 0 }, { line: line - 1, ch: doc.getLine(line - 1).length }];
  beginDraft(r.path, doc, from, to, { page: i, text: s.text.replace(/\s+/g, ' ').trim().slice(0, 2000),
                                      ...(found ? {} : { whole_line: true }) });
};


// Comments and replies typed but not sent, for Quit, which keeps the editor running for them: "a reply in main.tex".
// A reply counts only while its thread is still there to send it to.
function unsentComments() {
  const out = [];
  if (draft && $('reviewText')?.value.trim()) out.push(`a comment on ${draft.path}`);
  for (const [id, text] of unsent) {
    const t = threads.find(x => x.id === id);
    if (t && text.trim()) out.push(`a reply in ${t.file}`);
  }
  return [...new Set(out)];
}

function cancelDraft() {
  if (!draft) return;
  draft.mark.clear(); draft = null;
  $('reviewDraft').hidden = true;
  render();
}

function renderDraft() {
  const pos = draft.mark.find();
  $('reviewDraft').replaceChildren(...[   // without the parts that do not apply: a null would be shown as text
    el('div', { className: 'rvWhere' }, `${draft.path}:${pos ? pos.from.line + 1 : '?'}`),
    draft.pdf ? el('div', { className: 'rvMeta' }, `From the PDF, page ${draft.pdf.page}: “${short(draft.pdf.text)}”`) : null,
    draft.pdf?.whole_line ? el('div', { className: 'rvNote' }, 'These words are not in the source as written (math, a ' +
      'macro or generated text, say), so the comment will be on the whole line below. To comment on just some ' +
      'words, select them in the source instead.') : null,
    el('blockquote', {}, short(pos ? draft.doc.getRange(pos.from, pos.to, '\n') : '')),
    el('textarea', { id: 'reviewText', rows: 3, placeholder: 'Your comment (Ctrl/Cmd+Enter to send)',
                     onkeydown: e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submitDraft(); }
                                       else if (e.key === 'Escape') { e.preventDefault(); cancelDraft(); cm.focus(); } } }),
    el('div', { className: 'rvActions' }, el('button', { className: 'primary', onclick: submitDraft }, 'Comment'),
      el('button', { onclick: () => { cancelDraft(); cm.focus(); } }, 'Cancel'))].filter(Boolean));
  $('reviewDraft').hidden = false;
}

async function submitDraft() {
  const text = $('reviewText').value, name = myName();
  if (!name) { note('Write your name first: it goes with your comments.'); $('reviewName').focus(); return; }
  if (!text.trim()) { $('reviewText').focus(); return; }
  const pos = draft.mark.find();
  if (!pos || app.docOf(draft.path) !== draft.doc) { cancelDraft(); note('The text to comment on is gone: select it again.'); return; }
  const full = textOf(draft.doc);
  const anchor = makeAnchor(full, indexOf(draft.doc, pos.from), indexOf(draft.doc, pos.to));
  const r = await send('/api/comments/new', { file: draft.path, anchor, text, author: name,
                                              ...(draft.pdf ? { origin: 'pdf', pdf: draft.pdf } : {}) });
  if (!r) return;
  cancelDraft(); focused = r.id; replace(r);
}

// ---------- the panel ----------
// Where each thread is now, {line}, or null when its text is gone: from the open document, else the saved file.
async function places() {
  const out = new Map();
  for (const t of threads) {
    const pos = marks.get(t.id)?.mark.find();
    if (pos) { out.set(t.id, { line: pos.from.line + 1 }); continue; }
    const doc = app.docOf(t.file);
    let text = doc ? textOf(doc) : saved.get(t.file);
    if (text === undefined) {
      const f = await api('/api/file?path=' + encodeURIComponent(t.file));
      text = f.ok ? f.content.replace(/\r\n?/g, '\n') : null;
      saved.set(t.file, text);
    }
    const at = text === null ? null : findAnchor(text, t.anchor);
    out.set(t.id, at ? { line: posOf(text, at.from).line + 1 } : null);
  }
  return out;
}

async function go(t) {
  if (!(await app.openFile(t.file))) return;
  markAll();
  let pos = marks.get(t.id)?.mark.find();
  if (!pos) {   // a resolved thread has no underline
    const doc = cm.getDoc(), text = textOf(doc), at = findAnchor(text, t.anchor);
    pos = at && { from: posOf(text, at.from), to: posOf(text, at.to) };
  }
  if (pos) { cm.setSelection(pos.from, pos.to); cm.scrollIntoView(pos.from, 80); }
  else setStatus(`the commented text is no longer in ${t.file}`, 'err');
  focusThread(t.id, false);
}

// ---------- pieces shared by the panel's cards and the card at the text ----------
async function setResolved(t, resolved) {
  const r = await send('/api/comments/status', { thread: t.id, resolved, author: myName() || 'someone' });
  if (r) replace(r);
}

function resolveButton(t) {
  const label = t.resolved ? 'Reopen' : 'Resolve';
  return el('button', { className: 'rvIcon' + (t.resolved ? ' done' : ''), title: label, ariaLabel: label,
                        onclick: () => setResolved(t, !t.resolved) }, icon('check'));
}

function commentRow(c, onDelete) {
  return el('div', { className: 'rvComment' },
    el('div', { className: 'rvMeta' }, avatar(c.author), el('b', {}, c.author), el('time', { dateTime: c.time }, when(c.time)),
      onDelete ? el('button', { className: 'link', title: 'Delete this comment', onclick: e => onDelete(e.currentTarget) }, icon('x')) : null),
    el('div', { className: 'rvText' }, c.text));
}

// Both reply boxes can be visible for one thread. Keep the other one current without moving the typing cursor.
function setReply(id, value) {
  if (value) unsent.set(id, value); else unsent.delete(id);
  for (const box of document.querySelectorAll(`textarea[data-thread="${CSS.escape(id)}"]`))
    if (box.value !== value) box.value = value;
}

function replyBox(t) {
  const reply = el('textarea', { rows: 1, placeholder: 'Reply', ariaLabel: 'Reply', value: unsent.get(t.id) || '',
                                 dataset: { thread: t.id },
                                 oninput: () => setReply(t.id, reply.value),
                                 onkeydown: e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send_(); } } });
  const send_ = async () => {
    if (!reply.value.trim()) return;
    if (!myName()) { note('Write your name first: it goes with your comments.'); app.showTab('review'); $('reviewName').focus(); return; }
    const text = reply.value;
    const r = await send('/api/comments/reply', { thread: t.id, text, author: myName() });
    if (r) {
      if (unsent.get(t.id) === text) setReply(t.id, '');   // keep edits made while sending
      focused = t.id; replace(r);
    }
  };
  return el('div', { className: 'rvActions' }, reply, el('button', { onclick: send_ }, 'Reply'));
}

// The reply box being typed in (or whose Reply button was pressed) inside node, to give it the focus again once node
// is drawn again.
function typingIn(node) {
  const a = document.activeElement, box = node.contains(a) && a.closest('.rvActions')?.querySelector('textarea');
  return box ? { thread: box.dataset.thread, from: box.selectionStart, to: box.selectionEnd, inBox: a === box } : null;
}
function keepTyping(node, typing) {
  const box = typing && node.querySelector(`textarea[data-thread="${CSS.escape(typing.thread)}"]`);
  if (!box) return;
  box.focus();
  if (typing.inBox) box.setSelectionRange(typing.from, typing.to);
}

function threadCard(t, where) {
  const del = (comment, button) => confirmClick(button, 'Delete?', async () => {
    const r = await send('/api/comments/delete', { thread: t.id, comment });
    if (r) refreshComments();
  });
  const bin = el('button', { className: 'rvIcon', title: 'Delete the thread', ariaLabel: 'Delete the thread',
                             dataset: { title: 'Delete the thread' } }, icon('trash'));
  bin.onclick = () => armClick(bin, async () => { if (await send('/api/comments/delete', { thread: t.id })) refreshComments(); });
  return el('article', { className: 'rvThread' + (t.resolved ? ' resolved' : '') + (t.id === focused ? ' on' : ''),
                         dataset: { thread: t.id } },
    el('div', { className: 'rvHead' },
      el('button', { className: 'link rvWhere', title: 'Show it in the source', onclick: () => go(t) },
        where ? `${t.file}:${where.line}` : `${t.file}: the commented text was changed or removed`),
      resolveButton(t), bin),
    pdfMeta(t),
    el('blockquote', {}, short(t.anchor.quote)),
    ...t.comments.map(c => commentRow(c, button => del(c.id, button))),
    t.resolved ? el('div', { className: 'rvMeta' }, `Resolved by ${t.resolved_by}, ${when(t.resolved_at)}`) : null,
    replyBox(t));
}

// The Review tab's count: open threads and suggested changes.
function badge() {
  const n = threads.filter(t => !t.resolved).length + (app.changeCount?.() || 0);
  $('reviewBadge').textContent = n ? String(n) : '';
}

async function render() {
  badge();
  $('reviewName').placeholder = gitName || 'Your name';
  $('reviewAdd').disabled = stale;
  if (stale) {
    $('reviewList').replaceChildren(el('div', { className: 'note rvEmpty' }, 'This page shows another project than the one the editor has open now. ',
      el('button', { onclick: () => location.reload() }, 'Reload')));
    return;
  }
  const show = $('reviewFilter').value, at = await places();
  lastPlaces = at; markPdf();
  const shown = threads.filter(t => show === 'all' || (show === 'resolved') === t.resolved);
  const placed = shown.filter(t => at.get(t.id)), gone = shown.filter(t => !at.get(t.id));
  placed.sort((a, b) => a.file.localeCompare(b.file) || at.get(a.id).line - at.get(b.id).line);
  const rows = [];
  let file = null;
  for (const t of placed) {
    if (t.file !== file) { file = t.file; rows.push(el('div', { className: 'gsec' }, file)); }
    rows.push(threadCard(t, at.get(t.id)));
  }
  if (gone.length) rows.push(el('div', { className: 'gsec' }, 'Text changed or removed'), ...gone.map(t => threadCard(t, null)));
  if (!rows.length && !draft) rows.push(el('div', { className: 'note rvEmpty' }, threads.length
    ? `No ${show === 'resolved' ? 'resolved' : 'open'} comments.`
    : 'No comments yet. Select text and press Ctrl/Cmd+Alt+M, or use the button above, to comment on it.'));
  const list = $('reviewList'), typing = typingIn(list);
  list.replaceChildren(...rows);
  keepTyping(list, typing);
}

// While typing, the panel's line numbers follow (the underlines follow at once).
cm.on('changes', debounce(() => {
  if (!$('reviewPane').hidden && threads.some(t => t.file === state.current)) render();
}, 400));

// ---------- open threads marked in the PDF margin ----------
// SyncTeX gives each thread's place in the PDF; a marker beside it opens the thread at its text.
const pdfSpots = new Map();   // "file:line" -> {page, y} or null, for the PDF on screen
let marking = 0;
async function markPdf() {
  const run = ++marking, pages = app.pdfPages?.();
  document.querySelectorAll('#pdf .rvPdfMark').forEach(m => m.remove());
  if (!pages || stale) return;
  for (const t of threads) {
    const where = lastPlaces.get(t.id);
    if (t.resolved || !where) continue;
    const key = `${t.file}:${where.line}`;
    if (!pdfSpots.has(key)) {
      const r = await api(`/api/synctex/view?path=${encodeURIComponent(t.file)}&line=${where.line}`);
      if (run !== marking) return;   // a newer marking took over
      pdfSpots.set(key, r.ok && r.page ? { page: r.page, y: r.y } : null);
    }
    const spot = pdfSpots.get(key), page = spot && pages.els[spot.page - 1];
    if (!page) continue;
    const mark = el('button', { className: 'rvPdfMark', title: `${t.comments.length} comment${t.comments.length > 1 ? 's' : ''}: ${short(t.comments[0].text)}`,
                                ariaLabel: 'Open the comments here', dataset: { thread: t.id },
                                onclick: async () => { app.showTab('review'); await go(t); openInline(t.id); } }, icon('comment'));
    // Threads on the same line of the PDF get markers side by side, not on top of each other.
    const top = Math.max(0, spot.y * pages.scales[spot.page - 1] - 10);
    const beside = [...page.querySelectorAll('.rvPdfMark')].filter(m => Math.abs(parseFloat(m.style.top) - top) < 20).length;
    mark.style.top = `${top}px`;
    mark.style.left = `${6 + beside * 26}px`;
    page.append(mark);
  }
}
app.onPdfShown = same => {   // same: the PDF that was there already, at another size
  if (!same) pdfSpots.clear();
  hidePdfButton(); markPdf();
};

$('reviewAdd').onclick = startComment;
$('reviewFilter').onchange = render;
$('reviewName').value = store.get('reviewName', '');
$('reviewName').oninput = () => store.set('reviewName', $('reviewName').value.trim());
cm.addKeyMap({ 'Ctrl-Alt-M': startComment, 'Cmd-Alt-M': startComment });

Object.assign(app, { refreshComments, reviewSaved, markComments: markAll, startComment, unsentComments, reviewBadge: badge,
                     reviewerName: myName });
