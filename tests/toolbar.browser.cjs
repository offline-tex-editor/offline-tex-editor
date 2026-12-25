// Optional Playwright test of the toolbars, the settings menu, text sizes and the log bar: one row of buttons on
// laptop and narrow windows, all of the settings within reach on a low one, sizes that change at once and are kept,
// folders before files, error counts colored only when there are any, and every icon drawn. Uses a temporary project.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

const GOOD = ['\\documentclass{article}', '% a comment', '\\begin{document}', '\\section{One}\\label{sec:one}', 'Hello $1+1$.', '\\end{document}', ''].join('\n');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ote-toolbar-'));
  fs.writeFileSync(path.join(root, 'main.tex'), GOOD);
  fs.writeFileSync(path.join(root, 'refs.bib'), '@book{a, title = {A}}\n');
  for (const dir of ['figures', 'sections/old']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'sections', 'intro.tex'), 'Hi.\n');
  fs.writeFileSync(path.join(root, 'sections', 'old', 'draft.tex'), 'Hi.\n');
  fs.writeFileSync(path.join(root, 'figures', 'plot.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const port = process.env.TOOLBAR_TEST_PORT || '9027', url = `http://127.0.0.1:${port}`;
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
    browser = await chromium.launch({ headless: true,
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })).newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const wait = async (predicate, arg, what) => {
      for (let n = 0; n < 400; n++) { if (await page.evaluate(predicate, arg)) return; await pause(); }
      throw new Error(`timed out: ${what || predicate}`);
    };
    const ready = () => wait(async () => (await import('/static/util.js')).state.current === 'main.tex', null, 'main.tex to open');
    const box = selector => page.locator(selector).boundingBox();
    // Whether the middle of an element is on the screen with nothing over it.
    const reachable = selector => page.evaluate(selector => {
      const e = document.querySelector(selector), r = e.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!at && (at === e || e.contains(at));
    }, selector);
    await page.goto(url); await ready();
    await page.locator('#auto').uncheck();

    // One row of buttons in each toolbar, with everything in it within reach.
    for (const [width, height] of [[1920, 1080], [1440, 900], [1280, 720], [1024, 768], [800, 900]]) {
      await page.setViewportSize({ width, height });
      for (const bar of ['header', '#viewBar']) {
        const rows = await page.locator(`${bar} button:visible`).evaluateAll(all => new Set(all.map(b => {
          const r = b.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2);
        })).size);
        assert.equal(rows, 1, `${bar} at ${width}px`);
      }
      for (const id of ['#compileBtn', '#saveBtn', '#changesBtn', '#toolsBtn', '#syncBtn', '#zoomIn', '#findBtn'])
        assert.ok(await reachable(id), `${id} at ${width}px`);
      assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).count(), 1);   // also as an icon alone
    }

    // Also at its fullest: while compiling, with a long message, a long file name and the largest text.
    await page.evaluate(() => {
      document.documentElement.dataset.text = 'larger';
      document.querySelector('#stopBtn').hidden = false;
      document.querySelector('#compileLabel').textContent = 'Compiling…';
      document.querySelector('#mainDoc').textContent = 'chapters/a-rather-long-name-for-the-main-document.tex';
      document.querySelector('#status').textContent = 'main.tex not saved: '.repeat(12);
    });
    for (const width of [1920, 1440, 1280, 1024, 800]) {
      await page.setViewportSize({ width, height: 800 });
      const [height, over] = await page.locator('header').evaluate(h => [h.offsetHeight, h.scrollWidth - h.clientWidth]);
      assert.ok(height < 60 && over <= 0, `at ${width}px: ${height}px high, ${over}px too wide`);
      assert.ok((await box('#status')).width > 50, `status hidden at ${width}px`);
      for (const id of ['#stopBtn', '#compileBtn', '#toolsBtn']) assert.ok(await reachable(id), `${id} at ${width}px`);
    }
    // At 800px the side tabs sit above a short panel. Its controls must leave the results within reach.
    await page.locator('[data-tab="search"]').click();
    await page.locator('#searchInput').fill('Hello');
    await page.locator('#searchResults .sm').scrollIntoViewIfNeeded();
    assert.ok(await reachable('#searchResults .sm'));
    await page.locator('[data-tab="review"]').click();
    await page.locator('#reviewList').scrollIntoViewIfNeeded();
    assert.ok(await reachable('#reviewList'));
    await page.locator('[data-tab="files"]').click();
    await page.reload(); await ready();

    // The side bar's icons: named, not on top of each other, in a row above the panel on a narrow window.
    await page.setViewportSize({ width: 800, height: 900 });
    const tabs = () => page.locator('#sideTabs button').evaluateAll(all => all.map(b => {
      const r = b.getBoundingClientRect(); return { top: r.top, left: r.left, bottom: r.bottom, right: r.right, name: getComputedStyle(b, '::after').display };
    }));
    let row = await tabs();
    assert.ok(row.every((t, i) => !i || (t.top === row[0].top && t.left >= row[i - 1].right)), JSON.stringify(row));
    await page.setViewportSize({ width: 1280, height: 720 });
    row = await tabs();
    assert.ok(row.every((t, i) => t.name !== 'none' && (!i || t.top >= row[i - 1].bottom)), JSON.stringify(row));

    // The settings menu scrolls: its last button can be reached on a low window.
    await page.locator('#toolsBtn').click();
    const menu = await box('#tools');
    assert.ok(menu.y + menu.height <= 720, JSON.stringify(menu));
    await page.locator('#quitBtn').scrollIntoViewIfNeeded();
    assert.ok(await reachable('#quitBtn'));

    // Text sizes: applied at once, measured again by the editor, and kept.
    const sizes = () => page.evaluate(async () => {
      const { cm } = await import('/static/editor.js');
      return { menu: parseFloat(getComputedStyle(document.querySelector('#saveBtn')).fontSize),
               files: parseFloat(getComputedStyle(document.querySelector('#files .f .nm')).fontSize),
               source: parseFloat(getComputedStyle(cm.getWrapperElement()).fontSize), line: cm.defaultTextHeight() };
    });
    const normal = await sizes();
    assert.deepEqual([normal.menu, normal.files, normal.source], [14, 14, 15]);
    await page.locator('#textSizeSelect').selectOption('large');
    let now = await sizes();
    assert.ok(now.menu > normal.menu && now.files > normal.files && now.source === normal.source, JSON.stringify(now));
    for (let n = 0; n < 3; n++) await page.getByRole('button', { name: 'Larger source text' }).click();
    now = await sizes();
    assert.equal(now.source, 18); assert.ok(now.line > normal.line, JSON.stringify([normal, now]));
    assert.equal(await page.locator('#sourceSize').textContent(), '18 px');
    await page.reload(); await ready();
    assert.deepEqual(await sizes(), now);
    await page.evaluate(() => { localStorage.setItem('textSize', '"huge"'); localStorage.setItem('sourceTextSize', '900'); });
    await page.reload(); await ready();
    assert.deepEqual(await sizes(), normal);   // values it does not know are left aside
    await page.evaluate(() => localStorage.setItem('sourceTextSize', '28'));
    await page.reload(); await ready();
    assert.ok(await page.locator('#sourceLarger').isDisabled());
    await page.evaluate(() => localStorage.removeItem('sourceTextSize'));
    await page.reload(); await ready();

    // Folders come before files at every level, and the main document is the first of the files.
    assert.deepEqual(await page.locator('#files [data-path], #files [data-dir]').evaluateAll(all => all.map(r => r.dataset.path ?? r.dataset.dir)),
      ['figures', 'figures/plot.svg', 'sections', 'sections/old', 'sections/old/draft.tex', 'sections/intro.tex', 'main.tex', 'refs.bib']);

    // Every icon on the page is one that exists.
    const missing = await page.evaluate(() => [...document.querySelectorAll('use')].map(u => u.getAttribute('href'))
      .filter(href => !document.querySelector(`symbol${href}`)));
    assert.deepEqual(missing, []);
    assert.equal(await page.locator('#files .f[data-path="refs.bib"] use').first().getAttribute('href'), '#i-bib');

    // Source colors can be read: 4.5:1 against the page, in the light and the dark look.
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      const contrast = await page.evaluate(() => {
        const rgb = color => { const c = document.createElement('canvas').getContext('2d'); c.fillStyle = color; c.fillRect(0, 0, 1, 1); return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        const light = color => { const [r, g, b] = rgb(color).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
        const style = getComputedStyle(document.documentElement), paper = light(style.getPropertyValue('--panel').trim());
        return Object.fromEntries(['ink', 'muted', 'info', 'comment', 'keyword', 'bracket', 'number', 'string'].map(name => {
          const ink = light(style.getPropertyValue('--' + name).trim());
          return [name, (Math.max(ink, paper) + .05) / (Math.min(ink, paper) + .05)];
        }));
      });
      for (const [name, ratio] of Object.entries(contrast)) assert.ok(ratio >= 4.5, `${colorScheme} ${name}: ${ratio.toFixed(2)}`);
    }
    await page.emulateMedia({ colorScheme: 'light' });

    // The log bar: works from the keyboard, and its counts are colored only when there is something to see.
    const bar = page.locator('#logBar'), expanded = () => bar.getAttribute('aria-expanded');
    const counts = () => page.evaluate(() => ['nErr', 'nWarn'].map(id => { const b = document.getElementById(id); return [b.textContent, b.className]; }));
    const compiled = async () => {
      const done = page.waitForResponse(r => r.url().endsWith('/api/compile'), { timeout: 60000 });
      await page.locator('#compileBtn').click(); await done;
      await wait(() => !document.querySelector('#compileBtn').disabled, null, 'the compile to end');
      assert.equal((await page.locator('#compileBtn').textContent()).trim(), 'Recompile');
      assert.equal(await page.locator('#compileBtn .ic').count(), 1);
    };
    assert.equal(await expanded(), 'false');
    await bar.focus(); await page.keyboard.press('Enter');
    assert.equal(await expanded(), 'true'); assert.ok(await page.locator('#log').isVisible());
    await page.keyboard.press('Space');
    assert.equal(await expanded(), 'false'); assert.equal(await page.locator('#log').isVisible(), false);
    await compiled();
    assert.deepEqual((await counts())[0], ['0 errors', 'none']);
    await page.evaluate(async () => (await import('/static/editor.js')).cm.replaceRange('\\undefinedthing ', { line: 4, ch: 0 }));
    await compiled();
    await wait(() => document.querySelector('#nErr').className === 'e', null, 'the error to be counted');
    assert.deepEqual((await counts())[0], ['1 error', 'e']);
    assert.equal(await expanded(), 'true');   // an error opens the log

    assert.deepEqual(errors, []);
    console.log('Toolbar browser checks passed.');
  } catch (error) {
    console.error(output); throw error;
  } finally {
    if (browser) await browser.close();
    server.kill(); await new Promise(resolve => server.exitCode === null ? server.once('exit', resolve) : resolve());
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
