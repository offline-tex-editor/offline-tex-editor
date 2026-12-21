"""Merging the preamble lines of suggesting mode (static/suggest.js).

The first time someone suggests changes, the editor adds `\\usepackage{changes}` and a `\\definechangesauthor` line
for them just before `\\begin{document}`. Two people who start suggesting before they sync both add lines there, and
a three-way merge (a WebDAV sync, or a git pull) reports a conflict: both sides inserted different lines at the same
place, or one side's lines touch an edit the other side made near `\\begin{document}`. Nothing needs deciding there,
since both authors' lines are wanted.

So such a file is merged again without the lines either side added, and the lines of both sides then go before
`\\begin{document}`. What still conflicts is a real conflict in the text. This is done only when the result is
unambiguous: one `\\usepackage{changes}` line (two with different options would clash), and each author id defined
once. Two people who got the same id (Ada Lovelace and Alan Lee are both AL) keep the conflict, since their marks in
the text cannot be told apart.
"""
import re

PACKAGE = re.compile(r'\\usepackage\s*(\[[^\]]*\])?\s*\{changes\}')
AUTHOR = re.compile(r'\\definechangesauthor\s*(\[[^\]]*\])?\s*\{([^{}]*)\}')
BEGIN = re.compile(r'[ \t]*\\begin\s*\{document\}')
START, END = re.compile(r'<<<<<<<(?: |\r?\n|$)'), re.compile(r'>>>>>>>(?: |\r?\n|$)')


def preamble_lines(lines):
    """The indexes of the lines before \\begin{document} that load the package or define an author, and the index of
    the \\begin{document} line; None without one."""
    out = []
    for i, line in enumerate(lines):
        if BEGIN.match(line):
            return out, i
        s = line.strip()
        if PACKAGE.fullmatch(s) or AUTHOR.fullmatch(s):
            out.append(i)
    return None


def unambiguous(lines):
    """Whether these preamble lines load the package one way only and define each author id once."""
    packages, ids = set(), {}
    for line in lines:
        s = line.strip()
        if PACKAGE.fullmatch(s):
            packages.add(s)
        m = AUTHOR.fullmatch(s)
        if m and ids.setdefault(m.group(2), s) != s:
            return False
    return len(packages) <= 1


def merge(mine, base, theirs, merge3):
    """Merge three versions of a .tex file, keeping the suggesting-mode preamble lines that each side added.

    merge3(mine, base, theirs) is the three-way merge to use, returning (bytes, number of conflicts) or None. Returns
    (bytes, number of conflicts), or None when neither side added such lines, or the result would be ambiguous."""
    try:
        m, b, t = (x.decode('utf-8').splitlines(keepends=True) for x in (mine, base, theirs))
    except UnicodeDecodeError:
        return None
    found = [preamble_lines(x) for x in (m, b, t)]
    if None in found:
        return None
    known = {b[i].strip() for i in found[1][0]}
    new_m = {i for i in found[0][0] if m[i].strip() not in known}
    new_t = {i for i in found[2][0] if t[i].strip() not in known}
    if not new_m and not new_t:
        return None
    mine_added = [m[i] for i in sorted(new_m)]
    added = mine_added + [t[i] for i in sorted(new_t) if t[i].strip() not in {x.strip() for x in mine_added}]

    def without(lines, drop):
        return ''.join(x for i, x in enumerate(lines) if i not in drop).encode('utf-8')

    r = merge3(without(m, new_m), base, without(t, new_t))
    if r is None:
        return None
    data, conflicts = r
    lines = data.decode('utf-8').splitlines(keepends=True)
    at = next((i for i, x in enumerate(lines) if BEGIN.match(x)), None)
    if at is None or sum(1 for x in lines[:at] if START.match(x)) != sum(1 for x in lines[:at] if END.match(x)):
        return None   # no \begin{document}, or it is in a conflict block
    nl = '\r\n' if lines[at].endswith('\r\n') else '\n'
    added = [x if x.endswith('\n') else x + nl for x in added]
    preamble = [lines[i] for i in preamble_lines(lines)[0]] + added
    if not unambiguous(preamble):
        return None
    return ''.join(lines[:at] + added + lines[at:]).encode('utf-8'), conflicts
