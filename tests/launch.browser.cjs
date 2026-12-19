// Optional Playwright test of using the editor without a terminal: the card that helps install TeX, the settings
// switches for shell escape and grammar checking, and Quit, on the start page and in the editor, with the editor open
// in several tabs: every tab's unsaved files are saved first, a file that cannot be saved or a comment not sent yet
// keeps the editor running, and every tab says when it has stopped. All edits use temporary folders.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

const repo = path.resolve(__dirname, '..');
const pause = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));
const python = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['python3']).toString().split(/\r?\n/)[0];
const within = (promise, ms, what) => Promise.race([promise, pause(ms).then(() => { throw new Error(`timed out: ${what}`); })]);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ote-launch-'));
  const port = Number(process.env.LAUNCH_TEST_PORT || 9021);
  // a home of its own, so that the recent projects of whoever runs the test stay as they are
  const home = path.join(tmp, 'home');
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: path.join(home, 'data'),
                XDG_CONFIG_HOME: path.join(home, 'config'), LOCALAPPDATA: path.join(home, 'data') };
  const errors = [], servers = [];
  let browser, context;

  async function start(at, args, extra = {}) {
    const url = `http://127.0.0.1:${at}`;
    const server = spawn(python, ['-m', 'offline_tex_editor', '--port', String(at), '--no-initial-compile', '--no-ai', ...args],
      { cwd: repo, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    server.stdout.on('data', data => { output += data; }); server.stderr.on('data', data => { output += data; });
    const s = { url, server, output: () => output, running: true };
    s.exited = new Promise(resolve => server.once('exit', code => { s.running = false; resolve(code); }));
    servers.push(s);
    for (let n = 0; n < 200; n++) {
      try { if ((await fetch(url + '/api/project/status')).ok) return s; } catch {}
      await pause();
    }
    throw new Error(`the editor did not start: ${output}`);
  }
  async function open(url) {
    const page = await context.newPage();   // tabs of one browser window: they reach each other
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    return page;
  }
  async function editor(url) {
    const page = await open(url);
    await page.waitForFunction(async () => (await import('/static/util.js')).state.current === 'main.tex');
    await page.locator('#auto').uncheck();
    return page;
  }
  // Type a line at the top of a file, which stays unsaved.
  const edit = (page, file, line) => page.evaluate(async ([file, line]) => {
    const { app, state } = await import('/static/util.js');
    if (state.current !== file) await app.openFile(file);
    app.cm.focus(); app.cm.setCursor({ line: 0, ch: 0 }); app.cm.replaceSelection(line + '\n');
    return app.unsaved();
  }, [file, line]);
  // Select the first place where a file says quote, and start a comment on it.
  const comment = (page, quote) => page.evaluate(async quote => {
    const { app } = await import('/static/util.js'), i = app.cm.getValue().indexOf(quote);
    app.cm.setSelection(app.cm.posFromIndex(i), app.cm.posFromIndex(i + quote.length));
    app.startComment();
  }, quote);
  const readOnly = page => page.evaluate(async () => (await import('/static/util.js')).app.cm.getOption('readOnly'));
  const stopped = page => page.waitForFunction(() => document.body.classList.contains('stopped'), null, { timeout: 15000 });
  const status = page => page.locator('#status').innerText();

  try {
    browser = await chromium.launch({ headless: true,
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    // window.asleep = true makes a tab miss Quit's question, as a tab does that the browser has frozen in the background
    // (headless Chrome freezes none). It still hears that the editor has stopped, as a frozen tab does once woken.
    await context.addInitScript(() => {
      const Channel = window.BroadcastChannel;
      window.BroadcastChannel = class extends Channel {
        set onmessage(f) { super.onmessage = e => { if (!(window.asleep && e.data?.type === 'quit')) f(e); }; }
        get onmessage() { return super.onmessage; }
      };
    });

    // No TeX on this computer (an empty PATH, and a home with none in it): the start page explains how to get it.
    const nothing = path.join(tmp, 'empty');
    fs.mkdirSync(nothing);
    const bare = await start(port, [], { PATH: nothing });
    let page = await open(bare.url);
    const card = page.locator('#texSetup');
    await card.waitFor({ state: 'visible' });
    const text = await card.innerText();
    assert.match(text, /Install TeX to compile your documents/);
    assert.match(text, /missing: latexmk, pdflatex, synctex/);
    assert.match(text, process.platform === 'darwin' ? /MacTeX/ : process.platform === 'win32' ? /MiKTeX/ : /sudo apt install/);
    await card.locator('button', { hasText: 'Check again' }).click();
    await page.waitForFunction(() => /Still not found/.test(document.querySelector('#texSetup').innerText));
    if (process.platform === 'linux') {
      // TeX installed meanwhile, in one of its usual places (not on the PATH): Check again finds it
      const bin = path.join(home, '.TinyTeX', 'bin', 'x86_64-linux');
      fs.mkdirSync(bin, { recursive: true });
      for (const tool of ['latexmk', 'pdflatex', 'synctex']) fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\n', { mode: 0o755 });
      await card.locator('button', { hasText: 'Check again' }).click();
      await page.waitForFunction(() => /TeX is installed/.test(document.querySelector('#texSetup').innerText));
      fs.rmSync(path.join(home, '.TinyTeX'), { recursive: true });
    }

    // The start page alone: Quit stops the server, and the page says so.
    await page.locator('#quitBtn').click();
    await stopped(page);
    assert.match(await page.locator('body').innerText(), /Offline TeX Editor has stopped[\s\S]*You can close this tab/);
    assert.ok(await page.locator('.stoppedPage img').evaluate(img => img.complete && img.naturalWidth > 0), 'the icon is shown');
    assert.equal(await within(bare.exited, 10000, 'the start page server to stop'), 0, bare.output());
    await page.close();

    // The editor in two tabs, and the start page in a third.
    const root = path.join(tmp, 'project');
    fs.cpSync(path.join(repo, 'example'), root, { recursive: true });
    const main = path.join(root, 'main.tex'), intro = path.join(root, 'sections', 'introduction.tex');
    const server = await start(port + 1, ['--root', root]);
    const first = await editor(server.url);
    await pause(500);
    assert.ok(await first.locator('#texSetup').isHidden(), 'no TeX card: TeX is installed');

    // Shell escape for this project, after a warning; cancelling it leaves it off.
    const prefs = () => JSON.parse(fs.readFileSync(path.join(env.XDG_DATA_HOME, 'offline-tex-editor', 'preferences.json'), 'utf8'));
    await first.locator('#toolsBtn').click();
    await first.locator('#shellNote').filter({ hasText: 'Only for projects you trust' }).waitFor();
    first.once('dialog', dialog => dialog.dismiss());
    await first.locator('#shellChk').check({ force: true }).catch(() => {});
    await pause(300);
    assert.equal(await first.locator('#shellChk').isChecked(), false);
    first.once('dialog', dialog => { assert.match(dialog.message(), /run any program/); dialog.accept(); });
    await first.locator('#shellChk').check();
    await first.locator('#shellNote').filter({ hasText: 'This project can run programs' }).waitFor();
    assert.deepEqual(prefs().shell_escape_projects, [fs.realpathSync(root)]);
    await first.locator('#shellChk').uncheck();
    await first.locator('#shellNote').filter({ hasText: 'Only for projects you trust' }).waitFor();
    assert.deepEqual(prefs().shell_escape_projects, []);

    // Grammar checking, when the checker is installed (or checked out next to the editor): on without a restart,
    // and the Grammar panel after a reload; then off again.
    const grammar = (await (await fetch(server.url + '/api/settings')).json()).grammar;
    if (grammar.available) {
      await first.locator('#grammarChk').check();
      await first.locator('#grammarNote').filter({ hasText: 'Reload the page to show the Grammar panel' }).waitFor();
      assert.equal(prefs().grammar, true);
      // not while a comment is typed but not sent, which reloading would lose
      await comment(first, 'documentclass');
      await first.locator('#reviewText').fill('Half a thought');
      await first.locator('#grammarNote button').click();
      await first.locator('#status', { hasText: 'not reloaded: a comment on main.tex is not sent yet' }).waitFor();
      assert.equal(await first.locator('#reviewText').inputValue(), 'Half a thought');
      await first.locator('#reviewDraft button', { hasText: 'Cancel' }).click();
      await first.locator('#toolsBtn').click();
      await Promise.all([first.waitForNavigation(), first.locator('#grammarNote button').click()]);
      await first.waitForFunction(async () => (await import('/static/util.js')).state.current === 'main.tex');
      await first.locator('#grammarTab').waitFor();
      await first.locator('#auto').uncheck();
      await first.locator('#toolsBtn').click();
      await first.locator('#grammarNote').filter({ hasText: 'Suggestions are in the Grammar panel' }).waitFor();
      await first.locator('#grammarChk').uncheck();
      await first.locator('#grammarNote').filter({ hasText: 'Reload the page to remove the Grammar panel' }).waitFor();
      assert.equal(prefs().grammar, false);
    } else {
      assert.ok(await first.locator('#grammarChk').isDisabled());
      assert.match(await first.locator('#grammarNote').innerText(), /README/);
    }
    await first.locator('#toolsBtn').click();

    const second = await editor(server.url), welcome = await open(server.url + '/welcome');

    // A file of the second tab cannot be saved (it changed on disk meanwhile): Quit in the first tab saves the first
    // tab's own file, then stops there, and both tabs take edits again.
    assert.deepEqual(await edit(first, 'sections/introduction.tex', '% saved by the first tab'), ['sections/introduction.tex']);
    assert.deepEqual(await edit(second, 'main.tex', '% saved by the second tab'), ['main.tex']);
    fs.writeFileSync(main, fs.readFileSync(main, 'utf8') + '% changed on disk\n');
    fs.utimesSync(main, new Date(), new Date(Date.now() + 5000));
    await first.locator('#toolsBtn').click();
    await first.locator('#quitBtn').click();
    await first.waitForFunction(() => /still running/.test(document.querySelector('#status').textContent));
    assert.match(await status(first), /^The editor is still running: in another tab, main\.tex could not be saved\. Save, then quit again\.$/);
    assert.match(fs.readFileSync(intro, 'utf8'), /^% saved by the first tab\n/);
    assert.doesNotMatch(fs.readFileSync(main, 'utf8'), /saved by the second tab/);
    await pause(300);
    assert.ok(server.running, 'the editor still runs');
    assert.equal(await readOnly(first), false);
    assert.equal(await readOnly(second), false);
    assert.equal(await first.evaluate(() => document.body.classList.contains('stopped')), false);
    assert.match(await second.locator('#bannerText').innerText(), /main\.tex changed on disk/);
    await second.locator('#bannerA', { hasText: 'Overwrite with mine' }).click();
    await second.waitForFunction(async () => (await import('/static/util.js')).app.unsaved().length === 0);

    // Comments typed but not sent are kept too: a comment being written here, then a reply in another tab, keep the
    // editor running, and nothing typed is lost. Once they are sent or cleared, Quit goes on (the next step).
    const thread = path.join(root, '.comments', '20261212-0123abcd');
    fs.mkdirSync(thread, { recursive: true });
    fs.writeFileSync(path.join(thread, 'thread.json'), JSON.stringify({ v: 1, file: 'sections/introduction.tex', origin: 'source',
      anchor: { quote: 'small project', prefix: 'This is a ', suffix: ' for trying the editor.', line: 3 } }));
    fs.writeFileSync(path.join(thread, '20261212T090000000Z-0a0a.json'), JSON.stringify({ type: 'comment', author: 'Grace',
      time: '2026-12-12T09:00:00+00:00', text: 'Small is fine.' }));
    const reply = second.locator('#reviewList textarea[aria-label="Reply"]');
    await second.locator('#sideTabs [data-tab="review"]').click();
    await reply.fill('Not sent yet');
    await comment(first, 'small project');
    await first.locator('#reviewText').fill('Half a thought');
    const quitFirst = async () => {
      await first.locator('#toolsBtn').click();
      await first.locator('#quitBtn').click();
      await first.waitForFunction(() => /still running/.test(document.querySelector('#status').textContent));
      return status(first);
    };
    assert.equal(await quitFirst(),
      'The editor is still running: a comment on sections/introduction.tex is not sent yet. Send or clear it, then quit again.');
    await first.locator('#reviewDraft button', { hasText: 'Cancel' }).click();
    await first.evaluate(() => { document.querySelector('#status').textContent = ''; });
    assert.equal(await quitFirst(), 'The editor is still running: in another tab, a reply in sections/introduction.tex is ' +
      'not sent yet. Send or clear it, then quit again.');
    assert.ok(server.running, 'the editor still runs');
    assert.equal(await reply.inputValue(), 'Not sent yet');
    assert.equal(await reply.evaluate(box => box.readOnly), false);
    await reply.fill('');

    // Quit on the start page: both editor tabs save, the second one slowly, and no tab takes edits while it does.
    await edit(first, 'sections/introduction.tex', '% again by the first tab');
    await edit(second, 'main.tex', '% again by the second tab');
    await second.route('**/api/file', async route => {
      if (route.request().method() === 'POST') await pause(1500);
      await route.continue();
    });
    await welcome.locator('#quitBtn').click();
    await pause(700);
    assert.ok(server.running, 'the editor waits for the slow save');
    assert.equal(await readOnly(first), true);
    assert.equal(await readOnly(second), true);
    assert.equal(await reply.evaluate(box => box.readOnly), true);   // no comments either
    for (const p of [welcome, first, second]) await stopped(p);
    assert.equal(await within(server.exited, 10000, 'the editor server to stop'), 0, server.output());
    assert.match(fs.readFileSync(intro, 'utf8'), /^% again by the first tab\n% saved by the first tab\n/);
    assert.match(fs.readFileSync(main, 'utf8'), /^% again by the second tab\n% saved by the second tab\n/);
    assert.match(await second.locator('body').innerText(), /Offline TeX Editor has stopped/);
    await pause(1500);   // the pages' timers find no server now: that must not raise errors
    for (const p of [first, second, welcome]) await p.close();

    // A tab with unsaved files of a project that is no longer the open one: they cannot be saved anywhere now, so Quit
    // stops there, and nothing is written into either project.
    const one = path.join(tmp, 'one'), other = path.join(tmp, 'other');
    for (const folder of [one, other]) fs.cpSync(path.join(repo, 'example'), folder, { recursive: true });
    const before = fs.readFileSync(path.join(one, 'main.tex'), 'utf8');
    // Both copies have the same content and timestamp, so only the project check can distinguish them.
    for (const folder of [one, other]) fs.utimesSync(path.join(folder, 'main.tex'), 1700000000, 1700000000);
    const switched = await start(port + 2, ['--root', one]);
    const stale = await editor(switched.url);
    await edit(stale, 'main.tex', '% not for the other project');
    page = await open(switched.url + '/welcome');
    // Switch after Quit checks the project but before the actual write. The server must reject the stale save
    // without offering to overwrite a file in the new project.
    await stale.route('**/api/file', async route => {
      if (route.request().method() === 'POST') {
        const response = await page.request.post(switched.url + '/api/project/folder', { data: { path: other } });
        assert.equal(response.status(), 200);
      }
      await route.continue();
    });
    await page.locator('#quitBtn').click();
    await page.waitForFunction(() => /still running/.test(document.querySelector('#message').textContent));
    assert.match(await status(stale), /main\.tex not saved: another project is open/);
    assert.equal(await stale.locator('#bannerA').isVisible(), false);
    assert.deepEqual(await stale.evaluate(async () => (await import('/static/util.js')).app.unsaved()), ['main.tex']);
    await page.evaluate(() => { document.querySelector('#message').textContent = ''; });

    // On retry the other project is already open, so Quit can explain which project to reopen.
    await page.locator('#quitBtn').click();
    await page.waitForFunction(() => /still running/.test(document.querySelector('#message').textContent));
    assert.equal(await page.locator('#message').innerText(),
      'The editor is still running: in another tab, main.tex of one could not be saved, since another project is open now. Save, then quit again.');
    assert.match(await status(stale), /^main\.tex not saved: one is no longer the project open in the editor$/);
    assert.equal(fs.readFileSync(path.join(one, 'main.tex'), 'utf8'), before);
    assert.equal(fs.readFileSync(path.join(other, 'main.tex'), 'utf8'), before);
    assert.equal(await readOnly(stale), false);
    assert.ok(switched.running, 'the editor still runs');

    // Allowing shell escape there is an answer about that tab's project, so it must not apply to the open one.
    await stale.locator('#toolsBtn').click();
    stale.once('dialog', dialog => dialog.accept());
    await stale.locator('#shellChk').click();
    await stale.locator('#status', { hasText: 'this page shows another project' }).waitFor();
    assert.deepEqual(prefs().shell_escape_projects, []);
    assert.equal((await (await fetch(switched.url + '/api/settings')).json()).shell_escape, false);
    await stale.locator('#toolsBtn').click();

    // A tab that does not answer: Quit cannot know of its changes and stops the editor, but that tab then says they
    // were not saved and shows them to copy, rather than say that all is saved.
    await stale.evaluate(() => { window.asleep = true; });
    await page.locator('#quitBtn').click();
    for (const p of [page, stale]) await stopped(p);
    assert.equal(await within(switched.exited, 10000, 'the editor to stop'), 0, switched.output());
    assert.match(await page.locator('.stoppedPage').innerText(), /Your files are saved/);
    const note = await stale.locator('.stoppedPage').innerText();
    assert.match(note, /Changes in this tab were not saved: main\.tex\./);
    assert.doesNotMatch(note, /Your files are saved/);
    await stale.locator('.stoppedPage button', { hasText: 'Show them' }).click();
    assert.ok(await stale.locator('.CodeMirror').isVisible());
    assert.match(await stale.evaluate(async () => (await import('/static/util.js')).app.cm.getValue()), /^% not for the other project\n/);

    assert.deepEqual(errors, []);
    console.log('launch browser test passed');
  } finally {
    if (browser) await browser.close();
    for (const s of servers) s.server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
