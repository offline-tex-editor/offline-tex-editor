// AI suggestions use a snapshot of one document. Applying is one ordinary, undoable edit.
import { $, el, app, state, api, post, store, pkey, confirmClick } from './util.js';
import { lineDiff, textDiff } from './line-diff.js';

let profiles = [], loaded = false, editingId = null, busy = false, preparingFix = false, activeId = null, run = 0, proposal = null;
const message = text => { $('aiStatus').textContent = text; };
const selected = () => profiles.find(p => p.id === $('aiProvider').value);
let decorations = [], renderedProposal = null, renderedOutput = null, renderedValid = null;

function clearInline() {
  const old = decorations; decorations = [];
  app.cm.operation(() => old.forEach(clear => clear()));
}

function resetReview() {
  proposal = null; renderedProposal = null;
  clearInline();
  $('aiReview').hidden = true; $('aiInlineReview').hidden = true;
  $('aiEditSuggestion').hidden = true; $('aiModify').setAttribute('aria-expanded', 'false');
  app.cm.refresh();
}

function refreshReview() {
  const p = proposal, editable = p && p.action !== 'explain';
  const current = editable && app.cm.getDoc() === p.doc;
  const valid = !!(current && app.docOf(p.path) === p.doc && p.doc.getValue() === p.source);
  const output = $('aiOutput').value;
  const wasHidden = $('aiInlineReview').hidden;
  $('aiInlineReview').hidden = !current;
  if (wasHidden !== $('aiInlineReview').hidden) requestAnimationFrame(() => app.cm.refresh());
  $('aiApply').disabled = busy || !canApply();
  if (p === renderedProposal && output === renderedOutput && valid === renderedValid) return;
  renderedProposal = p; renderedOutput = output; renderedValid = valid;
  clearInline();
  if (!editable) return;
  $('aiInlineStatus').textContent = valid
    ? `${p.path} · Only changes are highlighted: red removes text; green adds text. Accept to update the source.`
    : 'The source changed. Generate a new suggestion before accepting.';
  $('aiDiffCount').textContent = '';
  if (!valid) return;
  const doc = p.doc, first = p.from.line;
  const before = p.text.replace(/\r\n?|\n/g, '\n'), hunks = lineDiff(before.split('\n'), output.split('\n'));
  const starts = [0];
  for (let i = 0; i < before.length; i++) if (before[i] === '\n') starts.push(i + 1);
  const position = offset => {
    let lo = 0, hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= offset) lo = mid; else hi = mid;
    }
    return { line: first + lo, ch: offset - starts[lo] + (lo === 0 ? p.from.ch : 0) };
  };
  let removed = 0, added = 0;
  app.cm.operation(() => {
    for (const h of hunks) {
      removed += h.to - h.from; added += h.lines.length;
    }
    for (const edit of textDiff(before, output)) {
      if (edit.to > edit.from) {
        const mark = doc.markText(position(edit.from), position(edit.to),
          { className: 'ai-diff-removed ai-diff-deleted-text' });
        decorations.push(() => mark.clear());
      }
      if (edit.text) {
        const widget = el('span', { className: 'ai-diff-added', title: 'Suggested new text' }, edit.text);
        const mark = doc.setBookmark(position(edit.to), { widget, insertLeft: true });
        decorations.push(() => mark.clear());
      }
    }
  });
  $('aiDiffCount').replaceChildren(el('span', { className: 'ai-diff-ins' }, `+${added}`), ' ',
    el('span', { className: 'ai-diff-rem' }, `−${removed}`));
  if (!hunks.length) $('aiInlineStatus').textContent = `${p.path} · No changes in this suggestion.`;
}

function revealChanges() {
  if (!proposal || proposal.action === 'explain') return;
  const p = proposal;
  if (app.docOf(p.path) !== p.doc) { message('The original file was closed. Generate a new suggestion.'); return; }
  app.openFile(p.path).then(() => {
    if (proposal !== p || app.cm.getDoc() !== p.doc) return;
    app.closeDiff(); app.closePreview(); app.closeHistory?.(); app.showEditor?.(); refreshReview(); app.cm.refresh();
    app.cm.scrollIntoView(p.from, 80);
  });
}

function providerOptions(wanted) {
  $('aiProvider').replaceChildren(...profiles.map(p => el('option', { value: p.id }, p.name)));
  if (profiles.some(p => p.id === wanted)) $('aiProvider').value = wanted;
  privacy();
}

export async function aiOpen() {
  if (loaded) { scope(); return; }
  const r = await api('/api/ai/providers');
  if (!r.ok) { message(r.error || 'Cannot load AI connections.'); return; }
  loaded = true;
  $('aiDisabled').hidden = r.enabled;
  $('aiControls').hidden = !r.enabled;
  profiles = r.providers;
  providerOptions(store.get(pkey('aiProvider'), 'ollama'));
  scope();
}

function privacy() {
  const p = selected(), local = ['ollama', 'local'].includes(p?.kind);
  $('aiPrivacy').textContent = local
    ? 'The target and any included context go to your local model server. No request is sent until you press Generate.'
    : 'The target and any included context go to the selected harness. Cloud harnesses send this text to their provider using your CLI account.';
}

function fields() {
  const kind = $('aiKind').value, local = ['ollama', 'local'].includes(kind), command = kind === 'command';
  $('aiUrlField').hidden = !local; $('aiTokenField').hidden = !local;
  $('aiModelField').hidden = command;
  $('aiCommandField').hidden = !command; $('aiCommandNote').hidden = !command;
  $('aiLoginNote').hidden = local || command;
}

function configure(newProfile = false) {
  const p = newProfile ? { name: '', kind: 'ollama', url: 'http://127.0.0.1:11434', model: '', timeout: 180 } : selected();
  if (!p) return configure(true);
  editingId = p.id || null;
  $('aiName').value = p.name; $('aiKind').value = p.kind; $('aiUrl').value = p.url || '';
  $('aiModel').value = p.model || ''; $('aiToken').value = p.token_env || '';
  $('aiTimeout').value = p.timeout || 180; $('aiCommand').value = JSON.stringify(p.argv || ['my-assistant', '--print']);
  $('aiDelete').hidden = !editingId; $('aiSettings').hidden = false; fields();
}

async function saveConnection() {
  let argv;
  if ($('aiKind').value === 'command') {
    try { argv = JSON.parse($('aiCommand').value); }
    catch { message('Enter the command as a JSON array, for example ["my-assistant", "--print"].'); return; }
  }
  const r = await post('/api/ai/providers', {
    id: editingId, name: $('aiName').value, kind: $('aiKind').value,
    url: $('aiUrl').value, model: $('aiModel').value, token_env: $('aiToken').value,
    timeout: Number($('aiTimeout').value), argv,
  });
  if (!r.ok) { message(r.error || 'Could not save connection.'); return; }
  profiles = r.providers;
  providerOptions(editingId || profiles[profiles.length - 1]?.id);
  store.set(pkey('aiProvider'), $('aiProvider').value);
  $('aiSettings').hidden = true; message('Connection saved.');
}

function scope() {
  const selection = app.cm.somethingSelected(), action = $('aiAction').value;
  const target = selection ? 'Selected text' : 'The whole open file';
  $('aiScope').textContent = action === 'rewrite'
    ? 'Select text in the editor. Only that text is sent for rewriting.'
    : `${target} will be sent${action === 'fix' ? ', with the open file as context and the latest compile diagnostics' : action === 'explain' ? ', with the latest compile diagnostics' : ''}.`;
  refreshReview();
}

function canApply() {
  return proposal && proposal.action !== 'explain' && app.cm.getDoc() === proposal.doc &&
    app.docOf(proposal.path) === proposal.doc && proposal.doc.getValue() === proposal.source &&
    !app.cm.getOption('readOnly') && $('aiOutput').value !== proposal.text.replace(/\r\n?|\n/g, '\n');
}

function running(on) {
  busy = on;
  $('aiGenerate').disabled = on; $('aiCancel').hidden = !on;
  $('aiApply').disabled = on || !canApply();
}

async function generate() {
  if (busy) return;
  if (!selected()) { message('Add a connection first.'); return; }
  const path = state.current, doc = app.docOf(path), action = $('aiAction').value;
  if (!doc || app.cm.getOption('readOnly') || !$('preview').hidden || !$('diffView').hidden) {
    message('Open a source file in the editor first.'); return;
  }
  if (doc.listSelections().length !== 1) { message('Use a single text selection.'); return; }
  const hasSelection = doc.somethingSelected();
  if (action === 'rewrite' && !hasSelection) { message('Select the text you want to rewrite first.'); return; }
  const source = doc.getValue(), from = hasSelection ? doc.getCursor('from') : doc.posFromIndex(0);
  const to = hasSelection ? doc.getCursor('to') : doc.posFromIndex(source.length);
  const text = hasSelection ? doc.getSelection() : source;
  const snapshot = { path, doc, source, from, to, text, action };
  const token = ++run;
  resetReview(); running(true);
  message('Generating a suggestion…');
  const r = await post('/api/ai/request', {
    provider: selected().id, path, action, text,
    context: action === 'fix' && hasSelection ? source : '', instruction: $('aiInstruction').value,
  });
  if (token !== run) { if (r.id) await post('/api/ai/cancel', { id: r.id }); return; }
  if (!r.ok) { running(false); message(r.error || 'Could not start AI request.'); return; }
  activeId = r.id;
  while (token === run) {
    const result = await api('/api/ai/status?id=' + encodeURIComponent(r.id));
    if (token !== run) return;
    if (!result.ok || result.error) { activeId = null; running(false); message(result.error || 'AI request failed.'); return; }
    if (!result.running) {
      activeId = null; proposal = snapshot;
      $('aiOutput').value = result.text;
      $('aiExplanation').textContent = action === 'explain' ? result.text : '';
      $('aiExplanation').hidden = action !== 'explain'; $('aiDismiss').hidden = action !== 'explain';
      $('aiReveal').hidden = action === 'explain';
      $('aiReviewScope').textContent = `${hasSelection ? 'Selection in' : 'Whole file:'} ${path}`;
      $('aiReview').hidden = false; running(false);
      refreshReview();
      if (action !== 'explain' && app.cm.getDoc() === doc) revealChanges();
      message(action === 'explain' ? 'Explanation ready.' : canApply()
        ? 'Review the diff in the editor. Accept, decline, or modify the suggestion.'
        : doc.getValue() === source && result.text === text ? 'The suggestion makes no changes.'
        : 'The source changed or another file is open. Return to the original file or generate a new suggestion.');
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

async function cancel() {
  ++run;
  const id = activeId; activeId = null;
  if (id) await post('/api/ai/cancel', { id });
  running(false); message('AI request cancelled.');
}

function apply() {
  if (!canApply()) { message('The source changed or another file is open. Generate a new suggestion before applying.'); return; }
  const p = proposal;
  const replacement = $('aiOutput').value;
  const refused = app.suggestRefusal?.(p.doc, p.from, p.to, replacement);   // in suggesting mode
  if (refused) { message(refused); return; }
  resetReview();
  p.doc.changeGeneration(); // keep the proposal apart from preceding typing in undo history
  p.doc.replaceRange(replacement, p.from, p.to, '+ai');
  p.doc.changeGeneration();
  app.refreshDirty(); app.showEditor?.(); app.cm.focus();
  message('Suggestion applied. Ctrl/Cmd+Z undoes it. Save when ready.');
}

$('aiProvider').onchange = () => {
  store.set(pkey('aiProvider'), $('aiProvider').value); $('aiSettings').hidden = true; privacy();
};
$('aiConfigure').onclick = () => { if (!$('aiSettings').hidden) $('aiSettings').hidden = true; else configure(); };
$('aiNew').onclick = () => configure(true);
$('aiKind').onchange = () => {
  const kind = $('aiKind').value;
  if (kind === 'local') $('aiUrl').value = 'http://127.0.0.1:1234/v1';
  if (kind === 'ollama') $('aiUrl').value = 'http://127.0.0.1:11434';
  fields();
};
$('aiSave').onclick = saveConnection;
$('aiDelete').onclick = () => confirmClick($('aiDelete'), 'Remove connection?', async () => {
  const r = await post('/api/ai/providers', { id: editingId, delete: true });
  if (!r.ok) { message(r.error || 'Could not remove connection.'); return; }
  profiles = r.providers; providerOptions(); $('aiSettings').hidden = true; message('Connection removed.');
});
$('aiGenerate').onclick = generate; $('aiCancel').onclick = cancel; $('aiApply').onclick = apply;
$('aiAction').onchange = scope;
$('aiDiscard').onclick = () => { resetReview(); message('Suggestion declined.'); app.cm.focus(); };
$('aiDismiss').onclick = () => { resetReview(); message('Explanation dismissed.'); };
$('aiReveal').onclick = revealChanges;
$('aiModify').onclick = () => {
  const show = $('aiEditSuggestion').hidden;
  $('aiEditSuggestion').hidden = !show; $('aiModify').setAttribute('aria-expanded', String(show));
  app.cm.refresh();
  if (show) $('aiOutput').focus();
};
$('aiPreviewChanges').onclick = () => {
  $('aiEditSuggestion').hidden = true; $('aiModify').setAttribute('aria-expanded', 'false');
  refreshReview(); app.cm.refresh(); app.cm.focus();
};
$('aiOutput').oninput = refreshReview;
app.cm.on('cursorActivity', scope); app.cm.on('change', scope); app.cm.on('swapDoc', scope);

async function fixDiagnostic(diagnostic, severity = 'error') {
  app.showTab('ai');
  if (busy || preparingFix) { message('An AI request is already running. Cancel it before requesting another fix.'); return; }
  preparingFix = true;
  try {
    await aiOpen();
    if (!loaded || !$('aiDisabled').hidden) return;
    const local = diagnostic.file && !diagnostic.external && app.project.files.includes(diagnostic.file);
    if (local && !(await app.openFile(diagnostic.file, diagnostic.line))) {
      message('Cannot open the diagnostic’s source file.'); return;
    }
    if (busy) return;
    if (local && state.current !== diagnostic.file) { message('The active file changed. Click Fix with AI again.'); return; }
    if (!app.docOf(state.current)) { message('Open a source file to request a fix for this diagnostic.'); return; }
    app.closeDiff(); app.closePreview(); app.closeHistory?.(); app.showEditor?.();
    $('aiAction').value = 'fix';
    // Fix the whole document rather than a selection left over from an earlier edit.
    app.cm.setCursor(local ? { line: Math.max(0, (diagnostic.line || 1) - 1), ch: 0 } : app.cm.getCursor());
    $('aiInstruction').value = [
      `Fix this LaTeX ${severity}: ${diagnostic.message || ''}`,
      diagnostic.file ? `Location: ${diagnostic.file}${diagnostic.line ? ':' + diagnostic.line : ''}` : '',
      diagnostic.context ? `Context: ${diagnostic.context}` : '',
      diagnostic.hint ? `Hint: ${diagnostic.hint}` : '',
    ].filter(Boolean).join('\n').slice(0, 4000);
    scope(); return generate();
  } finally {
    preparingFix = false;
  }
}

Object.assign(app, { aiOpen, aiFixDiagnostic: fixDiagnostic });
