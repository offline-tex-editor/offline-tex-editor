// Optional Playwright test of two co-authors, each with their own editor and copy of the project, who suggest changes
// and comment, and sync through a WebDAV server (the in-memory one from tests/test_webdav.py). All temporary.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

const repo = path.resolve(__dirname, '..');
const pause = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

function startDav() {
  const dav = spawn('python3', ['-c', [
    'import sys', "sys.path.insert(0, 'tests')", 'from test_webdav import FakeDav',
    'd = FakeDav()', 'print(d.url, flush=True)', 'sys.stdin.read()', 'd.close()'].join('\n')],
  { cwd: repo, stdio: ['pipe', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    readline.createInterface({ input: dav.stdout }).once('line', url => resolve({ dav, url }));
    dav.once('exit', code => reject(new Error(`the WebDAV server stopped (${code})`)));
  });
}

async function startEditor(name, port) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ote-team-${name}-`));
  fs.cpSync(path.join(repo, 'example'), root, { recursive: true });
  const url = `http://127.0.0.1:${port}`;
  const server = spawn('python3', ['-m', 'offline_tex_editor', '--root', root, '--port', String(port),
    '--no-initial-compile', '--no-ai'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  server.stdout.on('data', data => { output += data; }); server.stderr.on('data', data => { output += data; });
  for (let n = 0; n < 200; n++) {
    try {
      const response = await fetch(url + '/api/files');
      if (response.ok && path.resolve((await response.json()).root) === fs.realpathSync(root)) return { root, url, server };
    } catch {}
    await pause();
  }
  server.kill();
  throw new Error(`${name}'s editor did not start: ${output}`);
}

// One person's browser page, with the steps the test takes in it. The page's Content-Security-Policy forbids eval,
// so each step is its own function.
async function person(browser, editor, errors) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.dismiss());
  const wait = async (predicate, arg, tries = 400) => {
    for (let n = 0; n < tries; n++) { if (await page.evaluate(predicate, arg)) return; await pause(); }
    throw new Error(`Timed out: ${predicate} ${arg ?? ''}`);
  };
  const p = {
    page, wait,
    value: () => page.evaluate(async () => (await import('/static/editor.js')).cm.getValue()),
    onDisk: rel => fs.readFileSync(path.join(editor.root, rel), 'utf8'),
    select: text => page.evaluate(async text => {
      const { cm } = await import('/static/editor.js'), i = cm.getValue().indexOf(text);
      if (i < 0) throw new Error('not in the document: ' + text);
      cm.focus(); cm.setSelection(cm.posFromIndex(i), cm.posFromIndex(i + text.length));
    }, text),
    cursorAt: text => page.evaluate(async text => {
      const { cm } = await import('/static/editor.js'), i = cm.getValue().indexOf(text);
      if (i < 0) throw new Error('not in the document: ' + text);
      cm.focus(); cm.setCursor(cm.posFromIndex(i));
    }, text),
    marked: cls => page.evaluate(cls => [...document.querySelectorAll(`.CodeMirror .${cls}`)].map(s => s.textContent).join('|'), cls),
    panel: () => page.locator('#changesList').innerText(),
    threads: () => page.locator('#reviewList').innerText(),
    status: () => page.locator('#status').textContent(),
    tab: name => page.locator(`#sideTabs [data-tab="${name}"]`).click(),
    async open() {
      await page.goto(editor.url);
      await wait(async () => (await import('/static/util.js')).state.current === 'main.tex');
      await page.locator('#auto').uncheck();
    },
    async connect(url) {
      await p.tab('dav');
      await page.locator('#davUrl').fill(url);
      await page.locator('#davUser').fill('alice');
      await page.locator('#davPass').fill('s3cret');
      await page.locator('#davConnect').click();
      await wait(() => !document.querySelector('#davBtns').hidden);
    },
    // Press Sync (which saves every open file first) and return what it reports.
    async sync() {
      await p.tab('dav');
      const before = await page.locator('#davOut').innerText();
      await page.locator('#davSync').click();
      await wait(before => {
        const out = document.querySelector('#davOut').innerText;
        return !document.querySelector('#davSync').disabled && out !== 'Syncing…' && out !== before;
      }, before);
      await pause(300);   // the open files are reloaded after the report
      return page.locator('#davOut').innerText();
    },
    async suggest(name) {
      await p.tab('review');
      await page.getByLabel('Your name').fill(name);
      await page.getByLabel('Suggest changes').check();
      await wait(() => !document.querySelector('#suggestSetup').hidden || !document.querySelector('#suggestPill').hidden);
      if (await page.locator('#suggestSetup').isVisible())
        await page.locator('#suggestSetup button', { hasText: 'Add and turn on' }).click();
      await wait(() => !document.querySelector('#suggestPill').hidden);
    },
    async comment(text, on) {
      await p.select(on);
      await page.keyboard.press('Control+Alt+m');
      await wait(() => document.activeElement?.id === 'reviewText');
      await page.keyboard.type(text);
      await page.keyboard.press('Control+Enter');
      await wait(text => document.querySelector('#reviewList').innerText.includes(text), text);
    },
    async compile() {
      await page.locator('#compileBtn').click();
      await wait(() => /^compiled in|error/i.test(document.querySelector('#status').textContent), undefined, 2400);
      return p.status();
    },
  };
  return p;
}

(async () => {
  const errors = [], started = [];
  let browser, dav;
  try {
    const d = await startDav();
    dav = d.dav;
    const base = Number(process.env.TEAM_TEST_PORT || 9019);
    const adaEditor = await startEditor('ada', base);
    started.push(adaEditor);
    const bobEditor = await startEditor('bob', base + 1);
    started.push(bobEditor);
    browser = await chromium.launch({ headless: true,
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    const ada = await person(browser, adaEditor, errors), bob = await person(browser, bobEditor, errors);
    await ada.open(); await bob.open();

    // Both connect to the team's folder; Ada's copy goes up first, Bob's is the same.
    await ada.connect(d.url);
    assert.match(await ada.sync(), /uploaded/i);
    await bob.connect(d.url);
    assert.doesNotMatch(await bob.sync(), /server copy|conflict/i);

    // At the same time, before either syncs: both start suggesting (each adds their author line), Ada adds a word and
    // comments, Bob replaces a word further down.
    await ada.suggest('Ada Lovelace');
    await ada.cursorAt('Gaussian integral');
    await ada.page.keyboard.type('famous ');
    await ada.comment('Is this title too plain?', 'Some mathematics');
    await bob.suggest('Bob Brown');
    await bob.select('recompiles');
    await bob.page.keyboard.type('updates');
    assert.match(await bob.value(), /\\replaced\[id=BB\]\{updates\}\{recompiles\}/);

    // Ada syncs first; Bob's sync merges main.tex, keeping both author lines, and brings Ada's comment.
    assert.match(await ada.sync(), /uploaded/i);
    const report = await bob.sync();
    assert.match(report, /merged/i);
    assert.doesNotMatch(report, /conflict|server copy/i);
    const merged = bob.onDisk('main.tex');
    assert.equal(merged.match(/\\usepackage\{changes\}/g).length, 1);
    assert.match(merged, /\\definechangesauthor\[name=\{Bob Brown\}\]\{BB\}\n\\definechangesauthor\[name=\{Ada Lovelace\}\]\{AL\}\n\\begin\{document\}/);
    assert.equal(await bob.value(), merged);   // the open file was reloaded
    // In Bob's editor, Ada's suggestion is marked, listed under her name, and her comment is there.
    await bob.tab('review');
    await bob.wait(() => /Ada Lovelace/.test(document.querySelector('#changesList').innerText));
    assert.match(await bob.marked('cm-chg-add'), /famous/);
    assert.match(await bob.panel(), /Ada Lovelace\s*added[\s\S]*famous/);
    assert.match(await bob.panel(), /Bob Brown\s*replaced[\s\S]*recompiles/);
    assert.match(await bob.threads(), /Is this title too plain\?/);

    // Bob accepts Ada's word from its card and syncs; Ada gets the result, with Bob's suggestion under his name.
    await bob.page.locator('.CodeMirror .cm-chg-add', { hasText: 'famous' }).click();
    await bob.page.locator('.CodeMirror .chgCard button[aria-label="Accept"]').click();
    assert.match(await bob.value(), /The famous Gaussian integral/);
    assert.match(await bob.sync(), /uploaded/i);
    assert.match(await ada.sync(), /downloaded/i);
    assert.equal(ada.onDisk('main.tex'), bob.onDisk('main.tex'));
    assert.equal(await ada.value(), ada.onDisk('main.tex'));
    await ada.tab('review');
    await ada.wait(() => /Bob Brown/.test(document.querySelector('#changesList').innerText));
    assert.doesNotMatch(await ada.panel(), /famous/);
    assert.match(await ada.marked('cm-chg-add'), /updates/);
    assert.match(await ada.compile(), /^compiled in/);

    // Both suggest on the same word: a real conflict. Bob keeps Ada's side with suggesting still on: the markers go
    // without being marked as deletions, and the file uploads again.
    await ada.select('Edit Equation'); await ada.page.keyboard.type('Change Equation');
    await bob.select('Edit Equation'); await bob.page.keyboard.type('Rewrite Equation');
    assert.match(await ada.sync(), /uploaded/i);
    assert.match(await bob.sync(), /changed in the same places/);
    const conflicted = await bob.value();
    assert.match(conflicted, /^<<<<<<< this computer\n.*Rewrite.*\n=======\n.*Change.*\n>>>>>>> server$/m);
    await bob.select(conflicted.slice(conflicted.indexOf('<<<<<<<'), conflicted.indexOf('=======\n') + 8));
    await bob.page.keyboard.press('Backspace');
    await bob.select('>>>>>>> server\n');
    await bob.page.keyboard.press('Backspace');
    assert.match(await bob.status(), /merge conflict .* not marked/);
    const resolved = await bob.value();
    assert.doesNotMatch(resolved, /<<<<<<<|=======|>>>>>>>/);
    assert.match(resolved, /\\replaced\[id=AL\]\{Change Equation\}\{Edit Equation\}/);
    assert.doesNotMatch(resolved, /\\deleted\[id=BB\]/);
    assert.match(await bob.sync(), /Already in sync/);   // Ada's side, as the server has it: nothing to upload
    await ada.sync();
    assert.equal(ada.onDisk('main.tex'), resolved);
    assert.equal(bob.onDisk('main.tex'), resolved);
    assert.match(await ada.compile(), /^compiled in/);

    assert.deepEqual(errors, []);
    console.log('team browser test passed');
  } finally {
    if (browser) await browser.close();
    for (const e of started) { e.server.kill(); fs.rmSync(e.root, { recursive: true, force: true }); }
    if (dav) dav.stdin.end();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
