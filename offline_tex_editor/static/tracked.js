// Suggesting mode: edits are written as \added, \deleted and \replaced of the LaTeX changes package, so they travel
// with the text (git, WebDAV, other editors) and show in the PDF. This module finds them, decides what an edit becomes
// (planEdit), and accepts or rejects them. Texts use \n line breaks. Pure functions, tested with `node --test tests/`.

import { mathAt } from './math.js';

const START = /\\(added|deleted|replaced)\s*(?:\[([^\]]*)\])?\s*\{/g;

// Index just past the } that closes the group opened at text[open - 1], or -1 when it is not closed. Escaped braces
// do not count.
function closeOf(text, open) {
  for (let i = open, depth = 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '{') depth++;
    else if (text[i] === '}' && !--depth) return i + 1;
  }
  return -1;
}

// Hide examples and comments before looking for commands or matching braces. Keep UTF-16 offsets so edits
// always use the original text. Consume escaped backslashes and percent signs before the next match.
function activeSource(text) {
  const token = /%[^\r\n]*|\\\\|\\%|\\begin\s*\{([^{}]+)\}|\\(?:url|href)\s*\{[^{}]*\}|\\(verb(?![A-Za-z@])\*?|lstinline(?![A-Za-z@])\*?(?:\[[^\]\r\n]*\])?)(\S)/g;
  let out = '', start = 0;
  for (let m; (m = token.exec(text));) {
    if (m[0] === '\\%') continue;
    if (m[1]) {
      if (!VERBATIM.includes(m[1])) continue;
      const end = '\\end{' + m[1] + '}', at = text.indexOf(end, token.lastIndex);
      token.lastIndex = at < 0 ? text.length : at + end.length;
    } else if (m[2]) {
      const delim = m[3];
      let i = token.lastIndex;
      if (m[2].startsWith('lstinline') && delim === '{') {
        const end = closeOf(text, i);
        token.lastIndex = end < 0 ? text.length : end;
      } else {
        while (i < text.length && text[i] !== delim && text[i] !== '\n' && text[i] !== '\r') i++;
        token.lastIndex = text[i] === delim ? i + 1 : i;
      }
    }
    out += text.slice(start, m.index) + (m[0][0] === '%' ? ' ' : '_').repeat(token.lastIndex - m.index);
    start = token.lastIndex;
  }
  return out + text.slice(start);
}

// Every change in the text, in order: {kind, id, from, to, parts: [{from, to}]}. from..to is the whole markup; parts
// are the bodies (for \replaced: the new text, then the old). Changes inside other changes are not listed.
export function parseChanges(text) {
  text = activeSource(text);
  const out = [];
  START.lastIndex = 0;
  for (let m; (m = START.exec(text));) {
    const open = m.index + m[0].length, close = closeOf(text, open);
    if (close < 0) continue;
    const parts = [{ from: open, to: close - 1 }];
    let to = close;
    if (m[1] === 'replaced') {
      const second = /^\s*\{/.exec(text.slice(close));
      const end = second ? closeOf(text, close + second[0].length) : -1;
      if (end < 0) continue;
      parts.push({ from: close + second[0].length, to: end - 1 });
      to = end;
    }
    const id = /(?:^|,)\s*id\s*=\s*([^,]+)/.exec(m[2] || '');
    out.push({ kind: m[1], id: id ? id[1].trim() : '', from: m.index, to, parts });
    START.lastIndex = to;
  }
  return out;
}

// The authors the text declares: id -> name, from \definechangesauthor[name={Ada Lovelace}, ...]{AL}.
export function authorsOf(text) {
  const out = new Map();
  for (const m of activeSource(text).matchAll(/\\definechangesauthor\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/g)) {
    const name = /name\s*=\s*(?:\{([^}]*)\}|([^,]+))/.exec(m[1] || '');
    out.set(m[2].trim(), (name ? (name[1] ?? name[2]) : m[2]).trim());
  }
  return out;
}

// A name as \definechangesauthor[name={...}] can hold it: without what would end it early or not compile (#).
const lineName = name => name.replace(/[{}\\%#[\]]/g, '').replace(/\s+/g, ' ').trim();

// The author id for a name: the id already declared for it, or its initials (AL for Ada Lovelace), with a number
// added when another name has them.
export function authorId(name, authors) {
  for (const [id, n] of authors) if (lineName(n) === lineName(name)) return id;
  const base = (name.match(/\p{L}+/gu) || ['X']).map(w => w[0]).join('').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3) || 'X';
  let id = base;
  for (let n = 2; authors.has(id); n++) id = base + n;
  return id;
}

// Where a file's document starts: changes cannot be marked before it. A file with no \begin{document} that loads
// packages is a preamble of its own (input before \begin{document}), so nothing in it can be marked.
export function preambleEnd(text) {
  text = activeSource(text);
  const begin = text.search(/\\begin\s*\{document\}/);
  if (begin >= 0) return begin;
  return /\\(documentclass|usepackage|RequirePackage|ProvidesPackage|ProvidesFile)(?![A-Za-z])/.test(text)
    ? text.length : 0;
}

// What the main file needs for `name` to suggest changes, as {at, text} to insert, or null when it has it already.
// The lines go just before \begin{document}, after the packages. {error} when there is no \begin{document}.
export function preambleEdit(main, name, id) {
  main = activeSource(main);
  const begin = main.search(/\\begin\s*\{document\}/);
  if (begin < 0) return { error: 'the main file has no \\begin{document}' };
  const head = main.slice(0, begin);
  const lines = [];
  if (!/\\usepackage\s*(\[[^\]]*\])?\s*\{[^}]*\bchanges\b[^}]*\}/.test(head)) lines.push('\\usepackage{changes}');
  if (!authorsOf(head).has(id)) lines.push(`\\definechangesauthor[name={${lineName(name)}}]{${id}}`);
  return lines.length ? { at: begin, text: lines.join('\n') + '\n' } : null;
}

// What accepting or rejecting a change leaves: {from, to, text} to put in place of its markup. A command name is
// kept from running into the letters after it: accepting \added{y} in \today\added{y} gives \today{}y, not \todayy.
export function decide(text, change, accept) {
  const body = i => text.slice(change.parts[i].from, change.parts[i].to);
  let keep = change.kind === 'added' ? (accept ? body(0) : '')
           : change.kind === 'deleted' ? (accept ? '' : body(0))
           : body(accept ? 0 : 1);
  const after = text.slice(change.to, change.to + 1);
  if (LETTER.test((keep || after)[0] || '') && wordBefore(text, change.from)) keep = '{}' + keep;
  if (keep && LETTER.test(after) && wordBefore(keep, keep.length)) keep += '{}';
  return { from: change.from, to: change.to, text: keep };
}

// ---------- what an edit becomes in suggesting mode ----------
// The rules below come from compiling each case with pdflatex and the changes package: a suggestion may not split a
// command from its argument, sit in an optional argument (the ] of [id=..] would end it), or hold a paragraph break,
// & or \\, a footnote, an environment, an item or a heading.

// Commands whose { } argument is typeset text, so a suggestion can go inside it; for SECOND_IS_TEXT, the second one.
// Not \href: it reads its arguments with % as a plain character, and a \% in a suggestion there breaks the build.
const TEXT_COMMANDS = new Set(`textbf textit textsl textsc texttt textrm textsf textup textmd textnormal emph underline
  uline sout uwave footnote footnotetext caption captionof marginpar section subsection subsubsection paragraph
  subparagraph chapter part title author thanks mbox fbox makebox framebox text textsuperscript textsubscript enquote hl
  frametitle framesubtitle texorpdfstring centerline`.split(/\s+/));
const SECOND_IS_TEXT = new Set(['textcolor', 'colorbox', 'parbox', 'raisebox']);
// In math every { } argument is math, except these.
const MATH_DENY = new Set(`label ref eqref pageref cite tag begin end hspace vspace hskip vskip kern mkern mskip mspace
  rule color includegraphics input include url hyperlink hypertarget`.split(/\s+/));
// Commands that take the next thing as their argument even without braces (\hat x, \frac12, \c c): nothing may be
// put right after them.
const TAKES_ARG = new Set(`hat bar vec tilde dot ddot dddot check breve acute grave mathring widehat widetilde overline
  underline overrightarrow overleftarrow sqrt frac dfrac tfrac cfrac binom dbinom tbinom mathrm mathbf mathit mathcal
  mathbb mathsf mathtt mathfrak mathscr boldsymbol bm pmb text operatorname left right middle big Big bigg Bigg bigl bigr
  Bigl Bigr biggl biggr Biggl Biggr bigm Bigm not stackrel overset underset mathop mathbin mathrel mathord mathopen
  mathclose mathpunct phantom hphantom vphantom smash cancel underbrace overbrace xrightarrow xleftarrow substack emph
  textbf textit textsl textsc texttt textrm textsf textup textmd textnormal textcolor color mbox fbox footnote caption
  section subsection subsubsection paragraph chapter part cite ref eqref pageref label url href hspace vspace input
  include c v u H b d r t k G`.split(/\s+/));
// Commands with two arguments, which need not have braces: nothing may go between them.
const TWO_ARGS = new Set(`frac dfrac tfrac cfrac binom dbinom tbinom overset underset stackrel textcolor colorbox parbox
  raisebox href`.split(/\s+/));
const MATH_OPTIONAL = new Set(['sqrt', 'xrightarrow', 'xleftarrow']);
const VERBATIM = ['verbatim', 'verbatim*', 'Verbatim', 'lstlisting', 'minted', 'comment', 'filecontents', 'filecontents*'];
const STRUCTURE = 'begin|end|item|part|chapter|section|subsection|subsubsection|paragraph|subparagraph|verb|lstinline|' +
                  'footnote|footnotemark|footnotetext|thanks|marginpar|par';
const LETTER = /[A-Za-z@]/;

// Backslashes just before index p: an odd number means p is inside an escape or a command name's start.
function backslashesBefore(text, p) { let n = 0; while (p - n > 0 && text[p - n - 1] === '\\') n++; return n; }

// The command name that ends at p ("today" for "\today|"), or null.
function wordBefore(text, p) {
  let j = p;
  while (j > 0 && LETTER.test(text[j - 1])) j--;
  return j < p && text[j - 1] === '\\' && backslashesBefore(text, j - 1) % 2 === 0 ? text.slice(j, p) : null;
}

// p moved back over spaces and at most one line break, as TeX skips them when it looks for an argument; "\ " stays.
function trimBack(text, p) {
  let k = p;
  const spaces = () => { while (k > 0 && (text[k - 1] === ' ' || text[k - 1] === '\t')) k--; };
  spaces();
  if (text[k - 1] === '\n') { k--; spaces(); }
  return k < p && backslashesBefore(text, k) % 2 ? k + 1 : k;
}

// The math that p is inside, as the index it starts at, or -1 outside math.
function mathKey(text, p) {
  const m = mathAt(text, p);
  return m && p > m.from && p < m.to ? m.from : -1;
}

// Where the argument that ends at k starts: a { } group, a command, or one character; null after a space.
function argStart(text, k) {
  if (k <= 0) return null;
  if (text[k - 1] === '}' && backslashesBefore(text, k - 1) % 2 === 0) {
    for (let m = k - 2, depth = 1; m >= 0; m--) {
      if (backslashesBefore(text, m) % 2) continue;
      if (text[m] === '}') depth++;
      else if (text[m] === '{' && !--depth) return m;
    }
    return null;
  }
  const name = wordBefore(text, k);
  if (name) return k - name.length - 1;
  if (backslashesBefore(text, k - 1) % 2) return k - 2;   // \% and the like
  return /\s/.test(text[k - 1]) ? null : k - 1;
}

// Whether a command before p would take what is put at p as its argument: "\hat |x", "\'|e", "x^|2",
// "\verb|+x+" (\verb takes the next character as its delimiter), and "\frac1|2" or "\frac{a}|b" (the second of two).
function argGap(text, p, math) {
  const k = trimBack(text, p), name = wordBefore(text, k);
  if (name && TAKES_ARG.has(name)) return true;
  if (/\\(?:verb\*?|lstinline\*?(?:\[[^\]]*\])?)$/.test(text.slice(Math.max(0, p - 80), p))) return true;
  const first = argStart(text, k), owner = first !== null && wordBefore(text, trimBack(text, first));
  if (owner && TWO_ARGS.has(owner)) return true;
  if (k >= 2 && `'"^~=.\``.includes(text[k - 1]) && backslashesBefore(text, k - 1) % 2) return true;
  return math && (text[k - 1] === '^' || text[k - 1] === '_') && backslashesBefore(text, k - 1) % 2 === 0;
}

// Whether the text at p (after spaces) is an argument of a command that ends before p: "\cite|{key}",
// "\frac{a}|{b}", "\\|[2pt]", "\begin{figure}|[h]".
function beforeArg(text, p, math) {
  let q = p;
  while (text[q] === ' ' || text[q] === '\t') q++;
  if (text[q] === '\n') { q++; while (text[q] === ' ' || text[q] === '\t') q++; }
  const next = text[q];
  if (next !== '{' && next !== '[' && next !== '*') return false;
  return isCall(text, trimBack(text, p), math && next === '[');
}

// Whether a command, or an argument of one, ends at k, so that a { [ or * after it belongs to it. In math, only a
// few commands take [ ], so [0, 1] there is an interval.
function isCall(text, k, mathBracket) {
  const name = wordBefore(text, k), slashes = backslashesBefore(text, k);
  if (mathBracket) return !!name && MATH_OPTIONAL.has(name) || slashes >= 2 && slashes % 2 === 0 ||
                          /\\begin\s*\{[^{}]*\}$/.test(text.slice(Math.max(0, k - 40), k));
  if (name || slashes >= 2 && slashes % 2 === 0) return true;
  return (text[k - 1] === '}' || text[k - 1] === ']') && backslashesBefore(text, k - 1) % 2 === 0;
}

// Why a suggestion's text would break the markup or the document, or null when it is fine. `typed` is text the
// author is typing, which may be half done (\sec on the way to \section); otherwise it is text being wrapped.
function bodyProblem(body, typed) {
  if (/\n[ \t]*\n/.test(body)) return 'a paragraph break';
  let depth = 0, dollars = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\\') {
      if (i === body.length - 1) return 'an unfinished command';
      if (body[i + 1] === '\\') return 'a line break (\\\\)';
      i++;
    } else if (c === '{') depth++;
    else if (c === '}' && --depth < 0) return 'an unmatched brace';
    else if (c === '%') return 'a % comment (type \\% for a percent sign)';
    else if (c === '&') return 'a table column separator (&)';
    else if (c === '$') dollars++;
  }
  if (depth) return 'an unmatched brace';
  const structure = new RegExp(`\\\\(${STRUCTURE})${typed ? '(?=[^A-Za-z@])' : '(?![A-Za-z@])'}`).exec(body);
  if (structure) return structure[1] === 'par' ? 'a paragraph break' : 'an environment, item, heading, footnote or \\verb';
  if (!typed && dollars % 2) return 'part of a formula';
  if (!typed && (body.match(/\\left(?![A-Za-z])/g) || []).length !== (body.match(/\\right(?![A-Za-z])/g) || []).length)
    return 'half of a \\left ... \\right pair';
  return null;
}

// Where a suggestion cannot go, or null when it can; '' when the place is in a comment (edits there are left alone).
function placeProblem(text, at, preambleEnd) {
  if (preambleEnd > 0 && at <= preambleEnd) return 'the preamble';
  for (const env of VERBATIM) {
    const b = text.lastIndexOf(`\\begin{${env}}`, at - 1), e = text.lastIndexOf(`\\end{${env}}`, at - 1);
    if (b >= 0 && b > e) return `a ${env} block`;
  }
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const verb = /\\(?:verb\*?|lstinline)(?:\[[^\]]*\])?([^A-Za-z\s{])/g;   // \verb|...| on this line
  for (let m; (m = verb.exec(text.slice(lineStart, at)));) {
    const close = text.indexOf(m[1], lineStart + m.index + m[0].length);
    if (close < 0 || close >= at) return 'inline code (\\verb)';
    verb.lastIndex = close + 1 - lineStart;
  }
  const line = text.slice(lineStart, at).replace(/\\(?:url|href)\s*\{[^{}]*\}/g, m => ' '.repeat(m.length));   // % in a URL
  for (let i = 0; i < line.length; i++) { if (line[i] === '\\') i++; else if (line[i] === '%') return ''; }
  const math = mathKey(text, at) >= 0;
  // The innermost { } group or optional argument around `at`, and the command it belongs to.
  for (let i = at - 1, depth = 0, brackets = 0; i >= 0; i--) {
    const c = text[i];
    if (c !== '{' && c !== '}' && c !== '[' && c !== ']' || backslashesBefore(text, i) % 2) continue;
    if (c === '}') depth++;
    else if (c === '{' && depth) depth--;
    else if (c === '{') {
      let j = i, group = 0;
      for (;;) {   // step back over the arguments before this one: {..} and [..]
        const k = trimBack(text, j), close = text[k - 1];
        if (close !== '}' && close !== ']' || backslashesBefore(text, k - 1) % 2) break;
        const open = close === '}' ? '{' : '[';
        let m = k - 2;
        for (let d = 1; m >= 0; m--) {
          if (backslashesBefore(text, m) % 2) continue;
          if (text[m] === close) d++;
          else if (text[m] === open && !--d) break;
        }
        if (m < 0) break;
        j = m; group += open === '{' ? 1 : 0;
      }
      const name = wordBefore(text, trimBack(text, j)) ?? (text[trimBack(text, j) - 1] === '*' ? wordBefore(text, trimBack(text, j) - 1) : null);
      const problem = name && `the argument of \\${name}`;
      if (!name) return null;   // a bare group: {\bf ...}, x^{2}
      if (SECOND_IS_TEXT.has(name)) return group >= 1 ? null : problem;
      if (math) return MATH_DENY.has(name) ? problem : null;
      return group === 0 && TEXT_COMMANDS.has(name) ? null : problem;
    } else if (depth) continue;
    else if (c === ']') brackets++;
    else if (brackets) brackets--;
    else if (isCall(text, trimBack(text, i), math)) return 'an optional argument [ ]';
  }
  return null;
}

// Whether from..to cannot be the edge of a suggestion: it would split a command name, an escape or $$, or come
// between a command and its argument.
function edgeProblem(text, from, to, inserting, math) {
  for (const p of inserting ? [from] : [from, to]) {
    if (backslashesBefore(text, p) % 2) return true;                  // "\|%", "\|emph"
    if (LETTER.test(text[p] || '') && wordBefore(text, p)) return true;   // "\ci|te"
    if (text[p - 1] === '$' && text[p] === '$' && backslashesBefore(text, p - 1) % 2 === 0) return true;   // "$|$"
    if (/^\s*\\(?:no)?limits(?![A-Za-z])/.test(text.slice(p, p + 20))) return true;   // "\sum|\limits"
  }
  if (argGap(text, from, math) || beforeArg(text, from, math)) return true;
  return !inserting && (argGap(text, to, math) || beforeArg(text, to, math));
}

// What an edit becomes in suggesting mode. The edit replaces text.slice(from, to) with `inserted`; `me` is the author
// id; direction is 'back' (Backspace), 'forward' (Delete) or null; preambleEnd is where \begin{document} starts in
// the main file (0 for other files). Returns one of:
//   {kind: 'allow'}                            let the edit happen as it is (in a comment, when only the comment changes)
//   {kind: 'refuse', reason}                   do nothing, and say why
//   {kind: 'replace', from, to, text, cursor}  put `text` in place of from..to instead; cursor is in the new text
// The conflicts a merge left in the text, each from the start of its first marker line to the end of its last: a
// whole block (<<<<<<< … ======= … >>>>>>>), or what is left of one while it is being resolved (a marker line on its
// own, or the markers that remain and the text between them).
const MARKER = /^(?:<<<<<<<|>>>>>>>|\|\|\|\|\|\|\|)(?: [^\n]*)?$|^=======$/gm;
export function conflictBlocks(text) {
  const marks = [...text.matchAll(MARKER)].map(m => ({ kind: m[0].slice(0, 7), from: m.index, to: m.index + m[0].length }));
  const out = [];
  for (let i = 0; i < marks.length; i++) {
    let j = i;
    while (j + 1 < marks.length && marks[j].kind !== '>>>>>>>' && marks[j + 1].kind !== '<<<<<<<') j++;
    out.push({ from: marks[i].from, to: marks[j].to });
    i = j;
  }
  return out;
}

// Resolving a merge conflict picks one side's text, and both sides are already marked as they should be: edits in a
// conflict block pass unmarked (marking them would also move the markers off the start of their lines, so neither
// git nor the WebDAV sync would see the conflict any more). An edit reaching into a block from outside is refused.
function conflictPlan(text, from, to) {
  for (const b of conflictBlocks(text)) {
    const inside = from >= b.from && from <= b.to && to <= b.to + (from < b.to && text[b.to] === '\n' ? 1 : 0);
    if (inside) return { kind: 'allow', conflict: true };
    if (from <= b.to && to >= b.from && from !== to)
      return { kind: 'refuse', reason: 'This edit reaches into a merge conflict (<<<<<<< … >>>>>>>): resolve the conflict block on its own first' };
  }
  return null;
}

export function planEdit(text, from, to, inserted, me, { direction = null, preambleEnd = 0 } = {}) {
  const conflict = conflictPlan(text, from, to);
  if (conflict) return conflict;
  const changes = parseChanges(text), removed = text.slice(from, to);
  const mine = c => c.id === me;
  const no = why => ({ kind: 'refuse', reason: `Suggesting mode cannot mark this: it would take in ${why}` });
  const split = no('part of a command or its argument');
  const around = changes.find(c => from < c.to && to > c.from || (from === to && from > c.from && from < c.to));
  const ownPart = around && mine(around) && around.kind !== 'deleted' && from >= around.parts[0].from && to <= around.parts[0].to
    ? around.parts[0] : null;

  // Typing LaTeX in a suggestion: a { comes with its }, and } steps over that }; a \ gets a space after it until the
  // next character, so the closing brace is never escaped, and that character takes the space's place.
  let put = inserted, back = 0;
  if (inserted === '}' && from === to && text[from] === '}' && ownPart && from < ownPart.to)
    return { kind: 'replace', from, to, text: '', cursor: from + 1 };
  if (from === to && text[from - 1] === '\\' && backslashesBefore(text, from) % 2 && text[from] === ' ' && ownPart &&
      from + 1 === ownPart.to && inserted.length === 1 && inserted !== ' ') {
    const why = bodyProblem(text.slice(ownPart.from, from) + inserted, true);
    return why ? no(why) : { kind: 'replace', from, to: from + 1, text: inserted, cursor: from + 1 };
  }
  if (inserted === '{') { put = '{}'; back = 1; }
  if (inserted === '\\' && (!ownPart || to === ownPart.to)) { put = '\\ '; back = 1; }

  if (around) {
    if (mine(around) && around.kind === 'added' && !inserted && from === around.from && to === around.to)
      return { kind: 'replace', from, to, text: '', cursor: from };   // your whole addition selected and deleted
    if (ownPart) {   // your own added or replacement text: edit it freely
      let end = to;
      if (direction === 'back' && removed === '{' && text[to] === '}' && to < ownPart.to) end = to + 1;   // {|} goes as a pair
      const after = text.slice(ownPart.from, from) + put + text.slice(end, ownPart.to), why = bodyProblem(after, true);
      if (why) return no(why);
      if (around.kind === 'added' && !after) return { kind: 'replace', from: around.from, to: around.to, text: '', cursor: around.from };
      return { kind: 'replace', from, to: end, text: put, cursor: from + put.length - back };
    }
    if (direction === 'back' && !inserted && to === around.to && from === to - 1 && mine(around)) {
      // Backspace just after your own suggestion's closing brace works on what is before it, as in plain text.
      if (around.kind === 'deleted') return mergeDeletion(text, around.from - 1, around.from, changes, me, 'back', preambleEnd);
      if (around.kind === 'added') return planEdit(text, around.parts[0].to - 1, around.parts[0].to, '', me, { direction, preambleEnd });
      return { kind: 'refuse', reason: 'Backspace here would cut through your replacement: click inside it to change it' };
    }
    if (direction === 'forward' && !inserted && from === around.from && around.kind === 'deleted' && mine(around))
      return mergeDeletion(text, around.to, around.to + 1, changes, me, 'forward', preambleEnd);
    if (!mine(around)) return { kind: 'refuse', reason: 'This is someone else\'s suggestion: accept or reject it first' };
    if (around.kind === 'deleted' || around.kind === 'replaced' && from >= around.parts[1].from && to <= around.parts[1].to)
      return { kind: 'refuse', reason: 'This text is suggested for deletion: reject the suggestion to change it' };
    return { kind: 'refuse', reason: 'The edit would cut through a suggestion: accept or reject it first' };
  }

  const place = placeProblem(text, from, preambleEnd);
  if (place === '') return commentEdit(text, from, to, inserted);
  if (place) return { kind: 'refuse', reason: `Suggesting mode cannot mark changes in ${place}` };
  if (!inserted) return mergeDeletion(text, from, to, changes, me, direction, preambleEnd);
  const placeEnd = removed && placeProblem(text, to, preambleEnd);   // a selection may end somewhere else
  if (removed && placeEnd !== null) return { kind: 'refuse', reason: `Suggesting mode cannot mark changes in ${placeEnd || 'a comment'}` };

  // Typing right after your own addition continues it.
  const before = !removed && changes.find(c => c.to === from && mine(c) && c.kind === 'added');
  if (before) {
    const why = bodyProblem(text.slice(before.parts[0].from, before.parts[0].to) + put, true);
    if (why) return no(why);
    return { kind: 'replace', from: before.to - 1, to: before.to - 1, text: put, cursor: before.to - 1 + put.length - back };
  }
  const math = mathKey(text, from);
  if (edgeProblem(text, from, to, !removed, math >= 0)) return split;
  if (removed && mathKey(text, to) !== math) return no('part of a formula');
  const why = bodyProblem(put, true) || (removed && bodyProblem(removed, false));
  if (why) return no(why);
  const open = removed ? `\\replaced[id=${me}]{` : `\\added[id=${me}]{`;
  return { kind: 'replace', from, to, text: removed ? `${open}${put}}{${removed}}` : `${open}${put}}`,
           cursor: from + open.length + put.length - back };
}

// The text TeX reads from s: without % comments, which take their line break with them, and without the spaces
// that start a line.
function visible(s) {
  s = s.replace(/\\(?:url|href)\s*\{[^{}]*\}/g, m => m.replace(/%/g, '\0'));   // % in a URL is not a comment
  let out = '', lineStart = true;
  for (let i = 0; i < s.length; i++) {
    if (lineStart && (s[i] === ' ' || s[i] === '\t')) continue;
    lineStart = false;
    if (s[i] === '\\') { out += s.slice(i, i + 2); i++; }
    else if (s[i] === '%') { const nl = s.indexOf('\n', i); if (nl < 0) break; i = nl; lineStart = true; }
    else { out += s[i]; lineStart = s[i] === '\n'; }
  }
  return out;
}

// An edit that starts in a % comment is not marked, so it may only change the comment: Enter goes on with the
// comment on the next line, and an edit that would bring text into the document or hide some is refused.
function commentEdit(text, from, to, inserted) {
  const start = text.lastIndexOf('\n', from - 1) + 1, nl = text.indexOf('\n', to), end = nl < 0 ? text.length : nl;
  const lead = /^([ \t]*)(%+[ \t]?)/.exec(text.slice(start, from));
  const put = inserted.replace(/\n/g, '\n' + (lead ? lead[1] + lead[2] : '% '));
  const before = text.slice(start, end), after = text.slice(start, from) + put + text.slice(to, end);
  if (visible(before + '\n') !== visible(after + '\n'))
    return { kind: 'refuse', reason: 'This edit would move text into or out of a comment, which suggesting mode cannot mark' };
  return put === inserted ? { kind: 'allow' } : { kind: 'replace', from, to, text: put, cursor: from + put.length };
}

// Deleting from..to (no text typed): \deleted{...} around it, joined with your own deletion right next to it.
function mergeDeletion(text, from, to, changes, me, direction, preambleEnd) {
  if (from < 0 || to > text.length || from >= to) return { kind: 'refuse', reason: 'Nothing to delete there' };
  const removed = text.slice(from, to);
  if (changes.some(c => from < c.to && to > c.from)) return { kind: 'refuse', reason: 'The deletion would cut through a suggestion: accept or reject it first' };
  const place = placeProblem(text, from, preambleEnd) ?? placeProblem(text, to, preambleEnd);
  if (place !== null) return { kind: 'refuse', reason: `Suggesting mode cannot mark changes in ${place || 'a comment'}` };
  const no = why => ({ kind: 'refuse', reason: `Suggesting mode cannot mark this deletion: it would take in ${why}` });
  const math = mathKey(text, from);
  if (edgeProblem(text, from, to, false, math >= 0)) return no('part of a command or its argument');
  if (mathKey(text, to) !== math) return no('part of a formula');
  const open = `\\deleted[id=${me}]{`;
  const next = changes.find(c => c.from === to && c.kind === 'deleted' && c.id === me);
  const prev = !next && changes.find(c => c.to === from && c.kind === 'deleted' && c.id === me);
  const body = next ? removed + text.slice(next.parts[0].from, next.parts[0].to)
             : prev ? text.slice(prev.parts[0].from, prev.parts[0].to) + removed : removed;
  const why = bodyProblem(body, false);
  if (why) return no(why);
  if (next) return { kind: 'replace', from, to: next.parts[0].from, text: open + removed, cursor: from };   // grow it at the front
  if (prev) return { kind: 'replace', from: prev.to - 1, to, text: removed + '}', cursor: prev.to + removed.length };   // at the end
  const markup = `${open}${removed}}`;
  return { kind: 'replace', from, to, text: markup, cursor: direction === 'back' ? from : from + markup.length };
}
