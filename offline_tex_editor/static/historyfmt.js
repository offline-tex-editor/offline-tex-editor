// The History panel's wording and layout, without the page (so node --test runs them): colours for people, dates,
// what an entry did, and the text and marks of a version with its changes.

// Hues for the people in a project's history, in the order they first appear there, so everyone keeps a colour.
export const HUES = [145, 212, 280, 28, 335, 188, 48, 2, 100, 245];
export const hueOf = (name, authors) => { const i = authors.indexOf(name); return i < 0 ? null : HUES[i % HUES.length]; };

const day = t => { const d = new Date(t * 1000); d.setHours(0, 0, 0, 0); return d.getTime(); };
export function dayLabel(t, now = Date.now() / 1000) {
  const diff = Math.round((day(now) - day(t)) / 864e5);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  const d = new Date(t * 1000), same = d.getFullYear() === new Date(now * 1000).getFullYear();
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', ...(same ? {} : { year: 'numeric' }) });
}
export const timeLabel = t => new Date(t * 1000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
export const fullTime = t => new Date(t * 1000).toLocaleString(undefined,
  { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
export const sameDay = (a, b) => day(a) === day(b);
// A time in the heading of the changes view: without the year when it is this year, to keep the heading short.
export function shortTime(t, now = Date.now() / 1000) {
  const same = new Date(t * 1000).getFullYear() === new Date(now * 1000).getFullYear();
  return new Date(t * 1000).toLocaleString(undefined,
    { day: 'numeric', month: 'short', ...(same ? {} : { year: 'numeric' }), hour: 'numeric', minute: '2-digit' });
}
// "Viewing <time>" for one version; for a range, from when its first change was made to when its last one was.
export function viewTitle(start, end, now) {
  if (start === null) return 'Viewing ' + shortTime(end, now);
  return `Viewing ${shortTime(start, now)} – ${sameDay(start, end) ? timeLabel(end) : shortTime(end, now)}`;
}

// "A", "A and B", "A, B and C"
export const names = list => list.length < 2 ? (list[0] || '') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;

// Who made the changes of an entry when no person did.
const SOURCES = { outside: 'Changed outside the editor', webdav: 'From the WebDAV folder', git: 'From git' };
export const sourceLabel = source => SOURCES[source] || null;

// Phrases saying what an entry did: [['Edited', ['a.tex', 'b.tex'], extra]]. Past `max` names, the rest are counted
// in `extra` ("and 3 more"), though never just one: that one is shown instead.
const VERBS = [['edited', 'Edited'], ['created', 'Created'], ['deleted', 'Deleted'], ['renamed', 'Renamed']];
export function describe(entry, max = 5) {
  if (entry.source === 'start') {
    const n = entry.files.length;
    return [[`History started with ${n} file${n === 1 ? '' : 's'}`, [], '']];
  }
  const out = [];
  for (const [op, verb] of VERBS) {
    const files = entry.files.filter(f => f.op === op);
    if (!files.length) continue;
    const cut = files.length > max + 1 ? max : files.length;
    const shown = files.slice(0, cut).map(f => op === 'renamed' ? `${f.from} → ${f.path}` : f.path);
    out.push([verb, shown, cut < files.length ? `and ${files.length - cut} more` : '']);
  }
  return out.length ? out : [['No changes', [], '']];
}

// Who to name in a tooltip: "by Anika Islam", "outside the editor", "by the WebDAV sync", "by git".
export function whoText(step) {
  if (step.authors?.length) return 'by ' + names(step.authors);
  return { outside: 'outside the editor', webdav: 'by a WebDAV sync', git: 'by git' }[step.source] || 'by someone';
}
export const tipText = (kind, step) => `${kind === 'add' ? 'Added' : 'Deleted'} ${whoText(step)} on ${fullTime(step.time)}`;

// The text to show and where its changes are: runs are [kind, text, step] (kind eq, add or del) from the server.
// marks: [{from, to, kind, step}] in characters; groups: the separate changes, [{from, to}], in order.
export function layout(runs) {
  let text = '', groups = [], open = null;
  const marks = [];
  for (const [kind, piece, step] of runs) {
    const from = text.length;
    text += piece;
    if (kind === 'eq') { open = null; continue; }
    marks.push({ from, to: text.length, kind, step });
    if (open) open.to = text.length; else groups.push(open = { from, to: text.length });
  }
  return { text, marks, groups };
}
