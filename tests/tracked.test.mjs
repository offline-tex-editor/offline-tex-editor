// Tests for suggesting mode (offline_tex_editor/static/tracked.js). Run with: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChanges, authorsOf, authorId, preambleEdit, preambleEnd, decide, planEdit, conflictBlocks } from '../offline_tex_editor/static/tracked.js';

const ME = 'AL';
// Apply one edit as the editor would: `marked` has | at the cursor, or « » around a selection. Returns the text with |
// at the cursor afterwards, or 'refused: <reason>'.
function edit(marked, inserted, direction = null, opts = {}) {
  let from, to;
  if (marked.includes('«')) { from = marked.indexOf('«'); to = marked.indexOf('»') - 1; marked = marked.replace('«', '').replace('»', ''); }
  else { from = to = marked.indexOf('|'); marked = marked.replace('|', ''); }
  if (direction === 'back' && from === to) from -= 1;
  if (direction === 'forward' && from === to) to += 1;
  const plan = planEdit(marked, from, to, inserted, ME, { direction, ...opts });
  if (plan.kind === 'refuse') return 'refused: ' + plan.reason;
  if (plan.kind === 'allow') {
    const out = marked.slice(0, from) + inserted + marked.slice(to);
    const cursor = direction === 'back' ? from : from + inserted.length;
    return out.slice(0, cursor) + '|' + out.slice(cursor);
  }
  const out = marked.slice(0, plan.from) + plan.text + marked.slice(plan.to);
  return out.slice(0, plan.cursor) + '|' + out.slice(plan.cursor);
}
const type = (marked, chars) => [...chars].reduce((m, c) => edit(m, c), marked);
const back = (marked, n) => Array.from({ length: n }).reduce(m => edit(m, '', 'back'), marked);
const del = (marked, n) => Array.from({ length: n }).reduce(m => edit(m, '', 'forward'), marked);

test('changes are found, with their author and bodies', () => {
  const text = 'A \\added[id=AL]{new {nested} \\{ text} B \\deleted[id=BB, comment=why]{old} C \\replaced[id=AL]{this} {that} D';
  const got = parseChanges(text).map(c => [c.kind, c.id, ...c.parts.map(p => text.slice(p.from, p.to))]);
  assert.deepEqual(got, [['added', 'AL', 'new {nested} \\{ text'], ['deleted', 'BB', 'old'], ['replaced', 'AL', 'this', 'that']]);
  assert.equal(text.slice(parseChanges(text)[2].from, parseChanges(text)[2].to), '\\replaced[id=AL]{this} {that}');
  assert.deepEqual(parseChanges('line\\\\added{x} and \\added{unclosed'), []);   // a line break, then text; not closed
  assert.deepEqual(parseChanges('\\added{anonymous}').map(c => c.id), ['']);
});

test('review leaves comments, inline examples and code blocks intact', () => {
  const examples = [
    '% 📝 \\replaced{comment}{original} \\begin{verbatim}',
    '\\verb|% \\deleted{literal}| \\verb*+\\added{literal}+',
    '\\lstinline[language=TeX]!\\deleted{example}! \\lstinline{\\added{literal}}',
    ...['verbatim', 'verbatim*', 'Verbatim', 'lstlisting', 'minted', 'comment', 'filecontents*'].map(env =>
      '\\begin{' + env + '}\n\\deleted{example}\n\\end{' + env + '}'),
    '\\\\\\\\added{line breaks} \\\\% \\added{comment}',
    '50\\% \\url{a%20b} \\verb|%| ',
  ].join('\r\n');
  const text = examples + '\\replaced{new % } ignored\ntext}{old}';
  const changes = parseChanges(text);
  assert.equal(changes.length, 1);
  for (const accept of [true, false]) {
    const d = decide(text, changes[0], accept);
    assert.equal(text.slice(0, d.from) + d.text + text.slice(d.to), examples + (accept ? 'new % } ignored\ntext' : 'old'));
  }
  assert.deepEqual(parseChanges('\\begin{verbatim}\n\\added{unfinished example}'), []);
});

test('setup ignores example authors, packages and document starts', () => {
  const pre = '% \\begin{document}\n\\begin{filecontents}{demo.tex}\n\\usepackage{changes}\n' +
    '\\definechangesauthor[name={Ada}]{A}\n\\end{filecontents}\n';
  const text = pre + '\\begin{document}';
  assert.equal(authorsOf(text).size, 0);
  assert.equal(preambleEnd(text), pre.length);
  assert.deepEqual(preambleEdit(text, 'Ada', 'A'), {
    at: pre.length, text: '\\usepackage{changes}\n\\definechangesauthor[name={Ada}]{A}\n',
  });
});

test('authors and their ids', () => {
  const pre = '\\definechangesauthor[name={Ada Lovelace}, color=orange]{AL}\n\\definechangesauthor[name=Alan Lomax]{AL2}\n';
  assert.deepEqual([...authorsOf(pre)], [['AL', 'Ada Lovelace'], ['AL2', 'Alan Lomax']]);
  assert.equal(authorId('Ada Lovelace', authorsOf(pre)), 'AL');
  assert.equal(authorId('Alan Lee', authorsOf(pre)), 'AL3');
  assert.equal(authorId('Grace Brewster Murray Hopper', new Map()), 'GBM');
  assert.equal(authorId('Émile Zola', new Map()), 'Z');   // only A-Z in ids
  assert.equal(authorId('李雷', new Map()), 'X');
});

test('what the main file needs', () => {
  const main = '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\nHi\n\\end{document}\n';
  const e = preambleEdit(main, 'Ada Lovelace', 'AL');
  assert.equal(main.slice(0, e.at) + e.text + main.slice(e.at),
    '\\documentclass{article}\n\\usepackage{amsmath}\n\\usepackage{changes}\n\\definechangesauthor[name={Ada Lovelace}]{AL}\n\\begin{document}\nHi\n\\end{document}\n');
  const has = main.replace('\\usepackage{amsmath}', '\\usepackage[markup=underlined]{changes}');
  assert.equal(preambleEdit(has, 'Ada Lovelace', 'AL').text, '\\definechangesauthor[name={Ada Lovelace}]{AL}\n');
  assert.equal(preambleEdit(has.replace('\\begin{document}', '\\definechangesauthor[name={Ada}]{AL}\n\\begin{document}'), 'Ada', 'AL'), null);
  assert.equal(preambleEdit(main.replace('\\usepackage{amsmath}', '% \\usepackage{changes}'), 'A', 'A').text.split('\n')[0], '\\usepackage{changes}');
  assert.ok(preambleEdit('no document', 'A', 'A').error);
});

test('a name with characters that cannot go in the author line is still found there the next time', () => {
  const main = '\\documentclass{article}\n\\usepackage{changes}\n\\begin{document}\nHi\n\\end{document}\n';
  for (const name of ['100% {Bob} #1', 'Ann [ed.]', 'C\\D']) {
    const id = authorId(name, authorsOf(main)), e = preambleEdit(main, name, id);
    assert.match(e.text, /^\\definechangesauthor\[name=\{[^#%[\]\\{}]+\}\]\{[A-Z]+\}\n$/);   // # would not compile
    const after = main.slice(0, e.at) + e.text + main.slice(e.at);
    assert.equal(authorId(name, authorsOf(after)), id, name);
    assert.equal(preambleEdit(after, name, id), null, name);
  }
  assert.equal(authorId('Ada Lovelace', authorsOf('\\definechangesauthor[name={Ada  Lovelace }]{AD}')), 'AD');
});

test('accepting and rejecting', () => {
  const text = 'a \\added[id=AL]{new} b \\deleted[id=AL]{old} c \\replaced[id=AL]{this}{that} d';
  const [added, deleted, replaced] = parseChanges(text);
  const run = (c, ok) => { const d = decide(text, c, ok); return text.slice(0, d.from) + d.text + text.slice(d.to); };
  assert.equal(run(added, true), 'a new b \\deleted[id=AL]{old} c \\replaced[id=AL]{this}{that} d');
  assert.equal(run(added, false), 'a  b \\deleted[id=AL]{old} c \\replaced[id=AL]{this}{that} d');
  assert.equal(run(deleted, true), 'a \\added[id=AL]{new} b  c \\replaced[id=AL]{this}{that} d');
  assert.equal(run(deleted, false), 'a \\added[id=AL]{new} b old c \\replaced[id=AL]{this}{that} d');
  assert.equal(run(replaced, true), 'a \\added[id=AL]{new} b \\deleted[id=AL]{old} c this d');
  assert.equal(run(replaced, false), 'a \\added[id=AL]{new} b \\deleted[id=AL]{old} c that d');
  // A command name does not run into the letters after it.
  const one = (t, ok) => { const d = decide(t, parseChanges(t)[0], ok); return t.slice(0, d.from) + d.text + t.slice(d.to); };
  assert.equal(one('\\today\\added[id=AL]{y}.', true), '\\today{}y.');
  assert.equal(one('\\today\\deleted[id=AL]{, so}x', true), '\\today{}x');
  assert.equal(one('\\today\\deleted[id=AL]{, so}.', true), '\\today.');
  assert.equal(one('$\\added[id=AL]{\\alpha}x$', true), '$\\alpha{}x$');
  assert.equal(one('\\\\\\added[id=AL]{y}', true), '\\\\y');   // \\ is not a name
});

test('typing adds, and typing on continues the same addition', () => {
  assert.equal(type('Hello |world', 'big '), 'Hello \\added[id=AL]{big |}world');
  assert.equal(edit('Hello \\added[id=AL]{big }|world', 'x'), 'Hello \\added[id=AL]{big x|}world');   // cursor just after it
  assert.equal(back('Hello \\added[id=AL]{big|}world', 2), 'Hello \\added[id=AL]{b|}world');   // your own text: really deleted
  assert.equal(back('Hello \\added[id=AL]{b|}world', 1), 'Hello |world');                       // emptied: no markup left
  assert.equal(back('Hello \\added[id=AL]{big}|world', 1), 'Hello \\added[id=AL]{bi|}world');   // Backspace just after it
  assert.equal(type('a |b', '\n'), 'a \\added[id=AL]{\n|}b');                                    // a line break is fine
});

test('deleting marks text, and keeps marking it as you go on', () => {
  assert.equal(back('one two|', 3), 'one |\\deleted[id=AL]{two}');
  assert.equal(del('|one two', 3), '\\deleted[id=AL]{one}| two');
  assert.equal(back('xab\\deleted[id=AL]{c}|', 1), 'xa|\\deleted[id=AL]{bc}');   // Backspace just after it
  assert.equal(del('|\\deleted[id=AL]{a}bc', 1), '\\deleted[id=AL]{ab}|c');      // Delete just before it
  assert.equal(edit('keep «these words» here', ''), 'keep \\deleted[id=AL]{these words}| here');
  assert.equal(edit('keep «\\emph{these}» here', ''), 'keep \\deleted[id=AL]{\\emph{these}}| here');   // a whole command
});

test('typing over a selection replaces it', () => {
  assert.equal(type('a «bc» d', 'XY'), 'a \\replaced[id=AL]{XY|}{bc} d');
  assert.equal(back('a \\replaced[id=AL]{XY|}{bc} d', 1), 'a \\replaced[id=AL]{X|}{bc} d');
  assert.equal(edit('a «\\added[id=AL]{new}» d', ''), 'a | d');   // your whole addition selected and deleted
});

test('allowed in text arguments, math and comments', () => {
  assert.equal(edit('\\textbf{bold |words}', 'x'), '\\textbf{bold \\added[id=AL]{x|}words}');
  assert.equal(edit('\\section[short]{A |title}', 'new '), '\\section[short]{A \\added[id=AL]{new |}title}');
  assert.equal(edit('\\textcolor{red}{the |site}', 'new '), '\\textcolor{red}{the \\added[id=AL]{new |}site}');
  assert.equal(edit('$x |y$', '+'), '$x \\added[id=AL]{+|}y$');
  assert.equal(edit('text % a |comment', 'x'), 'text % a x|comment');   // not part of the document: left as it is
});

test('refused where markup would break the document', () => {
  const refused = (r, why) => { assert.match(r, /^refused: /, r); assert.match(r, why); };
  refused(type('a \\added[id=AL]{x|}b', '\n\n'), /paragraph break/);
  refused(edit('a \\added[id=AL]{x\n|}b', '\n'), /paragraph break/);                 // Enter twice in a suggestion
  refused(edit('one «two\n\nthree» four', ''), /paragraph break/);
  refused(edit('a «\\emph{b» c}', ''), /unmatched brace/);
  refused(edit('a «b % c» d', ''), /comment/);
  refused(edit('a «$x» y$', ''), /part of a formula/);
  refused(edit('a «b & c» d', ''), /table column/);
  refused(edit('«\\section{A}» text', ''), /heading/);
  refused(edit('\\usepackage{x|}\n\\begin{document}', 'y', null, { preambleEnd: 20 }), /the preamble/);
  refused(edit('\\label{sec:|intro}', 'x'), /argument of \\label/);
  refused(edit('\\cite{knu|th}', 'x'), /argument of \\cite/);
  refused(edit('\\href{https://|x.org}{site}', 'x'), /argument of \\href/);
  refused(edit('\\href{https://x.org}{the |site}', 'x'), /argument of \\href/);   // a \\% there breaks the build
  refused(edit('\\textcolor{r|ed}{x}', 'x'), /argument of \\textcolor/);
  refused(edit('\\begin{verbatim}\ncode |here\n\\end{verbatim}', 'x'), /verbatim block/);
  refused(edit('a \\added[id=BB]{the|ir} b', 'x'), /someone else's suggestion/);
  refused(edit('a \\deleted[id=AL]{go|ne} b', 'x'), /suggested for deletion/);
  refused(edit('a \\replaced[id=AL]{new}{ol|d} b', 'x'), /suggested for deletion/);
  refused(edit('a \\add|ed[id=AL]{x} b', 'x'), /cut through a suggestion/);
  refused(edit('a «b \\added[id=AL]{x}» c', ''), /cut through a suggestion/);
});

// Each of these broke the PDF build when a random-edit run compiled the results with pdflatex.
test('refused where a suggestion would split a command, an escape or an argument', () => {
  const refused = r => assert.match(r, /^refused: .*part of a command or its argument/, r);
  refused(edit('see \\ci|te{knuth}', 'z'));          // inside a command name
  refused(edit('\\b|egin{tabular}', 'x'));
  refused(edit('a \\|\\ b', 'x'));                   // between the two backslashes of \\
  refused(edit('50\\|% off', 'x'));                  // inside an escape
  refused(edit('\\cite|{knuth}', 'x'));              // between a command and its argument
  refused(edit('$\\frac1|2$', 'x'));                 // between two arguments without braces
  refused(edit('$\\frac{a}|b$', 'x'));
  refused(edit('$\\frac{a} |b$', 'x'));
  refused(edit('\\textcolor{red}|x', 'y'));
  refused(edit('$\\frac«1»2$', ''));
  refused(edit('$«\\frac1»2$', ''));
  refused(edit('\\frac{a}|{b}', 'x'));
  refused(edit('a\\\\|[2pt] b', 'x'));
  refused(edit('\\item|[x] y', 'z'));
  refused(edit("caf\\'|e", 'x'));                     // an accent and its letter
  refused(edit('$\\hat |x$', 'y'));                  // \hat takes what comes next
  refused(edit('$e^|{-x}$', 'y'));                   // and so do ^ and _
  refused(edit('$e^|2$', 'y'));
  refused(edit('$\\sum|\\limits_i$', 'x'));
  refused(edit('$$|$$', 'x'));
  refused(edit('a «\\ci»te b', ''));                 // part of a command name
  refused(edit('Equa«tion~\\eqref»{eq:gauss}', ''));  // a command without its argument
  refused(edit('\\textcolor«{red}»{x}', ''));        // an argument without its command
  refused(edit('$e«^»{-x^2}$', ''));                 // ^ without what it raises
  refused(edit('$«\\hat »x$', ''));
  refused(edit('$\\hat «x»$', ''));
  refused(back('$e^|2$', 1));
});

test('refused in inline code, optional arguments and non-text arguments', () => {
  const refused = (r, why) => { assert.match(r, /^refused: /, r); assert.match(r, why); };
  refused(edit('\\verb!\\fo|o! x', 'y'), /inline code/);
  refused(edit('\\verb|+x+', '\n'), /part of a command/);         // \verb takes the next character as its delimiter
  refused(edit('\\verb*|+x+', 'y'), /part of a command|inline code/);
  refused(edit('\\lstinline[language=C]|+x+', 'y'), /part of a command|inline code/);
  refused(edit('a «\\verb+x+» b', ''), /\\verb/);
  refused(edit('$x + «\\sqrt[»3]{y}$', 'z'), /optional argument/);   // a selection that ends in [ ]
  refused(edit('$x + «\\sqrt[»3]{y}$', ''), /optional argument/);
  refused(edit('a «b % c»\nd', 'X'), /comment/);
  refused(edit('a \\verb+co|de+ b', 'x'), /inline code/);
  refused(edit('\\item[la|bel] text', 'x'), /optional argument/);
  refused(edit('$\\sqrt[|3]{x}$', '4'), /optional argument/);
  refused(edit('\\includegraphics[width=0.|5\\linewidth]{f}', '4'), /optional argument/);
  refused(edit('\\begin{figure}[h|t]', 'b'), /optional argument|argument of/);
  refused(edit('\\begin{tabular}{l|l}', 'c'), /argument of \\begin/);
  refused(edit('$x \\label{eq:|a}$', 'b'), /argument of \\label/);
  refused(edit('\\newcommand{\\foo}{b|ar}', 'x'), /argument of \\newcommand/);
  refused(edit('a «x\\footnote{n}» b', ''), /footnote/);
  refused(edit('a |b', 'x\\footnote{n} '), /footnote/);
  refused(edit('a «b \\\\ c» d', ''), /line break/);
  refused(edit('$\\left( «x \\right)»$', ''), /\\left/);
  refused(edit('a «$x$ and $y» b$', ''), /part of a formula/);
  refused(edit('x|\\begin{document}', 'y', null, { preambleEnd: 1 }), /the preamble/);
});

test('allowed in math, groups and around commands that are complete', () => {
  assert.equal(edit('$\\frac{a|}{b}$', 'x'), '$\\frac{a\\added[id=AL]{x|}}{b}$');
  assert.equal(edit('$x^{2|}$', 'y'), '$x^{2\\added[id=AL]{y|}}$');
  assert.equal(edit('$x \\in [0, |1]$', 'a'), '$x \\in [0, \\added[id=AL]{a|}1]$');   // [ ] in math: an interval
  assert.equal(edit('$\\left( |x \\right)$', 'y'), '$\\left( \\added[id=AL]{y|}x \\right)$');
  assert.equal(edit('\\begin{align} a &= |b \\end{align}', 'c'), '\\begin{align} a &= \\added[id=AL]{c|}b \\end{align}');
  assert.equal(edit('see [1, |2] here', 'x'), 'see [1, \\added[id=AL]{x|}2] here');   // brackets in text
  assert.equal(edit('\\item[label] |text', 'x'), '\\item[label] \\added[id=AL]{x|}text');
  assert.equal(edit('\\item[{a |b}] c', 'x'), '\\item[{a \\added[id=AL]{x|}b}] c');   // braces protect it
  assert.equal(edit('\\today|.', 'x'), '\\today\\added[id=AL]{x|}.');
  assert.equal(edit('a\\ |b', 'x'), 'a\\ \\added[id=AL]{x|}b');                     // after a control space
  assert.equal(edit('\\footnote{a |note}', 'x'), '\\footnote{a \\added[id=AL]{x|}note}');
  assert.equal(edit('\\url{http://a.org/%20} |b', 'x'), '\\url{http://a.org/%20} \\added[id=AL]{x|}b');   // % in a URL
  assert.equal(edit('a «$x$» b', ''), 'a \\deleted[id=AL]{$x$}| b');
  assert.equal(edit('a «x\\label{s}» b', ''), 'a \\deleted[id=AL]{x\\label{s}}| b');
  assert.equal(edit('\\begin{document}\n|x', 'y', null, { preambleEnd: 0 }), '\\begin{document}\n\\added[id=AL]{y|}x');
});

test('typing LaTeX in a suggestion', () => {
  assert.equal(type('a |b', '\\emph{x}'), 'a \\added[id=AL]{\\emph{x}|}b');     // { gets its }, and } steps over it
  assert.equal(type('a |b', '\\%'), 'a \\added[id=AL]{\\%|}b');
  assert.equal(type('a |b', '$x^2$'), 'a \\added[id=AL]{$x^2$|}b');
  assert.equal(type('a |b', '\\section'), 'a \\added[id=AL]{\\section|}b');     // half typed: fine for now
  assert.match(type('a |b', '\\section{'), /^refused: .*heading/);
  assert.match(type('a |b', '\\\\'), /^refused: .*line break/);
  assert.match(type('a |b', '%'), /^refused: .*\\% for a percent/);
  assert.equal(back('a \\added[id=AL]{\\emph{|}}b', 1), 'a \\added[id=AL]{\\emph|}b');   // {|} goes as a pair
  assert.match(back('a \\added[id=AL]{\\emph{x}|}b', 1), /^refused: .*unmatched brace/);
  assert.match(edit('a |b', 'x}'), /^refused: .*unmatched brace/);
  assert.match(edit('a |b', 'x\\'), /^refused: .*unfinished command/);
});

test('edits in a comment change only the comment', () => {
  assert.equal(edit('text % a |comment', 'x'), 'text % a x|comment');
  assert.equal(edit('a\n% one |two\nb', '\n'), 'a\n% one \n% |two\nb');            // Enter goes on with the comment
  assert.equal(edit('a\n  %% one|\nb', '\n'), 'a\n  %% one\n  %% |\nb');
  assert.equal(edit('a % one |two\nb', '\n'), 'a % one \n% |two\nb');
  assert.match(edit('% one|\nb', '', 'forward'), /^refused: .*into or out of a comment/);   // would hide b
  assert.match(edit('% one «two\nb» c', ''), /^refused: .*into or out of a comment/);
  assert.match(edit('% one «two\nb» c', 'X'), /^refused: .*into or out of a comment/);
  assert.equal(edit('% one|\n% two', '', 'forward'), '% one|% two');                // two comments joined: nothing shows
  assert.equal(edit('\\url{http://a.org/%20} |b', 'x'), '\\url{http://a.org/%20} \\added[id=AL]{x|}b');
});

test('a merge conflict is resolved without marks, and its markers stay at the start of their lines', () => {
  const block = '<<<<<<< this computer\nThe \\added[id=AL]{big} cat.\n=======\nThe \\added[id=GH]{small} cat.\n>>>>>>> server';
  const text = `Before.\n${block}\nAfter.\n`;
  assert.deepEqual(conflictBlocks(text), [{ from: 8, to: 8 + block.length }]);
  assert.deepEqual(conflictBlocks('x <<<<<<< not at the start\n'), []);
  // half resolved: what is left of a block
  assert.deepEqual(conflictBlocks('<<<<<<< a\nours\n=======\ntheirs\n'), [{ from: 0, to: 22 }]);
  assert.deepEqual(conflictBlocks('ours\n=======\ntheirs\n>>>>>>> b\n'), [{ from: 5, to: 29 }]);
  assert.deepEqual(conflictBlocks('kept\n>>>>>>> b\n<<<<<<< c\n'), [{ from: 5, to: 14 }, { from: 15, to: 24 }]);
  // keeping one side: the other side and the markers go, unmarked
  const at = text.indexOf('<<<<<<<'), mid = text.indexOf('=======');
  assert.equal(edit(text.slice(0, at) + '«' + text.slice(at, mid + 8) + '»' + text.slice(mid + 8), ''),
    'Before.\n|The \\added[id=GH]{small} cat.\n>>>>>>> server\nAfter.\n');
  assert.equal(edit(text.replace('>>>>>>> server\n', '«>>>>>>> server\n»'), ''), 'Before.\n' + block.split('\n>>>>>>>')[0] + '\n|After.\n');
  assert.equal(edit(text.replace('big', 'b|ig'), 'x'), text.replace('big', 'bx|ig'));
  // in two steps, either way round: the marker left over goes unmarked too
  const half = edit(text.slice(0, at) + '«' + text.slice(at, mid + 8) + '»' + text.slice(mid + 8), '').replace('|', '');
  assert.equal(edit(half.replace('>>>>>>> server\n', '«>>>>>>> server\n»'), ''), 'Before.\nThe \\added[id=GH]{small} cat.\n|After.\n');
  const other = text.replace('<<<<<<< this computer\n', '');
  assert.equal(edit(other.replace('=======', '«=======').replace('>>>>>>> server\n', '>>>>>>> server\n»'), ''),
    'Before.\nThe \\added[id=AL]{big} cat.\n|After.\n');
  // the edges of a block: reaching in from outside is refused; outside it, suggesting goes on
  assert.match(edit(text.replace('Before.\n', 'Before.|\n'), '', 'forward'), /^refused: .*merge conflict/);
  assert.match(edit(text.replace('Before.\n<', 'Bef«ore.\n<»'), 'x'), /^refused: .*merge conflict/);
  assert.match(edit(text.replace('server\nAfter', 'server|\nAfter'), '', 'forward'), /^refused: .*merge conflict/);
  assert.equal(edit(text.replace('After', '|After'), 'x'), text.replace('After', '\\added[id=AL]{x|}After'));
  assert.equal(edit(text.replace('Before', 'Before|'), '!'), text.replace('Before', 'Before\\added[id=AL]{!|}'));
});
