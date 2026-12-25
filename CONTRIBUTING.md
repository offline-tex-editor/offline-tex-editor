# Contributing

Thank you for helping with Offline TeX Editor. Ideas, bug reports and questions go in the
[issue tracker](https://github.com/offline-tex-editor/offline-tex-editor/issues); security problems are reported
privately, as [SECURITY.md](SECURITY.md) explains. This file is about changing the code.

[README.md](README.md) is the user documentation; it is also the PyPI page and the website, so keep it written for
people who use the editor.

## Pull requests

- For anything larger than a small fix, open an issue first, so that we can agree on the approach before you
  spend time on it.
- Follow the design constraints below.
- Add or update tests, and run them before you push. CI runs them on Linux (Python 3.9 and 3.13) and Windows.
- Keep each pull request to one change, and describe what it changes for the people who use the editor.
- Contributions are released under the project's [MIT License](LICENSE).

## Design constraints

These keep the editor easy to install and audit:

- **Standard library only** for Python. No runtime dependencies.
- **No build step** for the front end: `index.html`, `static/app.css` and the ES modules in `static/` are served as
  they are. No inline scripts (the page's Content-Security-Policy forbids them).
- **Fully offline.** No CDN, fonts, analytics or any other network access from the page (the server reaches the
  network only for git remotes, the WebDAV folder the user connects, and AI actions explicitly requested by the user).
  AI is enabled by default and can be disabled with `--no-ai`; no automatic provider requests on startup, editing or compiling. Third-party code goes in
  `offline_tex_editor/vendor/`, unmodified, with its license, version and SHA-256 recorded in
  [vendor/README.md](offline_tex_editor/vendor/README.md).
- **Local and single-user.** Keep the request checks in `Handler.refused()`, the path checks in `safe()`,
  `editable()` and `fs_target()` (server.py), `inside()` (gitapi.py), and `valid_rel()`, `syncable()` and `inside()`
  (webdav.py). Run external commands with argument
  lists, never a shell.

## Running and testing

```bash
./start.sh --root example        # run the editor from this checkout (Windows: .\start.cmd)
python3 -m unittest discover -s tests -v
node --test tests/*.test.mjs
```

`node tests/ai.browser.cjs` uses Playwright and Chromium to check AI connection setup, selection rewrites,
inline diff review, accept/decline/modify, partial selections, undo, stale suggestions, compile-error requests and cancellation. It runs a fake local model;
no provider account or real inference is needed. Set `CHROMIUM_PATH` for an existing Chromium executable or
`AI_TEST_PORT` to change the editor test port (8993 by default).

The optional `tests/selection.browser.cjs` test uses Playwright and Chromium to check multi-file selection,
downloads, and deletion against a disposable project. With Playwright installed, run
`node tests/selection.browser.cjs`. Set `CHROMIUM_PATH` for an existing Chromium executable or
`SELECTION_TEST_PORT` to change its local test port (8987 by default).

`node tests/viewmode.browser.cjs` checks Split/Separate views, preserved edits and scroll positions,
PDF search, and both SyncTeX directions using a temporary project and a real PDF. It also requires
`pdflatex` and `synctex`; set `VIEW_TEST_PORT` to change its test port (8989 by default).

`node tests/downloads.browser.cjs` checks the sidebar's PDF, source ZIP and submission ZIP downloads, saved edits,
and error messages against a temporary project. It requires Playwright, Chromium and `pdflatex`;
set `DOWNLOAD_TEST_PORT` to change its test port (8991 by default).
With the optional companion installed or in a neighboring checkout, set `DOWNLOAD_TEST_GRAMMAR=1` to check
grammar suggestions and downloads together.

`node tests/comments.browser.cjs` checks review comments: commenting on a selection with Ctrl+Alt+M, replies, the
underline following edits and the anchor saved, the cursor picking out its thread, resolving and the filter, a
teammate's comment arriving as files, a file loaded again from disk, a page showing another project being refused,
and deleting. It requires Playwright and Chromium; set `COMMENTS_TEST_PORT` to change its test port (9003 by default).

`node tests/pdflinks.browser.cjs` checks the links in the PDF: the pointer and tooltip on them, references to a
section, table, figure, equation and citation, the table of contents, a web address in a new tab, the same after a
zoom and a recompile and from the keyboard, and selecting text and double-click SyncTeX around links. It requires
Playwright, Chromium and `pdflatex`; set `LINKS_TEST_PORT` to change its test port (9029 by default).

`node tests/pdfcomments.browser.cjs` compiles the example, with pages added, and comments on text selected in the
PDF: the comment lands on the same words in the source (also in an `\input` file, and when the source writes them
differently), or on the whole line, said so, when the source does not have them; margin markers open the thread at
its text, double-click SyncTeX still works, and markers follow a new compile, resolving, wider pages, and a page
being unloaded and drawn again.
It requires Playwright, Chromium, `latexmk` and `synctex`; set `PDF_COMMENTS_TEST_PORT` to change its test port (9005
by default).

`node tests/launch.browser.cjs` checks using the editor without a terminal: the card that explains how to install
TeX when it is missing (and **Check again** finding it), the ⚙ menu's switches for shell escape (refused in a tab
whose project is no longer open) and grammar checking (the grammar part only when the checker is installed or checked
out next to the editor), and **Quit** on the start page and in the editor, with the editor open in several tabs: every
tab's unsaved files are saved first (a slow save is waited for, and no tab takes edits meanwhile), a file that cannot
be saved in another tab, or that belongs to a project which is no longer open, keeps the editor running, as does a
review comment or reply typed but not sent, and every tab shows that it has stopped. It requires Playwright and
Chromium; set `LAUNCH_TEST_PORT` to change its first port (9021 by default; it uses the next two too).

`node tests/suggest.browser.cjs` checks suggesting mode: turning it on (the package and author added to the main
file), typing, Backspace, Delete and replacing marked as you type, undo, LaTeX typed in a suggestion, refused edits
and their reasons, the card at a change, accepting and rejecting from the card and the panel, comments beside it, the
result compiling twice, `.bib` files and Replace all refused, the mode kept after a reload, and undo and redo
stopping where suggesting began (the preamble lines and a file loaded from disk too). It requires Playwright,
Chromium and `latexmk`; set `SUGGEST_TEST_PORT` to change its test port (9007 by default).

`node tests/team.browser.cjs` runs two editors, each on its own copy of the example project, that sync through the
in-memory WebDAV server of `tests/test_webdav.py`: both start suggesting at the same time and their author lines are
merged, a suggestion and a comment arrive in the other editor (marked, listed and accepted there), the result
compiles, and a conflict in the text is resolved with suggesting still on. It requires Playwright, Chromium and
`latexmk`; set `TEAM_TEST_PORT` to change its first port (9019 by default; it uses the next one too).

`node tests/submitcheck.browser.cjs` checks the Download panel's checks before submitting on a document with an
undefined reference and citation, a wide line, a TODO, an author in the PDF properties, acknowledgements, a
self-citation and a GitHub link: each is listed and opens its line, page-limit and double-blind findings are marked
for review rather than as errors, downloads still work, and the settings are kept. It requires Playwright, Chromium
and `latexmk`; set `CHECK_TEST_PORT` to change its test port (9001 by default).

`node tests/mathpreview.browser.cjs` checks the math preview: displayed and inline formulas with KaTeX's bundled
fonts, the project's own macros (also after a save), unknown commands named under the preview, a runaway macro
stopped while the editor keeps working, `\href` not trusted, and no preview outside math or when it is switched off.
It requires Playwright and Chromium; set `MATH_TEST_PORT` to change its test port (8999 by default).

`node tests/pastetable.browser.cjs` pastes copied tables: a spreadsheet range becomes a `tabular` (escaping, empty
cells, Unicode) and compiles, Ctrl/Cmd+Z gives the plain text, merged or irregular tables and code are pasted as
text, and the copied HTML is never run or loaded. It requires Playwright, Chromium and `latexmk`; set
`TABLE_TEST_PORT` to change its test port (8997 by default).

`node tests/darkpdf.browser.cjs` checks dark PDF pages: off by default, text selection, PDF find and SyncTeX both
ways on dark pages, the setting kept across recompiles and reloads, and a downloaded PDF identical to the compiled
one. It requires Playwright, Chromium, `pdflatex` and `synctex`; set `DARK_TEST_PORT` to change its test port (8995
by default).

`node tests/longpdf.browser.cjs` checks a 30-page PDF: only the pages near the view are drawn, pages far away are
freed, the PDF is loaded once at start-up, find still reaches a page that is far away, a compile while the PDF
tab is hidden shows up when it is opened, and a search or a jump to the next match during a reload is kept. It requires Playwright, Chromium and `latexmk`/`pdflatex`; set
`LONG_TEST_PORT` to change its test port (9025 by default).

`node tests/zoom.browser.cjs` checks zooming the PDF with the buttons, the keys, Ctrl+scroll, a touchpad pinch and a
two-finger touch pinch (both sent through Chrome's own input): none zooms the page itself, the spot under the pointer
stays in place, the PDF is not downloaded again, and no page in view goes blank. The keys are left to the browser
while the editor has the focus. Find, a recompile during a zoom, another view mode and a reload keep working. It
requires Playwright, Chromium and `pdflatex`; set `ZOOM_TEST_PORT` to change its test port (9023 by default).

`node tests/toolbar.browser.cjs` checks the toolbars (one row of buttons from 1920 down to 800 pixels, none covered),
the side bar's icons and their names, the settings menu scrolling on a low window, both text sizes applied at once and
kept, the file list's order, every icon being in the sprite, the contrast of the source colors in the light and dark
look, and the log bar from the keyboard with its counts. It requires Playwright, Chromium and `latexmk`; set
`TOOLBAR_TEST_PORT` to change its test port (9027 by default).

The Python tests start the real server on a free port against temporary projects; `tests/test_webdav.py` also runs
a small WebDAV server of its own. Tests that need `git`, `latexmk`/`synctex`, `xelatex`, `biber`, `texcount` or
`latexdiff` are skipped when those are missing; CI installs them all.

Layout:

- `offline_tex_editor/server.py`: HTTP server, JSON API, compiling, SyncTeX, file operations
- `offline_tex_editor/project.py`: reading the sources (main document, outline, labels, bibliography, search)
- `offline_tex_editor/latexlog.py`: LaTeX, BibTeX and biber logs, and the error hints
- `offline_tex_editor/ai.py`: optional local HTTP and CLI AI transports, user connection profiles and request lifecycle
- `offline_tex_editor/gitapi.py`: git operations (argument lists only, no shell; paths confined to the repository)
- `offline_tex_editor/webdav.py`: WebDAV sync (an HTTP client from the standard library; paths from the server
  confined to the project). Its docstring explains how a sync decides what to do with each file
- `offline_tex_editor/index.html`, `static/`: the page and its ES modules. Each module sets up its part of the page
  and registers its public functions on the shared `app` object from `util.js` (`app.openFile`, `app.compile`, …);
  modules call each other through `app`. Pure logic (like `textindex.js`) is tested with `node --test`.
- `offline_tex_editor/vendor/`: CodeMirror 5.65.16 and pdf.js 4.10.38
- `example/`: a small project to try the editor on; also used by the tests
- `site/`: the public website (see below)

## Releasing to PyPI (maintainers)

Only the wheel is published: it contains the `offline_tex_editor` package and its license files. The rest (tests,
the example, CI, the website) is here on GitHub.

PyPI accepts uploads from this repository's `release` workflow through trusted publishing, so no token is stored
anywhere. The publisher is set on pypi.org (the `offline-tex-editor` project → Manage → Publishing → GitHub):
owner `offline-tex-editor`, repository `offline-tex-editor`, workflow `release.yml`, environment name left empty.

For each release:

1. Update `__version__` in `offline_tex_editor/__init__.py` and commit.
2. Tag and push: `git tag v0.2.0 && git push origin v0.2.0`. The `release` workflow checks that the tag matches the
   version, builds the wheel and uploads it.
3. Rebuild and publish the website (below), so its version number matches.

To build the wheel by hand instead: `python3 -m pip wheel --no-deps -w dist .`, then upload `dist/*.whl` with
`twine upload`.

## The website (maintainers)

The website is generated from README.md by `site/build.py` (standard library only) and adds a contact section and
a suggestion box. The suggestion box is a plain form that opens a pre-filled issue in this repository, using the
issue forms in `.github/ISSUE_TEMPLATE/`.

Its settings are in `site/config.json`: this repository, the website's repository, the site address, the
maintainer, and an optional contact email (shown on the page when set). If you change the site address or this
repository's name, also update the links in README.md and `pyproject.toml`; `tests/test_site.py` checks that they
agree.

To publish (the website's repository, offline-tex-editor/offline-tex-editor.github.io, holds only the generated
files):

```bash
git clone https://github.com/offline-tex-editor/offline-tex-editor.github.io.git ../offline-tex-editor.github.io
python3 site/build.py --out ../offline-tex-editor.github.io
cd ../offline-tex-editor.github.io && git add -A && git commit -m "Update the website" && git push
```

That repository serves GitHub Pages from its `main` branch at https://offline-tex-editor.github.io/. Its issues and
security reports are redirected here. To preview locally: `python3 site/build.py` and open
`site/_build/index.html`, or serve it with `python3 -m http.server --directory site/_build`.
