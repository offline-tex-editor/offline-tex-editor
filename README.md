# Offline TeX Editor

A LaTeX editor that runs on your own machine and opens in your browser: edit, recompile with `latexmk`, and
preview the PDF side by side or in its own tab, with SyncTeX in both directions.

Fully offline: no accounts, no cloud, no internet connection needed. It runs as a small server on your computer,
and goes online only when you sync with GitHub, share the project through WebDAV, or explicitly use an optional
cloud AI harness. Local AI models can run offline too.

![The editor welcome page: open a folder, ZIP or GitHub repository, or start a new project](https://offline-tex-editor.github.io/assets/welcome.jpg)

## Highlights

- **Review a paper together** (new in 0.6.0). Select text in the source or the PDF to start a discussion. Turn on
  **Suggest changes** to mark edits in the source and the compiled PDF, then accept or reject them as you read
- **Go back to an earlier draft** (new in 0.6.0). Compare two versions, see who changed each passage, and restore
  a file or a whole draft. The editor keeps a local history even if you don't use Git
- **Start from a welcome screen.** Open a folder or a ZIP, pick one of your GitHub repositories to
  clone, or start a new paper from an ACM, IEEE, Springer LNCS or Elsevier template, or Beamer slides. Recent
  projects are one click away. See [Run](#run)
- **Themes for the editor and the PDF.** Choose from 37 dark palettes, including Catppuccin, Tokyo Night, Dracula
  and Nord, and eight warm light ones. PDF pages can follow the editor's colors without changing the downloaded PDF
- **See the math as you write.** Preview the formula at the cursor, with your own macros. Paste
  cells from a spreadsheet and they go in as a LaTeX table
- **Check before you submit.** Find undefined references, overfull lines, leftover TODOs, the page
  count against your limit, and what could reveal the authors in a double-blind review. Then download the PDF, the
  sources, or a submission .zip with the `.bbl` for arXiv or a journal
- **A marked-up PDF of your revisions.** Pick a commit in the Git panel, such as the version you
  submitted, and get a PDF with every change since then marked up by `latexdiff`
- **AI assistance, when you ask for it.** Connect a local model, Claude Code, Codex, or another installed harness to
  rewrite selected text, explain LaTeX, or suggest fixes for compile errors. Review suggestions before applying them;
  changes stay unsaved and can be undone. Nothing is sent until you choose an AI action. See
  [AI assistance](#ai-assistance)
- **Grammar and spelling checks that stay on your machine.** With the optional grammar checker, the Grammar panel
  checks the open file or the whole project, highlights each suggestion in the source, and applies fixes you can
  undo. See [Grammar checker](#grammar-checker)
- **Split or Separate view.** Keep the editor and the PDF side by side, or give each the whole width as Editor and
  PDF tabs, which suits a laptop screen. See [View options](#view-options)
- **Work on a paper as a team, over WebDAV.** Share a project through a folder on Nextcloud, ownCloud or a NAS.
  Everyone edits their own copy, offline, and presses **Sync**: edits to the same file are merged, and nothing on the
  server is overwritten by accident. See [Sharing a project over WebDAV](#sharing-a-project-over-webdav)

## Install

You need Python 3.9 or newer and a TeX distribution (see [Requirements](#requirements)). Install the editor with
pip, or run it straight from its source code.

### With pip

```bash
pip install offline-tex-editor
```

Or install it with [pipx](https://pipx.pypa.io), which keeps it apart from your other Python packages:

```bash
pipx install offline-tex-editor
```

To update later, run `pip install --upgrade offline-tex-editor` (or `pipx upgrade offline-tex-editor`).

### From the source code

Clone the repository and open the project chooser:

```bash
git clone https://github.com/offline-tex-editor/offline-tex-editor.git
cd offline-tex-editor
./start.sh --open
```

On Windows, run `.\start.cmd` instead of `./start.sh`. Both take the same [options](#options) as the
`offline-tex-editor` command. To update later, run `git pull` in the clone. To get the `offline-tex-editor`
command from the clone instead, run `pip install .` in it.

### Start it like any other app

After installing, run this once:

```bash
offline-tex-editor --shortcut
```

It adds Offline TeX Editor, with its icon, to the applications menu (Linux), the Start menu (Windows) or the
Applications folder in your home folder (macOS), and to the desktop. Opening it starts the editor in the background
and opens it in your browser, with no terminal; opening it again while it runs (or twice at once) opens the browser
on the running editor. That is your own editor: another user of the computer gets one of their own. Stop it with
**Quit**, at the top of the start page or in the ⚙ menu. Quit first saves your files, also those open in the editor's
other tabs; if one of them cannot be saved, or a review comment or reply is typed but not sent yet, the editor keeps
running and says which. A sync, push or other request that is still running when you quit is finished first.
Started from the shortcut, what the editor would print in a terminal goes to `editor.log` in its data folder
(`~/.local/share/offline-tex-editor` on Linux, `~/Library/Application Support/offline-tex-editor` on macOS,
`%LOCALAPPDATA%\offline-tex-editor` on Windows). From a clone of the source code, `./start.sh --shortcut` (or
`.\start.cmd --shortcut`) makes a shortcut that runs the clone.

The options you would otherwise type are in the ⚙ menu too: **Check grammar on this computer** turns on the
[grammar checker](#grammar-checker), when it is installed, and **Allow shell escape for this project** does what
`--shell-escape` does, for the open project only. Both are remembered in your user data folder, not in the project.

## Run

Start the editor with a project already selected:

```bash
offline-tex-editor --root path/to/your/project --open
```

(From a clone of the source code, run `./start.sh`, or `.\start.cmd` on Windows, with the same options.)

`--open` opens the editor in your browser. Without it, open the address it prints, usually
http://127.0.0.1:8765/. Stop the editor with Ctrl+C in the terminal, or with **Quit** in the ⚙ menu.

Started without `--root`, it opens the project chooser. From there you can open a folder in place, import a ZIP,
clone a GitHub repository, or create a new project from a conference, journal or slide template. ZIP imports, GitHub
clones and new projects are saved under the editor's user data folder. The chooser remembers the eight most recent
projects whose folders are still available. The folder picker uses your system's native dialog; you can also enter
a folder path directly. If the shell says `offline-tex-editor` is not found, run
`python -m offline_tex_editor` instead, or install with pipx.

**Clone from GitHub** lists repositories available to the account signed in through GitHub CLI, including private
and organization repositories. Search by name or description, then choose **Clone** to open a local copy. Install
GitHub CLI and run `gh auth login` to enable the list; use **Refresh** after signing in or switching accounts.
You can also expand **Clone using a repository URL** to enter an address directly.

To start a new project, add `--new` and a template: `article`, `acm` (an ACM conference paper, acmart), `ieee`
(an IEEE conference paper), `lncs` (Springer's Lecture Notes in Computer Science), `elsevier` (an Elsevier journal
article, elsarticle) or `beamer` (slides):

```bash
offline-tex-editor --root path/to/new-paper --new acm --open
```

This creates the folder if needed and writes `main.tex`, plus `refs.bib` with one entry to cite. If `--root` is
omitted, it creates the project in the editor's user data folder. It writes nothing in a folder that already has a
LaTeX document. The document classes come with TeX Live (on Debian and Ubuntu, acmart,
IEEEtran, llncs and elsarticle are in `texlive-publishers`).

## Requirements

- Python 3.9 or newer
- A TeX distribution with `latexmk` and `synctex`. TeX Live includes both (Debian/Ubuntu:
  `sudo apt install latexmk texlive-latex-recommended`; macOS: MacTeX). With MiKTeX on Windows, `latexmk` also
  needs Perl.
- Optional: `git` for the Git panel (and for merging teammates' changes over WebDAV), `biber` for biblatex,
  `texcount` for the word count, `latexdiff` for the PDF of changes since a commit, and the
  [grammar checker](#grammar-checker) (with Java for its fuller engine)
- A browser from 2024 or later

If the editor cannot find TeX, the start page (and the editor, where the PDF would be) shows how to install it on
your system, with a **Check again** button. It also looks in the usual places of TeX Live, MiKTeX and MacTeX, so a
TeX installed but missing from the PATH, as happens for programs started from a shortcut, is found anyway.

Developed and tested on Linux. It is expected to work on macOS; on Windows it has not yet been tried with a real
TeX installation, so reports are welcome.

## Features

![The editor with LaTeX source on the left and the compiled PDF on the right](https://offline-tex-editor.github.io/assets/editor.jpg)

**Projects**
- A welcome screen to open a folder in place, import a ZIP, clone one of your GitHub repositories (listed through
  the GitHub CLI, private and organization ones too) or any repository by its address, or start a new project from
  a template: article, ACM, IEEE, Springer LNCS, Elsevier or Beamer. It remembers your recent projects
- The browser tab shows the project folder's name, with a ● in front when you have unsaved edits

**Writing**
- LaTeX editor with tabs for open files, syntax highlighting, bracket matching, go to line, and comment toggling
  (Ctrl/Cmd+/)
- Find and replace in the file (Ctrl/Cmd+F; Ctrl+H, or Cmd+Option+F on a Mac, for replace): every match is
  highlighted and counted, with options for case, whole words and regular expressions; replace one match at a
  time or all at once (one undo step)
- Autocompletion for `\ref`/`\cref` labels, `\cite` keys (matching author and title too), environments (`\begin`
  adds the `\end`), file names in `\input` and `\includegraphics`, and commands, including your own `\newcommand`s,
  `\NewDocumentCommand`s and `\newtheorem`s
- Ctrl/Cmd+B and Ctrl/Cmd+I put the selection in `\textbf{}` or `\textit{}`, or take it out again
- A preview of the math at the cursor, drawn under the formula as it will look, with your own `\newcommand` and
  `\DeclareMathOperator` definitions (by KaTeX, which comes with the editor; switch it off in ⚙). Commands from
  packages KaTeX does not know are named under the preview. KaTeX is not TeX, so the preview can differ from the
  compiled PDF in fonts, spacing and what packages provide: the PDF is what counts
- Paste cells copied from Excel, LibreOffice Calc, Google Sheets or a table on a web page, and they go in as a
  `tabular`: the first row as the header, special characters such as `&` and `%` escaped, columns of numbers
  right-aligned, and booktabs rules when the document loads booktabs. Ctrl/Cmd+Z once gives the plain text instead.
  Tables with merged cells, or rows of different lengths, are pasted as plain text
- Spell check with your browser's dictionary, which skips LaTeX commands (turn it on in ⚙)
- Files changed by other programs reload automatically; saving over a newer version on disk asks first. Encodings
  (UTF-8 or Latin-1) and line endings (LF or CRLF) are kept as they are

**Appearance**
- Text sizes to suit your eyes, in ⚙: **Text size** for the menus, panels and lists (Small to Larger), and
  **Source text size** for the text you write
- Choose System, Light, or 37 bundled dark editor palettes in the ⚙ menu, including VS Code–inspired
  Catppuccin, Tokyo Night, Dracula, Nord, GitHub, Gruvbox, Monokai, and more. Editor and PDF palettes are
  saved independently and work fully offline. Eight warm light palettes are also available: Warm Linen,
  Sandstone, Parchment, Latte, Ivory, Solarized Light, Rosé Pine Dawn, and Everforest Light. The ◐ button in
  the top bar switches between your last light and dark palettes

**AI assistance (optional, when you ask)**
- Rewrite a selection, make a custom edit, explain LaTeX, or fix compile errors and warnings (**Fix with AI** next to
  each one), with a local model (Ollama, LM Studio) or an installed harness (Claude Code, Codex, your own command)
- Suggestions are shown as a word diff in the editor to accept, decline or modify; they stay unsaved and can be
  undone. See [AI assistance](#ai-assistance)
- Or let an agent you already use (Claude Code, Codex, Cursor, a local model) read, edit, compile and comment on the
  open project; see [AI agents (MCP)](#ai-agents-mcp)

**Grammar and spelling (optional)**
- With the [grammar checker](#grammar-checker) installed and `--grammar` (or **Check grammar on this computer** in
  the ⚙ menu): grammar and spelling suggestions for the
  open file or the whole project, highlighted in the source, each with an explanation and, where there is one, a fix
- Files with suggestions get a marker in the file tree; fixes go through the editor's undo history and stay unsaved
  until you save
- English (US or UK), a project dictionary for your own words, and rules you can switch off per project. LaTeX
  commands, math and code are skipped. It runs offline: LanguageTool, when installed, runs on your machine

**The project**
- File tree with images and PDFs; create, rename, move and delete files and folders (deleted files go to
  `build/.editor-trash/`, so mistakes can be undone); add files with a button or by dropping them on a folder;
  preview images and PDF figures. Drag the sidebar's edge to resize it
- Paste a screenshot, or drop images (PDF, PNG, JPEG, EPS) onto the editor: they are saved in the `figures`
  folder next to the main document (or `figs`, `images`, `img`, `graphics`; without one, next to the main document),
  and an `\includegraphics` for each is put where you pasted or dropped them. In file names, characters that
  `\includegraphics` cannot read (`#`, `%`, `"`, `\`, braces, consecutive carets) are saved as `-`, and repeated spaces as one
- Select several files and folders with Ctrl/Cmd+click or Shift+click, then download them as a .zip or delete them
  together
- Search and replace in all files, with the same options (Ctrl/Cmd+Shift+F). With regular expressions, `$1`
  in the replacement inserts the first group (`$&` the whole match); backslashes are kept as typed, so
  `\textbf{$1}` works
- Add files, New file and New folder use the last clicked folder (or the clicked file's folder);
  before any click, they use the open document's folder
- Document outline that follows `\input`, `\include`, `\subfile` and `\import`, and highlights the current section
- Word count (with `texcount`, which comes with TeX Live)
- Download from the sidebar's download icon: the latest compiled **PDF**, **ZIP (sources)**, or **ZIP (submission
  files)**. Both ZIP options save open files first and include source files, styles, bibliography and figures,
  without `build/` and hidden files (except `.latexmkrc`). The submission ZIP also adds the bibliography from the
  last compile (`.bbl`) next to the main document; recompile first to update it. Check your venue's submission rules
- **Before you submit**, in the same panel: a check of the last compile, the PDF and the saved sources for errors,
  undefined references and citations, lines that stick out into the margin, TODO notes left in the text, and the
  page count against your page limit (it finds the page where the references start). For a double-blind review it
  also looks for what can give the authors away: an author in the PDF's properties, acknowledgements, wording such
  as "our previous work", links to GitHub or GitLab, and acmart without its `anonymous` option. Each finding links to
  its line. These are hints for you to check, not rules: venues count pages and judge anonymity differently, and
  nothing in the check stops a download

**Compiling**
- Recompiles on save (can be switched off) or with Ctrl/Cmd+Enter; a Stop button and a time limit for runaway
  documents; a save made during a compile is compiled next
- pdfLaTeX, XeLaTeX or LuaLaTeX: see [Main document and engine](#main-document-and-engine)
- Errors and warnings with file and line (click to open), the TeX context, and a plain-language hint for common
  errors. BibTeX and biber messages are shown too, and an error inside the generated bibliography points at the
  `.bib` entry that caused it
- For long documents: a fast draft mode that draws images as boxes, and "compile only" one `\include`d chapter
- "Changes": a word-level diff of the sources between the last two compiles that changed something

**The PDF**
- [Split and Separate views](#view-options): keep the editor and PDF side by side, or switch between
  Editor and PDF tabs without losing unsaved edits or scroll positions
- The preview draws only the pages near the one you're reading. Find still searches the whole document
- Preview that keeps its scroll position and zoom across recompiles; page navigation
- Zoom the PDF, not the whole page: pinch on a touchpad or touch screen, or Ctrl/Cmd+scroll, with the pointer on the
  PDF; the spot under the pointer stays in place. − and + above the PDF step from 25% to 400%, and the percentage
  between them fits the page width again
- Dark PDF pages: use the half-dark page icon above the PDF to toggle, and **PDF page theme** in ⚙ to choose from
  37 dark and eight warm beige palettes, Classic Light, classic inversion, or Match editor. Pictures are recolored
  too; downloaded PDFs are unchanged
- Find in the PDF (Ctrl/Cmd+F when the editor is not focused): finds words split by ligatures, line breaks and
  hyphenation. PDF text can be selected and copied
- Click a reference, a citation, a line of the table of contents or a web address in the PDF to go there. The links
  come from the `hyperref` package, so load it in your document
- SyncTeX: double-click the PDF to jump to the source, or press Ctrl/Cmd+J to find the cursor in the PDF

**History**
- Every version of the project's text files is kept as you work: each save, a replace in all files, new, renamed and
  deleted files, restores, what a WebDAV sync or a git pull brought in, and changes made by other programs. Saves a
  few minutes apart by the same person are listed as one entry, but each save is kept on its own, so what you look
  at and restore never changes under you when you save again. The clock icon in the sidebar lists them, newest
  first, with who made each change and when
- Click an entry to see its changes over the editor, or Shift+click a second one to see everything between the two:
  added text is highlighted and deleted text struck through, in the colour of the person who made it. Hover over a
  change to see who made it and when; buttons jump to the next change above or below
- **Restore this version** puts a file back as it was shown (your current version stays in the history, so a restore
  can be undone too), and a deleted file can be brought back from the entry that deleted it. The ⋮ menu of an entry
  restores every file to that version (files made since then go to `build/.editor-trash/`; the main document is
  never deleted), compares it with now, and labels it, for example "Submitted to the journal"; the Labels tab lists
  only labelled versions
- Your edits are signed with your name from the Review or History panel (the same name signs your comments and
  suggestions; changing it turns suggesting mode off until it is set up for the new name), else your git `user.name`
  (or your login name). What a git pull brings in is signed by the authors of its commits; WebDAV syncs and changes
  made by other programs are marked as such
- It is kept on your computer in `.editor-history/` at the project root (text files up to 4 MB), compressed, each
  version once, so deleting `build/` keeps it. It is never committed, synced over WebDAV or exported. Start the
  editor with `--no-history` to keep no history; delete `.editor-history/` to remove what was kept

**Git and GitHub**
- **Sync** in one click: pull, then push. When your branch and GitHub both have new commits, choose to rebase or
  merge. Separate Pull, Push and Fetch buttons are there too, and the panel fetches in the background, so it shows
  when GitHub has commits you don't have yet
- Start a git repository for a project, and connect it to a GitHub repository by pasting the repository's address
  (create an empty repository on GitHub first); the first Sync then sends your commits there
- Changed files with diffs, stage/unstage, commit, history. Conflicts are listed and highlighted in the editor;
  mark them resolved, then finish (or abort) the merge or rebase
- **PDF of changes since a commit**: click a commit in the history (say, the version you submitted), then this button,
  for a PDF with everything changed since then marked up, as journals ask for with a revised paper. It uses
  `latexdiff` (it comes with TeX Live; on Debian and Ubuntu, install `latexdiff`) on the saved files and compiles the
  result in `build/.editor-latexdiff/`, so the document and its PDF are not touched
- Uses your own git and its credentials; the editor stores nothing. To push to GitHub over https, sign in once
  with the GitHub CLI (`gh auth login`, then `gh auth setup-git`) or set up another credential helper

**Teams: WebDAV (Nextcloud, ownCloud)**
- Share a project through a folder on a WebDAV server, such as Nextcloud, ownCloud or a NAS. Everyone edits their
  own copy, offline, and presses **Sync**: what changed here is uploaded, and what teammates changed is downloaded.
  It is not live co-editing: changes travel when someone syncs. See
  [Sharing a project over WebDAV](#sharing-a-project-over-webdav)
- When two people changed the same file, their edits are merged (with git, when it is installed). Edits to the same
  lines get conflict markers, which the editor highlights, and the file is uploaded once they are resolved. Without
  git, and for images, the server's version is saved next to yours as "name (server copy).ext"
- Nothing on the server is overwritten by accident: an upload is refused when a teammate uploaded a newer version
  in the meantime, and the next sync merges the two. Files deleted on the server go to `build/.editor-trash/` here
- The panel checks the server every few minutes, so it shows when teammates changed something. A new or changed
  `.latexmkrc` from the server (it runs as a program when you compile) is downloaded only after you review and
  accept it
- Syncs the sources, images and PDFs, and folders (empty ones too), never `build/` or `.git/`. A folder is deleted
  on the other side only once it is empty, so files that are not synced (a teammate's notes, say) are never deleted
  with it. It works alongside git: WebDAV shares the files, git keeps the history
- Works on Windows and macOS, where `Fig.png` and `fig.png` are the same file: a rename that changes only the case is
  followed on both sides, and two files on the server whose names differ only in case are left out, with a message
  asking to rename one (on Linux they are synced, with a warning for teammates on the other systems)

**Review comments**
- Comment on any part of the text: select it and press Ctrl/Cmd+Alt+M (or **Comment on selection** in the Review
  panel). Without a selection, the comment is on the line of the cursor. Commented text is underlined, and an icon
  beside the line numbers marks the line
- Click commented text, or its icon, to open the thread right there: read and reply, resolve it with ✓, and close it
  with ✕ or Esc. Moving the cursor in with the keyboard never opens it over what you are writing
- Comment on the PDF too, for co-authors who read rather than edit: select text in the preview and press **Comment**.
  SyncTeX finds that text in the source, so the comment sits on the same words there, also when the source adds
  markup or a `\ref` between them. When the source does not have the words as written (math, a macro, the date
  `\maketitle` prints), the comment is on their whole line, and the draft and the thread say so and quote the
  words selected in the PDF. Open threads are marked in the PDF's margin; click a marker to open the thread at its
  text
- The **Review** panel lists the threads by file and line, with a filter for open, resolved and all; ✓ resolves or
  reopens a thread and the bin deletes it. Click a thread's place to select its text. Your name, filled in from git,
  is kept in this browser
- A comment stays with its text when lines are added or changed around it, also when the file is changed by a
  teammate or another program. When the commented text itself is rewritten or deleted, the thread is listed under
  "Text changed or removed", with the text it was on
- Comments are files in the project's hidden `.comments/` folder, so they travel with the project: WebDAV syncs them,
  and git keeps them when you commit them. Each comment, reply or change is a file of its own that is never changed
  afterwards, so teammates commenting at the same time never conflict. Deleted comments go to
  `build/.editor-trash/`. The folder is not shown in the file list, and the downloaded .zip files leave it out.
  WebDAV syncs only the comments' own files from it: anything else put in `.comments/` stays on that computer

**Suggesting changes (tracked changes)**
- Tick **Suggest changes** in the Review panel, and your edits to `.tex` files become suggestions that co-authors
  accept or reject: typing is marked as added, deleting as deleted, and typing over a selection as replaced. They are
  written with the LaTeX `changes` package (`\added`, `\deleted`, `\replaced`), so the compiled PDF shows them too and
  they travel with the text through git and WebDAV
- The first time, the editor asks to add `\usepackage{changes}` and a `\definechangesauthor` line with your name to
  the main file's preamble. A **Suggesting** switch beside the file tabs shows that the mode is on; click it to turn
  it off
- The `changes` package comes with TeX Live, MacTeX and MiKTeX (on Debian and Ubuntu it is in `texlive-latex-extra`).
  Whoever compiles the project needs it while the preamble loads it: co-authors, and a journal or arXiv that
  compiles your source
- Edit as usual: Backspace and Delete keep growing the same deletion, typing on continues your addition, and your own
  suggested text can be changed freely. Where the markup would break the build (inside a `\label` or `\cite`, an
  optional argument, `\verb`, after `^` or `_`, in the preamble, or in someone else's suggestion), the edit is refused
  and the status line says why. Replace all in all files is refused too, since it writes the files directly
- Suggestions are coloured in the editor. Click one to accept (✓) or reject (✕) it there; the Review panel lists them
  all by file, with **Accept all** and **Reject all** for each file. Accepting and rejecting edit the open file: save
  to keep the result, or press Ctrl/Cmd+Z to undo it
- Undo and redo work on suggestions as usual, and stop where you turned suggesting on (or where the file was loaded
  from disk while it was on), since undoing further would change the text without marking it. The status line says
  so; undoing again turns suggesting mode off first. That includes undoing the lines it added to the preamble
- In a team, suggestions sync like any other edit. Two people who start suggesting before they sync both add their
  author line; a WebDAV sync, or a pull in the Git panel, keeps both lines instead of reporting a conflict. When a
  sync does stop with a conflict in the text, your edits in the conflict (`<<<<<<<` … `>>>>>>>`) are not marked, so you
  can keep the right side with suggesting still on
- For a clean submission, accept or reject every suggestion (**Accept all** or **Reject all** for each file) and save,
  then take `\usepackage{changes}` and the `\definechangesauthor` lines out of the preamble: nothing of the review
  is left in the source. To only hide the marks in the PDF, to read or share the text as it would be with every
  suggestion accepted, write `\usepackage[final]{changes}`; the suggestions stay in the source

## What's new

### 0.6.0 (2026-12-29)

- **Review comments** let you discuss text selected in the source or the PDF. Reply to comments and resolve
  threads in the Review panel. Share them with co-authors through Git or WebDAV.
- Turn on **Suggest changes** to track edits in `.tex` files with the LaTeX `changes` package. See additions,
  deletions and replacements in the PDF and accept or reject them in the editor.
- **Local history** keeps earlier versions of your text files in `.editor-history/`. Compare drafts, label a
  submission or recover a deleted file. Start with `--no-history` to turn off recording.
- **PDF preview** draws nearby pages on demand. Pinch to zoom, use the keyboard or Ctrl/Cmd+scroll, and follow
  references, citations and web links created by `hyperref`.
- **[Start the editor from a shortcut](#start-it-like-any-other-app)** and use **Quit** to save across tabs and
  stop the editor. The start page helps you install TeX. Settings now include grammar checking and a per-project
  switch for shell escape.
- **[AI agents (MCP)](#ai-agents-mcp)** can work on the open project through `offline-tex-editor --mcp`.
  Add `--no-source-edits` to let an agent read, comment and compile without editing source files.
- Adjust the text size of the source and the menus separately. Toolbars fit on one row, folders appear first in
  the file list, and browser tabs show the project folder's name.

### 0.5.0 (2026-12-10)

- **Editor and PDF themes**: 37 dark palettes and eight warm light palettes, with independent saved choices.
  The top-bar document icon toggles PDF page colors; choose Classic Light, classic inversion or Match editor.
  Preview colors do not change downloaded PDFs.
- **AI assistance** is enabled at startup, with local models and installed harnesses, inline review and undo.
  Requests still require an explicit AI action. Use `--no-ai` to disable it.
- **Project welcome screen**: open a folder or ZIP, browse GitHub repositories, or start from a bundled template.
- **Math preview** at the cursor, using the project's own macros, and spreadsheet tables pasted as LaTeX.
- **Before you submit** checks in the Download panel, and a PDF of changes since a Git commit using latexdiff.

### 0.4.0 (2026-12-01)

- **Grammar and spelling checks**, offline, with the optional grammar checker: start the editor with `--grammar` and
  open the new Grammar panel. It checks the open file or the whole project, highlights suggestions in the source,
  marks files that have some, and applies fixes you can undo. English (US or UK) and a project dictionary. See
  [Grammar checker](#grammar-checker)
- **Split and Separate views**: the editor and the PDF side by side, or each in its own full-width tab (Editor and
  PDF). Switching keeps unsaved edits, the cursor and scroll positions. See [View options](#view-options)
- **Downloads** from the sidebar's download icon: the compiled PDF, the sources as a .zip, or the submission files
  for arXiv or a journal, with the `.bbl` next to the main document
- Paste a screenshot, or drop images onto the editor: they are saved in the `figures` folder and an
  `\includegraphics` is put where you pasted them
- Select several files and folders with Ctrl/Cmd+click or Shift+click, then download them as a .zip or delete them
  together
- Ctrl/Cmd+B and Ctrl/Cmd+I for bold and italic, also through nested commands and across paragraphs
- The Files sidebar can be resized. Add files, New file and New folder use the folder that was clicked last
- LaTeX runs in the main document's folder, so a main document in a subfolder finds the files next to it; file names
  in `\input` and `\includegraphics` are completed from there
- Completion knows commands defined with `\NewDocumentCommand`, `\DeclareRobustCommand` and `\newtheorem`, and offers
  labels in `\hyperref[...]` (no longer in `\href`)
- pdfTeX's own errors are listed; a Lua error, or a missing BibTeX style or database, is listed once

### 0.3.2 (2026-11-23)

- A missing or extra brace, a missing `\begin{document}` or a command that belongs in the preamble is shown in
  the error list with its hint, instead of the compile failing with no errors listed

### 0.3.1 (2026-11-22)

- **A new side bar**: one icon each for Files, Outline, Search, Git and WebDAV, instead of tab buttons cut short. The
  number of changed files shows on the Git icon, and a dot on the WebDAV icon when there is something to sync
- Files and folders in the list have icons; the buttons for a new file or folder, adding files, renaming and deleting
  are icons too. Folder names keep their case
- In the Search panel, match case, whole words and regular expressions are toggle buttons
- In the dark theme, scroll bars and other browser controls are dark too

### 0.3.0 (2026-11-22)

- **Share a project with your team over WebDAV** (Nextcloud, ownCloud, a NAS). Everyone edits their own copy and
  presses **Sync** in the new WebDAV tab. Edits to the same file are merged, and nothing on the server is
  overwritten by accident. A `.latexmkrc` from the server is downloaded only after you accept it. Teammates get the
  project with `--webdav URL`. See [Sharing a project over WebDAV](#sharing-a-project-over-webdav)
- WebDAV sign-in with Basic or Digest authentication; empty folders are synced too; renames that change only the case
  are followed on Windows and macOS
- The source code is on GitHub, and the editor runs straight from a clone with `./start.sh` or `.\start.cmd`

### 0.2.3 (2026-11-19)

- The PyPI page acknowledges the TeX trademark

### 0.2.2 (2026-11-19)

- **Sync** with GitHub in one click in the Git panel: pull, then push, with a choice of rebase or merge when both
  sides have new commits. The panel fetches in the background and shows how far ahead or behind you are
- Connect a project to a GitHub repository by pasting its address, or start a git repository for a project that has
  none

### 0.2.1 (2026-11-19)

- Find and replace in the open file (Ctrl/Cmd+F; Ctrl+H or Cmd+Option+F), with case, whole-word and
  regular-expression options, and Replace all as one undo step
- Replacing in all files keeps backslashes as typed, so `\textbf{$1}` works
- Errors that LaTeX prints without a line, such as a missing package, are listed with a hint

### 0.2.0 (2026-11-19)

- First release on PyPI: `pip install offline-tex-editor`. See [Features](#features) for what it does

## Options

| Option | Default | Meaning |
|---|---|---|
| `--root DIR` | project chooser | LaTeX project folder |
| `--new TEMPLATE` | | start a new project in `--root` from a template; see [Run](#run) |
| `--main FILE` | see below | main `.tex` file, relative to `--root` |
| `--engine NAME` | `auto` | `pdflatex`, `xelatex` or `lualatex`; see below |
| `--jobname NAME` | name of the main file | PDF name in `build/` |
| `--shell-escape` | off | let the document run programs (minted before v3, svg, gnuplottex); only for projects you trust. For one project: **Allow shell escape for this project** in the ⚙ menu |
| `--timeout N` | `600` | stop a compile after N seconds |
| `--port N` | first free from 8765 | port; several projects can be open at once |
| `--host ADDR` | `127.0.0.1` | bind address; the default is reachable only from your machine |
| `--open` | off | open the editor in your browser |
| `--reuse` | off | without `--root` or `--port`: if your editor is already running, open that one instead of starting another (what the shortcut does) |
| `--log` | off | write what the editor prints to `editor.log` in its data folder instead of the terminal (what the shortcut does) |
| `--shortcut` | | add the shortcut with the editor's icon (see [Start it like any other app](#start-it-like-any-other-app)), then exit |
| `--no-initial-compile` | off | skip the compile at start-up |
| `--no-history` | off | keep no [history](#features) of your files' versions (in `.editor-history/` of each project) |
| `--grammar` | off | turn on the optional [grammar checker](#grammar-checker), installed separately; or **Check grammar on this computer** in the ⚙ menu |
| `--ai` | on | enable [AI assistance](#ai-assistance) with local models or installed harnesses |
| `--no-ai` | | disable AI assistance and provider configuration |
| `--ai-config FILE` | user configuration directory | file for saved AI connections |
| `--mcp` | | let an AI agent work on the project open in your running editor; see [AI agents (MCP)](#ai-agents-mcp) |
| `--no-source-edits` | off | with `--mcp`: no editing or creating source files (compiling and comments still work) |
| `--webdav URL` | | get the project from this WebDAV folder first (or send it there), and stay connected to it |
| `--webdav-user NAME` | | user name for `--webdav`; the password is asked for, unless it is in `~/.netrc` |
| `--version` | | print the version |

The PDF and auxiliary files go to `build/` in the project folder.

## Main document and engine

**Main document.** `--main` if given; otherwise `main.tex`; otherwise the `.tex` file with `\documentclass` that
looks most like a main file. A `% !TEX root = ../thesis.tex` comment in the chosen file is followed. To work on
another document of the same project (slides, a cover letter), pick it in ⚙. LaTeX runs in the main document's
folder, so a main document in a subfolder (such as `paper/main.tex`) finds the files next to it; the PDF still goes
to `build/` in the project folder.

**Engine.** In this order:
1. `--engine` on the command line;
2. a `% !TEX program = xelatex` (or `lualatex`, `pdflatex`) comment at the top of the main file, as used by
   TeXShop, TeXstudio and VS Code;
3. `$pdf_mode` in the project's `.latexmkrc` or `latexmkrc`;
4. otherwise pdfLaTeX.

⚙ shows which one is in effect and why.

## Sharing a project over WebDAV

One person connects the project: in the **WebDAV** panel (the cloud icon on the left), enter the address of an empty
folder on the server, your user name and your password, and press **Sync** to upload the project. Then share that
folder with the team on the server.
The address must start with `https://`. Nextcloud and ownCloud show the WebDAV address of your files in the Files
app's settings (bottom left); it looks like `https://cloud.example.org/remote.php/dav/files/USER/`, and the
folder's name goes at the end.

Each teammate then gets the project with the address of the shared folder in their own account:

```bash
offline-tex-editor --root thesis --webdav https://cloud.example.org/remote.php/dav/files/USER/Thesis/ --webdav-user USER --open
```

This creates the `thesis` folder, downloads the project into it, and opens the editor, connected to the server.
After that, `offline-tex-editor --root thesis` is enough: the connection is remembered (in `build/.editor-webdav/`).
Someone who already has a copy of the project can connect it in the WebDAV panel instead; the first sync compares the
two, and keeps the server's version of any file that differs as a "(server copy)" next to theirs.

- **Passwords** are kept only while the editor runs, and asked for again after a restart. To have yours remembered,
  put it in `~/.netrc` (a line `machine cloud.example.org login USER password …`, as curl uses). If your account
  uses two-factor sign-in, create an app password (Nextcloud: Settings, Security) and use that. Servers that ask for
  Digest authentication instead of Basic work too.
- **Conflicts.** Edits to different parts of a file are merged. When two people changed the same lines, the file
  gets blocks like `<<<<<<< this computer` … `=======` … `>>>>>>> server`: keep the right text, delete the marker
  lines, save, and sync again. A file that cannot be merged (or any file, without git) is listed under "Resolve
  first" with its "(server copy)": keep what you need in your file, delete the copy, and sync again.
- **Sync often**, at least before and after a working session: the sooner changes travel, the fewer conflicts.

## Grammar checker

The optional grammar checker,
[offline-grammar-checker](https://github.com/offline-tex-editor/offline-grammar-checker), adds grammar and spelling
suggestions to the editor. Like the editor, it runs on your machine: no account, no API key, and your text is not
sent anywhere. It is installed separately, into the same Python environment as the editor:

```bash
pip install \
  git+https://github.com/offline-tex-editor/offline-grammar-checker.git
offline-tex-editor --grammar --root path/to/your/project --open
```

With pipx, add it to the editor's environment with
`pipx inject offline-tex-editor git+https://github.com/offline-tex-editor/offline-grammar-checker.git`. From a clone
of the editor, clone the checker into the same parent folder and run `./start.sh --grammar` (or
`.\start.cmd --grammar`); nothing needs to be installed. Without `--grammar`, the editor runs on its own.

Instead of `--grammar`, you can tick **Check grammar on this computer** in the ⚙ menu: it takes effect at once
(reload the page to see the Grammar panel) and is remembered the next time the editor starts. If the checker cannot
start then, the editor opens without it and prints why (to `editor.log` when started from the shortcut).

Open **Grammar** with the **A with a checkmark** icon on the left. **Check now** checks the open file, unsaved edits
included; **Check project** checks the project's `.tex` files. Click a suggestion to select its text, then apply its
fix (Ctrl/Cmd+Z undoes it) or ignore the rule for this project. Files with suggestions get the same icon in the file
tree. **Add to dictionary** accepts a word throughout the project (saved in this browser); choose English (US) or
English (UK) for spelling.

![The Grammar panel listing four suggestions for the introduction, each underlined in the source](https://offline-tex-editor.github.io/assets/grammar.jpg)

Out of the box it uses 14 built-in grammar rules and no spelling dictionary. For spelling and much broader grammar
checks, install Java and run `python -m offline_grammar_checker.setup` once: it downloads LanguageTool 6.6 (about
240 MiB, checked against a SHA-256 sum) into your cache folder. The editor then starts it at the first check, on
`127.0.0.1` only, and stops it on exit; the panel shows which engine is in use.
[Integrating Offline Grammar Checker](https://github.com/offline-tex-editor/offline-tex-editor/blob/main/docs/grammar-integration.md)
covers the setup with pipx, Windows, updating, and troubleshooting.

## AI assistance

The AI panel is enabled by default. Requests run only when you ask for an AI action; starting the editor,
editing and compiling do not contact a provider. Use `--no-ai` to disable AI assistance. Start normally with:

```bash
offline-tex-editor --root path/to/your/project --open
```

Open **AI** in the sidebar. Choose a connection and press **Configure**, or **Add connection** to keep several
models or harnesses available:

- **Ollama:** start Ollama and download a model separately. Use `http://127.0.0.1:11434` as the server address
  and enter the installed model's exact name.
- **LM Studio / local OpenAI-compatible server:** start the local server and load a model. Use its API base
  address, for example `http://127.0.0.1:1234/v1`, and its model identifier. This connection speaks the Chat
  Completions protocol to a local server; it does not require an OpenAI account. For a server that requires a
  token, enter the name of an environment variable containing that token, then start the editor with that variable set.
- **Claude Code or Codex:** install a recent CLI and sign in in a terminal first (`claude auth login` or
  `codex login`). The executable must be on the editor server's `PATH`. The editor invokes the CLI and uses its
  existing login; it does not collect subscription credentials or use a separate provider API key. Whether access
  is included, and how usage is charged or limited, depends on your CLI account and plan. Leave Model blank to
  use the CLI's default, or enter a model your account supports.
- **Custom harness command:** enter a JSON argument array, for example `["my-assistant", "--print"]`. The command
  must read the full prompt from stdin and write only its final answer to stdout. Use an absolute executable path
  if it is not on `PATH`. Shell syntax, pipes and environment-variable expansion are not interpreted. Configure
  the harness's own model, login, tools and sandbox outside the editor.

Select text and choose **Rewrite selection**, optionally adding an instruction such as “make this more concise”.
**Custom edit** follows your instruction on the selection, or on the whole file when nothing is selected.
**Explain** returns an explanation of the selection or file. **Fix errors / warnings** sends the target, the open file
as context when a selection is used, and diagnostics from the last compile. Press **Fix with AI** beside any
compile error or warning to open its source file and request a suggested fix using the selected AI connection.
For diagnostics without a project source file, the request uses the open file. Review the changes in the editor
and accept, decline, or modify them. The diagnostics may refer to an older
version of your source; recompile first when needed. Errors caused by packages or other files may require manual changes.

Requests include unsaved text. Rewrite and custom edit send only their target and your instruction; explanation
also includes the latest compile diagnostics. The panel shows the scope before you generate. Requests are limited
to 200,000 characters each for the target and file context; use a smaller selection for large files.
No AI request is made automatically when you open, edit, save or compile a file.

Review only the changed text directly in the editor: removed words are red and new words appear in green
at their insertion point. Unchanged text appears once.
Choose **Accept** to apply it, **Decline** to leave your source alone, or **Modify** to edit the suggested replacement
and preview the updated diff before accepting. Explanations appear in the AI panel.
Accepting replaces only the captured selection or file in one undo step, without saving or compiling. If you changed
the source or switched files, applying is refused until the original file and text match again; generate a fresh
suggestion for newer edits. **Cancel** discards an in-flight response and stops
a running CLI; a local HTTP model server may continue its inference. Each connection has a timeout (180 seconds
by default, configurable up to 600).

Connections are saved outside the LaTeX project in `$XDG_CONFIG_HOME/offline-tex-editor/ai.json`, or
`~/.config/offline-tex-editor/ai.json` by default (`%APPDATA%/offline-tex-editor/ai.json` on Windows).
`--ai-config FILE` selects another location. The editor never reads or stores CLI login credentials. Profiles contain
connection details and command arguments; use the token environment-variable field rather than embedding secrets in arguments.
The CLI or model server may have its own logging and retention settings.

The editor contacts HTTP models only on `localhost`, `127.0.0.1` or `::1`, without proxies or redirects. The local
server determines whether the model itself runs locally. Cloud harnesses send the supplied text to their provider.
Built-in Claude Code runs with tools disabled; Codex runs with a read-only sandbox and user configuration disabled.
Both run in a temporary working directory rather than your project. Custom commands run with your user permissions:
add only harnesses you trust and configure their permissions yourself.

Provider protocol references: [Ollama chat](https://docs.ollama.com/api/chat),
[LM Studio Chat Completions](https://lmstudio.ai/docs/developer/openai-compat/chat-completions),
[Claude Code CLI](https://code.claude.com/docs/en/cli-reference), and
[Codex non-interactive mode](https://developers.openai.com/codex/noninteractive).

## AI agents (MCP)

An AI agent you already use, such as Claude Code, Codex, Cursor, VS Code, Claude Desktop or LM Studio with a local
model, can work on the project open in the editor over the [Model Context Protocol](https://modelcontextprotocol.io).
This is the other direction from [AI assistance](#ai-assistance): instead of the editor asking a model for one
suggestion, the agent reads and edits the sources, compiles, and takes part in the review, while you watch in the
editor.

The agent's program starts `offline-tex-editor --mcp` by itself; add it once. Claude Code (add `--scope user` to have
it in every folder):

```bash
claude mcp add offline-tex-editor -- offline-tex-editor --mcp
```

Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.offline-tex-editor]
command = "offline-tex-editor"
args = ["--mcp"]
```

Most other programs (Cursor, Claude Desktop, LM Studio, Gemini CLI) take the same in their MCP JSON file; VS Code
calls the list `servers` instead of `mcpServers`:

```json
{"mcpServers": {"offline-tex-editor": {"command": "offline-tex-editor", "args": ["--mcp"]}}}
```

Write the program's full path if it is not on the agent's `PATH` (`which offline-tex-editor`, or
`where offline-tex-editor` on Windows).

Then start the editor as usual and open your project. After an upgrade, restart the editor so it can accept the
agent's edits, comments and compile requests. `--mcp` does not start an editor of its own: it works through
the editor running for your user (the one a click on the shortcut opens), or with `--port N` the editor on that port.
With `--root DIR`, the agent works only while the editor has that project open, which suits an agent started in the
project folder (`--root .`).

| Tool | What it does |
|---|---|
| `project_info` | the project folder, main file, result of the last compile, outline and files |
| `read_file` | a source file with line numbers, in parts when it is long |
| `search` | find text, or a regular expression, in all source files |
| `labels` | `\label` keys and bibliography entries, with where they are |
| `edit_file` | replace exact text in a source file it has read, and save it |
| `create_file` | start a new source file |
| `compile` | compile as the **Compile** button does; errors and warnings with file, line and a hint |
| `check_submission` | the **Before you submit** check of the Download panel (all but the page count) |
| `list_comments` | the review comment threads |
| `add_comment`, `reply_comment` | start a thread on some text; reply to a thread, resolve or reopen it |

The open editor shows the agent's work as it happens: files it saves reload (a file with unsaved typing gets the usual
**changed on disk** banner instead), its compiles show their PDF, and its review comments are in the Review panel the
next time it opens. Its comments, edits and new files are credited to its program with `(AI)`, for example
`Claude Code (AI)`, in the Review panel and in History. An edit is refused, with nothing saved, when the agent has not
read the file or the file changed after it read it, and every tool works on the project it started on: if you open
another project meanwhile, it changes nothing and tells the agent so.

The agent works only on the project's source files, as the page does: nothing outside the project folder or in
`.git/`. It has no tools to commit, push, sync over WebDAV, delete or rename. So that text it writes never runs as a
program, it may not write `latexmkrc` or `.latexmkrc` (latexmk runs them as Perl) and may not compile while shell
escape is on. `--no-source-edits` leaves out `edit_file` and `create_file`, for an agent that should only compile,
check, comment and resolve threads. The agent's program asks you before tool calls unless you allow them, and what it sends to its model
provider is up to that program.

## View options

Use the **View** selector above the document to choose:

- **Split view** (the default): the editor and PDF appear side by side. Drag the divider to adjust their widths.
- **Separate view**: the **Editor** and **PDF** tabs each use the full document area. Click a tab to switch;
  with a tab focused, use Left/Right or Home/End to change tabs from the keyboard.

Switching views keeps unsaved edits, the source cursor, and scroll positions. Your browser remembers the view
mode and the selected tab. **Sync → PDF**, PDF search, zoom, and page navigation reveal the PDF tab;
opening a source file, double-clicking the PDF, or showing an edit conflict reveals the Editor tab.

![Separate view: the PDF tab uses the whole width, with the Editor tab next to it at the top right](https://offline-tex-editor.github.io/assets/separate.jpg)

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Ctrl/Cmd+S | Save (and recompile, if auto-compile is on) |
| Ctrl/Cmd+Enter | Recompile |
| Ctrl/Cmd+J | Show the cursor position in the PDF |
| Double-click the PDF | Jump to the source |
| Ctrl/Cmd+=, Ctrl/Cmd+−, Ctrl/Cmd+0 | Zoom the PDF in, out, or to fit the width, when the pointer is on it or you clicked it last. While you type in the editor, they zoom the browser's page as usual |
| Ctrl+Space | Complete a command, label or citation key |
| Ctrl/Cmd+/ | Comment or uncomment lines |
| Ctrl/Cmd+B, Ctrl/Cmd+I | Put the selection in `\textbf{}` or `\textit{}`, or take it out again |
| Ctrl/Cmd+F | Find in the file (in the editor) or in the PDF (elsewhere) |
| Ctrl+H, Cmd+Option+F | Find and replace in the file |
| Enter, Shift+Enter | Next and previous match (also F3 and Ctrl/Cmd+G) |
| Ctrl/Cmd+Shift+F | Search and replace in all files |
| Ctrl/Cmd+Alt+M | Comment on the selected text |

## Security

The editor is meant for one person on their own machine. It has no login, so:

- **Keep the default `--host 127.0.0.1`.** The Git panel can push with your credentials and the WebDAV panel can
  sync with your password; unless disabled with `--no-ai`, the AI panel can run configured harnesses. Anyone who can reach the port can
  use them. Binding to another address prints a warning; put something with authentication in front of
  it if you need remote access.
- File operations stay inside the project folder, never touch `.git/` or `build/`, and only open or create
  editable source types (`.tex .bib .sty .cls .bst .md .txt .csv .py .sh` and a few more). Uploads are limited to
  those and to images and PDFs. Deleted files are moved to `build/.editor-trash/`, not erased.
- It refuses requests that a web page from another site could make while the editor is open: requests whose `Host`
  header is not this machine (DNS rebinding), and POSTs that are cross-origin or are not JSON (cross-site request
  forgery). The page cannot be framed by other sites, and its Content-Security-Policy allows no inline or
  evaluated scripts. Images are served with a sandboxing policy, so an SVG cannot run scripts.
- Git commands never prompt: a push that needs credentials you have not set up fails with git's message instead
  of hanging.
- WebDAV passwords stay in memory (or in your `~/.netrc`): the editor never writes them to disk, sends them only over
  https and only to the address you entered (it does not follow redirects). Files from the server get the same
  checks as everything else: they stay inside the project folder, never go into `.git/` or `build/`, and are limited
  to editable types, images and PDFs. A `.latexmkrc` from the server is downloaded only when you accept it. Still,
  syncing a folder means trusting the people who can write to it, as with a shared git repository.
- With grammar checking on, grammar checks go through the editor's own server, with the same checks as other requests.
  LanguageTool, when installed, runs as a separate process that listens only on `127.0.0.1`; checking never goes
  online, and the grammar checker does not change project files on its own
- Compiling runs `latexmk`, which reads the project's `.latexmkrc` (Perl code); `--shell-escape` lets the document
  run programs. Only compile projects you trust, as with any LaTeX toolchain. **Allow shell escape for this
  project** in the ⚙ menu asks first, applies to that project folder only, and is stored in your user data folder,
  so a project you open (from Git, WebDAV, a ZIP or GitHub) cannot turn it on by itself. Nor does a new project that
  gets the folder of a deleted one have it.

To report a security problem privately, see
[Contact](https://offline-tex-editor.github.io/#contact).

## Help and suggestions

Ideas, bug reports and questions are welcome: use the
[suggestion box](https://offline-tex-editor.github.io/#suggest) on the website or the
[issue tracker](https://github.com/offline-tex-editor/offline-tex-editor/issues).

## Contributing

The source code is on [GitHub](https://github.com/offline-tex-editor/offline-tex-editor). Bug fixes and
improvements are welcome as pull requests; for a larger change, please open an issue first so that we can agree on
the approach. [CONTRIBUTING.md](https://github.com/offline-tex-editor/offline-tex-editor/blob/main/CONTRIBUTING.md)
explains how to run the editor from a clone, run the tests, and the few rules the code follows.

## License

MIT License; see [LICENSE](https://github.com/offline-tex-editor/offline-tex-editor/blob/main/LICENSE) (the
full text also comes with the package). Offline TeX Editor includes CodeMirror 5 (MIT) and pdf.js
(Apache-2.0), which keep their own licenses.

TeX is a trademark of the American Mathematical Society.
