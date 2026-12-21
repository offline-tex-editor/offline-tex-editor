// Where text selected in the PDF is in the source. SyncTeX gives only the line where the selection starts, so its
// words are looked for in the lines around that one. The source's commands (\textbf, \ref, ...) and comments do not
// count as words, so "\textbf{bold} word" has the words of "bold word", and a word that the PDF shows but the source
// writes differently ("Section 1" for Section~\ref{sec:intro}) is passed over. Pure functions, tested with
// `node --test tests/`.

const WORD = /[\p{L}\p{N}]+/gu;
const AROUND = 6;        // lines before and after the SyncTeX line that are searched
const LOOKAHEAD = 4;     // source words that may come between two selected words (a \ref's label, say)

// The words of text selected in the PDF, in lower case: ligatures spelled out (ﬁ is fi), and a word split by a
// hyphen at the end of a line joined again.
export function pdfWords(text) {
  const joined = text.normalize('NFKC').replace(/(\p{L})[-­]\s*\n\s*(\p{L})/gu, '$1$2');
  return (joined.match(WORD) || []).map(w => w.toLowerCase());
}

// The words of source[from, to), with their places: not command names, and nothing after a % on its line.
export function sourceWords(source, from, to) {
  const out = [];
  for (const line of source.slice(from, to).matchAll(/[^\n]*\n?/g)) {
    if (!line[0]) break;
    const start = from + line.index;
    const text = line[0].replace(/(^|[^\\])%.*/, (m, keep) => keep + ' '.repeat(m.length - keep.length));
    for (const m of text.matchAll(WORD)) {
      if (text[m.index - 1] === '\\') continue;   // \textbf, \ref: commands, not words
      out.push({ word: m[0].toLowerCase(), from: start + m.index, to: start + m.index + m[0].length });
    }
  }
  return out;
}

function lineStarts(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

// {from, to} in source of the words selected in the PDF, looked for around `line` (from 1), or null when too few of
// them are there. Of several matches, the one with the most words wins, then the one nearest the line.
export function sourceRange(source, line, selected) {
  const want = pdfWords(selected);
  if (!want.length) return null;
  const starts = lineStarts(source);
  const first = Math.max(0, line - 1 - AROUND), last = Math.min(starts.length, line + AROUND);
  if (first >= last) return null;   // the line is past the end of the file (it got shorter since the compile)
  const have = sourceWords(source, starts[first], last < starts.length ? starts[last] : source.length);
  let best = null;
  for (let i = 0; i < have.length; i++) {
    if (have[i].word !== want[0] && have[i].word !== want[1]) continue;
    const hits = [];
    for (let p = i, q = 0; q < want.length; q++) {
      let k = p;
      while (k < have.length && k < p + LOOKAHEAD && have[k].word !== want[q]) k++;
      if (k < have.length && have[k].word === want[q]) { hits.push(k); p = k + 1; }
    }
    if (!hits.length) continue;
    const at = starts.findLastIndex(s => s <= have[hits[0]].from) + 1;
    const score = { hits, distance: Math.abs(at - line) };
    if (!best || hits.length > best.hits.length || (hits.length === best.hits.length && score.distance < best.distance)) best = score;
  }
  if (!best || best.hits.length < Math.max(1, Math.ceil(want.length * 0.6))) return null;
  return { from: have[best.hits[0]].from, to: have[best.hits[best.hits.length - 1]].to };
}

// The line a comment falls back to when the selected words are not found: SyncTeX's line, or, when that one has no
// text (often the blank line that ends a paragraph, which is where TeX reports it, or a % comment), the nearest
// line with text above it, else below it. Lines from 1; null when there is none within AROUND lines.
export function textLine(source, line) {
  const lines = source.split('\n');
  const has = n => n >= 1 && n <= lines.length && !!lines[n - 1].replace(/(^|[^\\])%.*/, '$1').trim();
  for (let d = 0; d <= AROUND; d++) if (has(line - d)) return line - d;
  for (let d = 1; d <= AROUND; d++) if (has(line + d)) return line + d;
  return null;
}
