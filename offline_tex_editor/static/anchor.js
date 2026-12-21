// Finding commented text again after the file has changed: the W3C Web Annotation text quote selector, as Hypothesis
// uses it. Texts use \n line breaks. Pure functions, tested with `node --test tests/`.

export const CONTEXT = 32;     // characters kept before and after the commented text
const SHORT = 20;              // a quote this short must also match some of its context, or it is too easily found elsewhere
const MIN_CONTEXT = 8;         // how much (or half the context it has, near the ends of a file): " a " says nothing

// Start index of every line of `text`.
function lineStarts(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}
function lineIndex(starts, i) {
  let lo = 0, hi = starts.length;
  while (lo + 1 < hi) { const mid = (lo + hi) >>> 1; if (starts[mid] <= i) lo = mid; else hi = mid; }
  return lo;
}

// {line, ch} (line from 0, as CodeMirror counts) of index i in text.
export function posOf(text, i) {
  const starts = lineStarts(text), line = lineIndex(starts, i);
  return { line, ch: i - starts[line] };
}

// The anchor of text.slice(from, to): that text, some of the text before and after it, and its line (from 1).
export function makeAnchor(text, from, to) {
  return { quote: text.slice(from, to), prefix: text.slice(Math.max(0, from - CONTEXT), from),
           suffix: text.slice(to, to + CONTEXT), line: lineIndex(lineStarts(text), from) + 1 };
}

const sharedEnd = (a, b) => { let n = 0; while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++; return n; };
const sharedStart = (a, b) => { let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n; };
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Where the anchor's text is now, {from, to}, or null when it is gone. Of several places with that text, the one with
// the most matching text around it wins, then the one nearest the line it was on. When the exact text is gone, the
// same words with other spaces or line breaks between them count too (a rewrapped paragraph).
export function findAnchor(text, anchor) {
  const places = [];
  for (let i = text.indexOf(anchor.quote); anchor.quote && i >= 0; i = text.indexOf(anchor.quote, i + 1))
    places.push([i, i + anchor.quote.length]);
  if (!places.length) {
    const words = anchor.quote.trim().split(/\s+/).filter(Boolean);
    if (words.length) {
      const rx = new RegExp(words.map(escape).join('\\s+'), 'g');
      for (let m; (m = rx.exec(text));) places.push([m.index, m.index + m[0].length]);
    }
  }
  const starts = lineStarts(text);
  let best = null;
  for (const [from, to] of places) {
    const context = sharedEnd(text.slice(Math.max(0, from - CONTEXT), from), anchor.prefix) +
                    sharedStart(text.slice(to, to + CONTEXT), anchor.suffix);
    const distance = Math.abs(lineIndex(starts, from) + 1 - anchor.line);
    if (!best || context > best.context || (context === best.context && distance < best.distance))
      best = { from, to, context, distance };
  }
  if (!best) return null;
  // The same short text without its old surroundings is more likely another place than the commented one.
  const around = anchor.prefix.length + anchor.suffix.length;
  if (around && best.to - best.from < SHORT && best.context < Math.min(MIN_CONTEXT, Math.ceil(around / 2))) return null;
  return { from: best.from, to: best.to };
}
