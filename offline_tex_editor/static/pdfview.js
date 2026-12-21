// The PDF preview: rendering with a text layer, find in PDF, SyncTeX both ways, page number, zoom, splitters.
import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';
import { $, el, app, state, store, api, setStatus, debounce } from './util.js';
import { normalize, indexText, findAll, matchSpans } from './textindex.js';
import { pageLines, referencesPage } from './submitcheck.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
// isEvalSupported: false keeps pdf.js from compiling fonts to code, a defence against malicious PDFs (such as one
// pulled in by \includegraphics). The page's Content-Security-Policy forbids eval anyway.
const OPEN = { isEvalSupported: false };

const pdf = { mtime: null, rendering: false, failures: 0 };
app.pdf = pdf;
let zoom = store.get('zoom', 1.0);
// As in pdf.js's own viewer, only the pages in view and next to it are drawn, one at a time: drawing every page of
// a 70-page paper kept the editor busy for many seconds after each compile, and scrolling stuttered meanwhile.
// Pages more than KEEP pages away from the view lose their canvas again (KEEP_ZOOMED zoomed in past ZOOMED, where
// each canvas is bigger), so memory stays bounded however long the document is.
const KEEP = 8, KEEP_ZOOMED = 3, ZOOMED = 1.5;

// The PDF on screen: pages, their elements and scales, and per page the draw promise, the indexed text and the
// text layer's spans. A recompile builds a new view, so work for an old one checks `v === view` and stops.
let view = null;
let loading = null, renderedWidth = 0, renderedZoom = zoom;
// A new PDF (a compile, another program) arrived while the pane was hidden: it is loaded when the pane is shown
// again, and before Find, SyncTeX or the page number use the view.
let stale = false;
function newView(doc, pages, els, scales, zoomLevel) {
  const v = { doc, pages, els, scales, zoom: zoomLevel, drawn: new Map(), gen: [], busy: false, tasks: [], current: -1,
              layers: new Map(), placeholders: new Set(), text: new Map(),
              textReady: [], textDivs: [], painted: [] };
  v.draw = i => {
    if (!v.drawn.has(i)) {
      const p = drawPage(v, i).catch(e => {
        if (v.drawn.get(i) !== p) return;   // freed meanwhile
        // Cancelled because the page scrolled away: draw it again when it comes back.
        if (e?.name === 'RenderingCancelledException') { v.drawn.delete(i); v.layers.delete(i); return; }
        pageFailed(v, i, e);
      });
      v.drawn.set(i, p);
    }
    return v.drawn.get(i);
  };
  // The page's text layer, once it is drawn.
  v.layer = i => {
    if (!v.drawn.has(i)) return Promise.resolve();
    if (!v.layers.has(i)) v.layers.set(i, addText(v, i, v.drawn.get(i)).catch(() => {}));
    return v.layers.get(i);
  };
  return v;
}

async function drawPage(v, i) {
  const page = v.pages[i], scale = v.scales[i], vp = page.getViewport({ scale }), dpr = window.devicePixelRatio || 1;
  const gen = v.gen[i], c = el('canvas');
  c.width = vp.width * dpr; c.height = vp.height * dpr; c.style.width = vp.width + 'px'; c.style.height = vp.height + 'px';
  // A canvas in GPU memory makes pdf.js several times slower (it reads pixels back while drawing), so pdf.js's
  // viewer keeps page canvases in main memory, as here.
  const ctx = c.getContext('2d', { alpha: false, willReadFrequently: true });
  const task = page.render({ canvasContext: ctx, viewport: page.getViewport({ scale: scale * dpr }) });
  v.tasks[i] = task;
  try { await task.promise; } finally { if (v.tasks[i] === task) v.tasks[i] = null; }
  if (v.gen[i] !== gen) return;   // freed meanwhile (scrolled far away)
  // Only the image changes: whatever else is on the page (the SyncTeX flash, comment markers) stays.
  v.els[i].querySelectorAll('canvas, .pageError').forEach(e => e.remove());   // also a placeholder
  v.els[i].prepend(c);
  v.placeholders.delete(i);
  textSoon(v);
}

// Text layer: transparent text over the image, so the PDF's text can be selected, copied and searched. It is added
// once scrolling pauses (see textSoon): laying out its hundreds of spans takes the browser longer than drawing the
// page, and nobody selects text in the middle of a scroll.
async function addText(v, i, drawing) {
  await drawing;
  // cancelled, freed, or not drawn at all
  if (v.drawn.get(i) !== drawing || !v.els[i].querySelector('canvas')) return;
  const gen = v.gen[i], scale = v.scales[i], vp = v.pages[i].getViewport({ scale });
  const t = await pageText(v, i), tl = el('div', { className: 'textLayer' });
  tl.style.setProperty('--scale-factor', scale);
  const layer = new pdfjsLib.TextLayer({ textContentSource: t.content, container: tl, viewport: vp });
  await layer.render();
  if (v.gen[i] !== gen || v.drawn.get(i) !== drawing) return;
  v.els[i].querySelector('canvas').after(tl);
  v.textDivs[i] = layer.textDivs;   // textDivs[k] is the span for t.content.items[k]
  paintFind(v, i);
}
// Add the missing text layers of drawn pages, nearest to the view first, one per turn, once scrolling has paused.
function textSoon(v) {
  clearTimeout(v.textT);
  if (v !== view || $('pdfPane').hidden) return;
  const still = performance.now() - lastScroll;
  if (still < 200) { v.textT = setTimeout(() => textSoon(v), 200 - still); return; }
  const [a, b] = inView(v), away = i => i < a ? a - i : i > b ? i - b : 0;
  const todo = [...v.drawn.keys()].filter(i => !v.layers.has(i)).sort((x, y) => away(x) - away(y));
  if (todo.length) v.layer(todo[0]).then(() => { v.textT = setTimeout(() => textSoon(v), 0); });
}

function pageText(v, i) {
  if (!v.text.has(i)) v.text.set(i, v.pages[i].getTextContent().then(content => {
    const t = { content, ...indexText(content.items) }; v.textReady[i] = t; return t;
  }));
  return v.text.get(i);
}

export function loadPdf() {
  const width = $('pdfWrap').clientWidth, renderZoom = zoom;
  if ($('pdfPane').hidden || width <= 28) { stale = true; return Promise.resolve(); }
  if (loading) return loading;
  stale = false;
  loading = renderPdf(width, renderZoom).finally(() => {
    loading = null; pdf.rendering = false;
    if (!$('pdfPane').hidden && (width !== $('pdfWrap').clientWidth || renderZoom !== zoom)) refitPdf();
  });
  return loading;
}

async function renderPdf(width, renderZoom) {
  pdf.rendering = true;
  // Where the view is, as a share of the PDF's height. The new PDF opens where the view is when it replaces the old
  // one, not where it was when loading started: the view can move meanwhile (a scroll, or Find going to a match).
  const wrap = $('pdfWrap');
  let keepTop = wrap.scrollTop / Math.max(1, wrap.scrollHeight);
  const where = () => $('pdfPane').hidden ? keepTop : wrap.scrollTop / Math.max(1, wrap.scrollHeight);
  try {
    const res = await fetch('/pdf?t=' + Date.now());
    if (!res.ok) { pdf.rendering = false; if (res.status === 404 && !view) $('pdfEmpty').textContent = 'No PDF yet — press Recompile.'; return; }
    const data = await res.arrayBuffer();
    const doc = await pdfjsLib.getDocument({ data, ...OPEN }).promise;
    const box = $('pdf'), frag = document.createDocumentFragment(), els = [], scales = [], heights = [];
    const avail = width - 28;
    // 1) lay out every page (cheap), 2) draw the pages that will be in view before swapping, so a recompile does
    // not flash blank pages, 3) swap, 4) draw the pages near the view as it scrolls.
    const pages = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
    pages.forEach((page, i) => {
      const base = page.getViewport({ scale: 1 }), scale = (avail / base.width) * renderZoom, vp = page.getViewport({ scale });
      const div = el('div', { className: 'page', dataset: { page: i + 1 } });
      div.style.width = vp.width + 'px'; div.style.height = vp.height + 'px';
      frag.appendChild(div); els.push(div); scales.push(scale); heights.push(vp.height + 12);
    });
    const v = newView(doc, pages, els, scales, renderZoom);
    const total = heights.reduce((a, h) => a + h, 12);
    let first = 0, last = 0;
    for (let tries = 0; tries < 3; tries++) {   // the view moved while they were drawn: draw the pages now in view
      keepTop = where();
      const target = keepTop * total;
      let y = 12; first = 0;
      while (first < pages.length - 1 && y + heights[first] <= target) y += heights[first++];
      last = first;
      while (last < pages.length - 1 && y + heights[last] < target + wrap.clientHeight) y += heights[last++];
      for (let i = first; i <= last; i++) await v.draw(i);
      if (where() === keepTop) break;
    }
    keepTop = where();
    const old = view;
    // Resized (another view mode, a dragged splitter) or zoomed: until they are drawn again, the pages around the
    // view show their old image stretched to the new size, instead of nothing.
    if (old && old.pages.length === pages.length && (width !== renderedWidth || renderZoom !== renderedZoom))
      for (const i of old.drawn.keys()) {
        const c = old.els[i].querySelector('canvas');
        if (!c || v.drawn.has(i) || i < first - KEEP_ZOOMED || i > last + KEEP_ZOOMED) continue;
        c.style.width = c.style.height = '100%'; els[i].prepend(c); v.placeholders.add(i);
      }
    old?.tasks.forEach(t => t?.cancel());
    box.replaceChildren(frag); view = v;
    app.onPdfShown?.();
    renderedWidth = width; renderedZoom = renderZoom;
    wrap.scrollTop = keepTop * wrap.scrollHeight;
    $('pageCount').textContent = doc.numPages; updatePageNum();
    const s = await api('/api/status'); pdf.mtime = s.pdf_mtime; pdf.failures = 0;
    pdf.rendering = false;
    old?.doc.destroy();   // free the previous document in the pdf.js worker
    if (find.query) runFind(false);   // same search on the new PDF, without moving the view
    drawNear(v);
  } catch (e) {
    // A PDF being replaced at this moment can fail to parse; the next poll retries. Report repeated failures only.
    if (++pdf.failures >= 3) { console.error('PDF render failed', e); setStatus('PDF render failed: ' + e.message, 'err'); }
  }
  pdf.rendering = false;
}

// The main document changed: forget the old PDF.
export function resetPdf() {
  view?.doc.destroy(); view = null; pdf.mtime = null;
  $('pdf').replaceChildren(el('div', { id: 'pdfEmpty' }, 'No PDF yet.'));
  $('pageCount').textContent = '–'; $('pageNum').value = '–';
}

// First page of a PDF file, for the file preview.
export async function renderPdfPage(url) {
  const doc = await pdfjsLib.getDocument({ url, ...OPEN }).promise;
  try {
    const page = await doc.getPage(1), base = page.getViewport({ scale: 1 });
    const scale = Math.min(2, (Math.min(900, $('previewBody').clientWidth - 32)) / base.width), dpr = window.devicePixelRatio || 1;
    const vp = page.getViewport({ scale: scale * dpr }), c = el('canvas');
    c.width = vp.width; c.height = vp.height; c.style.width = vp.width / dpr + 'px';
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    return c;
  } finally { setTimeout(() => doc.destroy(), 0); }
}

// The compiled PDF's page count, where its references start, and the author in its metadata (for the checks before
// submitting), or null when there is no PDF.
export async function pdfFacts() {
  const res = await fetch('/pdf?t=' + Date.now());
  if (!res.ok) return null;
  const doc = await pdfjsLib.getDocument({ data: await res.arrayBuffer(), ...OPEN }).promise;
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) pages.push(pageLines((await (await doc.getPage(i)).getTextContent()).items));
    const { info, metadata } = await doc.getMetadata();
    const creator = metadata?.get('dc:creator');
    return { pages: doc.numPages, refsPage: referencesPage(pages),
             author: (info?.Author || (Array.isArray(creator) ? creator.join(', ') : creator) || '').trim() };
  } finally { doc.destroy(); }
}

$('zoomIn').onclick = () => { app.showPdf(); zoom = Math.min(4, zoom * 1.15); store.set('zoom', zoom); loadPdf(); };
$('zoomOut').onclick = () => { app.showPdf(); zoom = Math.max(0.3, zoom / 1.15); store.set('zoom', zoom); loadPdf(); };
// The pane changed size. Nothing to do if its width did not change (the observer also fires once at start-up).
// While a splitter is dragged, refitPdf waits for the size to settle; a switch of view mode refits at once.
function refitNow() {
  if (pdf.rendering) refitPdf();
  else if (!view || stale || $('pdfWrap').clientWidth !== renderedWidth || zoom !== renderedZoom) loadPdf();
  else drawNear(view);
}
const refitPdf = debounce(refitNow, 300);
window.addEventListener('resize', refitPdf);
new ResizeObserver(refitPdf).observe($('pdfWrap'));

async function ensurePdf() {
  if (!view || pdf.rendering || stale || renderedWidth !== $('pdfWrap').clientWidth) await loadPdf();
  // A tab/size change may have happened during an earlier render.
  if (view && renderedWidth !== $('pdfWrap').clientWidth) await loadPdf();
}

// ---------- page number ----------
const pageEls = () => view ? view.els : [];
function updatePageNum() {
  if (!view || !view.els.length || document.activeElement === $('pageNum')) return;
  const wrap = $('pdfWrap'), mid = wrap.scrollTop + wrap.clientHeight / 2, at = bounds(view);
  let cur = 1;
  for (let i = 0; i < at.length; i++) { if (at[i][0] <= mid) cur = i + 1; else break; }
  $('pageNum').value = cur;
}
let pageT, lastScroll = 0;
$('pdfWrap').addEventListener('scroll', () => { lastScroll = performance.now(); if (!pageT) pageT = requestAnimationFrame(() => { pageT = 0; updatePageNum(); if (view) drawNear(view); }); });

// Where each page starts and ends in the pane. A view's page sizes never change, so they are measured once:
// reading offsetTop after a page was drawn makes the browser lay out the pane again, on every scroll frame.
function bounds(v) {
  const measure = () => v.els.map(e => [e.offsetTop, e.offsetTop + e.offsetHeight]);
  if (!v.bounds && v.els[0].offsetParent) v.bounds = measure();   // not while the pane is hidden
  return v.bounds || measure();
}
// The first and last page in view.
function inView(v) {
  const wrap = $('pdfWrap'), top = wrap.scrollTop, bottom = top + wrap.clientHeight, at = bounds(v);
  let a = at.findIndex(([, end]) => end >= top);
  if (a < 0) a = at.length - 1;
  let b = a;
  while (b + 1 < at.length && at[b + 1][0] <= bottom) b++;
  return [a, b];
}
// Forget the canvases of pages far from the view, then draw the pages in view and next to it, one at a time and
// the most useful first, picked again after each page: scrolling past pages does not pile up work for them.
function drawNear(v) {
  if (v !== view || !v.els.length || $('pdfPane').hidden) return;   // shown again: refitPdf calls this
  const [a, b] = inView(v), keep = v.zoom > ZOOMED ? KEEP_ZOOMED : KEEP;
  // The page Find is jumping to is far from the view until the jump scrolls there: keep it.
  const goal = find.goal?.v === v ? find.goal.page : -1, far = i => (i < a - keep || i > b + keep) && i !== goal;
  for (const i of [...v.drawn.keys()]) if (far(i)) freePage(v, i);
  for (const i of v.placeholders) if (far(i)) freePage(v, i);
  textSoon(v);
  // The page being drawn scrolled away: stop, and draw the pages now in view first.
  if (v.busy && (v.current < a - 1 || v.current > b + 1) && v.current !== goal) v.tasks[v.current]?.cancel();
  if (v.busy) return;
  const order = [];
  for (let i = a; i <= b; i++) order.push(i);
  order.push(b + 1, a - 1, b + 2, a - 2, b + 3);
  const next = order.find(i => i >= 0 && i < v.els.length && !v.drawn.has(i));
  if (next === undefined) return;
  // Pages out of view wait until scrolling pauses, so drawing them does not take frames from the scrolling.
  const still = performance.now() - lastScroll;
  if ((next < a || next > b) && still < 150) {
    clearTimeout(v.later); v.later = setTimeout(() => drawNear(v), 150 - still); return;
  }
  v.busy = true; v.current = next;
  v.draw(next).finally(() => { v.busy = false; v.current = -1; drawNear(v); });
}
// A page pdf.js could not draw says so instead of staying blank. It is tried again when it comes back into view
// after being freed, and with the next PDF or size.
function pageFailed(v, i, e) {
  const why = e?.message || String(e);
  console.error(`PDF page ${i + 1} could not be drawn`, e);
  v.els[i].querySelectorAll('canvas, .pageError').forEach(x => x.remove());   // a stale placeholder too
  v.placeholders.delete(i);
  v.els[i].append(el('div', { className: 'pageError' }, `This page could not be drawn: ${why}`));
  if (v === view || !view) setStatus(`PDF page ${i + 1} could not be drawn: ${why}`, 'err');
}
function freePage(v, i) {
  v.drawn.delete(i); v.layers.delete(i); v.placeholders.delete(i); v.gen[i] = (v.gen[i] || 0) + 1;
  v.tasks[i]?.cancel();
  v.els[i].querySelectorAll('canvas, .textLayer, .pageError').forEach(e => e.remove());
  v.textDivs[i] = undefined; v.painted[i] = [];
}
$('pageNum').addEventListener('keydown', async ev => {
  if (ev.key === 'Enter') {
    const requestedPage = parseInt($('pageNum').value, 10);
    app.showPdf();
    await ensurePdf();
    const n = requestedPage, els = pageEls();
    if (n >= 1 && n <= els.length) $('pdfWrap').scrollTop = els[n - 1].offsetTop - 12;
    $('pageNum').blur();
  } else if (ev.key === 'Escape') $('pageNum').blur();
});
$('pageNum').addEventListener('focus', () => $('pageNum').select());
$('pageNum').addEventListener('blur', updatePageNum);

// ---------- SyncTeX: PDF -> source (double-click), source -> PDF (button / Ctrl+J) ----------
$('pdf').addEventListener('dblclick', async ev => {
  const div = ev.target.closest('.page'); if (!div || !view) return;
  window.getSelection().removeAllRanges();   // the double-click also selected a word in the text layer
  const i = +div.dataset.page, rect = div.getBoundingClientRect(), s = view.scales[i - 1];
  const x = (ev.clientX - rect.left) / s, y = (ev.clientY - rect.top) / s;
  const r = await api(`/api/synctex/edit?page=${i}&x=${x.toFixed(1)}&y=${y.toFixed(1)}`);
  if (r.ok && r.path) app.openFile(r.path, r.line, { flash: true }); else setStatus(r.error || 'no source for that spot', 'err');
});
export async function syncToPdf() {
  if (!state.current) return;
  app.showPdf();
  await ensurePdf();
  if (!view) return setStatus('no PDF location (compile first?)', 'err');
  const line = app.cm.getCursor().line + 1;
  const r = await api(`/api/synctex/view?path=${encodeURIComponent(state.current)}&line=${line}`);
  if (!r.ok) return setStatus(r.error || 'no PDF location (compile first?)', 'err');
  const div = view.els[r.page - 1]; if (!div) return;
  const y = r.y * view.scales[r.page - 1];
  $('pdfWrap').scrollTop = div.offsetTop + y - $('pdfWrap').clientHeight / 3;
  const m = el('div', { className: 'mark' }); m.style.top = (y - 14) + 'px'; div.appendChild(m);
  setTimeout(() => { m.style.opacity = 0; }, 900); setTimeout(() => m.remove(), 2200);
}
$('syncBtn').onclick = syncToPdf;

// ---------- splitters ----------
(() => {
  const main = document.querySelector('main'), side = $('side'), sideSplit = $('sideSplit');
  const editor = $('editorWrap'), split = $('split');
  const minSide = 200, savedSide = store.get('sidebarWidth', 264);
  let preferredSide = Number.isFinite(savedSide) ? savedSide : 264;
  function setSideWidth(width) {
    const max = Math.max(minSide, Math.floor(main.clientWidth * .45));
    const clamped = Math.min(max, Math.max(minSide, Math.round(width)));
    main.style.setProperty('--side-width', `${clamped}px`);
    sideSplit.setAttribute('aria-valuemin', minSide);
    sideSplit.setAttribute('aria-valuemax', max);
    sideSplit.setAttribute('aria-valuenow', clamped);
    return clamped;
  }
  setSideWidth(preferredSide);
  window.addEventListener('resize', () => setSideWidth(preferredSide));

  function resizeSide(width) {
    preferredSide = setSideWidth(width);
    store.set('sidebarWidth', preferredSide);
  }
  function setEditorShare(value) {
    const share = Math.min(.8, Math.max(.2, value));
    main.style.setProperty('--editor-fr', `${share}fr`);
    main.style.setProperty('--pdf-fr', `${1 - share}fr`);
    return share;
  }
  const savedSplit = store.get('split', .5);
  setEditorShare(Number.isFinite(savedSplit) ? savedSplit : .5);

  let activePointer = null;
  function dragDivider(handle, resize) {
    let offset;
    handle.onpointerdown = e => {
      if (!e.isPrimary || e.button !== 0 || activePointer !== null) return;
      offset = e.clientX - handle.getBoundingClientRect().left;
      handle.setPointerCapture(e.pointerId);
      activePointer = e.pointerId;
      document.body.style.userSelect = 'none';
    };
    handle.onpointermove = e => {
      if (e.pointerId !== activePointer) return;
      resize(e.clientX - offset);
      app.cm.refresh();
    };
    handle.onlostpointercapture = e => {
      if (e.pointerId !== activePointer) return;
      activePointer = null;
      document.body.style.userSelect = '';
      refitPdf();
    };
  }
  dragDivider(sideSplit, x => resizeSide(x - main.getBoundingClientRect().left));
  dragDivider(split, x => {
    const left = editor.getBoundingClientRect().left;
    const available = main.getBoundingClientRect().right - left - split.offsetWidth;
    store.set('split', setEditorShare((x - left) / available));
  });
  sideSplit.onkeydown = e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    resizeSide(side.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? -16 : 16));
    app.cm.refresh();
    refitPdf();
  };
})();

// ---------- find in PDF ----------
// goal: the page a jump to a match is drawing and scrolling to, kept drawn until then (see drawNear).
// pending: the user asked to go to a match ('search': a new query, 'goto': the next or previous match) and the view
// is not there yet. If a new PDF replaces the view first, the search that runs on it goes there instead.
const find = { query: '', matches: [], cur: -1, view: null, run: 0, goal: null, pending: null };

// Wrap this page's matches in highlight spans inside the text layer, after undoing the previous paint.
function paintFind(v, i) {
  const divs = v.textDivs[i], t = v.textReady[i]; if (!divs || !t) return;
  for (const k of v.painted[i] || []) divs[k].textContent = t.content.items[k].str;
  const ranges = new Map();
  if (find.view === v) find.matches.forEach((m, n) => {
    if (m.page !== i) return;
    for (const [k, [a, b]] of matchSpans(t.map, m.start, m.end)) { if (!ranges.has(k)) ranges.set(k, []); ranges.get(k).push([a, b, n === find.cur]); }
  });
  for (const [k, rs] of ranges) {
    const s = t.content.items[k].str, parts = []; let pos = 0;
    rs.sort((x, y) => x[0] - y[0]);
    for (const [a, b, cur] of rs) {
      if (a < pos) continue;
      if (a > pos) parts.push(document.createTextNode(s.slice(pos, a)));
      parts.push(el('span', { className: cur ? 'hl cur' : 'hl' }, s.slice(a, b))); pos = b;
    }
    if (pos < s.length) parts.push(document.createTextNode(s.slice(pos)));
    divs[k].replaceChildren(...parts);
  }
  v.painted[i] = [...ranges.keys()];
}
function showFindCount() {
  const n = find.matches.length, c = $('findCount');
  c.textContent = !find.query ? '' : n ? `${find.cur + 1} of ${n}` : 'No results';
  c.className = find.query && !n ? 'none' : '';
}
// Search every page. jump: the query changed, so select the first match from the visible page on and scroll to
// it; otherwise (a recompile) keep the current match number and leave the view where it is, unless the user asked
// to go to a match that the new PDF replaced the view before reaching (find.pending).
async function runFind(jump) {
  const run = ++find.run;
  if (jump) {
    find.pending = 'search';
    // Search the PDF that is loading or arrived while the pane was hidden, not the one it replaces. If that load
    // searches again when it finishes, that search does the jump and this one stops.
    if (stale || loading) { await ensurePdf(); if (run !== find.run) return; }
  }
  const v = view, q = normalize($('findInput').value).trim(), prev = find.cur;
  const prevView = find.view, prevPages = new Set(find.matches.map(m => m.page));
  const matches = [];
  if (v && q) for (let i = 0; i < v.pages.length; i++) {
    const t = await pageText(v, i);
    if (run !== find.run || v !== view) return;   // a newer search or a new PDF took over
    for (const m of findAll(t.text, q)) matches.push({ page: i, ...m });
  }
  const go = find.pending;
  Object.assign(find, { query: q, matches, view: v, goal: null, pending: null });
  const visible = (parseInt($('pageNum').value, 10) || 1) - 1;
  find.cur = !matches.length ? -1 : go === 'search' ? Math.max(0, matches.findIndex(m => m.page >= visible)) : Math.min(Math.max(prev, 0), matches.length - 1);
  if (prevView === v) prevPages.forEach(i => paintFind(v, i));   // clear the old highlights
  if (v) new Set(matches.map(m => m.page)).forEach(i => paintFind(v, i));
  showFindCount();
  if (go && matches.length) gotoMatch(find.cur);
}
async function gotoMatch(n) {
  const v = find.view, total = find.matches.length; if (!v || v !== view || !total) return;
  const old = find.matches[find.cur]; find.cur = (n + total) % total;
  const m = find.matches[find.cur]; showFindCount();
  if (old && old.page !== m.page) paintFind(v, old.page);
  const goal = find.goal = { v, page: m.page };
  find.pending = 'goto';
  try {
    await v.draw(m.page); await v.layer(m.page);
    if (v !== view || find.goal !== goal) return;   // a new PDF, or a newer jump or search took over
    paintFind(v, m.page);
    const e = v.els[m.page].querySelector('.hl.cur'), wrap = $('pdfWrap');
    if (!e) { wrap.scrollTop = v.els[m.page].offsetTop - 12; return; }   // the page could not be drawn: go there anyway
    const r = e.getBoundingClientRect(), w = wrap.getBoundingClientRect();
    if (r.top < w.top + 50 || r.bottom > w.bottom - 20) wrap.scrollTop += r.top - w.top - wrap.clientHeight / 3;
    if (r.left < w.left || r.right > w.right) wrap.scrollLeft += r.left - w.left - wrap.clientWidth / 3;
  } finally {
    if (find.goal === goal) { find.goal = null; if (v === view) find.pending = null; }   // else: see runFind
  }
}
export async function openFind() {
  app.showPdf();
  $('pdfFind').hidden = false; $('findInput').focus(); $('findInput').select();
  await ensurePdf();
  if (!$('pdfPane').hidden && $('findInput').value.trim()) runFind(true);
}
function closeFind() {
  $('pdfFind').hidden = true; find.run++;
  const v = find.view, pages = new Set(find.matches.map(m => m.page));
  Object.assign(find, { query: '', matches: [], cur: -1, goal: null, pending: null });
  if (v) pages.forEach(i => paintFind(v, i));
  showFindCount();
}
let findT;
$('findInput').addEventListener('input', () => { clearTimeout(findT); findT = setTimeout(() => runFind(true), 200); });
$('findInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    e.preventDefault(); clearTimeout(findT);
    if (normalize($('findInput').value).trim() !== find.query || find.view !== view) return runFind(true);
    gotoMatch(find.cur + (e.shiftKey ? -1 : 1));
  } else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
});
$('findNext').onclick = () => gotoMatch(find.cur + 1);
$('findPrev').onclick = () => gotoMatch(find.cur - 1);
$('findClose').onclick = closeFind;
$('findBtn').onclick = openFind;

// The pages on screen and their scales (PDF points to pixels), or null before there is a PDF.
export const pdfPages = () => view && { els: view.els, scales: view.scales };

Object.assign(app, { refitNow, loadPdf, resetPdf, renderPdfPage, syncToPdf, openFind, refitPdf, pdfFacts, pdfPages });
