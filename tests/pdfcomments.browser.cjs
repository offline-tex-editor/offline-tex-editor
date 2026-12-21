// Optional Playwright test of review comments made on the PDF. All edits use a temporary project: the example, with
// enough pages added that the last ones are unloaded while the view is at the top.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ote-pdfcomments-'));
  fs.cpSync(path.resolve(__dirname, '..', 'example'), root, { recursive: true });
  const mainTex = path.join(root, 'main.tex');
  fs.writeFileSync(mainTex, fs.readFileSync(mainTex, 'utf8').replace('\\bibliographystyle{plain}', ['\\clearpage',
    ...Array.from({ length: 24 }, (_, i) => `Filler page ${i + 1}.\n\\newpage`), 'Far away words to comment on.',
    '\\clearpage', '\\bibliographystyle{plain}'].join('\n')));
  const port = process.env.PDF_COMMENTS_TEST_PORT || '9005', url = `http://127.0.0.1:${port}`;
  const server = spawn('python3', ['-m', 'offline_tex_editor', '--root', root, '--port', port, '--no-ai'],
    { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', browser;
  server.stdout.on('data', data => { output += data; }); server.stderr.on('data', data => { output += data; });
  const pause = () => new Promise(resolve => setTimeout(resolve, 50));
  try {
    let ready = false;
    for (let n = 0; n < 200; n++) {
      try {
        const response = await fetch(url + '/api/files');
        if (response.ok && path.resolve((await response.json()).root) === fs.realpathSync(root)) { ready = true; break; }
      } catch {}
      await pause();
    }
    assert.ok(ready, output);
    browser = await chromium.launch({ headless: true,
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [], external = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url()) && !request.url().startsWith(url)) external.push(request.url()); });
    const wait = async (predicate, arg, tries = 400) => {
      for (let n = 0; n < tries; n++) { if (await page.evaluate(predicate, arg)) return; await pause(); }
      throw new Error(`Timed out: ${predicate}`);
    };
    // Select text in the PDF's text layer, from `start` (in one span) to the end of `end` (in the same or a later
    // span), then release the mouse there, as a person selecting with the mouse does.
    const selectInPdf = (start, end = start) => page.evaluate(([start, end]) => {
      const nodes = [...document.querySelectorAll('#pdf .textLayer span')].flatMap(s => [...s.childNodes].filter(n => n.nodeType === 3));
      const a = nodes.findIndex(n => n.textContent.includes(start));
      const b = nodes.findIndex((n, i) => i >= a && n.textContent.includes(end));
      if (a < 0 || b < 0) return false;
      const range = document.createRange();
      range.setStart(nodes[a], nodes[a].textContent.indexOf(start));
      range.setEnd(nodes[b], nodes[b].textContent.indexOf(end) + end.length);
      getSelection().removeAllRanges(); getSelection().addRange(range);
      nodes[b].parentElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
      return true;
    }, [start, end]);
    const draftQuote = () => page.evaluate(() => document.querySelector('#reviewDraft blockquote')?.textContent);
    const threads = () => fs.existsSync(path.join(root, '.comments')) ? fs.readdirSync(path.join(root, '.comments')).sort() : [];
    const info = id => JSON.parse(fs.readFileSync(path.join(root, '.comments', id, 'thread.json'), 'utf8'));

    await page.goto(url);
    await wait(() => /compiled/.test(document.querySelector('#status').textContent), null, 2400);
    await page.locator('#auto').uncheck();
    await page.locator('#compileBtn').click();   // references resolved, and a PDF that matches the sources
    await wait(() => /compiled/.test(document.querySelector('#status').textContent), null, 2400);
    // The newest PDF must be on screen: a PDF shown after a selection replaces the pages, and the selection with them.
    const shown = () => wait(async () => { const { app } = await import('/static/util.js'); const s = await (await fetch('/api/status')).json(); return !app.pdf.rendering && !!s.pdf_mtime && app.pdf.mtime === s.pdf_mtime; }, null, 1200);
    await shown();
    await wait(() => [...document.querySelectorAll('#pdf .textLayer span')].some(s => s.textContent.includes('Gaussian integral')), null, 600);
    await page.locator('#sideTabs [data-tab="review"]').click();
    await page.getByLabel('Your name').fill('Reviewer');

    // Select words in the PDF: a Comment button, and the comment lands on those words in the source.
    assert.ok(await selectInPdf('Gaussian integral'));
    await wait(() => !document.querySelector('#pdfComment').hidden);
    await page.locator('#pdfComment').click();
    await wait(() => !document.querySelector('#reviewDraft').hidden);
    assert.equal(await draftQuote(), 'Gaussian integral');
    assert.match(await page.locator('#reviewDraft').innerText(), /main\.tex:19[\s\S]*From the PDF, page 1: “Gaussian integral”/);
    await page.keyboard.type('Which integral?');
    await page.keyboard.press('Control+Enter');
    await wait(() => document.querySelectorAll('#reviewList .rvThread').length === 1);
    const [first] = threads();
    assert.deepEqual([info(first).origin, info(first).pdf, info(first).file, info(first).anchor.quote],
      ['pdf', { page: 1, text: 'Gaussian integral' }, 'main.tex', 'Gaussian integral']);
    assert.match(await page.locator('#reviewList').innerText(), /From the PDF, page 1/);

    // Text from an \input file lands in that file.
    assert.ok(await selectInPdf('small project'));
    await page.locator('#pdfComment').click();
    await wait(() => !document.querySelector('#reviewDraft').hidden);
    assert.equal(await draftQuote(), 'small project');
    assert.match(await page.locator('#reviewDraft .rvWhere').textContent(), /^sections\/introduction\.tex:3$/);
    await page.keyboard.type('Small?');
    await page.keyboard.press('Control+Enter');
    await wait(() => document.querySelectorAll('#reviewList .rvThread').length === 2);

    // Words the source writes differently: "Section 1 promised" is Section~\ref{sec:intro} promised in the source.
    assert.ok(await selectInPdf('Section', 'promised'));
    await page.locator('#pdfComment').click();
    await wait(() => !document.querySelector('#reviewDraft').hidden);
    assert.equal(await draftQuote(), 'Section~\\ref{sec:intro} promised');
    await page.locator('#reviewDraft button', { hasText: 'Cancel' }).click();
    await wait(() => document.querySelector('#reviewDraft').hidden);

    // Open threads are marked in the PDF margin; a marker opens the thread at its text.
    await wait(() => document.querySelectorAll('#pdf .rvPdfMark').length === 2);
    const boxes = await page.locator('#pdf .rvPdfMark').evaluateAll(ms => ms.map(m => m.getBoundingClientRect()));
    assert.ok(!(Math.abs(boxes[0].top - boxes[1].top) < 20 && Math.abs(boxes[0].left - boxes[1].left) < 20), 'markers overlap');
    await page.locator(`#pdf .rvPdfMark[data-thread="${first}"]`).click();
    await wait(async () => (await import('/static/util.js')).state.current === 'main.tex' &&
                           /Which integral\?/.test(document.querySelector('.CodeMirror .rvCard')?.innerText || ''));
    assert.equal(await page.evaluate(async () => (await import('/static/editor.js')).cm.getSelection()), 'Gaussian integral');

    // A double-click in the PDF still jumps to the source, and leaves no Comment button behind.
    const jump = page.waitForResponse(response => response.url().includes('/api/synctex/edit?'));
    await page.locator('#pdf .textLayer span', { hasText: 'Some mathematics' }).first().dblclick();
    assert.equal((await (await jump).json()).path, 'main.tex');
    await pause(); await pause();
    assert.equal(await page.locator('#pdfComment').isHidden(), true);

    // The markers are drawn again on a new PDF, and a resolved thread loses its marker.
    await page.locator('#compileBtn').click();
    await wait(() => /compiled/.test(document.querySelector('#status').textContent), null, 2400);
    await shown();
    await wait(() => document.querySelectorAll('#pdf .rvPdfMark').length === 2, null, 600);
    await page.locator('#reviewList .rvThread', { hasText: 'Small?' }).locator('button[aria-label="Resolve"]').click();
    await wait(() => document.querySelectorAll('#pdf .rvPdfMark').length === 1);

    // Words the source does not have at all (the date \maketitle prints): the comment is on the whole line, and both
    // the draft and the thread say so, with the words selected in the PDF.
    const today = (await page.evaluate(() => [...document.querySelectorAll('#pdf .page[data-page="1"] .textLayer span')]
      .map(s => s.textContent.trim()).find(t => /^[A-Z][a-z]+ \d{1,2}, \d{4}$/.test(t))));
    assert.ok(today, 'the date on page 1');
    assert.ok(await selectInPdf(today));
    await wait(() => !document.querySelector('#pdfComment').hidden);
    await page.locator('#pdfComment').click();
    await wait(() => !document.querySelector('#reviewDraft').hidden);
    assert.equal(await draftQuote(), '\\maketitle');
    assert.match(await page.locator('#reviewDraft .rvNote').textContent(), /not in the source as written.*whole line/);
    await page.keyboard.type('Leave the date out?');
    await page.keyboard.press('Control+Enter');
    await wait(() => /Leave the date out\?/.test(document.querySelector('#reviewList').innerText));
    const dated = threads().find(id => info(id).pdf?.whole_line);
    assert.deepEqual(info(dated).pdf, { page: 1, text: today, whole_line: true });
    assert.ok((await page.locator('#reviewList').innerText()).includes(`From the PDF, page 1, on the whole line: “${today}”`));
    await wait(id => !!document.querySelector(`#pdf .rvPdfMark[data-thread="${id}"]`), dated);
    await page.locator(`#pdf .rvPdfMark[data-thread="${dated}"]`).click();   // the card in the source says it too
    await wait(t => (document.querySelector('.CodeMirror .rvCard')?.innerText || '').includes(t), `on the whole line: “${today}”`);

    // A marker on a page far down stays when the page is unloaded (the view at the top) and drawn again, is above
    // the new image and text, and still opens its thread.
    await page.locator('#findBtn').click();
    await page.locator('#findInput').fill('Far away words');
    await wait(() => document.querySelector('#findCount').textContent === '1 of 1' && !!document.querySelector('#pdf .hl.cur'));
    await page.locator('#findClose').click();
    const far = await page.evaluate(() => +[...document.querySelectorAll('#pdf .textLayer span')]
      .find(s => s.textContent.includes('Far away words')).closest('.page').dataset.page);
    assert.ok(far > 20, `far page ${far}`);
    assert.ok(await selectInPdf('Far away words'));
    await wait(() => !document.querySelector('#pdfComment').hidden);
    await page.locator('#pdfComment').click();
    await wait(() => !document.querySelector('#reviewDraft').hidden);
    assert.equal(await draftQuote(), 'Far away words');
    await page.keyboard.type('Far comment');
    await page.keyboard.press('Control+Enter');
    const farMark = `#pdf .page[data-page="${far}"] .rvPdfMark`;
    await wait(sel => !!document.querySelector(sel), farMark);
    const markAt = () => page.locator(farMark).evaluate(m => parseFloat(m.style.top) / m.closest('.page').offsetHeight);
    const before = await markAt();
    await page.evaluate(() => { document.querySelector('#pdfWrap').scrollTop = 0; });
    await wait(n => !document.querySelector(`#pdf .page[data-page="${n}"] canvas`), far);
    assert.equal(await page.locator(farMark).count(), 1, 'the marker of an unloaded page');
    await page.evaluate(n => { document.querySelector('#pdfWrap').scrollTop = document.querySelector(`#pdf .page[data-page="${n}"]`).offsetTop; }, far);
    await wait(n => !!document.querySelector(`#pdf .page[data-page="${n}"] canvas`) &&
                    !!document.querySelector(`#pdf .page[data-page="${n}"] .textLayer`), far);
    assert.ok(await page.locator(farMark).evaluate(m => {
      const r = m.getBoundingClientRect(); return m.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }), 'the marker is under the image or text after a redraw');
    // Zoomed, it stays at its line, without asking the server for that again.
    const zoomedFrom = await markAt();
    let asked = 0;
    page.on('request', r => { if (new URL(r.url()).pathname === '/api/synctex/view') asked++; });
    await page.locator('#zoomIn').click();
    await wait(() => document.querySelector('#zoomFit').textContent === '110%' && !document.querySelector('#pdf.zooming'));
    await wait(sel => !!document.querySelector(sel), farMark);
    assert.ok(Math.abs(await markAt() - zoomedFrom) < 0.01, `${zoomedFrom} -> ${await markAt()}`);
    assert.equal(asked, 0);
    await page.locator('#zoomFit').click();
    await wait(() => document.querySelector('#zoomFit').textContent === '100%' && !document.querySelector('#pdf.zooming'));
    await page.locator(farMark).click();
    await wait(() => /Far comment/.test(document.querySelector('.CodeMirror .rvCard')?.innerText || ''));

    // Wider pages (the Separate view): the markers are placed again, at the same spot on their page.
    const narrow = await page.locator(`#pdf .page[data-page="${far}"]`).evaluate(p => p.offsetWidth);
    await page.locator('#viewMode').selectOption('separate'); await page.locator('#pdfViewTab').click();
    await wait(([sel, n, w]) => document.querySelector(`#pdf .page[data-page="${n}"]`).offsetWidth > w * 1.3 &&
                                !!document.querySelector(sel), [farMark, far, narrow]);
    assert.ok(Math.abs(await markAt() - before) < 0.01, `marker moved on its page: ${before} -> ${await markAt()}`);
    assert.deepEqual(errors, []); assert.deepEqual(external, []);
    console.log('Browser passed: comment from a PDF selection on the same words in the source, in an \\input file, with words the source writes differently, on the whole line when the source does not have them (said in the draft and the thread), margin markers opening the thread at its text, double-click SyncTeX unchanged, markers redrawn after a compile, removed when resolved, kept on a page unloaded and drawn again, and placed again on wider pages.');
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = new Promise(resolve => server.once('close', resolve)); server.kill('SIGINT'); await stopped;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
