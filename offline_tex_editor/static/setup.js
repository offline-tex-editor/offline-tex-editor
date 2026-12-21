// The card that helps install TeX when the editor cannot find it, on the start page and where the PDF would be.
// Shared by welcome.js and the editor; it uses nothing else from either.

const STEPS = {
  windows: missing => missing.length === 1 && missing[0] === 'perl'
    ? [['MiKTeX is installed, but its latexmk needs Perl. Install ', link('Strawberry Perl', 'https://strawberryperl.com/'), '.']]
    : [['Download and install ', link('MiKTeX', 'https://miktex.org/download'), '. Keep the setting that installs missing packages when a document needs them.'],
       ['Install ', link('Strawberry Perl', 'https://strawberryperl.com/'), ': MiKTeX needs it to run latexmk, which compiles your document.'],
       ['Or install ', link('TeX Live', 'https://tug.org/texlive/windows.html'), ' instead of both: it has everything, but takes longer to install.']],
  macos: () => [['Download and install ', link('MacTeX', 'https://tug.org/mactex/'), ' (a large download, about 6 GB).'],
                ['Or the smaller ', link('BasicTeX', 'https://tug.org/mactex/morepackages.html'), ', then run ', code('sudo tlmgr install latexmk'), ' in Terminal.']],
  linux: () => [['Install TeX Live with your system\'s package manager. On Ubuntu or Debian: ', code('sudo apt install texlive-latex-extra latexmk')],
                ['On Fedora: ', code('sudo dnf install texlive-scheme-medium latexmk'), '. On Arch: ', code('sudo pacman -S texlive-latexextra texlive-binextra')]],
};

function node(tag, props = {}, ...children) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children.filter(c => c != null));
  return n;
}
function link(text, href) { return node('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text); }
function code(text) { return node('code', {}, text); }

async function status() {
  try { return await (await fetch('/api/app/setup')).json(); } catch { return null; }
}

// Show the card in `box` while TeX is missing; hide it once TeX is found.
export async function texSetup(box) {
  const s = await status();
  if (!s || s.ready) { box.hidden = true; return; }
  const note = node('p', { className: 'setupNote', role: 'status' });
  const again = node('button', { type: 'button', className: 'primary' }, 'Check again');
  again.onclick = async () => {
    again.disabled = true; note.textContent = 'Looking for TeX…';
    const now = await status();
    again.disabled = false;
    if (now?.ready) {
      box.replaceChildren(node('p', { className: 'setupDone' }, 'TeX is installed. You are ready to compile.'));
      setTimeout(() => { box.hidden = true; }, 4000);
    } else {
      note.textContent = 'Still not found. If you installed it just now, quit the editor and start it again.';
    }
  };
  box.replaceChildren(
    node('h2', {}, 'Install TeX to compile your documents'),
    node('p', {}, 'The editor turns your .tex files into a PDF with a TeX distribution, a free program that it could not find on this computer (missing: ' + s.missing.join(', ') + ').'),
    node('ol', {}, ...(STEPS[s.system] || STEPS.linux)(s.missing).map(step => node('li', {}, ...step))),
    node('div', { className: 'setupActions' }, again, note));
  box.hidden = false;
}
