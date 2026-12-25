// Optional Playwright test of dark PDF pages with a real two-page PDF. All edits use a temporary project.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ote-darkpdf-'));
  fs.writeFileSync(path.join(root, 'main.tex'), ['\\documentclass{article}', '\\begin{document}',
    'First page with a \\textcolor{blue}{word}.', '\\newpage', 'Second page needle.', '\\end{document}']
    .join('\n').replace('\\begin{document}', '\\usepackage{xcolor}\n\\begin{document}'));
  fs.mkdirSync(path.join(root, 'build'));
  const compile = () => execFileSync('pdflatex', ['-interaction=nonstopmode', '-halt-on-error', '-synctex=1',
    '-output-directory=build', 'main.tex'], { cwd: root });
  compile();
  const port = process.env.DARK_TEST_PORT || '8995', url = `http://127.0.0.1:${port}`;
  const server = spawn('python3', ['-m', 'offline_tex_editor', '--root', root, '--port', port, '--no-initial-compile'],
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
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
    const errors = [], external = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url()) && !request.url().startsWith(url)) external.push(request.url()); });
    const wait = async (predicate, arg) => {
      for (let n = 0; n < 200; n++) { if (await page.evaluate(predicate, arg)) return; await pause(); }
      throw new Error(`Timed out: ${predicate}`);
    };
    const rendered = () => wait(async () => {
      const { app } = await import('/static/util.js');
      return !app.pdf.rendering && document.querySelectorAll('#pdf .page canvas').length === 2;
    });
    const filter = () => page.locator('#pdf .page canvas').first().evaluate(c => getComputedStyle(c).filter);
    await page.goto(url);
    await wait(async () => (await import('/static/util.js')).state.current === 'main.tex');
    await page.locator('#auto').uncheck(); await rendered();
    // Let the initial 300 ms resize debounce settle before dragging a text selection.
    await page.waitForTimeout(400); await rendered();

    // Off by default, with the trade-off explained beside the setting.
    await page.locator('#toolsBtn').click();
    assert.equal(await page.locator('#pdfDarkChk').isChecked(), false);
    assert.equal(await filter(), 'none');
    assert.match(await page.locator('#pdfDarkNote').textContent(), /pictures are inverted too.*downloaded PDFs are not changed/);
    await page.getByLabel('Dark PDF pages').check();
    await page.keyboard.press('Escape');
    assert.match(await filter(), /invert/);

    // The text layer is not inverted: text can still be selected, found and used for SyncTeX.
    const needle = page.locator('#pdf .page[data-page="2"] .textLayer span').filter({ hasText: 'Second page needle.' }).first();
    assert.equal(await needle.evaluate(span => getComputedStyle(span.closest('.textLayer')).filter), 'none');
    await needle.scrollIntoViewIfNeeded();
    const box = await needle.boundingBox();
    await page.mouse.move(box.x + 1, box.y + box.height / 2); await page.mouse.down();
    await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 5 }); await page.mouse.up();
    assert.match(await page.evaluate(() => getSelection().toString()), /page needle/);
    await page.locator('#findBtn').click(); await page.locator('#findInput').fill('needle');
    await wait(() => document.querySelector('#findCount').textContent === '1 of 1' && !!document.querySelector('.textLayer .hl.cur'));
    await page.locator('#findClose').click();
    const inverse = page.waitForResponse(response => response.url().includes('/api/synctex/edit?'));
    await needle.dblclick();
    assert.equal((await (await inverse).json()).path, 'main.tex');
    await page.evaluate(async () => (await import('/static/editor.js')).cm.setCursor({ line: 3, ch: 1 }));
    const forward = page.waitForResponse(response => response.url().includes('/api/synctex/view?'));
    await page.locator('#syncBtn').click();
    assert.equal((await (await forward).json()).page, 1);
    await wait(() => !!document.querySelector('#pdf .mark'));

    // Kept across a recompile (new pages) and a reload.
    fs.writeFileSync(path.join(root, 'main.tex'), fs.readFileSync(path.join(root, 'main.tex'), 'utf8').replace('needle', 'needle again'));
    await page.locator('#compileBtn').click();
    await wait(() => /compiled/.test(document.querySelector('#status').textContent));
    await rendered();
    await wait(() => [...document.querySelectorAll('#pdf .textLayer span')].some(s => s.textContent.includes('needle again')));
    assert.match(await filter(), /invert/);
    await page.reload(); await rendered();
    assert.match(await filter(), /invert/);
    assert.equal(await page.locator('#pdfDarkChk').isChecked(), true);

    // The theme pickers are in the settings menu, which covers part of the PDF's buttons while it is open.
    const choose = async (select, theme) => {
      await page.locator('#toolsBtn').click();
      await page.locator(select).selectOption(theme);
      await page.keyboard.press('Escape');
    };
    // Every bundled palette applies independently to the editor and PDF.
    const themes = await page.evaluate(async () => (await import('/static/themes.js')).themes);
    assert.equal(themes.length, 45);
    await page.locator('#toolsBtn').click();
    for (const theme of themes) {
      await page.locator('#themeSelect').selectOption(theme.id);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme.id);
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), theme.mode || 'dark');
      await page.locator('#pdfThemeSelect').selectOption(theme.id);
      assert.match(await filter(), /pdfPalette/);
      assert.equal(await page.locator('#pdf').evaluate(p => p.style.getPropertyValue('--pdf-paper')), theme.colors[1]);
    }
    await page.keyboard.press('Escape');
    // System responds to OS changes, and Light clears the previous palette.
    await choose('#themeSelect', 'system');
    await page.emulateMedia({ colorScheme: 'light' });
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'light');
    await choose('#pdfThemeSelect', 'editor');
    await page.emulateMedia({ colorScheme: 'dark' });
    await wait(() => document.querySelector('#pdf').style.getPropertyValue('--pdf-paper') === '#1b1f26');
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark');
    await choose('#themeSelect', 'light');
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'light');
    assert.equal(await page.locator('#pdfThemeSelect').inputValue(), 'editor');
    await choose('#themeSelect', 'catppuccin-mocha');
    await choose('#pdfThemeSelect', 'editor');
    await choose('#themeSelect', 'nord');
    assert.equal(await page.locator('#pdf').evaluate(p => p.style.getPropertyValue('--pdf-paper')), '#3b4252');
    await page.locator('#themeBtn').click();
    assert.equal(await page.locator('#themeSelect').inputValue(), 'light');
    await page.locator('#themeBtn').click();
    assert.equal(await page.locator('#themeSelect').inputValue(), 'nord');
    await page.reload(); await rendered();
    assert.equal(await page.locator('#themeSelect').inputValue(), 'nord');
    assert.equal(await page.locator('#pdfThemeSelect').inputValue(), 'editor');
    await page.locator('#pdfDarkBtn').click();
    assert.equal(await filter(), 'none');
    assert.equal(await page.locator('#pdfDarkBtn').getAttribute('aria-pressed'), 'false');
    await page.locator('#pdfDarkBtn').click();
    assert.match(await filter(), /pdfPalette/);

    // Beige is light mode even under a dark OS preference, and survives toggles/reloads.
    await choose('#themeSelect', 'warm-linen');
    await choose('#pdfThemeSelect', 'editor');
    assert.equal(await page.locator('#pdf').evaluate(p => p.style.getPropertyValue('--pdf-paper')), '#f7f4ed');
    assert.equal(await page.locator('#pdfDarkChk').isChecked(), false);
    await page.locator('#pdfDarkBtn').click();
    assert.equal(await filter(), 'none');
    await page.locator('#pdfDarkBtn').click();
    assert.equal(await page.locator('#pdfThemeSelect').inputValue(), 'editor');
    assert.equal(await page.locator('#pdf').evaluate(p => p.style.getPropertyValue('--pdf-paper')), '#f7f4ed');
    await page.locator('#themeBtn').click();
    assert.equal(await page.locator('#themeSelect').inputValue(), 'nord');
    await page.locator('#themeBtn').click();
    assert.equal(await page.locator('#themeSelect').inputValue(), 'warm-linen');
    await choose('#pdfThemeSelect', 'parchment');
    await page.reload(); await rendered();
    assert.equal(await page.locator('#pdfThemeSelect').inputValue(), 'parchment');
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'light');
    await choose('#pdfThemeSelect', 'light');
    assert.equal(await filter(), 'none');
    assert.equal(await page.locator('#pdfDarkBtn').getAttribute('aria-pressed'), 'false');
    await page.reload(); await rendered();
    assert.equal(await page.locator('#pdfThemeSelect').inputValue(), 'light');
    assert.equal(await filter(), 'none');
    await page.locator('#pdfDarkBtn').click();
    assert.equal(await page.locator('#pdfThemeSelect').inputValue(), 'parchment');
    assert.match(await filter(), /pdfPalette/);

    if (process.env.DARK_TEST_SCREENSHOT) await page.screenshot({ path: process.env.DARK_TEST_SCREENSHOT });

    // Only the preview changes: the downloaded PDF is the compiled file.
    await page.locator('#sideTabs [data-tab="download"]').click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#downloadPdfBtn').click()]);
    const saved = path.join(root, 'downloaded.pdf');
    await download.saveAs(saved);
    assert.ok(fs.readFileSync(saved).equals(fs.readFileSync(path.join(root, 'build', 'main.pdf'))));

    await page.locator('#toolsBtn').click(); await page.getByLabel('Dark PDF pages').check();
    assert.match(await filter(), /invert/);
    await page.getByLabel('Dark PDF pages').uncheck();
    assert.equal(await filter(), 'none');
    await page.goto(url + '/welcome');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'warm-linen');
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'light');
    assert.deepEqual(errors, []); assert.deepEqual(external, []);
    console.log('Browser passed: 45 editor/PDF palettes, Classic Light and beige, matching and independent themes, top-bar toggle, persistence, text selection, PDF find, SyncTeX, and unchanged downloads.');
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = new Promise(resolve => server.once('close', resolve)); server.kill('SIGINT'); await stopped;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
