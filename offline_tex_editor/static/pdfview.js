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
// Zoom is relative to the pane's width: 1 fits the page width.
const MIN_ZOOM = 0.25, MAX_ZOOM = 4;
const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
const clampZoom = z => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number.isFinite(z) ? z : 1));
let zoom = clampZoom(store.get('zoom', 1));
// As in pdf.js's own viewer, only the pages in view and next to it are drawn, one at a time: drawing every page of
// a 70-page paper kept the editor busy for many seconds after each compile, and scrolling stuttered meanwhile.
// Pages more than KEEP pages away from the view lose their canvas again (KEEP_ZOOMED zoomed in past ZOOMED, where
// each canvas is bigger), and a canvas has at most MAX_CANVAS_PIXELS pixels (past that, a page is drawn less sharp),
// so memory stays bounded however long the document is and however far it is zoomed.
const KEEP = 8, KEEP_ZOOMED = 3, ZOOMED = 1.5, MAX_CANVAS_PIXELS = 16777216;
const GAP = 12;   // above, between and below the pages, as #pdf in app.css

// The PDF on screen: pages, their elements, scales and places (at), and per page the draw promise, the indexed text
// and the text layer's spans. A recompile, another zoom or another pane width builds a new view, so work for an old
// one checks `v === view` and stops.
let view = null;
let loading = null;
// A new PDF (a compile, another program) arrived while the pane was hidden: it is loaded when the pane is shown
// again, and before Find, SyncTeX or the page number use the view.
let stale = false;
function newView(doc, pages, width, zoomLevel) {
  const base = pages.map(page => page.getViewport({ scale: 1 }));
  const els = pages.map((_, i) => el('div', { className: 'page', dataset: { page: i + 1 } }));
  const scales = base.map(b => (width - 28) / b.width * zoomLevel);
  const v = { doc, pages, base, els, scales, width, zoom: zoomLevel, at: [], drawn: new Map(), gen: [], busy: false, tasks: [], current: -1,
              layers: new Map(), placeholders: new Set(), text: new Map(), links: new Map(),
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
  sizePages(v, zoomLevel);
  return v;
}

// Size the pages for zoom z, and note where each one is in the pane: reading that from the page instead would make
// the browser lay the pane out again on every scroll frame.
function sizePages(v, z) {
  let top = GAP;
  v.at = v.els.map((e, i) => {
    const scale = v.scales[i] * z / v.zoom, width = v.base[i].width * scale, height = v.base[i].height * scale;
    e.style.width = width + 'px'; e.style.height = height + 'px';
    const at = { top, bottom: top + height, width, height };
    top += height + GAP;
    return at;
  });
}

async function drawPage(v, i) {
  const page = v.pages[i], scale = v.scales[i], vp = page.getViewport({ scale });
  const dpr = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / (vp.width * vp.height)));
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
  await addLinks(v, i, drawing);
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

// Load the compiled PDF (again) and show it.
export function loadPdf() {
  const width = $('pdfWrap').clientWidth;
  if ($('pdfPane').hidden || width <= 28) { stale = true; return Promise.resolve(); }
  if (loading) return loading;
  stale = false;
  loading = renderPdf(width, zoom).finally(() => {
    loading = null; pdf.rendering = false;
    if (view && !fits(view)) refitNow();   // resized or zoomed meanwhile
  });
  return loading;
}

async function renderPdf(width, renderZoom) {
  pdf.rendering = true;
  // The spot at the top of the view. The new PDF opens where the view is when it replaces the old one, not where it
  // was when loading started: the view can move meanwhile (a scroll, a zoom, or Find going to a match).
  const wrap = $('pdfWrap');
  let spot = null;
  const look = () => { if (view && !$('pdfPane').hidden) spot = spotAt(view, wrap.clientWidth / 2, 0); return spot; };
  look();
  try {
    const res = await fetch('/pdf?t=' + Date.now());
    if (!res.ok) { pdf.rendering = false; if (res.status === 404 && !view) $('pdfEmpty').textContent = 'No PDF yet — press Recompile.'; return; }
    const data = await res.arrayBuffer();
    const doc = await pdfjsLib.getDocument({ data, ...OPEN }).promise;
    // 1) lay out every page (cheap), 2) draw the pages that will be in view before swapping, so a recompile does
    // not flash blank pages, 3) swap, 4) draw the pages near the view as it scrolls.
    const pages = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
    const v = newView(doc, pages, width, renderZoom);
    for (let tries = 0; tries < 3; tries++) {   // the view moved while they were drawn: draw the pages now in view
      const top = wrap.scrollTop, [first, last] = inView(v, topOf(v, look()));
      for (let i = first; i <= last; i++) await v.draw(i);
      if (wrap.scrollTop === top) break;
    }
    look();
    const old = view;
    show(v, spot);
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

// The PDF on screen at another zoom or pane width: the same document laid out again, without downloading it.
function relayout() {
  const wrap = $('pdfWrap'), old = view;
  if ($('pdfPane').hidden || wrap.clientWidth <= 28) return;   // shown again: refitNow
  const v = newView(old.doc, old.pages, wrap.clientWidth, zoom);
  v.text = old.text; v.textReady = old.textReady;   // the same text, so Find's matches stay right too
  v.links = old.links;
  show(v, spotAt(old, wrap.clientWidth / 2, 0));
  if (find.view === old) find.view = v;
  // A search, or a jump to a match, that had not finished on the old view goes on in this one.
  if (find.pending || (find.query && find.view !== v)) runFind(false);
  drawNear(v);
}

// Put a view on screen in place of the old one, with the spot at the top of the pane.
function show(v, spot) {
  const old = view, same = old?.doc === v.doc;
  // Resized (another view mode, a dragged splitter) or zoomed: until they are drawn again, the pages around the
  // view show their old image stretched to the new size, instead of nothing.
  if (same) {
    const [first, last] = inView(v, topOf(v, spot));
    for (const i of new Set([...old.drawn.keys(), ...old.placeholders])) {
      const c = old.els[i].querySelector('canvas');
      if (!c || i < first - KEEP_ZOOMED || i > last + KEEP_ZOOMED) continue;
      c.style.width = c.style.height = '100%'; v.els[i].prepend(c); v.placeholders.add(i);
    }
  }
  old?.tasks.forEach(t => t?.cancel());
  $('pdf').replaceChildren(...v.els); view = v;
  stretch(zooming.to ?? zoom);   // zoomed while this view was loading
  app.onPdfShown?.(same);
  if (spot) goToSpot(v, spot, $('pdfWrap').clientWidth / 2, 0);
  $('pageCount').textContent = v.pages.length; updatePageNum();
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

// ---------- zoom ----------
// A spot in the PDF: on which page, how far across and down it (as shares of its size), and how far above or below
// it, for a spot between two pages. (x, y) is a place in the pane, from its top left corner.
function spotAt(v, x, y) {
  const wrap = $('pdfWrap'), across = wrap.scrollLeft + x, down = wrap.scrollTop + y;
  let page = v.at.findIndex(p => p.bottom + GAP / 2 > down);
  if (page < 0) page = v.at.length - 1;
  const p = v.at[page], inside = Math.min(Math.max(down, p.top), p.bottom);
  return { page, fx: (across - v.els[page].offsetLeft) / p.width, fy: (inside - p.top) / p.height, beside: down - inside };
}
// How far down the pane's contents a spot is (the last page, if the PDF got shorter).
function topOf(v, spot) {
  if (!spot) return 0;
  const p = v.at[Math.min(spot.page, v.at.length - 1)];
  return p.top + spot.fy * p.height + spot.beside;
}
// Scroll so that the spot is at (x, y) in the pane.
function goToSpot(v, spot, x, y) {
  const wrap = $('pdfWrap'), page = Math.min(spot.page, v.at.length - 1);
  wrap.scrollTop = topOf(v, spot) - y;
  wrap.scrollLeft = v.els[page].offsetLeft + spot.fx * v.at[page].width - x;
}

// While a pinch or Ctrl+scroll goes on, the pages on screen only change size, their images stretched (blurry for a
// moment), with the spot under the pointer kept in place. A short pause after the last step draws them at the new zoom.
// to: the zoom so far, or null. spot: what is kept at (x, y). top, left: where that scrolled the pane.
const zooming = { to: null, timer: 0, spot: null, x: 0, y: 0, top: 0, left: 0 };
function stretch(z) {
  sizePages(view, z);
  $('pdf').classList.toggle('zooming', z !== view.zoom);
}
// from: where (x, y) was a moment ago, when the spot moves with it, as with two fingers. Otherwise another (x, y) is
// about another spot.
function zoomTo(z, x, y, { delay = 180, from = null } = {}) {
  const wrap = $('pdfWrap'), g = zooming;
  if (!view || $('pdfPane').hidden) return;
  const scrolled = wrap.scrollTop !== g.top || wrap.scrollLeft !== g.left, moved = !from && (x !== g.x || y !== g.y);
  if (g.to === null || scrolled || moved) g.spot = spotAt(view, ...(from || [x, y]));
  g.to = clampZoom(z);
  stretch(g.to);
  goToSpot(view, g.spot, x, y);
  Object.assign(g, { x, y, top: wrap.scrollTop, left: wrap.scrollLeft });
  showZoom(g.to);
  clearTimeout(g.timer); g.timer = setTimeout(commitZoom, delay);
}
const zoomBy = (factor, x, y, options) => zoomTo((zooming.to ?? zoom) * factor, x, y, options);
// Draw the pages at the zoom that a pinch, scroll or button has reached, now rather than after the pause.
function commitZoom() {
  if (zooming.to === null) return;
  clearTimeout(zooming.timer);
  zoom = zooming.to; zooming.to = null; store.set('zoom', zoom);
  refitNow();
}
function showZoom(z) {
  $('zoomFit').textContent = Math.round(z * 100) + '%';
  $('zoomOut').disabled = z <= MIN_ZOOM; $('zoomIn').disabled = z >= MAX_ZOOM;
}
showZoom(zoom);
// The buttons and keys zoom around the middle of the pane.
function zoomFromBar(z) {
  app.showPdf();
  const wrap = $('pdfWrap');
  if (view) zoomTo(z, wrap.clientWidth / 2, wrap.clientHeight / 2, { delay: 100 });
  else { zoom = clampZoom(z); store.set('zoom', zoom); showZoom(zoom); }   // for the first PDF
}
// From step to step: …, 90%, 100%, 110%, 125%, …
function zoomStep(up) {
  const z = zooming.to ?? zoom;
  zoomFromBar(up ? STEPS.find(s => s > z * 1.01) ?? MAX_ZOOM : STEPS.findLast(s => s < z / 1.01) ?? MIN_ZOOM);
}
$('zoomIn').onclick = () => zoomStep(true);
$('zoomOut').onclick = () => zoomStep(false);
$('zoomFit').onclick = () => zoomFromBar(1);

// Pinching on a touchpad arrives as wheel events with ctrlKey set (Chrome, Edge, Firefox), as does Ctrl+scroll: zoom
// the PDF, not the whole page. A pinch sends many small steps, a mouse wheel few large ones (limited per step).
const pane = $('pdfPane');
const inPane = e => { const r = $('pdfWrap').getBoundingClientRect();
                      return [Math.min(Math.max(e.clientX - r.left, 0), r.width), Math.min(Math.max(e.clientY - r.top, 0), r.height)]; };
// A flick keeps scrolling for a while after the fingers left the touchpad. Pressing Ctrl meanwhile (for Ctrl+S, say)
// must not turn the rest of it into a zoom; a pinch right after scrolling, where no key is down, must.
const wheel = { last: 0, scrolling: false, key: false };
for (const type of ['keydown', 'keyup'])
  document.addEventListener(type, e => { wheel.key = e.ctrlKey || e.metaKey; }, true);
window.addEventListener('blur', () => { wheel.key = false; });
pane.addEventListener('wheel', e => {
  const goesOn = e.timeStamp - wheel.last < 150;
  wheel.last = e.timeStamp;
  if (!e.ctrlKey && !e.metaKey) { wheel.scrolling = true; return; }
  e.preventDefault();
  wheel.scrolling &&= goesOn && wheel.key;
  const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
  if (dy && !wheel.scrolling) zoomBy(Math.exp(-Math.max(-25, Math.min(25, dy)) / 100), ...inPane(e));
}, { passive: false });
// Two fingers on a touch screen. One finger scrolls as usual.
const fingers = ([a, b]) => ({ apart: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
                               clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 });
let pinch = null;   // where the two fingers were last
const touched = e => { pinch = e.touches.length === 2 ? fingers(e.touches) : null; };
for (const type of ['touchstart', 'touchend', 'touchcancel']) pane.addEventListener(type, touched, { passive: true });
pane.addEventListener('touchmove', e => {
  if (!pinch) return;
  if (e.cancelable) e.preventDefault();
  const now = fingers(e.touches);
  if (pinch.apart && now.apart) zoomBy(now.apart / pinch.apart, ...inPane(now), { from: inPane(pinch) });
  pinch = now;
}, { passive: false });
// Safari sends events of its own for a touchpad pinch (on a touch screen, besides the touches above).
let safari = 1;
pane.addEventListener('gesturestart', e => { e.preventDefault(); safari = e.scale; });
pane.addEventListener('gesturechange', e => {
  e.preventDefault();
  if (!pinch) zoomBy(e.scale / safari, ...inPane(e));
  safari = e.scale;
});
pane.addEventListener('gestureend', e => e.preventDefault());

// Ctrl/Cmd with = (or +), - and 0 zoom the PDF when it is what you are working in. While you type in the editor, or
// in a box outside the PDF, they zoom the browser's page as usual, wherever the pointer is.
let pointed = false, clicked = false;
pane.addEventListener('pointerenter', () => { pointed = true; });
pane.addEventListener('pointerleave', () => { pointed = false; });
document.addEventListener('pointerdown', e => { clicked = pane.contains(e.target); }, true);
function keysZoomPdf() {
  const at = document.activeElement;
  if (pane.contains(at) || $('zoomBar').contains(at)) return true;
  if (at?.matches('input, textarea, select, [contenteditable]')) return false;
  return pointed || clicked || $('editorWrap').hidden;
}
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.defaultPrevented) return;
  if (pane.hidden || !$('diffView').hidden || !$('preview').hidden || !keysZoomPdf()) return;
  if (e.key === '=' || e.key === '+') zoomStep(true);
  else if (e.key === '-' || e.key === '_') zoomStep(false);
  else if (e.key === '0' || (e.code === 'Digit0' && !e.shiftKey)) zoomFromBar(1);   // Digit0: à on a French keyboard
  else return;
  e.preventDefault();
});

// The pane changed size. Nothing to do if its width did not change (the observer also fires once at start-up).
// While a splitter is dragged, refitPdf waits for the size to settle; a switch of view mode refits at once.
const fits = v => v.width === $('pdfWrap').clientWidth && v.zoom === zoom;
function refitNow() {
  if (!view || stale) loadPdf();
  else if (!fits(view)) relayout();
  else drawNear(view);
}
const refitPdf = debounce(refitNow, 300);
window.addEventListener('resize', refitPdf);
new ResizeObserver(refitPdf).observe($('pdfWrap'));

// The newest PDF, at the pane's size now.
async function ensurePdf() {
  commitZoom();
  if (!view || loading || stale) await loadPdf();
  if (view && !fits(view)) relayout();
}

// ---------- page number ----------
const pageEls = () => view ? view.els : [];
function updatePageNum() {
  if (!view || !view.els.length || document.activeElement === $('pageNum')) return;
  const wrap = $('pdfWrap'), mid = wrap.scrollTop + wrap.clientHeight / 2;
  let cur = 1;
  while (cur < view.at.length && view.at[cur].top <= mid) cur++;
  $('pageNum').value = cur;
}
let pageT, lastScroll = 0;
$('pdfWrap').addEventListener('scroll', () => { lastScroll = performance.now(); if (!pageT) pageT = requestAnimationFrame(() => { pageT = 0; updatePageNum(); if (view) drawNear(view); }); });

// The first and last page in view, or in view once the pane is scrolled to top.
function inView(v, top = $('pdfWrap').scrollTop) {
  const bottom = top + $('pdfWrap').clientHeight, at = v.at;
  let a = at.findIndex(p => p.bottom >= top);
  if (a < 0) a = at.length - 1;
  let b = a;
  while (b + 1 < at.length && at[b + 1].top <= bottom) b++;
  return [a, b];
}
// Forget the canvases of pages far from the view, then draw the pages in view and next to it, one at a time and
// the most useful first, picked again after each page: scrolling past pages does not pile up work for them.
function drawNear(v) {
  // Shown again, or zoomed: refitNow calls this.
  if (v !== view || !v.els.length || $('pdfPane').hidden || zooming.to !== null) return;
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
  v.els[i].querySelectorAll('canvas, .textLayer, .pdfLinks, .pageError').forEach(e => e.remove());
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
  if (followedLink) return;   // the first click of this double-click already followed a link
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
  showLine(div, r.y * view.scales[r.page - 1] - 14);
}
$('syncBtn').onclick = syncToPdf;
// Scroll to a line of a page, a third down the pane, and mark it for a moment. top: how far down the page it starts.
function showLine(div, top) {
  $('pdfWrap').scrollTop = div.offsetTop + top + 14 - $('pdfWrap').clientHeight / 3;
  const m = el('div', { className: 'mark' }); m.style.top = top + 'px'; div.appendChild(m);
  setTimeout(() => { m.style.opacity = 0; }, 900); setTimeout(() => m.remove(), 2200);
}

// ---------- links: \ref, \cite, the table of contents, footnotes, \url (written by hyperref) ----------
// The link elements on a page take no mouse events, since they would be in the way of selecting text that starts or
// ends at a citation (to comment on it, say). They are there for the keyboard and screen readers; for the mouse, the
// link at the pointer is looked up.
let followedLink = false;
function pageLinks(v, i) {
  if (!v.links.has(i)) v.links.set(i, v.pages[i].getAnnotations().then(all =>
    all.filter(a => a.subtype === 'Link' && (a.url || a.dest))));   // url: only http(s), mailto and the like
  return v.links.get(i);
}
async function addLinks(v, i, drawing) {
  const links = await pageLinks(v, i);
  if (!links.length || v.drawn.get(i) !== drawing) return;
  const vp = v.pages[i].getViewport({ scale: 1 }), layer = el('div', { className: 'pdfLinks' });
  for (const link of links) {
    const [x1, y1, x2, y2] = vp.convertToViewportRectangle(link.rect);
    const a = link.url ? el('a', { href: link.url, target: '_blank', rel: 'noopener noreferrer', title: `Open ${link.url}` })
      : el('a', { href: '#', title: 'Go to this place in the PDF', onclick: e => { e.preventDefault(); goToDest(link.dest); } });
    a.setAttribute('aria-label', a.title);
    // in shares of the page, so that they are right at any zoom
    Object.assign(a.style, { left: Math.min(x1, x2) / vp.width * 100 + '%', top: Math.min(y1, y2) / vp.height * 100 + '%',
                             width: Math.abs(x2 - x1) / vp.width * 100 + '%', height: Math.abs(y2 - y1) / vp.height * 100 + '%' });
    layer.append(a);
  }
  v.els[i].append(layer);
}
async function goToDest(dest) {
  try {
    const doc = view.doc, to = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
    if (!to) return setStatus('this link leads nowhere in the PDF', 'err');
    const i = Number.isInteger(to[0]) ? to[0] : await doc.getPageIndex(to[0]);
    if (view?.doc !== doc) return;   // another PDF arrived during the lookup
    const div = view.els[i]; if (!div) return;
    // [page, how, …]: a place on the page, or (with no height given) the page itself
    const at = { XYZ: [to[2], to[3]], FitH: [null, to[2]], FitBH: [null, to[2]], FitR: [to[2], to[5]] }[to[1]?.name] || [];
    if (!Number.isFinite(at[1])) { $('pdfWrap').scrollTop = div.offsetTop - GAP; return; }
    const [x, y] = view.pages[i].getViewport({ scale: view.scales[i] }).convertToViewportPoint(at[0] || 0, at[1]);
    showLine(div, Math.max(0, y));
    const wrap = $('pdfWrap'), left = div.offsetLeft + x;   // zoomed in: across to it too
    if (left < wrap.scrollLeft || left > wrap.scrollLeft + wrap.clientWidth * .7) wrap.scrollLeft = left - 3 * GAP;
  } catch { setStatus('the PDF has just changed: click the link again', 'err'); }
}
function linkAt(ev) {
  const page = ev.target.closest('.page'); if (!page || ev.target.closest('button')) return null;
  return [...page.querySelectorAll('.pdfLinks a')].find(a => {
    const r = a.getBoundingClientRect();
    return ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
  }) || null;
}
const paneTitle = $('pdfWrap').title;
function hover(a) {
  $('pdf').classList.toggle('onLink', !!a);
  const title = a ? a.title : paneTitle;
  if ($('pdfWrap').title !== title) $('pdfWrap').title = title;
}
$('pdf').addEventListener('mousemove', ev => hover(ev.buttons ? null : linkAt(ev)));
$('pdf').addEventListener('mouseleave', () => hover(null));
$('pdf').addEventListener('click', ev => {
  if (ev.target.closest('.pdfLinks')) return;   // the link itself, clicked below or with the keyboard
  if (ev.detail > 1) return;   // keep the first click's decision until dblclick
  const a = window.getSelection().isCollapsed && linkAt(ev);
  followedLink = !!a;
  if (a) a.click();
});

// ---------- splitters ----------
(() => {
  const main = document.querySelector('main'), side = $('side'), sideSplit = $('sideSplit');
  const editor = $('editorWrap'), split = $('split');
  const minSide = 230, savedSide = store.get('sidebarWidth', 310);
  let preferredSide = Number.isFinite(savedSide) ? savedSide : 310;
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
  if (jump) commitZoom();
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
  commitZoom();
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
