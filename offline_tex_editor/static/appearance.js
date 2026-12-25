// Text sizes, and the editor and PDF themes: independent of each other, and kept across projects.
import { $, el, store } from './util.js';
import { themes, applyTheme } from './themes.js';

// ---------- text sizes ----------
// Everything but the source text: app.css has the sizes for each value of data-text.
const TEXT_SIZES = [['small', 'Small'], ['normal', 'Normal'], ['large', 'Large'], ['larger', 'Larger']];
let textSize = store.get('textSize', 'normal');
if (!TEXT_SIZES.some(([id]) => id === textSize)) textSize = 'normal';
const SOURCE = { min: 11, max: 28, normal: 15 };   // px
let sourceSize = store.get('sourceTextSize', SOURCE.normal);
if (!Number.isInteger(sourceSize) || sourceSize < SOURCE.min || sourceSize > SOURCE.max) sourceSize = SOURCE.normal;
function updateText() {
  const root = document.documentElement;
  root.dataset.text = textSize;
  root.style.setProperty('--source-text', sourceSize + 'px');
  $('textSizeSelect').value = textSize;
  $('sourceSize').textContent = sourceSize + ' px';
  $('sourceSmaller').disabled = sourceSize <= SOURCE.min;
  $('sourceLarger').disabled = sourceSize >= SOURCE.max;
  // CodeMirror keeps the character size it measured
  for (const e of document.querySelectorAll('.CodeMirror')) e.CodeMirror.refresh();
}
function resizeSource(by) {
  sourceSize = Math.min(SOURCE.max, Math.max(SOURCE.min, sourceSize + by));
  store.set('sourceTextSize', sourceSize);
  updateText();
}
$('textSizeSelect').append(...TEXT_SIZES.map(([id, name]) => el('option', { value: id }, name)));
$('textSizeSelect').onchange = () => { textSize = $('textSizeSelect').value; store.set('textSize', textSize); updateText(); };
$('sourceSmaller').onclick = () => resizeSource(-1);
$('sourceLarger').onclick = () => resizeSource(1);
updateText();

// ---------- themes ----------
const isDark = id => themes.some(t => t.id === id && t.mode !== 'light');
const system = matchMedia('(prefers-color-scheme: dark)');
let selected = store.get('theme', null);
if (!themes.some(t => t.id === selected) && selected !== 'light') selected = null;
let lastDark = store.get('darkTheme', 'dark');
if (!isDark(lastDark)) lastDark = 'dark';
let lastLight = store.get('lightTheme', 'light');
if (lastLight !== 'light' && !themes.some(t => t.id === lastLight && t.mode === 'light')) lastLight = 'light';
const option = (id, name) => el('option', { value: id }, name);
$('themeSelect').append(option('system', 'System'), option('light', 'Classic Light'),
  ...themes.map(t => option(t.id, t.name)));
function updateEditor() {
  applyTheme(selected);
  $('themeSelect').value = selected || 'system';
  $('themeBtn').setAttribute('aria-pressed', selected === null ? system.matches : isDark(selected));
  updatePdf();
}
$('themeSelect').onchange = () => {
  selected = $('themeSelect').value === 'system' ? null : $('themeSelect').value;
  if (isDark(selected)) { lastDark = selected; store.set('darkTheme', lastDark); }
  else if (selected) { lastLight = selected; store.set('lightTheme', lastLight); }
  store.set('theme', selected);
  updateEditor();
};
$('themeBtn').onclick = () => {
  const dark = selected === null ? system.matches : isDark(selected);
  selected = dark ? lastLight : lastDark;
  store.set('theme', selected);
  updateEditor();
};
system.addEventListener('change', () => { if (selected === null) updateEditor(); });

let pdfTheme = store.get('pdfTheme', 'classic');
const pdfChoices = ['light', 'classic', 'editor', ...themes.map(t => t.id)];
if (!pdfChoices.includes(pdfTheme)) pdfTheme = 'classic';
// Migrate the old separate enabled flag without changing existing white previews.
if (store.get('pdfAppearanceVersion', 0) < 2 && !store.get('pdfDark', false)) pdfTheme = 'light';
let lastPdfTheme = store.get('pdfLastTheme', 'classic');
if (!pdfChoices.includes(lastPdfTheme) || lastPdfTheme === 'light') lastPdfTheme = 'classic';
$('pdfThemeSelect').append(option('light', 'Classic Light'), option('classic', 'Classic invert'),
  option('editor', 'Match editor'), ...themes.map(t => option(t.id, t.name)));

// Map white paper to the palette background and black ink to its foreground.
// Apply only to canvases: selection, search and SyncTeX overlays remain untouched.
const ns = 'http://www.w3.org/2000/svg';
const svg = document.createElementNS(ns, 'svg');
svg.setAttribute('width', '0'); svg.setAttribute('height', '0');
svg.setAttribute('aria-hidden', 'true'); svg.style.position = 'absolute';
const filter = document.createElementNS(ns, 'filter');
filter.id = 'pdfPalette'; filter.setAttribute('color-interpolation-filters', 'sRGB');
const transfer = document.createElementNS(ns, 'feComponentTransfer');
const channels = ['R', 'G', 'B'].map(c => {
  const fn = document.createElementNS(ns, `feFunc${c}`);
  fn.setAttribute('type', 'linear'); transfer.append(fn); return fn;
});
filter.append(transfer); svg.append(filter); document.body.append(svg);
function updatePdf() {
  const pdf = $('pdf');
  const editorTheme = selected === null ? (system.matches ? 'dark' : 'light') : selected;
  const id = pdfTheme === 'editor' ? editorTheme : pdfTheme;
  const tinted = id !== 'light', dark = id === 'classic' || isDark(id);
  pdf.classList.toggle('themed', tinted);
  pdf.classList.toggle('dark', dark);
  $('pdfThemeSelect').value = pdfTheme;
  $('pdfDarkChk').checked = dark;
  $('pdfDarkBtn').setAttribute('aria-pressed', tinted);
  $('pdfDarkBtn').title = tinted ? 'Use Classic Light PDF pages' : 'Restore PDF page theme';
  if (id === 'classic' || id === 'light') {
    pdf.style.removeProperty('--pdf-paper'); pdf.style.removeProperty('--pdf-filter');
    return;
  }
  const theme = themes.find(t => t.id === id);
  const paper = theme.colors[1], ink = theme.colors[2];
  channels.forEach((fn, i) => {
    const start = 1 + 2 * i;
    const bg = parseInt(paper.slice(start, start + 2), 16) / 255;
    const fg = parseInt(ink.slice(start, start + 2), 16) / 255;
    fn.setAttribute('slope', bg - fg); fn.setAttribute('intercept', fg);
  });
  pdf.style.setProperty('--pdf-paper', paper);
  pdf.style.setProperty('--pdf-filter', 'url(#pdfPalette)');
}
function choosePdfTheme(id) {
  pdfTheme = id;
  if (id !== 'light') { lastPdfTheme = id; store.set('pdfLastTheme', id); }
  store.set('pdfTheme', id);
  store.set('pdfAppearanceVersion', 2);
  updatePdf();
  store.set('pdfDark', $('pdfDarkChk').checked);
}
$('pdfDarkBtn').onclick = () => choosePdfTheme($('pdfDarkBtn').getAttribute('aria-pressed') === 'true' ? 'light' :
  (lastPdfTheme === 'editor' && (selected === 'light' || (selected === null && !system.matches)) ? 'classic' : lastPdfTheme));
$('pdfDarkChk').onchange = () => choosePdfTheme($('pdfDarkChk').checked ? 'classic' : 'light');
$('pdfThemeSelect').onchange = () => choosePdfTheme($('pdfThemeSelect').value);
updateEditor();
