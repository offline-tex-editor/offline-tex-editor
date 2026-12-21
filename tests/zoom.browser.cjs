// Optional Playwright test of zooming the PDF: buttons, keys, Ctrl+scroll, a real touchpad pinch and a two-finger
// touch pinch (through Chrome's own input), none of which may zoom the whole page. The spot under the pointer stays
// in place, the PDF is not downloaded again, no page in view goes blank, the keys stay the browser's while the editor
// has the focus, and find, a recompile and another view mode work while zoomed. Uses a temporary project.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ote-zoom-'));
  const body = Array.from({ length: 12 }, (_, i) => `Page ${i + 1} text.${i === 1 || i === 9 ? ' The needle is here.' : ''}`);
  fs.mkdirSync(path.join(root, 'build'));
  const typeset = () => {
    fs.writeFileSync(path.join(root, 'main.tex'),
      ['\\documentclass{article}', '\\begin{document}', body.join('\n\\newpage\n'), '\\end{document}'].join('\n'));
    execFileSync('pdflatex', ['-interaction=nonstopmode', '-halt-on-error', '-synctex=1', '-output-directory=build', 'main.tex'],
      { cwd: root });
  };
  typeset();
  const port = process.env.ZOOM_TEST_PORT || '9023', url = `http://127.0.0.1:${port}`;
  const server = spawn('python3', ['-m', 'offline_tex_editor', '--root', root, '--port', port, '--no-initial-compile', '--no-ai'],
    { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', browser;
  server.stdout.on('data', data => { output += data; }); server.stderr.on('data', data => { output += data; });
  const pause = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    for (let n = 0; n < 200; n++) {
      try { if ((await fetch(url + '/api/files')).ok) break; } catch {}
      await pause();
    }
    browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'],   // as on Windows and Linux
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, hasTouch: true });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const errors = [];
    let pdfLoads = 0;
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (new URL(request.url()).pathname === '/pdf') pdfLoads++; });
    const wait = async (predicate, arg, what) => {
      for (let n = 0; n < 300; n++) { if (await page.evaluate(predicate, arg)) return; await pause(); }
      throw new Error(`timed out: ${what || predicate}`);
    };
    // Every page in view drawn at the size it has now, rather than stretched.
    const settled = () => wait(async () => {
      const { app } = await import('/static/util.js'), w = document.querySelector('#pdfWrap').getBoundingClientRect();
      const inView = [...document.querySelectorAll('#pdf .page')].filter(p => {
        const b = p.getBoundingClientRect(); return b.bottom > w.top && b.top < w.bottom;
      });
      return !app.pdf.rendering && !document.querySelector('#pdf.zooming') && inView.length &&
        inView.every(p => p.querySelector('canvas') && p.querySelector('canvas').style.width === p.style.width);
    }, null, 'the pages in view to be drawn');
    const label = () => page.locator('#zoomFit').textContent();
    const firstWidth = () => page.locator('#pdf .page').first().evaluate(e => e.getBoundingClientRect().width);
    const scroll = () => page.evaluate(() => { const w = document.querySelector('#pdfWrap'); return [w.scrollTop, w.scrollLeft]; });
    const scrollTo = (top, left = 0) => page.evaluate(([top, left]) => {
      const w = document.querySelector('#pdfWrap'); w.scrollTop = top === 'end' ? w.scrollHeight : top; w.scrollLeft = left;
    }, [top, left]);
    // Where a point of the window is on the PDF: page number and shares of the page's size.
    const spotAt = (x, y) => page.evaluate(([x, y]) => {
      for (const e of document.querySelectorAll('#pdf .page')) {
        const r = e.getBoundingClientRect();
        if (y >= r.top && y <= r.bottom) return { page: +e.dataset.page, fx: (x - r.left) / r.width, fy: (y - r.top) / r.height };
      }
      return null;
    }, [x, y]);
    const sameSpot = (a, b, what) => assert.ok(a && b && a.page === b.page && Math.abs(a.fx - b.fx) < 0.005 &&
      Math.abs(a.fy - b.fy) < 0.005, `${what}: ${JSON.stringify([a, b])}`);
    const pageScale = () => page.evaluate(() => [window.visualViewport.scale, window.devicePixelRatio, window.innerWidth]);
    const fit = async () => { await page.locator('#zoomFit').click(); await settled(); assert.equal(await label(), '100%'); };

    await page.goto(url);
    await wait(async () => (await import('/static/util.js')).state.current === 'main.tex');
    await page.locator('#auto').uncheck();
    await settled(); await pause(400); await settled();
    const unzoomed = await pageScale(), fitted = await firstWidth(), loads = pdfLoads;
    assert.equal(await label(), '100%');
    // The scroll bar's place is kept free when the pages need none. Pages fit to the width would get wider without it
    // and, at some window heights, need it again: an endless loop.
    const widths = await page.evaluate(() => {
      const w = document.querySelector('#pdfWrap'), pdf = document.querySelector('#pdf'), out = [w.offsetWidth, w.clientWidth];
      pdf.style.display = 'none'; out.push(w.clientWidth); pdf.style.display = '';
      return out;
    });
    assert.ok(widths[0] > widths[1] && widths[1] === widths[2], `pane, with pages, without: ${widths}`);
    const box = await page.locator('#pdfWrap').boundingBox();
    const x = Math.round(box.x + box.width * 0.3), y = Math.round(box.y + box.height * 0.4);

    // Buttons: 100% -> 110% -> 125%, and back to the width with the zoom level.
    await page.locator('#zoomIn').click(); await page.locator('#zoomIn').click();
    assert.equal(await label(), '125%');
    await settled();
    assert.ok(Math.abs(await firstWidth() / fitted - 1.25) < 0.02, `width ${await firstWidth()} vs ${fitted}`);
    await page.locator('#zoomOut').click(); await settled();
    assert.equal(await label(), '110%');
    await fit();
    assert.ok(Math.abs(await firstWidth() - fitted) < 1);

    // Ctrl+scroll over the PDF zooms it around the pointer: the spot stays there at every step, also while the
    // images are still stretched, and once the pages are drawn again.
    await scrollTo(2000); await settled();
    await page.mouse.move(x, y);
    const before = await spotAt(x, y);
    await page.keyboard.down('Control');
    for (let i = 0; i < 3; i++) {
      await page.mouse.wheel(0, -100); await pause(30);
      sameSpot(await spotAt(x, y), before, `step ${i + 1}`);
    }
    await page.keyboard.up('Control');
    assert.equal(await label(), '212%');   // three wheel steps of e^0.25
    await settled();
    assert.deepEqual(await pageScale(), unzoomed);
    sameSpot(await spotAt(x, y), before, 'drawn again');

    // Zoomed wider than the pane, the page can still be scrolled to its left edge.
    await scrollTo(0, 0);
    const left = await page.evaluate(() => document.querySelector('#pdf .page').getBoundingClientRect().left
      - document.querySelector('#pdfWrap').getBoundingClientRect().left);
    assert.ok(left >= 0, `page cut off on the left by ${-left}px`);

    // Zoomed in, only the pages near the view keep their canvases.
    const drawn = () => page.locator('#pdf .page:has(canvas)').evaluateAll(es => es.map(e => +e.dataset.page));
    await settled(); await pause(400);
    assert.ok((await drawn()).every(n => n <= 5), `drawn at the top: ${await drawn()}`);
    await scrollTo('end'); await settled(); await pause(400);
    assert.ok((await drawn()).every(n => n >= 8), `drawn at the end: ${await drawn()}`);

    // Zooming again and again before the pages are drawn (several in view, each slow to draw): the old images
    // stand in, so no page in view goes blank.
    await fit(); await scrollTo(0);
    for (let i = 0; i < 5; i++) await page.locator('#zoomOut').click();
    assert.equal(await label(), '50%');
    await settled(); await pause(400);
    const blank = await page.evaluate(async bytes => {
      const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');   // the module the editor uses
      const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false }).promise;
      const proto = Object.getPrototypeOf(await doc.getPage(1)), render = proto.render;
      await doc.destroy();
      proto.render = function (params) {
        const task = render.call(this, params), done = task.promise;
        Object.defineProperty(task, 'promise', { value: done.then(() => new Promise(r => setTimeout(r, 250))) });
        return task;
      };
      const w = document.querySelector('#pdfWrap').getBoundingClientRect(), out = [];
      for (const id of ['zoomIn', 'zoomOut', 'zoomIn', 'zoomIn']) {
        document.getElementById(id).click();
        for (let n = 0; n < 9; n++) {
          for (const p of document.querySelectorAll('#pdf .page')) {
            const b = p.getBoundingClientRect();
            if (b.bottom > w.top && b.top < w.bottom && !p.querySelector('canvas')) out.push([id, n, +p.dataset.page]);
          }
          await new Promise(r => setTimeout(r, 20));
        }
      }
      proto.render = render;
      return out;
    }, [...fs.readFileSync(path.join(root, 'build', 'main.pdf'))]);
    assert.deepEqual(blank, [], 'blank pages');
    await settled();
    assert.equal(pdfLoads, loads, 'zooming downloaded the PDF again');

    // The keys. prevented: the editor took the key; otherwise it is the browser's, which zooms the whole page.
    await page.evaluate(() => window.addEventListener('keydown', e => { window.prevented = e.defaultPrevented; }));
    const press = async key => { await page.keyboard.press(key); return page.evaluate(() => window.prevented); };
    const focusEditor = () => page.evaluate(async () => (await import('/static/util.js')).app.cm.focus());
    await fit();
    // While you type in the editor, or a box beside the PDF, they are the browser's, also with the pointer on the PDF.
    await page.mouse.move(x, y);
    await focusEditor();
    for (const key of ['Control+=', 'Control+-', 'Control+0']) assert.equal(await press(key), false, key);
    await page.locator('#sideTabs [data-tab="search"]').click();
    await page.mouse.move(x, y);
    await page.locator('#searchInput').focus();
    assert.equal(await press('Control+='), false);
    assert.equal(await label(), '100%');
    // Clicking the PDF takes the focus from the editor, so they zoom the PDF, wherever the pointer goes then.
    await focusEditor();
    await page.mouse.click(x, y); await page.mouse.move(5, 5);
    assert.equal(await press('Control+='), true);
    assert.equal(await label(), '110%');
    assert.equal(await press('Control+-'), true);
    assert.equal(await press('Control+-'), true);
    assert.equal(await label(), '90%');
    assert.equal(await press('Control+0'), true);
    assert.equal(await label(), '100%');
    await focusEditor();   // back to typing, with the keyboard
    assert.equal(await press('Control+='), false);
    // Also in the PDF's own search box, and after the zoom buttons.
    await page.locator('#findBtn').click();
    assert.equal(await press('Control+='), true);
    await page.locator('#findClose').click();
    await page.locator('#zoomFit').click(); await page.mouse.move(5, 5);
    assert.equal(await press('Control+='), true);
    assert.equal(await label(), '110%');
    await fit();

    // Find: the matches stay highlighted through a zoom, and "next match" right after a zoom step, before the pages
    // are drawn again, goes there.
    await page.locator('#findBtn').click();
    await page.locator('#findInput').fill('needle');
    await wait(() => !!document.querySelector('#pdf .page[data-page="2"] .hl.cur'), null, 'the first match');
    await page.locator('#zoomIn').click(); await page.locator('#findNext').click();
    const atMatch = ([n, count]) => document.querySelector('#findCount').textContent === count &&
      document.querySelector('#pageNum').value === String(n) && !!document.querySelector(`#pdf .page[data-page="${n}"] .hl.cur`);
    await wait(atMatch, [10, '2 of 2'], 'the next match');
    await page.locator('#zoomIn').click(); await settled();
    await wait(atMatch, [10, '2 of 2'], 'the match after a zoom');
    await page.locator('#findClose').click();

    // A real touchpad pinch (Chrome turns it into Ctrl+wheel events).
    await fit(); await scrollTo(1500); await settled();
    const pinchedAt = await spotAt(x, y);
    await cdp.send('Input.synthesizePinchGesture', { x, y, scaleFactor: 1.6, relativeSpeed: 400, gestureSourceType: 'mouse' });
    await settled();
    assert.deepEqual(await pageScale(), unzoomed);
    const pinched = parseInt(await label(), 10);
    assert.ok(pinched > 130 && pinched < 190, `pinched to ${pinched}%`);
    sameSpot(await spotAt(x, y), pinchedAt, 'the pinched spot');

    // Two fingers on a touch screen, moving apart and to the side: the spot between them goes with them.
    await fit();
    const touch = (type, d, dx = 0) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [
      { x: x + dx - d, y, id: 1 }, { x: x + dx + d, y, id: 2 }] });
    const touched = await spotAt(x, y);
    await touch('touchStart', 40);
    for (let d = 45; d <= 80; d += 5) await touch('touchMove', d, d - 40);
    await touch('touchEnd', 80);
    await settled();
    assert.deepEqual(await pageScale(), unzoomed);
    assert.equal(await label(), '200%');
    sameSpot(await spotAt(x + 40, y), touched, 'the spot between the fingers');

    // Pressing Ctrl while a flick still scrolls (for Ctrl+S, say) does not zoom, a pinch right after scrolling does.
    const zoomAfter = ({ key, wait }) => page.evaluate(async ({ key, wait }) => {
      const w = document.querySelector('#pdfWrap'), label = () => document.querySelector('#zoomFit').textContent;
      const at = w.getBoundingClientRect(), from = label();
      const spin = ctrlKey => w.dispatchEvent(new WheelEvent('wheel', { deltaY: -20, ctrlKey, bubbles: true, cancelable: true,
                                                                        clientX: at.left + 50, clientY: at.top + 50 }));
      const ctrl = (type, ctrlKey) => document.body.dispatchEvent(new KeyboardEvent(type, { key: 'Control', ctrlKey, bubbles: true }));
      for (let i = 0; i < 3; i++) { spin(false); await new Promise(r => setTimeout(r, 16)); }
      if (key) ctrl('keydown', true);
      await new Promise(r => setTimeout(r, wait));
      for (let i = 0; i < 3; i++) { spin(true); await new Promise(r => setTimeout(r, 16)); }
      ctrl('keyup', false);
      return label() !== from;
    }, { key, wait });
    await fit();
    assert.equal(await zoomAfter({ key: true, wait: 16 }), false, 'the rest of a flick zoomed');
    assert.equal(await zoomAfter({ key: false, wait: 16 }), true, 'a pinch right after scrolling did not zoom');
    assert.equal(await zoomAfter({ key: true, wait: 300 }), true, 'Ctrl+scroll after scrolling did not zoom');

    // A recompile keeps the zoom and the place, across and down, and so does zooming while the new PDF loads.
    await fit();
    await page.locator('#zoomIn').click(); await page.locator('#zoomIn').click(); await page.locator('#zoomIn').click();
    await settled();
    await scrollTo(2500, 120); await settled();
    const place = await scroll();
    const reload = () => page.evaluate(async () => { await (await import('/static/util.js')).app.loadPdf(); });
    const reloads = pdfLoads;
    await reload(); await settled(); await pause(300);
    assert.equal(pdfLoads, reloads + 1);
    assert.equal(await label(), '150%');
    (await scroll()).forEach((v, i) => assert.ok(Math.abs(v - place[i]) < 2, `scrolled from ${place} to ${v}`));
    const slowPdf = async route => { await pause(500); await route.continue(); };
    await page.route(u => u.pathname === '/pdf', slowPdf);
    await page.mouse.move(x, y);
    const middle = await spotAt(x, y), slow = reload();
    slow.catch(() => {});   // awaited below, unless a check fails first
    await pause(100);
    await page.keyboard.down('Control'); await page.mouse.wheel(0, 50); await page.keyboard.up('Control');
    await wait(() => document.querySelector('#zoomFit').textContent === '117%', null, 'the zoom level');   // 150% / e^0.25
    await slow; await settled();
    await page.unroute(u => u.pathname === '/pdf', slowPdf);
    assert.equal(await label(), '117%');
    assert.equal(pdfLoads, reloads + 2);
    assert.ok(Math.abs(await firstWidth() / fitted - 1.168) < 0.01, `width ${await firstWidth()} vs ${fitted}`);
    sameSpot(await spotAt(x, y), middle, 'zoomed while the PDF loaded');

    // A page added at the end does not move the view either.
    await scrollTo(2500); await settled();
    const kept = await spotAt(x, y);
    body.push('Page 13 text.'); typeset();
    await reload();
    await wait(() => document.querySelector('#pageCount').textContent === '13', null, 'the new page');
    await settled();
    sameSpot(await spotAt(x, y), kept, 'a page added at the end');
    const reloaded = pdfLoads;

    // Another view mode lays the same document out again at the new width, and a reload of the page keeps the zoom.
    await page.locator('#viewMode').selectOption('separate'); await page.locator('#pdfViewTab').click(); await settled();
    assert.ok(await firstWidth() > fitted * 1.5);
    assert.equal(await press('Control+='), true);   // only the PDF is shown: its tab has the focus
    assert.equal(await label(), '125%');
    await page.locator('#viewMode').selectOption('split'); await settled();
    assert.equal(pdfLoads, reloaded, 'another pane width downloaded the PDF again');
    await page.reload(); await settled();
    assert.equal(await label(), '125%');
    assert.ok(Math.abs(await firstWidth() / fitted - 1.25) < 0.02);

    // At the largest zoom on a sharp screen, a page's image has at most 16 megapixels: it takes 64 MB already.
    await page.evaluate(() => Object.defineProperty(window, 'devicePixelRatio', { value: 3 }));
    while (!await page.locator('#zoomIn').isDisabled()) await page.locator('#zoomIn').click();
    assert.equal(await label(), '400%');
    await settled();
    const largest = await page.locator('#pdf canvas').evaluateAll(cs => Math.max(...cs.map(c => c.width * c.height)));
    assert.ok(largest > 15e6 && largest <= 16777216, `${largest} pixels`);
    assert.deepEqual(errors, []);
    console.log('zoom: buttons, keys, Ctrl+scroll, touchpad and touch pinch, editor focus, find, recompile, view mode and reload work');
  } catch (error) {
    console.error(output.split('\n').filter(line => !/"(GET|POST) /.test(line)).join('\n'));
    throw error;
  } finally {
    await browser?.close();
    server.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });
