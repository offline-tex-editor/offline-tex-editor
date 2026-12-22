// Optional Playwright test of the History panel against a temporary project: edits by two people and one outside the
// editor, the list, the changes view (colours, hover notes, "more changes" buttons, ranges), labels, restoring a
// file, a deleted file and the whole project, a version shown while more saves join its entry, changing the name
// while suggesting, and a tab left open on another project. With SCREENS_DIR set, screenshots are saved there.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ote-history-'));
  const para = n => `Paragraph ${n} of the paper, which says something about software testing.`;
  const main = ['\\documentclass{article}', '\\begin{document}', '\\input{sections/intro}',
    ...Array.from({ length: 120 }, (_, n) => para(n + 1)), '\\end{document}', ''].join('\n');
  fs.writeFileSync(path.join(root, 'main.tex'), main);
  fs.mkdirSync(path.join(root, 'sections'));
  fs.writeFileSync(path.join(root, 'sections', 'intro.tex'), '\\section{Introduction}\nWe study bug reports.\n');
  const port = process.env.HISTORY_TEST_PORT || '8993', url = `http://127.0.0.1:${port}`;
  // A home of its own, so opening another project leaves the list of recent projects alone.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ote-history-home-'));
  const server = spawn('python3', ['-m', 'offline_tex_editor', '--root', root, '--port', port, '--no-initial-compile'],
    { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', HOME: home, USERPROFILE: home,
             XDG_DATA_HOME: path.join(home, 'data'), XDG_CONFIG_HOME: path.join(home, 'config'),
             LOCALAPPDATA: path.join(home, 'data') } });
  let output = '', browser;
  server.stdout.on('data', d => { output += d; }); server.stderr.on('data', d => { output += d; });
  const pause = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));
  const shots = process.env.SCREENS_DIR;
  try {
    for (let n = 0; n < 200; n++) {
      try { if ((await fetch(url + '/api/files')).ok) break; } catch {}
      await pause();
    }
    browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
    const page = await context.newPage(), errors = [], external = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (/^https?:/.test(r.url()) && !r.url().startsWith(url)) external.push(r.url()); });
    const wait = async (predicate, arg) => {
      for (let n = 0; n < 200; n++) { if (await page.evaluate(predicate, arg)) return; await pause(); }
      const seen = await page.evaluate(() => [document.querySelector('#status').textContent, document.querySelector('#hvCount').textContent,
        document.querySelector('#hvTitle').textContent, document.querySelector('#hvTip').textContent]);
      throw new Error(`Timed out: ${predicate}\nstatus, count, title, tip: ${JSON.stringify(seen)}`);
    };
    const shot = async name => { if (shots) await page.screenshot({ path: path.join(shots, name) }); };
    // Edit a file in the editor, then save it with Ctrl+S. ops: {line, ch (-1: end of line), toLine, toCh, text}.
    const edit = async (file, ops) => {
      await page.evaluate(async ([file, ops]) => {
        const { app, state } = await import('/static/util.js');
        if (state.current !== file) await app.openFile(file);
        for (const o of ops) {
          const from = { line: o.line, ch: o.ch < 0 ? app.cm.getLine(o.line).length : o.ch };
          app.cm.replaceRange(o.text, from, o.toLine === undefined ? from : { line: o.toLine, ch: o.toCh });
        }
        app.cm.focus();
      }, [file, ops]);
      await page.keyboard.press('Control+s');
      await wait(f => document.querySelector('#status').textContent === 'saved ' + f, file);
    };
    const setName = async name => {
      await page.locator('#sideTabs [data-tab="history"]').click();
      await page.locator('#histWho button', { hasText: 'Change' }).click();
      await page.locator('#histWho input').fill(name);
      await page.locator('#histWho button', { hasText: 'Save' }).click();
      await wait(n => document.querySelector('#histWho').textContent.includes(n), name);
    };
    const entries = () => page.locator('#histList .he');

    await page.goto(url);
    await wait(async () => (await import('/static/util.js')).state.current === 'main.tex');
    await page.locator('#auto').uncheck();

    // An empty history at first: only where it started.
    await page.locator('#sideTabs [data-tab="history"]').click();
    await wait(() => document.querySelectorAll('#histList .he').length === 1);
    assert.match(await entries().first().textContent(), /History started with 2 files/);
    assert.match(await entries().first().textContent(), /The project as it was/);

    // Two people edit, and the second one's edit of a far-away paragraph makes "more changes" show.
    await setName('Ada Lovelace');
    assert.equal(await page.locator('#reviewName').inputValue(), 'Ada Lovelace');   // the name review comments use too
    await page.locator('#sideTabs [data-tab="files"]').click();
    await edit('main.tex', [{ line: 4, ch: -1, text: ' It also looks at quantum programs.' }]);
    await edit('main.tex', [{ line: 10, ch: 0, toLine: 11, toCh: 0, text: '' }]);
    // A name written in the Review panel is the same one: it signs the next edits.
    await page.locator('#sideTabs [data-tab="review"]').click();
    await page.locator('#reviewName').fill('Alan Turing');
    await page.locator('#sideTabs [data-tab="history"]').click();
    assert.match(await page.locator('#histWho').textContent(), /recorded as Alan Turing/);
    await page.locator('#sideTabs [data-tab="files"]').click();
    const at = para(97).indexOf('software testing');   // line 100, after Ada deleted a line above it
    await edit('main.tex', [{ line: 99, ch: at, toLine: 99, toCh: at + 16, text: 'vulnerability detection' }]);
    await edit('sections/intro.tex', [{ line: 1, ch: 0, toLine: 1, toCh: 21, text: 'We study bug reports written by researchers.' }]);
    // A change outside the editor (another program).
    fs.appendFileSync(path.join(root, 'sections', 'intro.tex'), 'Added by a script.\n');

    await page.locator('#sideTabs [data-tab="history"]').click();
    await wait(() => document.querySelectorAll('#histList .he').length === 4);
    const texts = await entries().allTextContents();
    assert.match(texts[0], /Edited sections\/intro\.tex.*Changed outside the editor/);
    assert.match(texts[1], /Edited main\.tex sections\/intro\.tex.*Alan Turing/);
    assert.match(texts[2], /Edited main\.tex.*Ada Lovelace/);   // her two saves are one entry
    assert.match(texts[3], /History started/);
    assert.equal(await page.locator('#histList .hday').first().textContent(), 'Today');
    const [alanId, adaId] = [await entries().nth(1).getAttribute('data-id'), await entries().nth(2).getAttribute('data-id')];
    const entry = id => page.locator(`#histList .he[data-id="${id}"]`);
    // Each person has a colour of their own.
    const hues = await page.$$eval('#histList .who[style]', es => es.map(e => e.style.getPropertyValue('--h').trim()));
    assert.deepEqual([...new Set(hues)].length, 2, hues);

    // Ada's entry: her two changes, in her colour, and the hover note.
    await entries().nth(2).click();
    await wait(() => !document.querySelector('#historyView').hidden && document.querySelectorAll('#hvBody .hx-add').length > 0);
    assert.match(await page.locator('#hvTitle').textContent(), /^Viewing /);
    assert.equal(await page.locator('#hvCount').textContent(), '2 changes in main.tex');
    assert.match(await page.locator('#hvBody .hx-add').first().textContent(), /quantum programs/);
    assert.match(await page.locator('#hvBody .hx-del').first().textContent(), /Paragraph 8 of the paper/);
    await page.locator('#hvBody .hx-add').first().hover();
    await wait(() => !document.querySelector('#hvTip').hidden);
    assert.match(await page.locator('#hvTip').textContent(), /^Added by Ada Lovelace on /);
    await shot('01-entry-hover.png');
    await page.locator('#hvBody .hx-del').first().hover();
    await wait(() => /^Deleted by Ada Lovelace/.test(document.querySelector('#hvTip').textContent));

    // A range over both people, in main.tex: their changes in two colours, and the change further down.
    await entries().nth(1).click({ modifiers: ['Shift'] });
    await wait(() => document.querySelector('#hvCount').textContent === '3 changes in main.tex');
    const colours = await page.$$eval('#hvBody .hx-add', es => [...new Set(es.map(e => e.style.getPropertyValue('--h').trim()))]);
    assert.equal(colours.length, 2, colours);
    assert.equal(await page.locator('#histList .he.on').count(), 2);
    assert.match(await page.locator('#hvTitle').textContent(), /–/);
    await wait(() => !document.querySelector('#hvBelow').hidden);
    assert.match(await page.locator('#hvBelow').textContent(), /↓ 1 more change below/);
    await shot('02-range-two-people.png');
    await page.locator('#hvBelow').click();
    await wait(() => document.querySelector('#hvBelow').hidden && !document.querySelector('#hvAbove').hidden);
    await page.locator('#hvBody .hx-add', { hasText: 'vulnerability detection' }).hover();
    await wait(() => /^Added by Alan Turing/.test(document.querySelector('#hvTip').textContent));
    await shot('03-more-changes-above.png');
    // The confirmation belongs to this preview. Switching file or version requires two fresh clicks.
    const armRestore = async () => {
      await page.locator('#hvRestore').click();
      assert.equal(await page.locator('#hvRestore').textContent(), 'Restore? Click again');
    };
    await armRestore();
    // The other file changed in that range.
    await page.locator('#hvFile').selectOption('sections/intro.tex');
    await wait(() => document.querySelector('#hvCount').textContent === '1 change in sections/intro.tex');

    await armRestore();
    // The outside change has no person: grey, and said so.
    await entries().nth(0).click();   // (the count reads as it did for the range: wait for the view to change)
    await wait(() => !/–/.test(document.querySelector('#hvTitle').textContent) && document.querySelectorAll('#hvBody .hx-add.hx-anon').length);
    assert.equal(await page.locator('#hvCount').textContent(), '1 change in sections/intro.tex');
    assert.equal(await page.locator('#hvBody .hx-add.hx-anon').count(), 1);
    await page.locator('#hvBody .hx-add').first().hover();
    await wait(() => /^Added outside the editor on /.test(document.querySelector('#hvTip').textContent));

    await armRestore();
    await page.locator('#hvClose').click();
    await entries().nth(0).click();
    await wait(() => !document.querySelector('#historyView').hidden);
    await armRestore();
    await page.locator('#hvClose').click();

    // Labels: add one from the ⋮ menu, see it in the Labels list, delete it again.
    await entries().nth(1).locator('.heMenu').click();
    await page.locator('.histMenu button', { hasText: 'Label this version' }).click();
    await page.locator('.histMenu input').fill('Submitted to ISSTA');
    await page.locator('.histMenu button', { hasText: 'Add label' }).click();
    await wait(() => document.querySelectorAll('#histList .hlabel').length === 1);
    await shot('04-label.png');
    await page.locator('#histLabels').click();
    await wait(() => document.querySelectorAll('#histList .he').length === 1);
    assert.match(await entries().first().textContent(), /Submitted to ISSTA/);
    await shot('05-labels-tab.png');
    await page.locator('#histAll').click();
    await wait(() => document.querySelectorAll('#histList .he').length === 4);

    // Restore main.tex as it was when history started: the editor shows it, and the restore is in the history.
    await entries().nth(3).click();
    await page.locator('#hvFile').selectOption('main.tex');
    await wait(() => document.querySelector('#hvCount').textContent === 'The project when its history started');
    assert.equal(await page.locator('#hvBody .hx-add, #hvBody .hx-del').count(), 0);
    await page.evaluate(async () => { const { app } = await import('/static/util.js'); await app.openFile('main.tex'); app.cm.replaceRange('% unsaved\n', { line: 0, ch: 0 }); });
    await entries().nth(3).click();
    await wait(() => !document.querySelector('#historyView').hidden);
    await page.locator('#hvRestore').click();
    assert.equal(await page.locator('#hvRestore').textContent(), 'Restore? Click again');
    await page.locator('#hvRestore').click();
    await wait(() => document.querySelector('#historyView').hidden && /^restored main\.tex to the version of /.test(document.querySelector('#status').textContent));
    assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), main);
    assert.equal(await page.evaluate(async () => (await import('/static/util.js')).app.cm.getValue()), main);
    await wait(() => document.querySelectorAll('#histList .he').length === 6);
    const after = await entries().allTextContents();
    assert.match(after[0], /Restored to the version of .*Alan Turing/);   // signed by whoever restored it
    assert.match(after[1], /% unsaved|Edited main\.tex/);                    // the unsaved edit was saved first, so it is kept

    // A deleted file can be brought back from the entry that deleted it.
    await page.evaluate(async () => { const { post } = await import('/static/util.js'); await post('/api/fs/delete', { path: 'sections/intro.tex' }); });
    await page.locator('#histRefresh').click();
    await wait(() => /Deleted sections\/intro\.tex/.test(document.querySelector('#histList .he').textContent));
    await entries().nth(0).click();
    await wait(() => !document.querySelector('#hvNote').hidden);
    assert.equal(await page.locator('#hvRestore').textContent(), 'Restore this file');
    assert.ok(await page.locator('#hvBody .hx-del').count() > 0);
    await shot('06-deleted-file.png');
    await page.locator('#hvRestore').click(); await page.locator('#hvRestore').click();
    await wait(() => /^restored sections\/intro\.tex/.test(document.querySelector('#status').textContent));
    assert.match(fs.readFileSync(path.join(root, 'sections', 'intro.tex'), 'utf8'), /Added by a script\./);
    await wait(() => /Created sections\/intro\.tex.*Restored to the version of/.test(document.querySelector('#histList .he').textContent));

    // Restore the whole project to the version Ada made.
    await entry(adaId).locator('.heMenu').click();
    const all = page.locator('.histMenu .restoreAll');
    await all.click();
    assert.equal(await all.textContent(), 'Restore every file? Click again');
    await all.click();
    await wait(() => /^restored \d+ files? to the version of /.test(document.querySelector('#status').textContent));
    assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /quantum programs/);
    await wait(() => /Restored to the version of/.test(document.querySelector('#histList .he').textContent));
    assert.equal(fs.readFileSync(path.join(root, 'sections', 'intro.tex'), 'utf8'), '\\section{Introduction}\nWe study bug reports.\n');

    // Esc closes the view, and so does opening a file.
    await entries().nth(0).click();
    await wait(() => !document.querySelector('#historyView').hidden);
    await page.keyboard.press('Escape');
    await wait(() => document.querySelector('#historyView').hidden);
    await entries().nth(0).click();
    await wait(() => !document.querySelector('#historyView').hidden);
    await page.evaluate(async () => { const { app } = await import('/static/util.js'); await app.openFile('main.tex'); });
    await wait(() => document.querySelector('#historyView').hidden);

    // Many files in one entry: a few are listed, and "and N more" shows the rest without picking the entry.
    fs.mkdirSync(path.join(root, 'parts'));
    for (let n = 1; n <= 8; n++) fs.writeFileSync(path.join(root, 'parts', `p${n}.tex`), `Part ${n}.\n`);
    await page.locator('#histRefresh').click();
    await wait(() => /Created parts\/p1\.tex/.test(document.querySelector('#histList .he').textContent));
    const top = entries().first();
    assert.equal(await top.locator('.path').count(), 5);
    assert.equal(await top.locator('.heAll').textContent(), 'and 3 more');
    await top.locator('.heAll').click();
    await wait(() => document.querySelector('#histList .he').querySelectorAll('.path').length === 8);
    const picked = () => top.evaluate(e => e.classList.contains('on'));
    assert.equal(await picked(), false);
    assert.ok(await page.locator('#historyView').isHidden());
    // Each file is on a line of its own.
    const tops = await top.locator('.path').evaluateAll(es => es.map(e => e.getBoundingClientRect().top));
    assert.equal(new Set(tops).size, 8, tops);

    // The keyboard: Enter on ⋮ opens its menu (and does not pick the entry), Esc closes it; Enter on the entry picks it.
    await top.locator('.heMenu').focus();
    await page.keyboard.press('Enter');
    await wait(() => !!document.querySelector('.histMenu'));
    assert.equal(await picked(), false);
    await page.keyboard.press('Escape');
    await wait(() => !document.querySelector('.histMenu'));
    await top.focus();
    await page.keyboard.press('Enter');
    await wait(() => !document.querySelector('#historyView').hidden && document.querySelector('#histList .he').classList.contains('on'));
    assert.equal(await page.locator('#histList .he.on').count(), 1);
    // With the view open, Esc in the menu closes only the menu; the next Esc closes the view.
    await top.locator('.heMenu').focus();
    await page.keyboard.press('Enter');
    await wait(() => !!document.querySelector('.histMenu'));
    await page.keyboard.press('Escape');
    await wait(() => !document.querySelector('.histMenu'));
    assert.ok(await page.locator('#historyView').isVisible());
    await page.keyboard.press('Escape');
    await wait(() => document.querySelector('#historyView').hidden);

    // Dark theme.
    await page.locator('#themeBtn').click();
    await entry(adaId).click();
    await entry(alanId).click({ modifiers: ['Shift'] });
    await wait(() => document.querySelector('#hvCount').textContent === '3 changes in main.tex');
    await page.locator('#hvBody .hx-add', { hasText: 'quantum' }).hover();
    await wait(() => !document.querySelector('#hvTip').hidden);
    await shot('07-dark.png');

    // What is shown is what Restore brings back, even when a save joins that entry meanwhile, and when Restore first
    // saves an edit that was not saved yet.
    await page.keyboard.press('Escape');
    await wait(() => document.querySelector('#historyView').hidden);
    await page.locator('#sideTabs [data-tab="files"]').click();
    await edit('sections/intro.tex', [{ line: 1, ch: -1, text: ' Version A.' }]);
    const versionA = fs.readFileSync(path.join(root, 'sections', 'intro.tex'), 'utf8');
    await page.locator('#sideTabs [data-tab="history"]').click();
    await wait(() => /Edited sections\/intro\.tex.*Alan Turing/.test(document.querySelector('#histList .he').textContent));
    const shownId = await entries().first().getAttribute('data-id');
    await entries().first().click();
    await wait(() => [...document.querySelectorAll('#hvBody .hx-add')].some(e => /Version A/.test(e.textContent)));
    const typeAtEnd = text => page.evaluate(async text => {
      const { app } = await import('/static/util.js');
      app.cm.replaceRange(text, { line: 1, ch: app.cm.getLine(1).length });
    }, text);
    await typeAtEnd(' Version B.');
    await page.evaluate(() => { document.querySelector('#histList .he').dataset.old = '1'; });
    await page.evaluate(async () => (await import('/static/util.js')).app.save('sections/intro.tex', { compile: false }));
    await wait(async () => {   // the save joined the entry shown…
      const { api, project } = await import('/static/util.js');
      const r = await api('/api/history?' + new URLSearchParams({ root: project.root, limit: 1 }));
      return r.entries[0].saves === 2;
    });
    await wait(() => !document.querySelector('#histList .he').dataset.old);   // …and the list was read again
    await pause(300);
    assert.equal(await entries().first().getAttribute('data-id'), shownId);
    assert.equal(await page.locator('#histList .he.on').getAttribute('data-id'), shownId);
    assert.equal(await page.locator('#hvBody .CodeMirror-line', { hasText: 'Version B' }).count(), 0);   // still version A
    await typeAtEnd(' Version C.');   // not saved: Restore saves it first, and it joins the entry too
    await page.locator('#hvRestore').click(); await page.locator('#hvRestore').click();
    await wait(() => /^restored sections\/intro\.tex to the version of /.test(document.querySelector('#status').textContent));
    assert.equal(fs.readFileSync(path.join(root, 'sections', 'intro.tex'), 'utf8'), versionA);
    await wait(() => /Restored to the version of/.test(document.querySelector('#histList .he').textContent));

    // A new name while suggesting turns suggesting mode off, as it does in the Review panel: the next edits are not
    // marked as suggestions by the old name.
    await page.locator('#sideTabs [data-tab="review"]').click();
    await page.getByLabel('Suggest changes').check();
    await wait(() => !document.querySelector('#suggestSetup').hidden);
    await page.locator('#suggestSetup button', { hasText: 'Add and turn on' }).click();
    await wait(() => !document.querySelector('#suggestPill').hidden);
    assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /\\definechangesauthor\[name=\{Alan Turing\}\]\{AT\}/);
    await setName('Grace Hopper');
    await wait(() => document.querySelector('#suggestPill').hidden && !document.querySelector('#suggestToggle').checked);
    assert.match(await page.locator('#reviewNote').textContent(), /Your name changed/);
    await page.locator('#sideTabs [data-tab="files"]').click();
    await edit('main.tex', [{ line: 4, ch: -1, text: ' Grace wrote this.' }]);
    const byGrace = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    assert.match(byGrace, / Grace wrote this\./);
    assert.doesNotMatch(byGrace, /\\added/);
    await page.locator('#sideTabs [data-tab="history"]').click();
    await wait(() => /Edited main\.tex.*Grace Hopper/.test(document.querySelector('#histList .he').textContent));

    // After a reload, the name is still the one in both panels.
    await page.reload();
    await wait(async () => (await import('/static/util.js')).state.current === 'main.tex');
    assert.equal(await page.locator('#reviewName').inputValue(), 'Grace Hopper');
    await page.locator('#sideTabs [data-tab="history"]').click();
    await wait(() => /recorded as Grace Hopper/.test(document.querySelector('#histWho').textContent));

    // A tab left open after another one opened a different project: History says so, and restores nothing in either.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ote-history-other-'));
    fs.cpSync(root, other, { recursive: true });   // with its history, so the same versions are there
    await wait(() => document.querySelectorAll('#histList .he').length > 2);
    await entries().nth(2).click();
    await wait(() => !document.querySelector('#historyView').hidden && !document.querySelector('#hvRestore').hidden);
    const texts2 = () => [root, other].map(r => fs.readFileSync(path.join(r, 'sections', 'intro.tex'), 'utf8'));
    const before = texts2();
    const switched = await page.request.post(url + '/api/project/folder', { data: { path: other } });
    assert.equal(switched.status(), 200, await switched.text());
    await page.locator('#hvRestore').click(); await page.locator('#hvRestore').click();
    await wait(() => /shows another project/.test(document.querySelector('#histList').textContent));
    assert.ok(await page.locator('#historyView').isHidden());
    assert.ok(await page.locator('#histWho').isHidden());
    assert.deepEqual(texts2(), before);
    await page.locator('#histRefresh').click();   // also when the list is read again
    await wait(() => /shows another project/.test(document.querySelector('#histList').textContent));
    assert.equal(await page.locator('#histList button', { hasText: 'Reload' }).count(), 1);
    fs.rmSync(other, { recursive: true, force: true });

    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log('history browser test passed');
  } catch (e) {
    console.error(output);
    throw e;
  } finally {
    await browser?.close();
    server.kill();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
