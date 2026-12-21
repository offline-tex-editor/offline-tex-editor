// Optional Playwright test of suggesting mode (tracked changes). All edits use a temporary project.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ote-suggest-'));
  fs.cpSync(path.resolve(__dirname, '..', 'example'), root, { recursive: true });
  const port = process.env.SUGGEST_TEST_PORT || '9007', url = `http://127.0.0.1:${port}`;
  const server = spawn('python3', ['-m', 'offline_tex_editor', '--root', root, '--port', port, '--no-initial-compile', '--no-ai'],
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
    const wait = async (predicate, arg, tries = 200) => {
      for (let n = 0; n < tries; n++) { if (await page.evaluate(predicate, arg)) return; await pause(); }
      throw new Error(`Timed out: ${predicate}`);
    };
    // The page's Content-Security-Policy forbids eval, so each step is its own function.
    const value = () => page.evaluate(async () => (await import('/static/editor.js')).cm.getValue());
    const cursorAt = (text, after = false) => page.evaluate(async ([text, after]) => {
      const { cm } = await import('/static/editor.js'), i = cm.getValue().indexOf(text);
      if (i < 0) throw new Error('not in the document: ' + text);
      cm.focus(); cm.setCursor(cm.posFromIndex(i + (after ? text.length : 0)));
    }, [text, after]);
    const select = text => page.evaluate(async text => {
      const { cm } = await import('/static/editor.js'), i = cm.getValue().indexOf(text);
      cm.focus(); cm.setSelection(cm.posFromIndex(i), cm.posFromIndex(i + text.length));
    }, text);
    const press = async (key, n = 1) => { for (let i = 0; i < n; i++) await page.keyboard.press(key); };
    const status = () => page.locator('#status').textContent();
    const marked = cls => page.evaluate(cls => [...document.querySelectorAll(`.CodeMirror .${cls}`)].map(s => s.textContent).join('|'), cls);
    const onDisk = () => fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    const card = () => page.evaluate(() => document.querySelector('.CodeMirror .chgCard')?.innerText || null);
    await page.goto(url);
    await wait(async () => (await import('/static/util.js')).state.current === 'main.tex');
    await page.locator('#auto').uncheck();

    // Turning it on asks to add the changes package and the author to the main file, then does so and saves it.
    await page.locator('#sideTabs [data-tab="review"]').click();
    await page.getByLabel('Your name').fill('Ada Lovelace');
    await page.getByLabel('Suggest changes').check();
    await wait(() => !document.querySelector('#suggestSetup').hidden);
    assert.equal(await page.locator('#suggestSetup blockquote').textContent(),
      '\\usepackage{changes}\n\\definechangesauthor[name={Ada Lovelace}]{AL}');
    assert.ok(await page.locator('#suggestPill').isHidden());
    await page.locator('#suggestSetup button', { hasText: 'Add and turn on' }).click();
    await wait(() => !document.querySelector('#suggestPill').hidden);
    assert.match(onDisk(), /\\author\{Your Name\}\n\n\\usepackage\{changes\}\n\\definechangesauthor\[name=\{Ada Lovelace\}\]\{AL\}\n\\begin\{document\}/);
    assert.equal(await page.evaluate(async () => (await import('/static/util.js')).app.isDirty('main.tex')), false);

    // Typing adds; Backspace takes back your own typing; typing on continues the same addition.
    await cursorAt('Gaussian integral');
    await page.keyboard.type('famous ');
    assert.match(await value(), /The \\added\[id=AL\]\{famous \}Gaussian integral/);
    await press('Backspace', 2);
    await page.keyboard.type('s ');
    assert.match(await value(), /The \\added\[id=AL\]\{famous \}Gaussian integral/);

    // Backspace marks text as deleted and goes on marking; Delete does the same forwards.
    await cursorAt('promised', true);
    await press('Backspace', 9);
    assert.match(await value(), /\\ref\{sec:intro\}\\deleted\[id=AL\]\{ promised\}, is/);
    await cursorAt('save with');
    await press('Delete', 5);
    assert.match(await value(), /, \\deleted\[id=AL\]\{save \}with Ctrl/);

    // Typing over a selection replaces it; Ctrl+Z takes it back as in plain editing.
    await select('recompiles');
    await page.keyboard.type('updates');
    assert.match(await value(), /the PDF \\replaced\[id=AL\]\{updates\}\{recompiles\}\./);
    await press('Control+z');
    assert.match(await value(), /the PDF recompiles\./);
    await select('recompiles');
    await page.keyboard.type('updates');

    // LaTeX typed in a suggestion: { comes with its }, and } steps over it.
    await cursorAt(', is', true);
    await page.keyboard.type(' \\emph{x}');
    await page.keyboard.press('Escape');   // the completion list, if it opened
    assert.match(await value(), /, is\\added\[id=AL\]\{ \\emph\{x\}\}\n/);

    // Refused where the markup would break the document: the status says why, and nothing changes.
    let before = await value();
    await cursorAt('sec:math');
    await press('ArrowRight', 6);
    await page.keyboard.type('x');
    assert.equal(await value(), before);
    assert.match(await status(), /argument of \\label/);
    await cursorAt('Example Project');
    await page.keyboard.type('x');
    assert.equal(await value(), before);
    assert.match(await status(), /the preamble/);

    // The editor colours the changes; the Review tab counts them and lists them.
    await wait(() => document.querySelectorAll('.CodeMirror .cm-chg-add').length >= 3);
    assert.match(await marked('cm-chg-add'), /famous[\s\S]*\\emph[\s\S]*x[\s\S]*updates/);
    assert.match(await marked('cm-chg-del'), / promised[\s\S]*save [\s\S]*recompiles/);
    await wait(() => /Suggested changes \(5\)/.test(document.querySelector('#changesList').textContent));
    assert.equal(await page.locator('#reviewBadge').textContent(), '5');
    assert.match(await page.locator('#changesList').innerText(), /main\.tex[\s\S]*Ada Lovelace\s*added\s*·\s*line \d+\s*famous/);

    // A click in a change opens its card at the text; Reject puts the text back as it was.
    await page.waitForTimeout(450);
    await page.locator('.CodeMirror .cm-chg-del', { hasText: 'promised' }).click();
    await wait(() => /Ada Lovelace[\s\S]*deleted[\s\S]*promised/.test(document.querySelector('.CodeMirror .chgCard')?.innerText || ''));
    await page.locator('.chgCard button[aria-label="Reject"]').click();
    await wait(() => !document.querySelector('.CodeMirror .chgCard'));
    assert.match(await value(), /\\ref\{sec:intro\} promised, is/);
    // The keyboard does not open it, and Escape closes it.
    await cursorAt('famous');
    await pause(); await pause();
    assert.equal(await card(), null);
    await page.waitForTimeout(450);
    await page.locator('.CodeMirror .cm-chg-add', { hasText: 'famous' }).click();
    await wait(() => !!document.querySelector('.CodeMirror .chgCard'));
    await page.keyboard.press('Escape');
    await wait(() => !document.querySelector('.CodeMirror .chgCard'));

    // Accept from the panel.
    await wait(() => /Suggested changes \(4\)/.test(document.querySelector('#changesList').textContent));
    await page.locator('#changesList .rvThread.chg', { hasText: 'famous' }).locator('button[aria-label="Accept"]').click();
    await wait(() => /Suggested changes \(3\)/.test(document.querySelector('#changesList').textContent));
    assert.match(await value(), /The famous Gaussian integral/);

    // Comments work beside suggestions: commenting changes no text.
    before = await value();
    await select('Gaussian integral');
    await page.keyboard.press('Control+Alt+m');
    await page.keyboard.type('Which one?');
    await page.keyboard.press('Control+Enter');
    await wait(() => document.querySelectorAll('#reviewList .rvThread').length === 1);
    assert.equal(await value(), before);
    assert.equal(await page.locator('#reviewBadge').textContent(), '4');

    // What it writes compiles.
    await cursorAt('Edit Equation');
    await page.keyboard.press('Control+s');
    await wait(async () => !(await import('/static/util.js')).app.isDirty('main.tex'));
    assert.match(onDisk(), /\\replaced\[id=AL\]\{updates\}\{recompiles\}/);
    await page.locator('#compileBtn').click();
    await wait(() => /^compiled in/.test(document.querySelector('#status').textContent), null, 2400);
    await page.locator('#compileBtn').click();   // a second run reads the .aux the first one wrote
    await wait(() => /^compiled in/.test(document.querySelector('#status').textContent), null, 2400);
    assert.ok(fs.existsSync(path.join(root, 'build', 'main.pdf')) || fs.readdirSync(path.join(root, 'build')).some(f => f.endsWith('.pdf')));

    // Reject all (asks first) leaves the text as it was, but for what was accepted.
    const rejectAll = page.locator('#changesList .chgFile button', { hasText: 'Reject all' });
    await rejectAll.click();
    assert.match(await value(), /\\replaced/);   // the first click only asks
    await page.locator('#changesList .chgFile button', { hasText: 'Reject all?' }).click();
    await wait(() => !document.querySelector('#changesList').textContent);
    const body = (await value()).split('\\begin{document}')[1];
    assert.doesNotMatch(body, /\\(added|deleted|replaced)/);
    assert.match(body, /The famous Gaussian integral, which Section~\\ref\{sec:intro\} promised, is\n/);
    assert.match(body, /, save with Ctrl\/Cmd\+S, and the PDF recompiles\./);

    // Files other than .tex are not changed while suggesting.
    await page.evaluate(async () => (await import('/static/util.js')).app.openFile('refs.bib'));
    before = await value();
    await page.keyboard.type('x');
    assert.equal(await value(), before);
    assert.match(await status(), /\.tex files only/);
    await page.evaluate(async () => (await import('/static/util.js')).app.openFile('main.tex'));

    // Replace all in all files writes files directly: refused while suggesting.
    await page.locator('#sideTabs [data-tab="search"]').click();
    await page.locator('#searchInput').fill('Gaussian');
    await wait(() => !document.querySelector('#replaceAllBtn').disabled);
    await page.locator('#replaceAllBtn').click();
    assert.match(await status(), /Replace all writes the files directly/);
    assert.match(onDisk(), /Gaussian/);
    await page.locator('#sideTabs [data-tab="review"]').click();

    // The switch beside the tabs turns it off: typing is plain again.
    await page.locator('#suggestPill').click();
    await wait(() => document.querySelector('#suggestPill').hidden && !document.querySelector('#suggestToggle').checked);
    await cursorAt('Gaussian integral');
    await page.keyboard.type('Z');
    assert.match(await value(), /famous ZGaussian/);
    await press('Backspace');

    // On again: the preamble has the author, so nothing is asked. After a reload it is still on.
    await page.getByLabel('Suggest changes').check();
    await wait(() => !document.querySelector('#suggestPill').hidden);
    assert.ok(await page.locator('#suggestSetup').isHidden());
    await cursorAt('Edit Equation');
    await page.keyboard.press('Control+s');
    await wait(async () => !(await import('/static/util.js')).app.isDirty('main.tex'));
    await page.reload();
    await wait(async () => (await import('/static/util.js')).state.current === 'main.tex');
    await wait(() => !document.querySelector('#suggestPill').hidden);
    await cursorAt('Gaussian integral');
    await page.keyboard.type('new ');
    assert.match(await value(), /famous \\added\[id=AL\]\{new \}Gaussian/);

    // A new name is a new author: suggesting turns off until it is turned on again.
    await page.locator('#sideTabs [data-tab="review"]').click();
    await page.getByLabel('Your name').fill('Grace Hopper');
    await page.getByLabel('Your name').blur();
    await wait(() => document.querySelector('#suggestPill').hidden);
    assert.match(await page.locator('#reviewNote').textContent(), /name changed/);
    await page.getByLabel('Suggest changes').check();
    await wait(() => /definechangesauthor\[name=\{Grace Hopper\}\]\{GH\}/.test(document.querySelector('#suggestSetup blockquote')?.textContent || ''));
    await page.locator('#suggestSetup button', { hasText: 'Cancel' }).click();
    assert.ok(await page.locator('#suggestPill').isHidden());

    // Undo and redo stop where suggesting mode was turned on, since what is before that is not a suggestion; doing it
    // again turns suggesting mode off first.
    const suggesting = () => page.evaluate(() => !document.querySelector('#suggestPill').hidden);
    const focus = () => page.evaluate(async () => (await import('/static/editor.js')).cm.focus());
    const turnOn = async name => {
      await page.getByLabel('Your name').fill(name);
      await page.getByLabel('Your name').blur();
      await page.getByLabel('Suggest changes').check();
    };
    await cursorAt('Edit Equation');
    await page.keyboard.type('Q');   // suggesting is off: plain
    await press('Control+z');
    before = await value();
    await turnOn('Ada Lovelace');
    await wait(() => !document.querySelector('#suggestPill').hidden);
    await focus();
    await press('Control+Shift+z');
    assert.equal(await value(), before);
    assert.match(await status(), /^Redo stops where suggesting mode was turned on: the next redo brings back an edit/);
    assert.match(await status(), /not marked as a suggestion\. Redo again to turn suggesting mode off and go on\.$/);
    assert.ok(await suggesting());
    // A suggestion typed now empties the redo history, so redoing it after an undo goes through.
    await page.keyboard.type('S');
    assert.match(await value(), /\\added\[id=AL\]\{S\}Edit Equation/);
    await press('Control+z');
    assert.equal(await value(), before);
    await press('Control+Shift+z');
    assert.match(await value(), /\\added\[id=AL\]\{S\}Edit Equation/);
    await press('Control+z');
    await page.locator('#suggestPill').click();
    await wait(() => document.querySelector('#suggestPill').hidden);

    // An edit right after turning it on is an undo step of its own, not merged into the plain typing before it.
    await focus();
    await page.keyboard.type('P');
    await page.getByLabel('Suggest changes').check();
    await wait(() => !document.querySelector('#suggestPill').hidden);
    await focus();
    await page.keyboard.type('R');
    assert.match(await value(), /P\\added\[id=AL\]\{R\}Edit Equation/);
    await press('Control+z');
    assert.match(await value(), /PEdit Equation/);
    before = await value();
    await press('Control+z');
    assert.equal(await value(), before);
    assert.match(await status(), /^Undo stops where suggesting mode was turned on: undoing further is not marked/);
    await press('Control+z');
    assert.equal(await suggesting(), false);
    assert.doesNotMatch(await value(), /PEdit Equation/);
    assert.match(await page.locator('#reviewNote').textContent(), /^Suggesting mode is off, so that undo was not/);

    // Undoing the lines it added to the preamble says so.
    await turnOn('Grace Hopper');
    await page.locator('#suggestSetup button', { hasText: 'Add and turn on' }).click();
    await wait(() => !document.querySelector('#suggestPill').hidden);
    assert.match(await value(), /\\definechangesauthor\[name=\{Grace Hopper\}\]\{GH\}/);
    await focus();
    await press('Control+z');
    assert.match(await value(), /\{GH\}/);
    assert.match(await status(), /^Undo stops where suggesting mode was turned on: the next undo takes out the lines/);
    await press('Control+z');
    assert.equal(await suggesting(), false);
    assert.doesNotMatch(await value(), /\{GH\}/);

    // A file loaded from disk while suggesting: undo stops there too.
    await turnOn('Ada Lovelace');
    await wait(() => !document.querySelector('#suggestPill').hidden);
    await cursorAt('Edit Equation');
    await page.keyboard.press('Control+s');
    await wait(async () => !(await import('/static/util.js')).app.isDirty('main.tex'));
    fs.writeFileSync(path.join(root, 'main.tex'), onDisk().replace('Edit Equation', 'Edit Equations'));
    await page.evaluate(async () => (await import('/static/editor.js')).checkExternalChange('main.tex'));
    await wait(async () => /Edit Equations/.test((await import('/static/editor.js')).cm.getValue()));
    await focus();
    before = await value();
    await press('Control+z');
    assert.equal(await value(), before);
    assert.match(await status(), /^Undo stops where main\.tex was loaded from disk: undoing further is not marked/);
    assert.ok(await suggesting());

    // With main.tex closed, setup must not follow a project switch, even between reading and saving the file.
    await page.locator('#suggestPill').click();
    await page.evaluate(async () => {
      const { app } = await import('/static/util.js');
      await app.openFile('sections/introduction.tex');
      app.closeTab('main.tex');
    });
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ote-other-'));
    const switchTo = async path => {
      for (let n = 0; n < 200; n++) {
        const r = await page.request.post(url + '/api/project/folder', { data: { path } });
        if (r.ok()) return;
        if (r.status() !== 409) throw new Error(await r.text());
        await pause();   // Ctrl+S may still be compiling
      }
      throw new Error('Timed out waiting for the compile before switching projects');
    };
    const add = page.locator('#suggestSetup button', { hasText: 'Add and turn on' });
    try {
      const original = onDisk(), copy = path.join(other, 'main.tex');
      fs.copyFileSync(path.join(root, 'main.tex'), copy);
      // Make the files identical so only the project guard can reject a stale POST.
      for (const folder of [root, other]) fs.utimesSync(path.join(folder, 'main.tex'), 1700000000, 1700000000);
      for (const atSave of [false, true]) {
        await turnOn('New Reviewer');
        await add.waitFor();
        if (atSave) {
          await page.route('**/api/file', async route => {
            await switchTo(other);
            await route.continue();
          }, { times: 1 });
        } else await switchTo(other);
        await add.click();
        await wait(() => !document.querySelector('#suggestToggle').checked);
        assert.equal(await suggesting(), false);
        assert.match(await page.locator('#reviewNote').textContent(), atSave ? /another project/ : /Reload the project/);
        assert.equal(onDisk(), original);
        assert.equal(fs.readFileSync(copy, 'utf8'), original);
        await switchTo(root);
      }
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }

    assert.deepEqual(errors, []); assert.deepEqual(external, []);
    console.log('Browser passed: turning suggesting on adds the package and author and saves, typing/Backspace/Delete/replace marked as you type, undo, LaTeX typed in a suggestion, refusals with reasons, colours, count and list, the card (click, reject, Escape), accept from the panel, comments beside it, the result compiles twice, reject all, .bib and replace-all refused, the pill turns it off, kept after a reload, a new name needs turning on again, undo and redo stop where suggesting began (also for the preamble lines and a file loaded from disk) and doing it again turns it off.');
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = new Promise(resolve => server.once('close', resolve)); server.kill('SIGINT'); await stopped;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
