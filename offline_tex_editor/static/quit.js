// Quit, on the start page and in the editor. Every other tab of this editor (the same address) is asked first, over a
// BroadcastChannel: a tab with unsaved files saves them, and every tab stops taking edits until the editor has stopped
// or the quit was called off. A file that cannot be saved, in this tab or another, keeps the editor running.
// Shared by welcome.js and the editor, which describe their files with onQuit().

const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('offline-tex-editor') : null;
const me = Math.random().toString(36).slice(2) + Date.now().toString(36);
const ANSWER_MS = 500;           // every open tab answers at once; background tabs get messages without delay
const SAVE_MS = 30000;           // for the other tabs to save
const HOLD_MS = SAVE_MS + 10000; // a tab takes edits again if the quitting tab went away without a word

// unsaved(): the files with changes not saved yet. save(): saves them, resolving to true or to why not ("main.tex could
// not be saved"). hold(on): stop taking edits, or take them again.
const page = { unsaved: () => [], save: async () => true, hold: () => {} };
export function onQuit(hooks) { Object.assign(page, hooks); }

let stopped = false, quitting = false, held = null, collect = null, icon = null, saving = null;
const send = message => channel?.postMessage({ ...message, from: me });

function hold(id) {
  clearTimeout(held?.timer);
  held = { id, timer: setTimeout(() => release(id), HOLD_MS) };
  page.hold(true);
}
function release(id) {
  if (held?.id !== id) return;
  clearTimeout(held.timer); held = null;
  page.hold(false);
}

// Loaded while the server still answers, for the page shown once it has stopped.
function loadIcon() {
  if (!icon) {
    icon = Object.assign(document.createElement('img'), { src: '/static/app-icon.svg', width: 96, height: 96, alt: '' });
    icon.onerror = () => icon.remove();
  }
  return icon.decode().catch(() => {});
}

// '' once this tab's files are saved, else why not. One save at a time: two tabs quitting at once both ask for it.
function saved() {
  saving ||= (async () => {
    try {
      const result = await page.save();
      return result === true ? '' : result || 'a file could not be saved';
    } catch (error) {
      return String(error?.message || error);
    } finally {
      saving = null;
    }
  })();
  return saving;
}

// Another tab is quitting: say which files are unsaved here, then save them.
async function answer(id) {
  hold(id);
  loadIcon();
  const unsaved = page.unsaved();
  send({ type: 'here', id, unsaved });
  if (unsaved.length) send({ type: 'saved', id, why: await saved() });
}

// Resolves to '' once every other tab has saved, else to why not.
function askOthers(id) {
  if (!channel) return Promise.resolve('');
  return new Promise(resolve => {
    const waiting = new Map(), started = Date.now();   // tab -> its unsaved files, until it has saved them
    let why = '';
    const check = () => {
      const waited = Date.now() - started;
      if (why) done(why);
      else if (waited >= ANSWER_MS && !waiting.size) done('');
      else if (waited >= SAVE_MS) done(`another tab did not finish saving ${[...waiting.values()].flat().join(', ')}`);
    };
    const timer = setInterval(check, 100);
    const done = result => { clearInterval(timer); collect = null; resolve(result); };
    collect = message => {
      if (message.id !== id) return;
      if (message.type === 'here' && message.unsaved?.length) waiting.set(message.from, message.unsaved);
      if (message.type === 'saved') { waiting.delete(message.from); if (message.why) why ||= 'in another tab, ' + message.why; }
      check();
    };
    send({ type: 'quit', id });
  });
}

function showStopped() {
  if (stopped) return;
  stopped = true;
  clearTimeout(held?.timer);
  document.title = 'Offline TeX Editor has stopped';
  // over the page, which stays as it was underneath: its timers still find what they look for
  const main = document.createElement('main');
  main.className = 'stoppedPage';
  const line = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
  // A tab that did not answer the quit (the browser had put it to sleep, say) still has its changes: say so, and let
  // them be copied, rather than say that everything is saved.
  const left = page.unsaved();
  const show = Object.assign(document.createElement('button'), { textContent: 'Show them',
    onclick: () => { main.remove(); document.body.classList.remove('stopped'); } });
  main.append(...[icon, line('h1', 'Offline TeX Editor has stopped'),
    ...(left.length ? [line('p', `Changes in this tab were not saved: ${left.join(', ')}. This tab did not answer when the ` +
                                 'editor was quit, as happens when the browser has put a tab to sleep.'),
                       line('p', 'Copy them before you close this tab.'), show]
                    : [line('p', 'Your files are saved. You can close this tab.')]),
    line('p', 'To start it again, open Offline TeX Editor from its shortcut, or run offline-tex-editor.')].filter(Boolean));
  document.body.classList.add('stopped');
  document.body.append(main);
}

// Save every tab's files, stop the server and say so in place of the page. Resolves to '' when the editor has
// stopped, else to why it is still running.
export async function quitEditor() {
  if (quitting || stopped) return '';
  quitting = true;
  const id = me + Date.now().toString(36);
  hold(id);
  try {
    await loadIcon();
    let why = await saved() || await askOthers(id);
    if (!why) {
      const r = await fetch('/api/app/quit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        .catch(() => null);
      if (r?.ok) {
        send({ type: 'stopped', id });
        showStopped();
        return '';
      }
      why = 'the editor did not stop';
    }
    if (stopped) return '';   // another tab quit meanwhile
    send({ type: 'resume', id });
    release(id);
    return why;
  } finally {
    quitting = false;
  }
}

// What Quit says when the editor is still running: why, and what to do about it.
export function stillRunning(why) {
  const todo = / are not sent yet/.test(why) ? 'Send or clear them' : / is not sent yet/.test(why) ? 'Send or clear it' : 'Save';
  return `The editor is still running: ${why}. ${todo}, then quit again.`;
}

if (channel) channel.onmessage = ({ data: message }) => {
  if (stopped || !message || message.from === me) return;
  if (message.type === 'quit') answer(message.id);
  else if (message.type === 'resume') release(message.id);
  else if (message.type === 'stopped') showStopped();
  else collect?.(message);
};
