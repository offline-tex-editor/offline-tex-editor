// The ⚙ popover: main document, engine, compile only one chapter, draft mode, spell and grammar check, shell escape,
// word count, shortcuts. Its text sizes and themes are in appearance.js.
import { $, el, app, state, project, api, post, setStatus, store } from './util.js';
import { onQuit, quitEditor, stillRunning } from './quit.js';
import { texSetup } from './setup.js';

const SOURCES = {
  default: 'the default. To use XeLaTeX or LuaLaTeX, put "% !TEX program = xelatex" (or lualatex) on the first line of the main file.',
  '% !TEX program': 'set by "% !TEX program" in the main file.',
  latexmkrc: "chosen by the project's latexmkrc ($pdf_mode).",
  '--engine': 'set with --engine when the editor was started.',
};

export async function refreshSettings() {
  const s = await api('/api/settings');
  if (!s.ok) return;
  state.settings = s;
  project.main = s.main; $('mainDoc').textContent = s.main;
  const roots = s.roots.includes(s.main) ? s.roots : [s.main, ...s.roots];
  $('mainSelect').replaceChildren(...roots.map(r => el('option', { value: r, selected: r === s.main }, r)));
  $('onlySelect').replaceChildren(el('option', { value: '' }, 'Whole document'),
    ...s.includes.map(i => el('option', { value: i, selected: i === s.only }, i)));
  $('onlySelect').disabled = !s.includes.length;
  $('onlySelect').title = s.includes.length ? 'Compile just one \\include\'d file; page numbers and references of the others are kept'
                                            : 'The main document has no \\include{…} files';
  $('draftChk').checked = !!s.draft;
  $('engineNote').textContent = `Engine: ${s.engine || 'from latexmkrc'}, ${SOURCES[s.engine_source] || s.engine_source}`;
  $('shellChk').checked = !!s.shell_escape;
  $('shellChk').disabled = !!s.shell_escape_forced;
  $('shellNote').textContent = s.shell_escape_forced
    ? 'Shell escape is on for every project: the editor was started with --shell-escape.'
    : s.shell_escape
      ? 'This project can run programs on your computer when it compiles. Turn it off unless you trust everyone who can change the project.'
      : 'Packages such as minted (before v3) or svg need it. Only for projects you trust: it lets the project run programs on your computer when it compiles.';
  const missing = Object.entries(s.tools).filter(([, ok]) => !ok).map(([t]) => t);
  if (missing.length) $('shellNote').textContent += ` Not installed: ${missing.join(', ')}.`;
  showGrammar(s.grammar);
}

// The Grammar panel is added to the page when it is served, so switching needs a reload to show or hide it.
function showGrammar(g) {
  const panel = !!$('grammarTab');
  $('grammarChk').checked = g.on;
  $('grammarChk').disabled = g.forced || (!g.available && !g.on);
  const note = $('grammarNote');
  if (g.forced) note.textContent = 'On for this run: the editor was started with --grammar.';
  else if (!g.available) note.textContent = 'Needs the separate offline grammar checker: see "Grammar checker" in the README.';
  else if (g.on !== panel) {
    note.replaceChildren(g.on ? 'Reload the page to show the Grammar panel. ' : 'Reload the page to remove the Grammar panel. ',
      el('button', { type: 'button', className: 'link', onclick: reloadPage }, 'Save and reload'));
  } else note.textContent = g.on ? 'Suggestions are in the Grammar panel. Nothing leaves this computer.' : 'Grammar and spelling suggestions without sending your text anywhere.';
}

async function reloadPage() {
  const comments = unsentComments();   // reloading would lose them, as quitting would
  if (comments.length) return setStatus(`not reloaded: ${notSent(comments)}`, 'err');
  if (await app.saveAll()) location.reload();
  else setStatus('not reloaded: an open file could not be saved', 'err');
}

async function change(body, what) {
  const r = await post('/api/settings', body);
  if (!r.ok) { setStatus(r.error, 'err'); return refreshSettings(); }
  await refreshSettings();
  setStatus(what, 'ok');
  return r;
}
$('mainSelect').onchange = async () => {
  const r = await change({ main: $('mainSelect').value }, `main document: ${$('mainSelect').value}`);
  if (!r) return;
  app.resetPdf(); app.renderFiles(); app.refreshOutline(); app.compile();
};
$('onlySelect').onchange = async () => { if (await change({ only: $('onlySelect').value || null }, $('onlySelect').value ? `compiling only ${$('onlySelect').value}` : 'compiling the whole document')) app.compile(); };
$('draftChk').onchange = async () => { if (await change({ draft: $('draftChk').checked }, $('draftChk').checked ? 'draft mode: images are boxes' : 'draft mode off')) app.compile(); };
$('spellChk').onchange = () => app.setSpellcheck($('spellChk').checked);
$('grammarChk').onchange = () => change({ grammar: $('grammarChk').checked },
  $('grammarChk').checked ? 'grammar checking on' : 'grammar checking off');
$('shellChk').onchange = async () => {
  const on = $('shellChk').checked;
  if (on && !confirm('Allow shell escape for this project?\n\nIts LaTeX files can then run any program on your computer when they compile. '
                     + 'Only do this for a project you trust, including everyone who can change it through Git or WebDAV.')) {
    $('shellChk').checked = false;
    return;
  }
  if (await change({ shell_escape: on, root: project.root }, on ? 'shell escape on for this project' : 'shell escape off')) app.compile();
};
$('spellChk').checked = store.get('spellcheck', false);

$('wcBtn').onclick = async () => {
  $('wcNote').textContent = 'counting…';
  const r = await api('/api/wordcount');
  $('wcNote').textContent = r.ok ? `in ${project.main} and the files it includes` : '';
  if (!r.ok) { $('wcOut').replaceChildren(el('div', { className: 'note' }, r.error)); return; }
  const rows = [['Words in text', r.text], ['Words in headings', r.headers], ['Words in captions and the like', r.outside],
                ['Headings', r.n_headers], ['Figures and tables', r.floats], ['Inline formulas', r.math_inline], ['Displayed formulas', r.math_display]];
  $('wcOut').replaceChildren(el('table', {}, ...rows.filter(([, v]) => v !== undefined).map(([k, v]) => el('tr', {}, el('td', {}, k), el('td', {}, String(v))))));
};

// ---------- open and close ----------
export function openTools() {
  const t = $('tools'), r = $('toolsBtn').getBoundingClientRect();
  t.hidden = false;
  t.style.top = (r.bottom + 6) + 'px';
  t.style.maxHeight = `calc(100vh - ${Math.round(r.bottom) + 14}px)`;   // the rest scrolls
  t.style.left = Math.max(8, Math.min(innerWidth - t.offsetWidth - 8, r.right - t.offsetWidth)) + 'px';
  $('toolsBtn').setAttribute('aria-expanded', 'true');
  refreshSettings();
}
export function closeTools() { $('tools').hidden = true; $('toolsBtn').setAttribute('aria-expanded', 'false'); }
$('toolsBtn').onclick = () => $('tools').hidden ? openTools() : closeTools();
document.addEventListener('mousedown', e => { if (!$('tools').hidden && !$('tools').contains(e.target) && e.target !== $('toolsBtn')) closeTools(); });

Object.assign(app, { refreshSettings, openTools, closeTools });

// Quit saves every open file, here and in the editor's other tabs; a file that cannot be saved, or a comment not sent
// yet, keeps the editor running.
const unsentComments = () => app.unsentComments?.() || [];
const notSent = comments => `${listed(comments)} ${comments.length > 1 ? 'are' : 'is'} not sent yet`;
const listed = items => items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0];

onQuit({
  // Comments not sent yet count too: they are typed text that stopping the editor would lose.
  unsaved: () => [...app.unsaved(), ...unsentComments()],
  async save() {
    const files = app.unsaved();
    if (files.length) {
      // Another tab may have opened another project since: these files must not be written into that one.
      const now = await api('/api/project/status');
      if (!now.ok) return 'the editor server did not answer';
      const name = project.root.split(/[\\/]/).filter(Boolean).pop() || 'this project';
      if (now.root !== project.root) {
        setStatus(`${files.join(', ')} not saved: ${name} is no longer the project open in the editor`, 'err');
        return `${files.join(', ')} of ${name} could not be saved, since another project is open now`;
      }
      if (!(await app.saveAll())) return `${app.unsaved().join(', ') || files.join(', ')} could not be saved`;
    }
    const comments = unsentComments();
    return !comments.length || notSent(comments);
  },
  hold(on) {   // no edits, and no comments, while the editor may be stopping
    app.cm.setOption('readOnly', on);
    for (const box of document.querySelectorAll('#reviewDraft textarea, #reviewList textarea, .rvCard textarea')) box.readOnly = on;
  },
});
$('quitBtn').onclick = async () => {
  closeTools();
  const why = await quitEditor();
  if (why) setStatus(stillRunning(why), 'err');
};
texSetup($('texSetup'));
