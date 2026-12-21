// Entry point: loads the modules (each one wires up its part of the page), then starts the editor.
import { $, app, state, project, store, api, setStatus, debounce } from './util.js';
import './editor.js';
import './findbar.js';
import './complete.js';
import './mathpreview.js';
import './comments.js';
import './suggest.js';
import './files.js';
import './diffview.js';
import './compile.js';
import './pdfview.js';
import './viewmode.js';
import './panels.js';
import './git.js';
import './webdav.js';
import './tools.js';
import './downloads.js';
import './ai.js';
import './appearance.js';
import './history.js';

app.project = project;

// ---------- side panels ----------
export function showTab(t) {
  const buttons = [...document.querySelectorAll('#sideTabs button')];
  if (!buttons.some(b => b.dataset.tab === t)) t = 'files';
  for (const b of buttons) {
    const on = b.dataset.tab === t;
    b.classList.toggle('on', on); b.setAttribute('aria-selected', on); $(b.dataset.tab + 'Pane').hidden = !on;
  }
  store.set('sideTab', t);
  if (t === 'git') app.gitRefresh(false);
  if (t === 'dav') app.davOpen();
  if (t === 'outline') app.refreshOutline();
  if (t === 'review') { app.refreshComments(); app.refreshChanges(); }
  if (t === 'ai') app.aiOpen();
  if (t === 'history') app.historyOpen();
}
document.querySelectorAll('#sideTabs button').forEach(b => { b.onclick = () => showTab(b.dataset.tab); });
app.showTab = showTab;

// ---------- keeping things fresh ----------
const afterSave = debounce(() => {
  app.gitSoon(); app.davSoon(); app.historySoon(); app.refreshCompletions(); app.refreshMacros();
  if (!$('outlinePane').hidden) app.refreshOutline();
}, 600);
app.onSaved = path => { afterSave(); app.reviewSaved(path); };
app.filesChanged = () => { afterSave(); app.refreshSettings(); app.refreshComments(); app.refreshChanges(); };
app.onCursor = () => app.markCurrentSection();
app.onFileOpened = () => { app.markCurrentSection(); app.markComments(); };

// ---------- keyboard ----------
document.addEventListener('keydown', e => {
  if (e.defaultPrevented) return;   // the editor handled it (its own search, completion, …)
  const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
  if (mod && e.shiftKey && key === 'f') { e.preventDefault(); app.showSearch(); return; }
  // Ctrl/Cmd+F outside the editor (and its search box) searches the PDF.
  if (mod && !e.shiftKey && !e.altKey && key === 'f' && $('diffView').hidden && $('preview').hidden &&
      ($('editorWrap').hidden || !app.cm.getWrapperElement().contains(e.target))) { e.preventDefault(); app.openFind(); return; }
  if (e.key === 'Escape') {
    if (!$('tools').hidden) app.closeTools();
    else if (!$('preview').hidden) app.closePreview();
    else if (!$('diffView').hidden) app.closeDiff();
    else if (app.isHistoryOpen()) app.closeHistory();
  }
});

// ---------- start ----------
(async () => {
  const pdfShown = app.loadPdf();   // the PDF needs none of the rest: show it while the files and tabs load
  await app.loadFiles();
  await app.restoreTabs(project.main);
  app.refreshComments().then(app.resumeSuggesting);
  showTab(store.get('sideTab', 'files'));
  app.refreshSettings(); app.refreshCompletions(); app.gitRefresh(false); app.davRefresh();
  const s = await api('/api/status');
  if (s.running) setStatus('initial compile…', 'run');
  else if (s.finished) app.showResult(s);
  await pdfShown;
})();
