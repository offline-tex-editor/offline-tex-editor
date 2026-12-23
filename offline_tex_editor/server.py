"""Offline TeX Editor: a LaTeX editor that runs on your own machine. Edit in the browser, compile with latexmk,
preview the PDF with SyncTeX both ways, find and replace, use git, and sync with a WebDAV folder. Standard library
only; serves on 127.0.0.1 by default.

    offline-tex-editor [--root PROJECT_DIR] [--main FILE] [--engine auto] [--port N] [--open]
    offline-tex-editor --root PROJECT_DIR --webdav FOLDER_URL [--webdav-user NAME]
    offline-tex-editor --mcp [--root PROJECT_DIR] [--no-source-edits]   (started by an AI agent's program)

Compiles with latexmk into <root>/build/<jobname>.pdf with -synctex=1, and -f so a PDF is still produced when there
are errors.
"""
import argparse
import base64
import contextlib
import difflib
import getpass
import gzip
import hashlib
import hmac
import io
import json
import mimetypes
import os
import re
import secrets
import shutil
import signal
import socket
import socketserver
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import webbrowser
import zipfile
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath
from urllib.parse import parse_qs, quote, unquote, urlparse, urlsplit

from . import __version__, ai, comments, gitapi, github, grammar, history, latexlog, launcher, mcp, project, webdav

HERE = Path(__file__).resolve().parent
STATIC = {'static': HERE / 'static', 'vendor': HERE / 'vendor'}
TYPES = {'.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
         '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
         '.pdf': 'application/pdf', '.eps': 'application/postscript', '.tif': 'image/tiff', '.tiff': 'image/tiff',
         '.bmp': 'image/bmp', '.woff2': 'font/woff2'}
WILDCARD_HOSTS = {'0.0.0.0', '::', ''}
DEFAULT_PORT = 8765
MAX_BODY = 64 * 1024 * 1024
PAGE_CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
            "font-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; "
            "base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
RAW_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'"

ROOT = None
MAIN = 'main.tex'
JOB = 'main'
ENGINE = 'auto'
SHELL_ESCAPE = False
SHELL_ESCAPE_FORCED = False   # --shell-escape: on for every project, so the switch cannot turn it off
TIMEOUT = 600
ALLOWED_HOSTS = {'localhost', '127.0.0.1', '::1'}
ANY_HOST = False
settings = {'draft': False, 'only': None}
compile_lock = threading.Lock()
proc_lock = threading.Lock()   # cancellation must be able to run while the compiler holds compile_lock
early_stops = deque(maxlen=64)   # a stop can reach the editor before its compile request
git_lock = threading.Lock()
webdav_lock = threading.Lock()
fs_lock = threading.Lock()
markup_lock = threading.Lock()
proc_state = {'proc': None, 'token': None, 'stop': False, 'force_next': False, 'last_sig': None}
last_compile = {}
ai_manager = ai.Manager()
project_lock = threading.Lock()
recent_lock = threading.RLock()
request_local = threading.local()   # who sent the request being answered (the X-Author header)
PROJECT_OPTIONS = {}
NO_INITIAL_COMPILE = False
MAX_PROJECT_ZIP = 46 * 1024 * 1024
MAX_PROJECT_FILES = 20000
MAX_PROJECT_UNPACKED = 512 * 1024 * 1024


class UserError(Exception):
    """A request the user can fix: answered with 400 and the message."""


class Conflict(Exception):
    """Answered with 409 and the payload."""

    def __init__(self, payload):
        super().__init__(payload.get('error', 'conflict'))
        self.payload = payload


def reset_compile_state():
    last_compile.clear()
    last_compile.update(success=None, started=None, finished=None, seconds=None, errors=[], warnings=[], log_tail='',
                        running=False, stopped=False, engine=None, engine_source=None)


reset_compile_state()


def configure(root, main=None, jobname=None, host='127.0.0.1', engine='auto', shell_escape=False, timeout=600,
              ai_enabled=True, ai_config=None):
    """Set the project and options. Called by main() and by the tests. Raises ValueError for a bad --root/--main."""
    global ROOT, MAIN, JOB, ENGINE, SHELL_ESCAPE, SHELL_ESCAPE_FORCED, TIMEOUT, ALLOWED_HOSTS, ANY_HOST, ai_manager
    new_root = Path(root).expanduser().resolve()
    if not new_root.is_dir():
        raise ValueError(f'{root} is not a directory')
    new_main = project.resolve_main(new_root, main)
    new_job = jobname or Path(new_main).stem
    ai_manager.cancel()
    ai_manager = ai.Manager(ai_enabled, ai_config)
    ROOT, MAIN, JOB = new_root, new_main, new_job
    ENGINE, SHELL_ESCAPE_FORCED, TIMEOUT = engine, shell_escape, timeout
    SHELL_ESCAPE = shell_escape or launcher.shell_escape_allowed(new_root)
    ALLOWED_HOSTS = {'localhost', '127.0.0.1', '::1', host.lower().strip('[]')}
    ANY_HOST = host in WILDCARD_HOSTS
    settings.update(draft=False, only=None)
    proc_state.update(proc=None, token=None, stop=False, force_next=False, last_sig=None)
    reset_compile_state()


# ---------- paths ----------

def rel_of(p):
    return p.relative_to(ROOT).as_posix()


def safe(rel):
    """Resolve a path inside ROOT; refuse anything outside it."""
    p = (ROOT / rel).resolve()
    if p != ROOT and ROOT not in p.parents:
        raise PermissionError(f'{rel} is outside the project')
    return p


def editable(rel):
    """A path the editor may open or save: inside ROOT, an editable type, and not inside .git."""
    p = safe(rel)
    if not project.is_editable(p) or '.git' in p.relative_to(ROOT).parts:
        raise PermissionError(f'{rel} is not an editable file')
    return p


def asset(rel):
    p = safe(rel)
    if p.suffix.lower() not in project.ASSETS:
        raise PermissionError(f'{rel} is not an image or PDF')
    return p


def fs_target(rel):
    """A path file operations may create, rename or delete: inside ROOT, not ROOT, not in build/ or .git/."""
    p = safe(rel)
    if p == ROOT or project.skipped(p.relative_to(ROOT)):
        raise PermissionError(f'{rel}: not allowed here')
    return p


def hostname(netloc):
    try:
        return urlsplit('//' + netloc).hostname
    except ValueError:
        return None


def list_files():
    return project.list_files(ROOT)[0]


def main_dir():
    """The main file's folder. TeX runs there (latexmk -cd), so \\input, \\includegraphics, \\bibliography and
    \\documentclass find the files next to the main file, and relative names in TeX's output are relative to it."""
    return (ROOT / MAIN).parent


def tex_path(name):
    """A file name as TeX, BibTeX or SyncTeX write it (absolute, or relative to main_dir()), resolved inside ROOT."""
    return safe(main_dir() / name)


# ---------- compiling ----------

def effective_engine():
    """(engine or None to let the project's latexmkrc decide, where the choice comes from)."""
    if ENGINE != 'auto':
        return ENGINE, '--engine'
    try:
        magic = project.engine_from_magic(project.read_text(ROOT / MAIN, 65536))
    except OSError:
        magic = None
    if magic:
        return magic, '% !TEX program'
    if project.rc_sets_pdf_mode(ROOT):
        return None, 'latexmkrc'
    return 'pdflatex', 'default'


def latexmk_cmd(engine, force=False):
    cmd = ['latexmk']
    if force:
        cmd.append('-g')
    if engine:
        cmd.append({'pdflatex': '-pdf', 'xelatex': '-xelatex', 'lualatex': '-lualatex'}[engine])
    outdir = Path(os.path.relpath(ROOT / 'build', main_dir())).as_posix()   # build/, seen from the main file's folder
    cmd += ['-cd', '-f', '-interaction=nonstopmode', '-file-line-error', '-synctex=1', f'-outdir={outdir}',
            f'-jobname={JOB}']
    if SHELL_ESCAPE:
        cmd.append('-shell-escape')
    pretex = ''
    if settings['draft']:
        pretex += r'\PassOptionsToPackage{draft}{graphicx}'
    if settings['only']:
        pretex += r'\includeonly{%s}' % settings['only']
    if pretex:
        cmd.append('-usepretex=' + pretex)
    cmd.append(MAIN)
    return cmd


def kill_tree(proc):
    """Stop latexmk and the programs it started (it runs in its own process group)."""
    if proc.poll() is not None:
        return
    if os.name == 'nt':
        subprocess.run(['taskkill', '/T', '/F', '/PID', str(proc.pid)], capture_output=True)
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(3)
    except ProcessLookupError:
        pass
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)


def mirror_dirs():
    """Create build/<dir> for each source folder below the main file's. TeX cannot create folders, so with an output
    directory, \\include{chapters/one} fails ("I can't write on file chapters/one.aux") unless build/chapters exists."""
    base = main_dir()
    for p, _ in project.walk(ROOT):
        if p.suffix == '.tex' and base in p.parent.parents:
            (ROOT / 'build' / p.parent.relative_to(base)).mkdir(parents=True, exist_ok=True)


def tex_env():
    # Startup and "Check again" can both add TeX to PATH. Take the current environment on each launch, with
    # long log lines so TeX Live does not wrap file names and messages at 79 characters.
    return dict(os.environ, max_print_line='1000', error_line='254', half_error_line='238')


def run_latexmk(cmd):
    """(exit code, output, why it ended early: None, 'timeout', 'stopped' or 'missing')."""
    group = {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == 'nt' else {'start_new_session': True}
    with proc_lock:
        if proc_state['stop']:
            return -1, '', 'stopped'
        try:
            proc = subprocess.Popen(cmd, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                    encoding='utf-8', errors='replace', env=tex_env(), **group)
        except FileNotFoundError:
            return -1, 'latexmk not found on PATH. Install a TeX distribution that includes it (TeX Live does).', 'missing'
        proc_state['proc'] = proc
    try:
        try:
            out, _ = proc.communicate(timeout=TIMEOUT)
            why = 'stopped' if proc_state['stop'] else None
        except subprocess.TimeoutExpired:
            kill_tree(proc)
            out, _ = proc.communicate()
            out, why = out + f'\nlatexmk timed out after {TIMEOUT} s (see --timeout)', 'timeout'
    finally:
        with proc_lock:
            proc_state['proc'] = None
    return proc.returncode, out, why


def stop_compile(token=None):
    """The page can stop any compile. An agent may only stop the one it requested, even during startup."""
    with proc_lock:
        proc = proc_state['proc']
        if token is not None and token != proc_state['token']:
            early_stops.append(token)
            return {'stopped': False}
        if proc_state['stop'] or (proc is None and token is None):
            return {'stopped': False}
        proc_state['stop'] = True
    if proc is not None:
        kill_tree(proc)
    return {'stopped': True}


def bib_index():
    return {e['key']: (e['file'], e['line']) for e in project.bib_entries(ROOT, list_files())}


def bib_file(name):
    """A .bib name from a BibTeX/biber log, as a project path (they may give a bare file name)."""
    if not name:
        return None
    try:
        p = tex_path(name)
        if p.is_file():
            return rel_of(p)
    except PermissionError:
        pass
    base = Path(name).name
    return next((f for f in list_files() if Path(f).name == base), name)


def read_logs():
    log_path, blg_path = ROOT / 'build' / f'{JOB}.log', ROOT / 'build' / f'{JOB}.blg'
    index = None

    def find_key(key):
        nonlocal index
        index = bib_index() if index is None else index
        return index.get(key)

    errors, warnings = latexlog.parse_log(project.read_text(log_path) if log_path.exists() else '', ROOT, find_key,
                                          main_dir())
    if blg_path.exists():
        berr, bwarn, _ = latexlog.parse_blg(project.read_text(blg_path))
        for item in berr + bwarn:
            item['file'] = bib_file(item['file'])
        errors += berr
        warnings += bwarn
    return errors, warnings


def run_compile(*, wait=True, agent=None):
    # The initial compile waits for a project switch. HTTP calls get a conflict instead of silently queuing.
    if not compile_lock.acquire(blocking=wait):
        raise Conflict({'error': 'a compile is already running'})
    try:
        token = compile_token(agent) if agent is not None else None
        with proc_lock:
            if token is not None and token in early_stops:
                raise UserError('compile cancelled')
            proc_state.update(stop=False, token=token)
        with project_lock:   # keep the shell escape setting fixed through construction of the command
            if agent is not None:
                same_project(agent)
                if SHELL_ESCAPE:
                    raise Conflict({'error': 'shell escape is on for this project', 'shell_escape': True})
            t0 = time.time()
            engine, source = effective_engine()
            sig = (MAIN, JOB, engine, settings['draft'], settings['only'], SHELL_ESCAPE)
            force = (proc_state['force_next'] or proc_state['last_sig'] not in (None, sig)
                     or not (ROOT / 'build' / f'{JOB}.synctex.gz').exists())
            cmd = latexmk_cmd(engine, force)
        last_compile.update(running=True, started=t0, stopped=False)
        try:
            errors, warnings = [], []
            mirror_dirs()
            code, out, why = run_latexmk(cmd)
            if why != 'missing':
                errors, warnings = read_logs()
                try:
                    rotate_snapshots()
                except Exception as e:  # the change view is a convenience; never fail the compile over it
                    print(f'snapshot failed: {e!r}', flush=True)
        except BaseException:
            last_compile['running'] = False  # never leave the UI showing "compiling…" forever
            raise
        proc_state.update(last_sig=sig, force_next=why in ('timeout', 'stopped'))
        last_compile.update(success=(code == 0 and not errors and why is None), finished=time.time(),
                            seconds=round(time.time() - t0, 1), errors=errors, warnings=warnings,
                            log_tail='\n'.join(out.splitlines()[-80:]), running=False, stopped=why == 'stopped',
                            engine=engine, engine_source=source, main=MAIN)
        return dict(last_compile)
    finally:
        with proc_lock:
            proc_state['token'] = None
        compile_lock.release()


def pdf_info():
    """(mtime, complete) of the PDF, or (None, False). A PDF still being written has no %%EOF at its end yet."""
    pdf = ROOT / 'build' / f'{JOB}.pdf'
    try:
        size, mtime = pdf.stat().st_size, pdf.stat().st_mtime
        with open(pdf, 'rb') as f:
            f.seek(max(0, size - 2048))
            return mtime, b'%%EOF' in f.read()
    except OSError:
        return None, False


def settings_view():
    engine, source = effective_engine()
    entries, includes = project.outline(ROOT, MAIN)
    return {'main': MAIN, 'job': JOB, 'draft': settings['draft'], 'only': settings['only'], 'engine': engine,
            'engine_source': source, 'shell_escape': SHELL_ESCAPE, 'shell_escape_forced': SHELL_ESCAPE_FORCED,
            'grammar': grammar.status(), 'timeout': TIMEOUT,
            'roots': project.find_roots(ROOT, list_files()), 'includes': includes,
            'tools': {t: shutil.which(t) is not None for t in ('latexmk', 'synctex', 'texcount', 'git', 'biber', 'latexdiff')}}


def set_main(rel):
    global MAIN, JOB
    p = editable(rel)
    if p.suffix != '.tex' or not project.is_root(project.read_text(p, 65536)):
        raise UserError(f'{rel} is not a LaTeX document (no \\documentclass)')
    MAIN, JOB = rel_of(p), p.stem
    settings['only'] = None
    reset_compile_state()


def update_settings(b):
    if 'main' in b and b['main'] != MAIN:
        set_main(b['main'])
    if 'draft' in b:
        settings['draft'] = bool(b['draft'])
    if 'only' in b:
        only = b['only'] or None
        if only is not None and only not in project.outline(ROOT, MAIN)[1]:
            raise UserError(f'{only} is not \\include\'d by {MAIN}')
        settings['only'] = only
    if 'shell_escape' in b:
        set_shell_escape(b)
    if 'grammar' in b:
        set_grammar(bool(b['grammar']))
    return settings_view()


def set_shell_escape(b):
    """Allow or forbid shell escape for this project; remembered in the user data folder, never in the project."""
    global SHELL_ESCAPE
    on = b['shell_escape'] is True
    if SHELL_ESCAPE_FORCED and not on:
        raise UserError('Shell escape was turned on for every project with --shell-escape when the editor was started')
    with project_lock:
        same_project(b)   # a tab left open on a trusted project must not allow it for the one opened since
        try:
            launcher.allow_shell_escape(ROOT, on)
        except OSError as e:
            raise UserError(f'could not save the setting: {e.strerror or e}')
        SHELL_ESCAPE = on or SHELL_ESCAPE_FORCED


def set_grammar(on):
    if on and not grammar.available():
        raise UserError('The grammar checker is not installed: see "Grammar checker" in the README')
    try:
        grammar.turn_on() if on else grammar.turn_off()
    except ValueError as e:
        raise UserError(str(e))
    try:
        launcher.save_preferences(grammar=on)
    except OSError as e:
        raise UserError(f'Grammar checking is {"on" if on else "off"} until you quit, but the setting could not be '
                        f'saved: {e.strerror or e}')


# ---------- changes between compiles ----------
# After each compile the source files it read are snapshotted to build/.editor-snapshots/<job>-last.json. When the
# sources differ from the previous snapshot, that one becomes <job>-prev.json, so /api/changes always shows the most
# recent compile that changed something.

def snap_file(name):
    return ROOT / 'build' / '.editor-snapshots' / f'{JOB}-{name}.json'


def compile_inputs():
    """Project files the last compile read: INPUT lines of the .fls, plus the .bib databases named in the .blg."""
    rels = set()
    fls = ROOT / 'build' / f'{JOB}.fls'
    if fls.exists():
        for line in project.read_text(fls).splitlines():
            if line.startswith('INPUT '):
                rels.add(line[6:].strip())
    blg = ROOT / 'build' / f'{JOB}.blg'
    if blg.exists():
        rels.update(latexlog.parse_blg(project.read_text(blg))[2])
    out = set()
    for r in rels:
        try:
            p = tex_path(r)
        except PermissionError:
            continue
        if p.is_file() and project.is_editable(p) and not project.skipped(p.relative_to(ROOT)):
            out.add(rel_of(p))
    return sorted(out) or [f for f in list_files() if f.endswith(('.tex', '.bib'))]


def load_snapshot(name):
    p = snap_file(name)
    return json.loads(p.read_text(encoding='utf-8')) if p.exists() else None


def rotate_snapshots():
    cur = {'time': time.time(), 'files': {r: project.read_text(ROOT / r) for r in compile_inputs()}}
    last = load_snapshot('last')
    if last and last['files'] == cur['files']:
        return
    snap_file('last').parent.mkdir(parents=True, exist_ok=True)
    if last:
        snap_file('prev').write_text(json.dumps(last), encoding='utf-8')
    snap_file('last').write_text(json.dumps(cur), encoding='utf-8')


TOKEN = re.compile(r'\s+|\w+|[^\w\s]')


def word_diff(a, b):
    """Segments [kind, text] (kind eq/add/del) turning a into b, word by word; a near-total rewrite is shown whole."""
    ta, tb = TOKEN.findall(a), TOKEN.findall(b)
    sm = difflib.SequenceMatcher(None, ta, tb, autojunk=False)
    if sm.ratio() < 0.3:
        return [['del', a], ['add', b]]
    segs = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        parts = [['eq', ''.join(ta[i1:i2])]] if tag == 'equal' else \
                [['del', ''.join(ta[i1:i2])], ['add', ''.join(tb[j1:j2])]]
        for kind, text in parts:
            if not text:
                continue
            if segs and segs[-1][0] == kind:
                segs[-1][1] += text
            else:
                segs.append([kind, text])
    return segs


def file_hunks(a, b, context=2):
    al, bl = a.splitlines(), b.splitlines()
    hunks = []
    for group in difflib.SequenceMatcher(None, al, bl, autojunk=False).get_grouped_opcodes(context):
        segs = []
        for tag, i1, i2, j1, j2 in group:
            old, new = '\n'.join(al[i1:i2]) + '\n', '\n'.join(bl[j1:j2]) + '\n'
            if tag == 'equal':
                segs.append(['eq', old])
            elif tag == 'delete':
                segs.append(['del', old])
            elif tag == 'insert':
                segs.append(['add', new])
            else:
                segs.extend(word_diff(old, new))
        hunks.append({'line': group[0][3] + 1, 'segs': segs})
    return hunks


def changes():
    prev, last = load_snapshot('prev'), load_snapshot('last')
    if not prev or not last:
        return {'baseline': False, 'files': []}
    files = []
    for rel in sorted(set(prev['files']) | set(last['files'])):
        a, b = prev['files'].get(rel), last['files'].get(rel)
        if a == b:
            continue
        status = 'added' if a is None else 'deleted' if b is None else 'modified'
        files.append({'path': rel, 'status': status, 'hunks': file_hunks(a or '', b or '')})
    return {'baseline': True, 'from': prev['time'], 'to': last['time'], 'files': files}


# ---------- before submitting ----------

TODO = re.compile(r'\\(?:todo|fixme|hl)(?![A-Za-z])|\b(?:TODO|FIXME|XXX)\b')
SELF_CITE = re.compile(r'\b(?:our|my)\s+(?:own\s+)?(?:previous|prior|earlier|recent|past)\s+(?:works?|papers?|stud(?:y|ies)'
                       r'|tools?|approach(?:es)?|results?|publications?)\b|\bwe\s+(?:previously|earlier)\s+(?:showed|shown|'
                       r'proposed|presented|introduced|reported|developed|described)\b', re.I)
PERSONAL_LINK = re.compile(r'https?://(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org|huggingface\.co)/[\w.-]+', re.I)
ACKS = re.compile(r'\\(?:sub)*section\*?\s*\{\s*acknowledge?ments?\s*\}|\\paragraph\*?\s*\{\s*acknowledge?ments?|'
                  r'\\begin\s*\{(?:acks|acknowledge?ments?)\}|\\acknowledge?ments?(?![A-Za-z])', re.I)


def submission_check():
    """Things to look at before submitting, from the saved sources and the last compile."""
    log = ROOT / 'build' / f'{JOB}.log'
    inputs = compile_inputs()   # the .tex files the last compile read, and its .bib databases
    newest = max((p.stat().st_mtime for r in inputs for p in [ROOT / r] if p.exists()), default=0)
    found = {'todo': [], 'self_cite': [], 'link': [], 'acks': []}
    for rel in inputs:
        if not rel.endswith(('.tex', '.ltx')) or not (ROOT / rel).exists():
            continue
        for n, raw in enumerate(project.read_text(ROOT / rel).splitlines(), 1):
            line = project.strip_comment(raw)
            for kind, rx in (('todo', TODO), ('self_cite', SELF_CITE), ('link', PERSONAL_LINK), ('acks', ACKS)):
                m = rx.search(line)
                if m:
                    found[kind].append({'file': rel, 'line': n, 'text': m.group(0)})
    errors, warnings = read_logs() if log.exists() else ([], [])
    keys = {'Reference': set(), 'Citation': set()}
    for w in warnings:
        for kind, key in re.findall(r"(Reference|Citation) [`']([^']+)' (?:on page \d+ )?undefined", w['message']):
            keys[kind].update(k.strip() for k in key.split(','))
    main_text = project.read_text(ROOT / MAIN, 65536)
    options = re.search(r'\\documentclass\s*\[([^\]]*)\]', main_text)
    return {'compiled': log.exists(), 'errors': len(errors), 'stale': log.exists() and newest > log.stat().st_mtime,
            'undefined_refs': sorted(keys['Reference']), 'undefined_cites': sorted(keys['Citation']),
            'overfull': latexlog.overfull(project.read_text(log), ROOT, main_dir())[:10] if log.exists() else [],
            'doc_class': project.doc_class(main_text),
            'anonymous': bool(options and 'anonymous' in [o.strip() for o in options.group(1).split(',')]),
            **found}

# ---------- a PDF of the changes since a commit ----------
# latexdiff marks up the differences between the sources in a git commit and the saved ones, and the result is
# compiled in build/.editor-latexdiff/. The project's files, its build files and its PDF are not touched.

def markup_dir():
    return ROOT / 'build' / '.editor-latexdiff'


def old_sources(rev, dest):
    """Write the project's text files as they were in commit `rev` to `dest`, at their paths in the project."""
    top = gitapi.repo_top(ROOT)
    prefix = Path(os.path.relpath(ROOT, top)).as_posix()
    gitapi.run(top, 'rev-parse', '--verify', '--quiet', rev + '^{commit}')
    p = subprocess.run(['git', 'archive', '--format=tar', rev, '--', prefix], cwd=top, capture_output=True,
                       timeout=120, env=gitapi.ENV)
    if p.returncode != 0:
        raise gitapi.GitError(p.stderr.decode('utf-8', 'replace').strip() or 'git archive failed')
    with tarfile.open(fileobj=io.BytesIO(p.stdout)) as tar:
        for member in tar:
            name = PurePosixPath(member.name)
            if prefix != '.':
                if PurePosixPath(prefix) not in name.parents:
                    continue
                name = name.relative_to(prefix)
            if not member.isfile() or name.is_absolute() or '..' in name.parts or not project.is_editable(Path(name.name)):
                continue
            target = dest / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(tar.extractfile(member).read())


def changes_pdf(rev):
    """Mark up the changes since commit `rev` with latexdiff and compile them to build/.editor-latexdiff/."""
    if shutil.which('latexdiff') is None:
        raise UserError('latexdiff not found. It comes with TeX Live (on Debian and Ubuntu: the latexdiff package).')
    if not re.fullmatch(r'[0-9a-f]{4,40}', rev or ''):
        raise UserError('bad revision')
    if not markup_lock.acquire(blocking=False):
        raise Conflict({'error': 'a PDF of the changes is already being made'})
    try:
        root, out = ROOT, markup_dir()
        shutil.rmtree(out, ignore_errors=True)
        old_sources(rev, out / 'old')
        if not (out / 'old' / MAIN).is_file():
            raise UserError(f'{MAIN} is not in commit {rev}')
        diff = subprocess.run(['latexdiff', '--flatten', str(out / 'old' / MAIN), str(ROOT / MAIN)], cwd=main_dir(),
                              capture_output=True, timeout=TIMEOUT)
        if diff.returncode != 0 or b'\\begin{document}' not in diff.stdout:
            why = diff.stderr.decode('utf-8', 'replace').strip().splitlines()
            raise UserError('latexdiff failed: ' + (why[-1] if why else f'exit code {diff.returncode}')[:300])
        job = f'{JOB}-changes'
        (out / f'{job}.tex').write_bytes(diff.stdout)
        group = {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == 'nt' else {'start_new_session': True}
        with project_lock:
            if ROOT != root:   # opened meanwhile, with its own main file, engine and shell escape
                raise Conflict({'error': 'another project was opened before the PDF of the changes was made'})
            # TeX runs in the main file's folder, as for the document itself, so figures and .bib files are found.
            rel = Path(os.path.relpath(out, main_dir())).as_posix()
            engine, _ = effective_engine()
            cmd = ['latexmk', *([{'pdflatex': '-pdf', 'xelatex': '-xelatex', 'lualatex': '-lualatex'}[engine]] if engine
                                else []),
                   '-f', '-interaction=nonstopmode', '-file-line-error', f'-outdir={rel}', f'-jobname={job}',
                   *(['-shell-escape'] if SHELL_ESCAPE else []), f'{rel}/{job}.tex']
            proc = subprocess.Popen(cmd, cwd=main_dir(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                    env=tex_env(), **group)
        try:
            proc.wait(TIMEOUT)
        except subprocess.TimeoutExpired:
            kill_tree(proc)
            raise UserError(f'compiling the changes took longer than {TIMEOUT} s (see --timeout)')
        log = out / f'{job}.log'
        errors = latexlog.parse_log(project.read_text(log), ROOT)[0] if log.exists() else []
        if not (out / f'{job}.pdf').exists():
            raise UserError('the marked-up document did not compile' + (f": {errors[0]['message']}" if errors else ''))
        return {'rev': rev, 'errors': len(errors)}
    finally:
        markup_lock.release()


# ---------- SyncTeX ----------

_synctex_cache = {'key': None, 'names': {}}


def synctex_names():
    """Input file names exactly as the .synctex.gz records them, by resolved path. Forward search must use the
    recorded name, which may be relative, start with ./ or contain spaces."""
    f = ROOT / 'build' / f'{JOB}.synctex.gz'
    try:
        key = (f, f.stat().st_mtime)
    except OSError:
        return {}
    if _synctex_cache['key'] != key:
        names = {}
        with gzip.open(f, 'rt', encoding='utf-8', errors='replace') as fh:
            for line in fh:
                if line.startswith('Input:'):
                    name = line.split(':', 2)[2].rstrip('\n')
                    p = Path(name)
                    try:
                        names.setdefault((main_dir() / p).resolve(), name)
                    except OSError:
                        pass
        _synctex_cache.update(key=key, names=names)
    return _synctex_cache['names']


def synctex(args):
    proc = subprocess.run(['synctex', *args], cwd=ROOT / 'build', capture_output=True, text=True, encoding='utf-8',
                          errors='replace', timeout=20)
    return proc.stdout


def synctex_view(rel, line, column=0):
    """PDF position of a source line. Lines with no typeset material (blank, comments, \\begin) have no record, so
    nearby lines are tried, nearest first."""
    src = safe(rel)
    name = synctex_names().get(src, str(src))
    for delta in (0, 1, -1, 2, -2, 3, -3, 4, 5, 6, 8, 10):
        ln = line + delta
        if ln < 1:
            continue
        out = synctex(['view', '-i', f'{ln}:{column}:{name}', '-o', f'{JOB}.pdf'])
        pages = re.findall(r'^Page:(\d+)$', out, re.M)
        if pages:
            ys = re.findall(r'^y:([\d.]+)$', out, re.M)
            xs = re.findall(r'^x:([\d.]+)$', out, re.M)
            return {'page': int(pages[0]), 'x': float(xs[0]) if xs else 0, 'y': float(ys[0]) if ys else 0,
                    'line': ln}
    raise FileNotFoundError('no PDF location for that line (compile first?)')


def synctex_edit(page, x, y):
    out = synctex(['edit', '-o', f'{int(page)}:{float(x):.2f}:{float(y):.2f}:{JOB}.pdf'])
    f = re.search(r'^Input:(.*)$', out, re.M)
    ln = re.search(r'^Line:(-?\d+)$', out, re.M)
    if not f:
        raise FileNotFoundError('no source location for that spot')
    p = Path(f.group(1))
    p = (main_dir() / p).resolve()
    if ROOT not in p.parents:
        raise FileNotFoundError(f'that spot comes from {f.group(1)}, outside the project')
    return {'path': rel_of(p), 'line': max(1, int(ln.group(1))) if ln else 1}


# ---------- other tools ----------

WORDCOUNT_FIELDS = {'Words in text': 'text', 'Words in headers': 'headers',
                    'Words outside text (captions, etc.)': 'outside', 'Number of headers': 'n_headers',
                    'Number of floats/tables/figures': 'floats', 'Number of math inlines': 'math_inline',
                    'Number of math displayed': 'math_display'}


def word_count():
    if shutil.which('texcount') is None:
        raise UserError('texcount not found. It comes with TeX Live (on Debian/Ubuntu: texlive-extra-utils).')
    p = subprocess.run(['texcount', '-inc', '-total', '-utf8', '-q', Path(MAIN).name], cwd=main_dir(),
                       capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60)
    out = {}
    for line in p.stdout.splitlines():
        k, _, v = line.partition(':')
        if k.strip() in WORDCOUNT_FIELDS and v.strip().isdigit():
            out[WORDCOUNT_FIELDS[k.strip()]] = int(v)
    if 'text' not in out:
        raise UserError('texcount failed: ' + (p.stderr or p.stdout).strip()[:300])
    return out


# ---------- export ----------

def export_file(path):
    """A resolved, regular file inside the project, or None (including broken or cyclic links)."""
    try:
        real = path.resolve()
        return real if ROOT in real.parents and real.is_file() else None
    except (OSError, RuntimeError):
        return None


def export_zip(paths=None, submission=True):
    """The project's sources as a .zip, as they are saved: its files, without build/, .git/ or other hidden files and
    folders (.latexmkrc is kept). For a submission, add the bibliography made in the last compile (build/<job>.bbl)
    next to the main document, named after it. A .bbl of the project's own is always kept.
    With `paths` (files and folders, relative to ROOT), only those files and the files in those folders, for
    downloading the files selected in the file list."""
    picked = None
    if paths is not None:
        picked = []
        for rel in paths:
            safe(rel)  # validate resolved destinations, including symlink targets
            # Match the selected row's name rather than a symlink's target name.
            picked.append(rel_of(Path(os.path.abspath(ROOT / rel))))
    buf, names = io.BytesIO(), set()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        for p, rel in project.walk(ROOT):
            if picked is not None and not any(rel == r or rel.startswith(r + '/') for r in picked):
                continue
            hidden = any(part.startswith('.') for part in rel.split('/')) and rel not in project.EDITABLE_NAMES
            real = export_file(p)
            if hidden or real is None:
                continue
            z.write(real, rel)
            names.add(rel)
        if picked is not None:  # selected folders with no files to download are kept as empty folders
            for d in sorted(project.list_dirs(ROOT), key=lambda d: -d.count('/')):  # deepest first
                inside = any(d == r or d.startswith(r + '/') for r in picked)
                hidden = any(part.startswith('.') for part in d.split('/'))
                if inside and not hidden and not any(n.startswith(d + '/') for n in names):
                    z.writestr(d + '/', '')
                    names.add(d + '/')
        bbl, name = export_file(ROOT / 'build' / f'{JOB}.bbl'), Path(MAIN).with_suffix('.bbl').as_posix()
        if submission and picked is None and bbl is not None and name not in names:
            z.write(bbl, name)
    return buf.getvalue()


def export_note():
    """What to tell about the .bbl in the .zip, or None: none was made yet, or it may be older than the sources."""
    if export_file(ROOT / Path(MAIN).with_suffix('.bbl')) is not None:
        return None   # the project's own .bbl goes in as it is
    files = list_files()
    sources = [p for f in files if f.endswith(('.tex', '.bib')) for p in [export_file(ROOT / f)] if p is not None]
    bibs = [p for f in files if f.endswith('.bib') for p in [export_file(ROOT / f)] if p is not None]
    bbl, aux = export_file(ROOT / 'build' / f'{JOB}.bbl'), export_file(ROOT / 'build' / f'{JOB}.aux')
    if bbl is None:
        return ('No bibliography from a compile is available inside the project, so the .zip has no .bbl. '
                'If the document uses BibTeX or biber, '
                'compile it, then download again.') if bibs else None
    newest = max((p.stat().st_mtime for p in sources), default=0)
    compiled = aux.stat().st_mtime if aux is not None else bbl.stat().st_mtime
    if newest > compiled or any(b.stat().st_mtime > bbl.stat().st_mtime for b in bibs):
        return 'Sources changed since the last compile, so the .bbl may be out of date. Recompile, then download again.'
    return None


# ---------- file operations ----------

def fs_new(b):
    p = fs_target(b['path'])
    with fs_lock:
        if p.exists():
            raise UserError(f"{b['path']} already exists")
        if b.get('kind') == 'folder':
            p.mkdir(parents=True)
        else:
            if not project.is_editable(p):
                raise UserError('a new file needs an editable extension such as .tex or .bib')
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b'')
            record([rel_of(p)])
    return {'path': rel_of(p)}


def fs_rename(b):
    global MAIN
    a, dst = fs_target(b['from']), fs_target(b['to'])
    with fs_lock:
        if not a.exists():
            raise FileNotFoundError(b['from'])
        if dst.exists():
            raise UserError(f"{b['to']} already exists")
        if a.is_file() and not (project.is_editable(dst) or dst.suffix.lower() in project.ASSETS):
            raise UserError('keep an editable or image extension')
        if a.is_dir() and a in dst.parents:
            raise UserError('cannot move a folder into itself')
        dst.parent.mkdir(parents=True, exist_ok=True)
        main = ROOT / MAIN
        old, new = rel_of(a), rel_of(dst)
        moved = [f for f in list_files() if f == old or f.startswith(old + '/')]
        record([old], 'outside')
        a.rename(dst)
        if main == a or a in main.parents:  # keep compiling the same document
            MAIN = rel_of(dst / main.relative_to(a)) if main != a else rel_of(dst)
        record([old, new], renames={f: new + f[len(old):] for f in moved})
    return {'path': rel_of(dst), 'main': MAIN}


def fs_delete(b):
    p = fs_target(b['path'])
    with fs_lock:
        if not p.exists():
            raise FileNotFoundError(b['path'])
        main = ROOT / MAIN
        if p == main or p in main.parents:
            raise UserError('this is the main document (or its folder); choose another main document first')
        rel = rel_of(p)
        record([rel], 'outside')
        dest = project.trash(ROOT, p)  # not deleted, so a mistake can be undone
        record([rel])
    return {'trash': rel_of(dest)}


def fs_upload(b):
    p = fs_target(b['path'])
    if not (project.is_editable(p) or p.suffix.lower() in project.ASSETS):
        raise UserError(f"{b['path']}: only images, PDFs and editable files can be added")
    try:
        data = base64.b64decode(b['data'], validate=True)
    except ValueError:
        raise UserError('bad file data')
    with fs_lock:
        if p.exists() and not b.get('replace'):
            raise Conflict({'error': f"{b['path']} already exists", 'exists': True})
        record([rel_of(p)], 'outside')
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        record([rel_of(p)])
    return {'path': rel_of(p), 'size': len(data)}


# ---------- history ----------
# Every change to the text files is recorded in .editor-history/ (see history.py), with who made it: the name the
# page sends (X-Author), else git's user.name, else the login name. Recording never fails what the user did.
# --no-history turns it off.

HISTORY = True
_fallback_author = {}


def fallback_author():
    """The name to record edits under when the page sends none: git's user.name, else the login name."""
    cached = _fallback_author.get(ROOT)
    if cached and time.time() - cached[1] < 60:
        return cached[0]
    name = ''
    if shutil.which('git'):
        try:
            p = subprocess.run(['git', 'config', 'user.name'], cwd=ROOT, capture_output=True, text=True,
                               encoding='utf-8', errors='replace', timeout=5, env=gitapi.ENV)
            name = history.clean_name(p.stdout)
        except (OSError, subprocess.TimeoutExpired):
            pass
    if not name:
        try:
            name = history.clean_name(getpass.getuser())
        except (OSError, KeyError, ImportError):  # no login name (no USER variable, no password entry)
            pass
    _fallback_author[ROOT] = (name or 'Me', time.time())
    return name or 'Me'


def author():
    return getattr(request_local, 'author', '') or fallback_author()


def record(paths=None, source='edit', authors=None, **kw):
    """Record changes to `paths` (None: every file) in the history. Edits and restores are signed by the person who
    asked for them; changes from outside the editor by nobody."""
    if ROOT is None or not HISTORY:
        return None
    if authors is None:
        authors = [author()] if source in ('edit', 'restore') else []
    try:
        h = history.of(ROOT)
        if paths is None and source == 'outside':
            return h.scan()
        return h.track(paths, authors, source, **kw)
    except Exception as e:  # the history is a convenience; never fail a save over it
        print(f'history: {e!r}', flush=True)
        return None


def scan_soon():
    """Notice what changed while the editor was not running (in the background: it reads every file once)."""
    root = ROOT
    threading.Thread(target=lambda: root == ROOT and record(None, 'outside'), daemon=True).start()


def git_head():
    try:
        p = gitapi.run(ROOT, 'rev-parse', '--verify', '--quiet', 'HEAD', check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return p.stdout.strip() if p.returncode == 0 else None


def git_authors(before):
    """(authors, {file: authors}) of the commits a git operation brought in: those between HEAD before and after it,
    or the ones being merged."""
    after = git_head()
    try:
        top = gitapi.repo_top(ROOT)
        merging = gitapi.git_path(top, 'MERGE_HEAD').exists()
    except (gitapi.GitError, OSError, subprocess.TimeoutExpired):
        return [], {}
    span = 'HEAD..MERGE_HEAD' if merging else f'{before}..{after}' if before and after and before != after else None
    if span is None:
        return [], {}
    try:
        p = gitapi.run(ROOT, '-c', 'core.quotePath=false', 'log', '--relative', '--name-only', '--format=%x01%an',
                       span, '--', '.', check=False)
    except (OSError, subprocess.TimeoutExpired):
        return [], {}
    everyone, by_file, name = [], {}, None
    for line in p.stdout.splitlines():
        if line.startswith('\x01'):
            name = history.clean_name(line[1:])
            if name and name not in everyone:
                everyone.append(name)
        elif line and name:
            names = by_file.setdefault(line, [])
            if name not in names:
                names.append(name)
    return everyone, by_file


def git_recorded(op):
    """A git operation that changes files: what it changed is recorded as coming from git, by the commits' authors."""
    def run(b):
        record(None, 'outside')
        before = git_head()
        h = history.of(ROOT)
        try:
            with h.busy():
                return op(b)
        finally:
            everyone, by_file = git_authors(before)
            record(None, 'git', everyone, file_authors=by_file)
    return run


def project_history(b):
    """The history of the project the page shows. Refused for a page left open on another project, which would
    otherwise see, restore or label the history of the one open now. Restores and labels call it under project_lock,
    so the project cannot change while they run."""
    same_project(b)
    if not HISTORY:
        raise UserError('the history is off: the editor was started with --no-history')
    return history.of(ROOT)


def h_history(q):
    if not HISTORY:
        same_project(q)
        return {'off': True, 'root': str(ROOT)}
    h = project_history(q)
    if not q.get('before'):
        record(None, 'outside')
    try:
        limit = max(1, min(500, int(q.get('limit') or 100)))
    except ValueError:
        raise UserError('limit must be a number')
    return dict(h.page(q.get('before') or None, limit, q.get('labels') == '1'), me=fallback_author(), root=str(ROOT))


def h_history_changes(q):
    h = project_history(q)
    to = q.get('to') or ''
    path = q.get('path') or None
    if path is not None and not history.valid_rel(path):
        raise UserError(f'{path} is not a text file of the project')
    return h.changes(q.get('from') or to, to, path)


def write_atomic(p, data):
    p.parent.mkdir(parents=True, exist_ok=True)
    f = tempfile.NamedTemporaryFile(dir=p.parent, delete=False)
    tmp = Path(f.name)
    try:
        with f:
            f.write(data)
        if p.exists():
            shutil.copymode(p, tmp)
        os.replace(tmp, p)
    finally:
        tmp.unlink(missing_ok=True)


def restorable(rel):
    """The path to write rel to: a text file inside the project, not in build/ or .git/."""
    if not history.valid_rel(rel):
        raise UserError(f'{rel} is not a text file of the project')
    p = fs_target(rel)
    editable(rel)
    if p.is_dir():
        raise UserError(f'{rel} is a folder now')
    return p


def h_history_restore(b):
    """Put one file back as it was at a point in the history (the point and the name it had then come from the
    changes view)."""
    rel, entry, point = b.get('path'), b.get('entry'), b.get('point', 'after')
    name = b.get('name') or rel
    if point not in ('after', 'before') or not isinstance(entry, str):
        raise UserError('choose a version to restore')
    with project_lock:
        h = project_history(b)
        return restore_file(h, rel, name, entry, point)


def restore_file(h, rel, name, entry, point):
    p = restorable(rel)
    if not history.valid_rel(name):
        raise UserError(f'{name} is not a text file of the project')
    with fs_lock, h.lock:
        data = h.content(name, entry, point)
        if data is None:
            raise UserError(f'{name} did not exist at that point')
        h.snapshot([rel])
        have, want = h.head.get(rel), history.sha(data)
        if not h.matches(rel, have):
            raise UserError(f'{rel} is not in the history (too large, unreadable or changed), so restoring it would lose it')
        if have == want:
            return {'path': rel, 'mtime': p.stat().st_mtime, 'changed': False, 'created': False}
        apply_restore(h, entry, [(rel, p, have, want)], [rel])
    return {'path': rel, 'mtime': p.stat().st_mtime, 'changed': True, 'created': have is None}


def h_history_restore_project(b):
    """Put every text file back as it was after an entry: changed files are written, files made since then go to
    the trash, deleted ones come back. The main document is never deleted, and files the history does not have
    (too large, unreadable) are left alone."""
    entry = b.get('entry')
    if not isinstance(entry, str):
        raise UserError('choose a version to restore')
    with project_lock:
        return restore_project(project_history(b), entry)


def restore_project(h, entry):
    out = {'changed': [], 'created': [], 'deleted': [], 'kept': []}
    with fs_lock, h.lock:
        i = h.index(entry)
        h.snapshot(None)
        target, main = h.state(i), (ROOT / MAIN).resolve()
        plan = []
        for rel in sorted(set(target) | set(h.head)):
            want, have = target.get(rel), h.head.get(rel)
            if not h.matches(rel, have):   # too large, unreadable or changed during the scan
                out['kept'].append(rel)
                continue
            if want == have:
                continue
            try:
                p = restorable(rel)
            except (PermissionError, UserError):
                out['kept'].append(rel)
                continue
            if want is None and p == main:
                out['kept'].append(rel)
                continue
            plan.append((rel, p, have, want))
            out['deleted' if want is None else 'created' if have is None else 'changed'].append(rel)
        apply_restore(h, entry, plan, None)
    return out


def apply_restore(h, entry, plan, paths):
    """Under the file and history locks, check both sides of every change before touching the first file."""
    when = h.entries[h.index(entry)]['end']
    for rel, _, have, want in plan:
        try:
            if have:
                h.data(have)   # a log entry alone does not guarantee we can recover the current draft
            if want:
                h.data(want)
        except history.HistoryError as e:
            raise UserError(f'cannot restore {rel}: {e}') from e

    def undo(rel, p, have, want, trashed):
        if not h.matches(rel, want):
            raise UserError(f'{rel} changed during restore and could not be rolled back')
        if trashed:
            os.replace(trashed, p)
        elif have:
            write_atomic(p, h.data(have))
        else:
            p.unlink()

    stamp = time.strftime('%Y%m%d-%H%M%S')
    with contextlib.ExitStack() as rollback:
        for rel, p, have, want in plan:
            # Read one version at a time to keep memory bounded even for large projects.
            data = h.data(want) if want else None
            if restorable(rel) != p or not h.matches(rel, have):
                raise UserError(f'{rel} changed while restoring, please try again')
            trashed = None
            if want is None:
                trashed = project.trash(ROOT, p, stamp)
            else:
                write_atomic(p, data)
            rollback.callback(undo, rel, p, have, want, trashed)
        h.track(paths, [author()], 'restore', extra={'restored': {'entry': entry, 'time': when}})
        rollback.pop_all()


def h_history_label(b):
    with project_lock:
        return {'label': project_history(b).add_label(b.get('entry'), b.get('name'), author())}


def h_history_unlabel(b):
    with project_lock:
        project_history(b).delete_label(b.get('id'))
    return {'deleted': True}


# ---------- search ----------

def query_rx(d):
    try:
        return project.compile_query(d['q'], str(d.get('regex')) in ('1', 'True', 'true'),
                                     str(d.get('case')) in ('1', 'True', 'true'),
                                     str(d.get('word')) in ('1', 'True', 'true'))
    except re.error as e:
        raise UserError(f'bad regular expression: {e}')


def h_search(q):
    if not q.get('q'):
        return {'matches': [], 'truncated': False}
    matches, truncated = project.search(ROOT, list_files(), query_rx(q))
    return {'matches': matches, 'truncated': truncated}


def h_replace(b):
    if not b.get('q'):
        raise UserError('nothing to replace')
    files = list_files()
    if b.get('paths'):
        files = [f for f in files if f in set(b['paths'])]
    regex = bool(b.get('regex'))
    rx = query_rx(b)
    record(files, 'outside')
    try:
        counts = project.replace(ROOT, files, rx, b.get('replacement', ''), regex)
    except UnicodeEncodeError as e:
        raise UserError(f'cannot save: the replacement has characters the file\'s encoding cannot hold ({e.reason})')
    finally:
        record(files)
    return {'files': counts, 'replaced': sum(counts.values())}


# ---------- HTTP ----------

def same_project(b):
    """Refuse a change from a page that shows another project, such as a tab left open on the previous one."""
    if b.get('root') != str(ROOT):
        raise Conflict({'error': 'this page shows another project: reload it to see the one that is open now',
                        'reload': True})


def h_file(q):
    # Return the project and version of the very file we read, even if another tab is switching projects or saving.
    with project_lock, fs_lock:
        if q.get('root') and q['root'] != str(ROOT):
            raise Conflict({'error': 'this page shows another project: reload it to see the one that is open now',
                            'reload': True})
        p = editable(q['path'])
        text, enc, eol = project.read_source(p)
        return {'root': str(ROOT), 'path': q['path'], 'content': text, 'mtime': p.stat().st_mtime,
                'version': hashlib.sha256(text.encode(enc)).hexdigest(), 'encoding': enc, 'eol': eol}


def write_agent_source(p, b):
    """Open exclusively for creation, or check and update the same existing file for an edit."""
    raw = project.source_bytes(b['content'], b.get('encoding', 'utf-8'))
    if b.get('create'):
        p.parent.mkdir(parents=True, exist_ok=True)
        try:
            with p.open('xb') as f:
                f.write(raw)
        except FileExistsError:
            raise UserError(f"{b['path']} already exists") from None
    else:
        try:
            with p.open('r+b') as f:   # never recreate a document renamed or deleted since the read
                if hashlib.sha256(f.read()).hexdigest() != b['version']:
                    raise Conflict({'error': 'changed on disk since you opened it'})
                f.seek(0)
                f.write(raw)
                f.truncate()
        except FileNotFoundError:
            raise Conflict({'error': 'file moved or deleted since you opened it'}) from None
    return raw


def h_save(b, *, agent=False):
    # Quit can send saves from several tabs at once. Check and write under the same locks so a project switch or
    # a second save cannot intervene. The content version catches writes with identical filesystem timestamps.
    with project_lock, fs_lock:
        if b.get('create') and not agent:   # never interpret a create-only request as an unconditional save
            raise UserError('use the MCP file endpoint to create a file')
        if agent or 'root' in b:   # older clients only send the modification time
            same_project(b)
        p = editable(b['path'])
        if agent:
            if b.get('create'):
                fs_target(b['path'])
            if p.name.lower() in mcp.RUNS_CODE:
                raise UserError('the agent may not write a latexmk configuration file')
        elif not b.get('force') and p.exists():
            on_disk = p.stat().st_mtime
            if ((b.get('mtime') is not None and abs(on_disk - b['mtime']) > 1e-6) or
                    ('version' in b and b['version'] != hashlib.sha256(p.read_bytes()).hexdigest())):
                raise Conflict({'error': 'changed on disk since you opened it', 'mtime': on_disk})
        rel = rel_of(p)
        record([rel], 'outside')   # a change made outside the editor since the last save is kept as such
        try:
            if agent:
                written = write_agent_source(p, b)
            else:
                p.parent.mkdir(parents=True, exist_ok=True)
                written = project.write_source(p, b['content'], b.get('encoding', 'utf-8'))
        except UnicodeEncodeError as e:
            raise UserError(f'cannot save as {b.get("encoding")}: {e.reason}. Remove the characters it cannot hold.')
        record([rel])
        return {'mtime': p.stat().st_mtime, 'version': hashlib.sha256(written).hexdigest()}


def h_status(q):
    mtime, complete = pdf_info()
    return dict(last_compile, pdf_mtime=mtime, pdf_complete=complete, main=MAIN, job=JOB, draft=settings['draft'],
                only=settings['only'])


def compile_token(b):
    token = b.get('token')
    if not isinstance(token, str) or not 1 <= len(token) <= 64:
        raise UserError('missing or invalid compile token')
    return token


def h_outline(q):
    entries, includes = project.outline(ROOT, MAIN)
    return {'main': MAIN, 'entries': entries, 'includes': includes}


# ---------- review comments ----------

def default_author():
    """The name to sign review comments with, from git (user.name), or None."""
    if shutil.which('git') is None:
        return None
    try:
        p = subprocess.run(['git', 'config', 'user.name'], cwd=ROOT, capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=5, env=gitapi.ENV)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return p.stdout.strip()[:comments.MAX_AUTHOR] or None


def comment_author(b):
    return comments.text_field(b.get('author'), 'your name', comments.MAX_AUTHOR).strip()


def h_comments(q):
    return {'root': str(ROOT), 'threads': comments.threads(ROOT, safe), 'author': default_author()}


def h_comment_new(b):
    rel = b.get('file')
    if not isinstance(rel, str) or not rel:
        raise UserError('choose the file to comment on')
    anchor = comments.anchor_field(b.get('anchor'))
    text = comments.text_field(b.get('text'), 'the comment', comments.MAX_TEXT)
    author = comment_author(b)
    origin = b.get('origin', 'source')
    if origin not in comments.ORIGINS:
        raise UserError('a comment is made on the source or on the PDF')
    pdf = comments.pdf_field(b.get('pdf')) if origin == 'pdf' else None
    # Under project_lock, as saves are: a project switch cannot come between the check and the write.
    with project_lock, fs_lock:
        same_project(b)
        p = editable(rel)
        if not p.is_file():
            raise FileNotFoundError(f'{rel} is not in the project')
        return comments.create(ROOT, rel_of(p), anchor, text, author, safe, origin, pdf)


def h_comment_reply(b):
    text = comments.text_field(b.get('text'), 'the reply', comments.MAX_TEXT)
    author = comment_author(b)
    with project_lock, fs_lock:
        same_project(b)
        comments.add(ROOT, b.get('thread'), 'comment', author, safe, text=text)
        return comments.load(ROOT, b['thread'], safe)


def h_comment_status(b):
    if not isinstance(b.get('resolved'), bool):
        raise UserError('say whether the thread is resolved')
    author = comment_author(b)
    with project_lock, fs_lock:
        same_project(b)
        comments.add(ROOT, b.get('thread'), 'resolve' if b['resolved'] else 'reopen', author, safe)
        return comments.load(ROOT, b['thread'], safe)


def h_comment_anchor(b):
    anchor = comments.anchor_field(b.get('anchor'))
    author = comment_author(b)
    with project_lock, fs_lock:
        same_project(b)
        comments.add(ROOT, b.get('thread'), 'anchor', author, safe, anchor=anchor)
        return comments.load(ROOT, b['thread'], safe)


def h_comment_delete(b):
    with project_lock, fs_lock:
        same_project(b)
        return comments.delete(ROOT, b.get('thread'), safe, b.get('comment'))


def h_labels(q):
    files = list_files()
    return {'labels': project.labels(ROOT, files), 'bib': project.bib_entries(ROOT, files),
            'commands': project.commands(ROOT, files)}


def h_ai_request(b):
    ai_manager.require_enabled()
    if not isinstance(b, dict):
        raise UserError('AI request must be an object')
    path = ai.string(b.get('path'), 'file name')
    p = editable(path)
    if project.skipped(p.relative_to(ROOT)) or not p.is_file():
        raise UserError('open a project source file first')
    diagnostics = {'errors': last_compile.get('errors', [])[:20],
                   'warnings': last_compile.get('warnings', [])[:20],
                   'log_tail': last_compile.get('log_tail', '')[-12000:],
                   'engine': last_compile.get('engine'),
                   'note': 'From the last compile; the source may have changed since then.'}
    return ai_manager.start(b, diagnostics)


# ---------- opening a project ----------

def projects_home():
    """A place for projects opened from ZIP/GitHub or made from a template."""
    return launcher.data_home() / 'projects'


def project_dir_name(value):
    """Turn an uploaded filename, repository name or typed name into one safe folder name."""
    name = Path(str(value or '')).name
    name = re.sub(r'\.zip$', '', name, flags=re.I)
    name = re.sub(r'[^A-Za-z0-9._-]+', '-', name).strip(' .-_')
    return name[:80] or 'paper'


def unique_project_dir(name):
    base = projects_home()
    base.mkdir(parents=True, exist_ok=True)
    stem = project_dir_name(name)
    candidate, n = base / stem, 2
    while candidate.exists():
        candidate, n = base / f'{stem}-{n}', n + 1
    return candidate


def active_project():
    return {'active': ROOT is not None, 'root': str(ROOT) if ROOT else '', 'main': MAIN if ROOT else '',
            'templates': list(project.TEMPLATES)}


def recent_projects():
    with recent_lock:
        return _read_recent_projects()


def _read_recent_projects():
    path = projects_home().parent / 'recent.json'
    try:
        items = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError, TypeError):
        return []
    if not isinstance(items, list):
        return []
    recent, kept = [], []
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get('root'), str):
            continue
        root = Path(item['root']).expanduser()
        if not root.is_dir():
            continue
        try:
            main = project.resolve_main(root)
        except (OSError, ValueError):
            continue
        entry = {'name': str(item.get('name') or root.name), 'root': str(root.resolve()),
                 'main': main, 'opened': item.get('opened', 0)}
        if any(old['root'] == entry['root'] for old in recent):
            continue
        recent.append(entry)
        kept.append({'name': entry['name'], 'root': entry['root'], 'opened': entry['opened']})
        if len(recent) == 8:
            break
    if len(kept) != len(items):
        try:
            path.write_text(json.dumps(kept, indent=2) + '\n', encoding='utf-8')
        except OSError:
            pass
    return recent


def remember_project(root):
    root = Path(root).resolve()
    path = projects_home().parent / 'recent.json'
    try:
        with recent_lock:
            items = recent_projects()
            items = [item for item in items if item['root'] != str(root)]
            items.insert(0, {'name': root.name, 'root': str(root), 'opened': int(time.time())})
            path.parent.mkdir(parents=True, exist_ok=True)
            temp = path.with_suffix('.tmp')
            temp.write_text(json.dumps(items[:8], indent=2) + '\n', encoding='utf-8')
            temp.replace(path)
    except OSError:
        pass


def activate_project(root):
    """Switch the running server to a project and begin its first compile."""
    # Held until the switch is done: a compile that started halfway could run the new project with the shell escape
    # that only the old one was allowed.
    if not compile_lock.acquire(blocking=False):
        raise Conflict({'error': 'wait for the current compile to finish before opening another project'})
    try:
        with project_lock:
            configure(root, **PROJECT_OPTIONS)
            remember_project(ROOT)
            result = active_project()
            scan_soon()
    finally:
        compile_lock.release()
    if not NO_INITIAL_COMPILE:
        threading.Thread(target=run_compile, daemon=True).start()
    return result


def project_recent_open(b):
    path = b.get('path')
    if not isinstance(path, str) or not path.strip():
        raise UserError('choose a recent project')
    return activate_project(Path(path).expanduser())


def choose_project_folder():
    """Open a native folder dialog using an OS dialog tool or optional Tk support."""
    if os.name == 'nt':
        powershell = shutil.which('powershell.exe') or shutil.which('powershell') or shutil.which('pwsh')
        if powershell:
            script = ('$d = New-Object System.Windows.Forms.FolderBrowserDialog; '
                      '$d.Description = "Select a LaTeX project folder"; '
                      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $d.SelectedPath }')
            try:
                p = subprocess.run([powershell, '-NoProfile', '-STA', '-Command',
                                    'Add-Type -AssemblyName System.Windows.Forms; ' + script],
                                   capture_output=True, text=True, timeout=300)
            except subprocess.TimeoutExpired:
                raise UserError('the folder picker timed out')
            return p.stdout.strip() or None
    elif sys.platform == 'darwin' and shutil.which('osascript'):
        try:
            p = subprocess.run(['osascript', '-e',
                                'POSIX path of (choose folder with prompt "Select a LaTeX project folder")'],
                               capture_output=True, text=True, timeout=300)
        except subprocess.TimeoutExpired:
            raise UserError('the folder picker timed out')
        return p.stdout.strip() or None
    else:
        dialogs = [
            (shutil.which('zenity'), ['--file-selection', '--directory',
                                      '--title=Select a LaTeX project folder']),
            (shutil.which('kdialog'), ['--title', 'Select a LaTeX project folder',
                                       '--getexistingdirectory', str(Path.home())]),
            (shutil.which('yad'), ['--file-selection', '--directory',
                                   '--title=Select a LaTeX project folder']),
        ]
        for executable, args in dialogs:
            if executable:
                try:
                    p = subprocess.run([executable, *args], capture_output=True, text=True, timeout=300)
                except subprocess.TimeoutExpired:
                    raise UserError('the folder picker timed out')
                return p.stdout.strip() or None
    try:
        import tkinter as tk
        from tkinter import filedialog
        window = tk.Tk()
        window.withdraw()
        try:
            return filedialog.askdirectory(parent=window, title='Select a LaTeX project folder', mustexist=True) or None
        finally:
            window.destroy()
    except Exception:
        raise UserError('no system folder picker is available; enter the full folder path instead')


def project_folder(b):
    path = str(b.get('path') or '').strip()
    if not path and b.get('dialog'):
        path = choose_project_folder()
        if not path:
            return {'cancelled': True}
    if not path:
        raise UserError('choose a folder or enter its full path')
    return activate_project(Path(path).expanduser())


def unpack_project_zip(name, encoded):
    if not isinstance(encoded, str) or len(encoded) > (MAX_PROJECT_ZIP * 4 // 3 + 8):
        raise UserError('ZIP file is too large (maximum 46 MB)')
    try:
        data = base64.b64decode(encoded, validate=True)
    except (ValueError, base64.binascii.Error):
        raise UserError('the uploaded ZIP file is not valid')
    if len(data) > MAX_PROJECT_ZIP:
        raise UserError('ZIP file is too large (maximum 46 MB)')
    dest = unique_project_dir(name)
    launcher.allow_shell_escape(dest, False)
    dest.mkdir()
    total = 0
    count = 0
    unpacked = 0
    skipped = {'.git', 'build', 'node_modules', '__pycache__', '.editor-trash', project.HISTORY_DIR}
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            for info in archive.infolist():
                count += 1
                if count > MAX_PROJECT_FILES:
                    raise UserError('ZIP contains too many files or expands beyond 512 MB')
                if info.is_dir():
                    continue
                total += info.file_size
                if count > MAX_PROJECT_FILES or total > MAX_PROJECT_UNPACKED:
                    raise UserError('ZIP contains too many files or expands beyond 512 MB')
                raw = info.filename.replace('\\', '/')
                rel = PurePosixPath(raw)
                if rel.is_absolute() or not rel.parts or any(part in ('..', '') or ':' in part for part in rel.parts) or \
                        re.match(r'^[A-Za-z]:', rel.parts[0]):
                    raise UserError('ZIP contains an unsafe file path')
                if any(part in skipped for part in rel.parts):
                    continue
                mode = info.external_attr >> 16
                if stat.S_ISLNK(mode):
                    raise UserError('ZIP files may not contain symbolic links')
                target = dest.joinpath(*rel.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(info) as src, target.open('xb') as out:
                    while chunk := src.read(1024 * 1024):
                        unpacked += len(chunk)
                        if unpacked > MAX_PROJECT_UNPACKED:
                            raise UserError('ZIP expands beyond 512 MB')
                        out.write(chunk)
        project.resolve_main(dest)
        return dest
    except (zipfile.BadZipFile, OSError, ValueError, RuntimeError) as e:
        shutil.rmtree(dest, ignore_errors=True)
        if isinstance(e, UserError):
            raise
        raise UserError(f'could not open that ZIP as a LaTeX project: {e}')
    except Exception:
        shutil.rmtree(dest, ignore_errors=True)
        raise


def project_zip(b):
    name = project_dir_name(b.get('name') or 'paper.zip')
    dest = unpack_project_zip(name, b.get('data'))
    try:
        return activate_project(dest)
    except Exception:
        shutil.rmtree(dest, ignore_errors=True)
        raise


def project_github(b):
    url = str(b.get('url') or '').strip()
    parsed = urlparse(url)
    try:
        port = parsed.port
    except ValueError:
        raise UserError('enter a valid GitHub HTTPS repository address')
    if (parsed.scheme != 'https' or parsed.hostname not in ('github.com', 'www.github.com') or parsed.username or
            parsed.password or port not in (None, 443) or parsed.query or parsed.fragment or
            not re.fullmatch(r'/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:\.git)?/?', parsed.path)):
        raise UserError('enter a GitHub HTTPS repository address, such as https://github.com/owner/repository')
    name = project_dir_name(parsed.path.rstrip('/').split('/')[-1])
    dest = unique_project_dir(name)
    launcher.allow_shell_escape(dest, False)
    command = ['git']
    if b.get('use_gh_auth'):
        if not shutil.which('gh'):
            raise UserError('GitHub CLI is required to clone from your repository list; run gh auth login first')
        # Use the same account as the list, without changing the user's Git configuration.
        command += ['-c', 'credential.https://github.com.helper=',
                    '-c', 'credential.https://github.com.helper=!gh auth git-credential']
        url = 'https://github.com' + parsed.path
    try:
        p = subprocess.run(command + ['clone', '--', url, str(dest)], capture_output=True, text=True,
                           stdin=subprocess.DEVNULL, env=dict(gitapi.ENV, GH_PROMPT_DISABLED='1'), timeout=1200)
    except FileNotFoundError:
        raise UserError('Git is required to open a GitHub project')
    except subprocess.TimeoutExpired:
        shutil.rmtree(dest, ignore_errors=True)
        raise UserError('GitHub clone timed out')
    if p.returncode:
        shutil.rmtree(dest, ignore_errors=True)
        reason = (p.stderr or p.stdout).strip().splitlines()
        raise UserError('could not clone that repository: ' + (reason[-1] if reason else 'git clone failed')[:300])
    try:
        project.resolve_main(dest)
        return activate_project(dest)
    except Exception:
        shutil.rmtree(dest, ignore_errors=True)
        raise


def project_new(b):
    template = b.get('template')
    if template not in project.TEMPLATES:
        raise UserError('choose a conference or journal template')
    dest = unique_project_dir(b.get('name') or template)
    try:
        project.new_project(dest, template)
        return activate_project(dest)
    except Exception:
        shutil.rmtree(dest, ignore_errors=True)
        raise


PROJECT_POST_ROUTES = {
    '/api/project/folder': project_folder,
    '/api/project/zip': project_zip,
    '/api/project/github': project_github,
    '/api/project/github/repos': lambda b: github.repositories(),
    '/api/project/new': project_new,
    '/api/project/recent/open': project_recent_open,
    '/api/app/quit': lambda b: quit_editor(),
}


GET_ROUTES = {
    '/api/project/status': lambda q: active_project(),
    '/api/app/setup': lambda q: launcher.tex_status(),
    '/api/project/recent': lambda q: {'projects': recent_projects()},
    '/api/ai/providers': lambda q: ai_manager.providers(),
    '/api/ai/status': lambda q: ai_manager.status(q['id']),
    '/api/files': lambda q: dict(zip(('files', 'assets'), project.list_files(ROOT)), dirs=project.list_dirs(ROOT),
                                 root=str(ROOT), main=MAIN),
    '/api/file': h_file,
    # Whether this is the editor that a shortcut click is looking for (launcher.running_editor).
    '/api/app/instance': lambda q: {'same': hmac.compare_digest(q.get('is', ''), INSTANCE)},
    '/api/mtime': lambda q: {'mtime': (lambda p: p.stat().st_mtime if p.exists() else None)(editable(q['path']))},
    '/api/status': h_status,
    '/api/settings': lambda q: settings_view(),
    '/api/changes': lambda q: changes(),
    '/api/synctex/edit': lambda q: synctex_edit(q['page'], q['x'], q['y']),
    '/api/synctex/view': lambda q: synctex_view(q['path'], int(q['line']), int(q.get('column', 0))),
    '/api/search': h_search,
    '/api/outline': h_outline,
    '/api/labels': h_labels,
    '/api/comments': h_comments,
    '/api/macros': lambda q: {'macros': project.math_macros(ROOT, list_files())},
    '/api/wordcount': lambda q: word_count(),
    '/api/check': lambda q: submission_check(),
    '/api/git/status': lambda q: gitapi.status(ROOT),
    '/api/git/diff': lambda q: gitapi.diff(ROOT, q['path'], q.get('staged') == '1'),
    '/api/git/log': lambda q: gitapi.log(ROOT),
    '/api/git/show': lambda q: gitapi.show(ROOT, q['rev']),
    '/api/webdav/status': lambda q: webdav.status(ROOT),
    '/api/history': h_history,
    '/api/history/changes': h_history_changes,
}
POST_ROUTES = {
    '/api/ai/providers': lambda b: ai_manager.save(b),
    '/api/ai/request': h_ai_request,
    '/api/ai/cancel': lambda b: ai_manager.cancel(ai.string(b.get('id'), 'request id', 80)),
    '/api/file': h_save,
    '/api/comments/new': h_comment_new,
    '/api/comments/reply': h_comment_reply,
    '/api/comments/status': h_comment_status,
    '/api/comments/anchor': h_comment_anchor,
    '/api/comments/delete': h_comment_delete,
    '/api/compile': lambda b: run_compile(wait=False),
    '/api/compile/stop': lambda b: stop_compile(),
    # Old editors ignore unknown options on the page's routes. A separate path makes them refuse MCP writes
    # even if the running editor changes between the project check and the operation.
    '/api/mcp/file': lambda b: h_save(b, agent=True),
    '/api/mcp/compile': lambda b: run_compile(wait=False, agent=b),
    '/api/mcp/compile/stop': lambda b: stop_compile(compile_token(b)),
    '/api/mcp/comments/new': h_comment_new,
    '/api/mcp/comments/reply': h_comment_reply,
    '/api/mcp/comments/status': h_comment_status,
    '/api/settings': update_settings,
    '/api/replace': h_replace,
    '/api/fs/new': fs_new,
    '/api/fs/rename': fs_rename,
    '/api/fs/delete': fs_delete,
    '/api/fs/upload': fs_upload,
    '/api/changes-pdf': lambda b: changes_pdf(b.get('rev', '')),
    '/api/history/restore': h_history_restore,
    '/api/history/restore-project': h_history_restore_project,
    '/api/history/label': h_history_label,
    '/api/history/unlabel': h_history_unlabel,
}
GIT_OPS = {
    'stage': lambda b: gitapi.stage(ROOT, b.get('paths', []), bool(b.get('all'))),
    'unstage': lambda b: gitapi.unstage(ROOT, b.get('paths', [])),
    'commit': lambda b: gitapi.commit(ROOT, b.get('message', ''), bool(b.get('amend'))),
    'push': lambda b: gitapi.push(ROOT),
    'pull': git_recorded(lambda b: gitapi.pull(ROOT, b.get('mode', 'ff'))),
    'fetch': lambda b: gitapi.fetch(ROOT),
    'abort': git_recorded(lambda b: gitapi.abort(ROOT)),
    'continue': git_recorded(lambda b: gitapi.resume(ROOT)),
    'sync': git_recorded(lambda b: gitapi.sync(ROOT, b.get('mode', 'ff'))),
    'remote': lambda b: gitapi.set_remote(ROOT, b.get('url', '')),
    'init': lambda b: gitapi.init(ROOT),
}
def h_webdav_sync(b):
    """Sync, and keep compiling the same document when the sync renamed it (a rename that changed only the case).
    What the sync changed here is recorded in the history as coming from the WebDAV folder."""
    global MAIN
    record(None, 'outside')
    try:
        with history.of(ROOT).busy():
            r = webdav.sync(ROOT, MAIN, b.get('accept') or [])
    finally:
        record(None, 'webdav')
    for old, new in r['result']['renamed_here']:
        if MAIN == old or MAIN.startswith(old + '/'):
            MAIN = new + MAIN[len(old):]
    return dict(r, main=MAIN)


# Each one asks the server (only POSTs may: another site's page can make the browser send a GET, but not a JSON POST).
WEBDAV_OPS = {
    'connect': lambda b: webdav.connect(ROOT, b.get('url', ''), b.get('user', ''), b.get('password', '')),
    'disconnect': lambda b: webdav.disconnect(ROOT),
    'check': lambda b: webdav.check(ROOT, MAIN),
    'sync': lambda b: h_webdav_sync(b),
    'peek': lambda b: webdav.peek(ROOT, b.get('path')),
}


class Handler(BaseHTTPRequestHandler):
    server_version = f'OfflineTeXEditor/{__version__}'

    def log_message(self, fmt, *a):
        pass

    def send(self, code, body, ctype='application/json', csp="frame-ancestors 'none'", headers=None):
        data = body if isinstance(body, bytes) else (json.dumps(body) if ctype == 'application/json' else body).encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')  # no clickjacking the Push button from another site
        self.send_header('Content-Security-Policy', csp)
        self.send_header('Referrer-Policy', 'no-referrer')
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        n = int(self.headers.get('Content-Length', 0))
        if n > MAX_BODY:
            raise UserError(f'request too large (over {MAX_BODY // 2**20} MB)')
        return json.loads(self.rfile.read(n) or b'{}')

    def refused(self, post):
        """Why this request must be refused, or None.

        The server has no login, so it must only answer the editor page itself. A Host header naming another site
        means DNS rebinding; an Origin from another site, or a POST that is not JSON (which a cross-site page can send
        without a CORS preflight), means cross-site request forgery.
        """
        host = self.headers.get('Host', '')
        if not ANY_HOST and hostname(host) not in ALLOWED_HOSTS:
            return f'unexpected Host header {host!r}'
        if post:
            origin = self.headers.get('Origin')
            if origin is not None and urlsplit(origin).netloc != host:
                return f'cross-origin request from {origin!r} refused'
            if self.headers.get_content_type() != 'application/json':
                return 'Content-Type must be application/json'
        return None

    def fail(self, e):
        if isinstance(e, PermissionError):
            return self.send(403, {'error': str(e)})
        if isinstance(e, Conflict):
            return self.send(409, e.payload)
        if isinstance(e, KeyError):
            return self.send(400, {'error': f'missing parameter {e}'})
        if isinstance(e, webdav.NeedPassword):
            return self.send(400, {'error': str(e), 'needs_password': True})
        if isinstance(e, (UserError, gitapi.GitError, webdav.DavError, history.HistoryError, ValueError)):
            return self.send(400, {'error': str(e)})
        if isinstance(e, FileNotFoundError):
            return self.send(404, {'error': str(e)})
        if isinstance(e, subprocess.TimeoutExpired):
            return self.send(504, {'error': f'{e.cmd[0]} timed out'})
        return self.send(500, {'error': repr(e)})

    def take_author(self):
        """The name the page records edits under (URI-encoded, so any name fits in a header)."""
        request_local.author = history.clean_name(unquote(self.headers.get('X-Author', '')))

    def do_GET(self):
        self.take_author()
        why = self.refused(post=False)
        if why:
            return self.send(403, {'error': why})
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query, keep_blank_values=True).items()}
        try:
            if u.path in ('/', '/index.html', '/welcome'):
                page = 'welcome.html' if u.path == '/welcome' or ROOT is None else 'index.html'
                return self.send(200, (HERE / page).read_bytes(), 'text/html; charset=utf-8', PAGE_CSP)
            if u.path.startswith(('/api/project/', '/api/app/')):
                route = GET_ROUTES.get(u.path)
                if route:
                    return self.send(200, route(q))
                return self.send(404, {'error': 'not found'})
            if ROOT is None and u.path.startswith('/api/'):
                return self.send(409, {'error': 'open a project first'})
            if u.path == '/pdf':
                mtime, complete = pdf_info()
                if mtime is None:
                    return self.send(404, {'error': 'no PDF yet; compile first'})
                if not complete:
                    return self.send(409, {'error': 'the PDF is still being written'})
                return self.send(200, (ROOT / 'build' / f'{JOB}.pdf').read_bytes(), 'application/pdf')
            if u.path == '/api/changes.pdf':
                pdf = markup_dir() / f'{JOB}-changes.pdf'
                if not pdf.is_file():
                    return self.send(404, {'error': 'no PDF of the changes yet'})
                return self.send(200, pdf.read_bytes(), 'application/pdf')
            if u.path == '/api/export':
                kind = q.get('kind', 'submission')  # keep existing exports compatible
                if kind not in ('sources', 'submission'):
                    raise UserError('kind must be sources or submission')
                paths = json.loads(q['paths']) if 'paths' in q else None
                if 'paths' in q and not (isinstance(paths, list) and all(isinstance(x, str) and x for x in paths)):
                    raise UserError('paths must be a list of file and folder names')
                submission = kind == 'submission'
                note = export_note() if submission and paths is None else None
                return self.send(200, export_zip(paths, submission=submission), 'application/zip',
                                 headers={'X-Export-Note': quote(note)} if note else None)
            if u.path == '/api/raw':
                p = asset(q['path'])
                return self.send(200, p.read_bytes(), TYPES.get(p.suffix.lower(), 'application/octet-stream'),
                                 RAW_CSP)
            route = GET_ROUTES.get(u.path)
            if route:
                return self.send(200, route(q))
            top, _, rest = u.path.lstrip('/').partition('/')
            if top in STATIC and rest:
                p = (STATIC[top] / rest).resolve()
                if STATIC[top] in p.parents and p.is_file():
                    ctype = TYPES.get(p.suffix.lower()) or mimetypes.guess_type(p.name)[0] or 'application/octet-stream'
                    return self.send(200, p.read_bytes(), ctype)
            return self.send(404, {'error': 'not found'})
        except Exception as e:  # report, don't crash the server
            return self.fail(e)

    def do_POST(self):
        self.take_author()
        why = self.refused(post=True)
        if why:
            return self.send(403, {'error': why})
        u = urlparse(self.path)
        try:
            b = self.body()
            route = PROJECT_POST_ROUTES.get(u.path)
            if route:
                return self.send(200, route(b))
            if ROOT is None:
                return self.send(409, {'error': 'open a project first'})
            route = POST_ROUTES.get(u.path)
            if route:
                return self.send(200, route(b))
            if u.path.startswith('/api/git/'):
                op = GIT_OPS.get(u.path.rsplit('/', 1)[1])
                if op is None:
                    return self.send(404, {'error': 'unknown git operation'})
                with git_lock:
                    return self.send(200, op(b))
            if u.path.startswith('/api/webdav/'):
                op = WEBDAV_OPS.get(u.path.rsplit('/', 1)[1])
                if op is None:
                    return self.send(404, {'error': 'unknown WebDAV operation'})
                if not webdav_lock.acquire(blocking=False):
                    raise Conflict({'error': 'a WebDAV sync is already running'})
                try:
                    return self.send(200, op(b))
                finally:
                    webdav_lock.release()
            return self.send(404, {'error': 'not found'})
        except Exception as e:
            return self.fail(e)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # On Windows SO_REUSEADDR lets two servers share a port, which would hide that the port is busy.
    allow_reuse_address = os.name != 'nt'

    def __init__(self, *args, **kwargs):
        self.busy, self.idle = 0, threading.Condition()
        super().__init__(*args, **kwargs)

    def server_bind(self):
        # HTTPServer.server_bind also looks up the host's full name with socket.getfqdn, which nothing here uses. On
        # a computer without a network, or whose DNS does not answer (macOS especially), that waits for many seconds.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    # Requests being answered, counted from the moment they are accepted, so that stopping can wait for them.
    def process_request(self, request, client_address):
        with self.idle:
            self.busy += 1
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.done()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.done()

    def done(self):
        with self.idle:
            self.busy -= 1
            self.idle.notify_all()

    def wait_idle(self, timeout):
        """Wait until no request is being answered, for at most timeout seconds: a sync, a push or a save that was
        running when the editor was told to stop would otherwise end halfway. False if one is still running."""
        with self.idle:
            return self.idle.wait_for(lambda: not self.busy, timeout)


SERVER = None   # the running server, for /api/app/quit
INSTANCE = secrets.token_hex(16)   # names this run of the editor, for launcher.running_editor
STOP_WAIT = 30   # seconds that stopping waits for requests being answered


def quit_editor():
    """Stop the server (the editor's Quit button), once this request has been answered."""
    if SERVER is None:
        raise UserError('the editor is not running as a server')
    print('Quit in the browser: stopping the editor', flush=True)
    threading.Timer(0.3, SERVER.shutdown).start()
    return {'stopping': True}


def make_server(host, port):
    """Listen on host:port, or on the first free port from 8765 when port is None."""
    cls = Server
    if ':' in host:
        cls = type('Server6', (Server,), {'address_family': socket.AF_INET6})
    ports = [port] if port else list(range(DEFAULT_PORT, DEFAULT_PORT + 20))
    err = None
    global SERVER
    for p in ports:
        try:
            SERVER = cls((host, p), Handler)
            return SERVER
        except OSError as e:
            err = e
    if port:
        raise SystemExit(f'cannot listen on {host}:{port}: {err.strerror or err}')
    raise SystemExit(f'no free port between {ports[0]} and {ports[-1]} on {host}; pass --port')


def main(argv=None):
    ap = argparse.ArgumentParser(prog='offline-tex-editor', description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--root', type=Path, help='LaTeX project directory (omit to open the project chooser)')
    ap.add_argument('--main', help='main .tex file, relative to --root (default: main.tex, or the document found)')
    ap.add_argument('--jobname', help='latexmk job name, i.e. the PDF name in build/ (default: stem of --main)')
    ap.add_argument('--engine', choices=['auto', *project.ENGINES], default='auto',
                    help='TeX engine (default auto: "%% !TEX program" in the main file, else the project '
                         'latexmkrc, else pdflatex)')
    ap.add_argument('--shell-escape', action='store_true',
                    help='let the document run external programs (needed by some packages, e.g. svg); only for '
                         'projects you trust')
    ap.add_argument('--timeout', type=int, default=600, help='stop a compile after this many seconds (default 600)')
    ap.add_argument('--host', default='127.0.0.1', help='bind address (default: 127.0.0.1, local only)')
    ap.add_argument('--port', type=int, help=f'port (default: the first free one from {DEFAULT_PORT})')
    ap.add_argument('--open', action='store_true', help='open the editor in the default browser')
    ap.add_argument('--reuse', action='store_true',
                    help='without --root: if an editor is already running on this computer, open that one instead of '
                         'starting another (what the shortcut does)')
    ap.add_argument('--log', action='store_true',
                    help='write what the editor prints to editor.log in its user data folder (what the shortcut does)')
    ap.add_argument('--shortcut', action='store_true',
                    help='add a shortcut with the editor\'s icon (applications menu, Start menu or ~/Applications, and '
                         'the desktop) that starts the editor and opens it, then exit')
    ap.add_argument('--no-initial-compile', action='store_true')
    ap.add_argument('--no-history', action='store_true',
                    help='keep no history of the versions of your files (in .editor-history/ of each project)')
    ap.add_argument('--grammar', action='store_true',
                    help='enable local grammar and spelling checks (installed package or neighboring offline-grammar-checker checkout)')
    ai_flags = ap.add_mutually_exclusive_group()
    ai_flags.add_argument('--ai', dest='ai', action='store_true', default=True,
                          help='enable AI suggestions (default; requests run only on explicit actions)')
    ai_flags.add_argument('--no-ai', dest='ai', action='store_false',
                          help='disable AI suggestions and provider configuration')
    ap.add_argument('--ai-config', type=Path, help='AI provider configuration file (default: user configuration directory)')
    ap.add_argument('--new', choices=project.TEMPLATES, metavar='TEMPLATE',
                    help='start a new project in --root from a template: ' + ', '.join(project.TEMPLATES))
    ap.add_argument('--webdav', metavar='URL',
                    help='first get the project from this WebDAV folder (or send it there), and keep the two connected; '
                         '--root is created if needed')
    ap.add_argument('--webdav-user', metavar='NAME', default='',
                    help='user name for --webdav; the password is asked for, unless it is in ~/.netrc')
    ap.add_argument('--mcp', action='store_true',
                    help='let an AI agent (Claude Code, Codex, Cursor, a local model, ...) work on the project open in '
                         'your running editor: speaks the Model Context Protocol on stdin and stdout, for the agent\'s '
                         'program to start. With --root, only while the editor has that project open; with --port, '
                         'the editor on that port')
    ap.add_argument('--no-source-edits', action='store_true',
                    help='with --mcp: no editing or creating source files (the agent can still compile, comment and '
                         'resolve threads)')
    ap.add_argument('--version', action='version', version=f'%(prog)s {__version__}')
    a = ap.parse_args(argv)
    if a.mcp:   # before anything prints or logs: stdout carries the protocol
        return mcp.main(a.host, a.port, a.root, a.no_source_edits)
    if a.no_source_edits:
        ap.error('--no-source-edits goes with --mcp')
    launcher.log_to_file(always=a.log)   # from a shortcut, there is no terminal to write to
    if a.shortcut:
        try:
            made = launcher.create_shortcut()
        except OSError as e:
            raise SystemExit(f'--shortcut: {e}')
        print('Added the Offline TeX Editor shortcut:\n' + '\n'.join(f'  {p}' for p in made), flush=True)
        return None
    if a.new:
        if a.webdav:
            ap.error('--new and --webdav go separately: start the project with --new, then connect it in the '
                     'WebDAV panel')
        try:
            if a.root is None:
                a.root = unique_project_dir(a.new)
            print(project.new_project(a.root.resolve(), a.new), flush=True)
        except (ValueError, OSError) as e:
            raise SystemExit(f'--new: {e}')
    if a.webdav and a.root is None:
        ap.error('--webdav needs --root')
    if a.grammar or launcher.load_preferences().get('grammar') is True:
        if grammar.available():
            try:
                grammar.turn_on(forced=a.grammar)
            except Exception as e:
                if a.grammar:
                    raise
                # Only remembered: started from a shortcut, the editor would not open and nobody would see why.
                print(f'warning: grammar checking is off, since the grammar checker did not start: {e!r}', flush=True)
        elif a.grammar:
            raise SystemExit(grammar.MISSING)
        else:
            print('warning: grammar checking is on in the settings, but the grammar checker is not installed', flush=True)
    try:
        return run_editor(a)
    finally:
        grammar.stop()


def run_editor(a):
    """Run the configured editor, optionally inside an extension's lifetime."""
    global PROJECT_OPTIONS, NO_INITIAL_COMPILE, ALLOWED_HOSTS, ANY_HOST, SHELL_ESCAPE, HISTORY
    HISTORY = not a.no_history
    PROJECT_OPTIONS = {'host': a.host, 'engine': a.engine, 'shell_escape': a.shell_escape, 'timeout': a.timeout,
                       'ai_enabled': a.ai, 'ai_config': a.ai_config}
    NO_INITIAL_COMPILE = a.no_initial_compile
    # The chooser must honor the bind address and startup warnings before a project is configured.
    ALLOWED_HOSTS = {'localhost', '127.0.0.1', '::1', a.host.lower().strip('[]')}
    ANY_HOST = a.host in WILDCARD_HOSTS
    SHELL_ESCAPE = a.shell_escape
    if a.webdav:
        try:
            print(webdav.clone(a.root.resolve(), a.webdav, a.webdav_user, getpass.getpass), flush=True)
        except (webdav.DavError, OSError) as e:
            raise SystemExit(f'WebDAV: {e}')
    if a.root is not None:
        try:
            configure(a.root, a.main, a.jobname, **PROJECT_OPTIONS)
            remember_project(ROOT)
        except ValueError as e:
            raise SystemExit(str(e))
        scan_soon()
    launcher.add_tex_to_path()   # a shortcut's PATH often lacks the TeX distribution
    missing = [t for t in ('latexmk', 'synctex') if shutil.which(t) is None]
    if missing:
        print(f'warning: {" and ".join(missing)} not found on PATH; install a TeX distribution such as TeX Live',
              flush=True)
    if ANY_HOST:
        print('warning: listening on all interfaces with no authentication; anyone who can reach this port can '
              'edit files, push with your git credentials and sync with your WebDAV password', flush=True)
    if SHELL_ESCAPE:
        who = '--shell-escape lets this project' if a.shell_escape else 'this project is allowed (in the settings) to'
        print(f'warning: {who} run programs on your computer when it compiles', flush=True)
    # An editor on a port it picked itself is the one that a click on the shortcut opens (launcher.running_editor).
    own_port = a.port is None
    with launcher.start_lock() if own_port else contextlib.nullcontext():
        if a.reuse and own_port and a.root is None and a.host in ('127.0.0.1', 'localhost'):
            running = launcher.running_editor()
            if running:
                print(f'The editor is already running: {running}', flush=True)
                if a.open:
                    webbrowser.open(running)
                return None
        srv = make_server(a.host, a.port)
        port = srv.server_address[1]
        if own_port:
            launcher.record_running(port, INSTANCE)
    shown = 'localhost' if a.host in WILDCARD_HOSTS else (f'[{a.host}]' if ':' in a.host else a.host)
    url = f'http://{shown}:{port}/'
    if ROOT is not None and not a.no_initial_compile:
        threading.Thread(target=run_compile, daemon=True).start()
    if ROOT is not None:
        engine, source = effective_engine()
        message = f'Editing {ROOT / MAIN} -> build/{JOB}.pdf ({engine or "engine from latexmkrc"}, {source})'
    else:
        message = 'No project selected. Choose a folder, open a ZIP or GitHub repository, or start from a template.'
    print(f'{message}\nOpen {url}  ({"Quit in the editor" if a.log else "Ctrl+C"} to stop)', flush=True)
    if a.open:
        threading.Timer(0.3, webbrowser.open, [url]).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if own_port:
            launcher.forget_running(INSTANCE)
        srv.socket.close()   # new connections are refused at once, rather than left waiting
        ai_manager.cancel()
        proc = proc_state['proc']
        if proc is not None:
            kill_tree(proc)
        try:
            idle = srv.wait_idle(STOP_WAIT)
        except KeyboardInterrupt:   # a second Ctrl+C
            idle = False
        if not idle:
            print('Stopping while a request is still being answered.', flush=True)
        print('The editor has stopped.', flush=True)


if __name__ == '__main__':
    main()
