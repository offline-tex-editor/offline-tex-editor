"""Starting the editor without a terminal.

- create_shortcut: a shortcut with the editor's icon that starts it and opens it in the browser. On Linux, a desktop
  entry in the applications menu (and on the desktop); on Windows, a shortcut in the Start menu and on the desktop,
  started with pythonw so no console window stays open; on macOS, an app in ~/Applications.
- running_editor: the address of this user's editor if it is already running, so that a second click on the shortcut
  opens it instead of starting another one. start_lock makes two clicks at once start one editor.
- add_tex_to_path: programs started from a shortcut, or before the computer was restarted after installing TeX,
  often have a PATH without the TeX distribution. When latexmk or the TeX engines are not on the PATH, the usual
  places of TeX Live, MiKTeX and MacTeX are added (on Windows, also the PATH that installers saved in the registry
  since).
- tex_status: what is missing to compile, for the setup card.
- log_to_file: a shortcut has no terminal to show what the editor prints (under pythonw, sys.stdout and sys.stderr
  are even None), so it goes to editor.log in the user data folder.
- preferences: settings made in the browser that would otherwise need a command-line option (grammar checking,
  shell escape per project). They are kept in the user data folder, never in a project, so that a shared project
  cannot turn shell escape on by itself.
"""
import contextlib
import glob
import http.client
import json
import os
import plistlib
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

from . import __version__

APP = 'Offline TeX Editor'
ID = 'offline-tex-editor'
ICONS = Path(__file__).resolve().parent / 'static'
ARGS = ['-m', 'offline_tex_editor', '--open', '--reuse', '--log']
ENGINES = ('pdflatex', 'xelatex', 'lualatex')
preferences_lock = threading.RLock()


def system(platform=None):
    platform = platform or sys.platform
    return 'windows' if platform.startswith('win') else 'macos' if platform == 'darwin' else 'linux'


def data_home(platform=None, env=None, home=None):
    """The editor's user data folder (as server.projects_home uses)."""
    env, home = os.environ if env is None else env, Path.home() if home is None else home
    kind = system(platform)
    if kind == 'windows':
        base = Path(env.get('LOCALAPPDATA') or home / 'AppData' / 'Local')
    elif kind == 'macos':
        base = home / 'Library' / 'Application Support'
    else:
        base = Path(env.get('XDG_DATA_HOME') or home / '.local' / 'share')
    return base / ID


def launch(python=None, platform=None):
    """What a shortcut runs: (program, arguments, folder to start in). The folder is the source checkout when the
    editor runs from one (python -m then finds the package there), else None."""
    python = Path(python or sys.executable)
    if system(platform) == 'windows' and python.name.lower() == 'python.exe' and python.with_name('pythonw.exe').is_file():
        python = python.with_name('pythonw.exe')
    source = ICONS.parent.parent
    checkout = source if (source / 'pyproject.toml').is_file() else None
    return python, list(ARGS), checkout


# ---------- Linux ----------

def desktop_arg(arg):
    """One argument of a desktop entry's Exec line, quoted as the Desktop Entry Specification asks."""
    if arg and not re.search(r'[\s"\'\\><~|&;$*?#()`=]', arg):
        out = arg
    else:
        out = '"' + re.sub(r'(["`$\\])', r'\\\1', arg) + '"'
    return out.replace('\\', '\\\\').replace('%', '%%')   # the string escapes, applied before the quoting rule


def desktop_entry(python, args, workdir, icon):
    lines = ['[Desktop Entry]', 'Type=Application', f'Name={APP}', 'GenericName=LaTeX editor',
             'Comment=Write and compile LaTeX documents on your computer',
             'Exec=' + ' '.join(desktop_arg(str(a)) for a in [python, *args]),
             f'Icon={icon}', 'Terminal=false', 'StartupNotify=false',
             'Categories=Office;Publishing;', 'Keywords=LaTeX;TeX;PDF;BibTeX;paper;']
    if workdir:
        lines.insert(6, f'Path={workdir}')
    return '\n'.join(lines) + '\n'


def desktop_folder(home, env):
    """The user's desktop folder, or None."""
    if shutil.which('xdg-user-dir'):
        try:
            out = subprocess.run(['xdg-user-dir', 'DESKTOP'], capture_output=True, text=True, timeout=10, env=env)
            path = Path(out.stdout.strip())
            if out.returncode == 0 and path.is_dir() and path != home:
                return path
        except (OSError, subprocess.SubprocessError):
            pass
    path = home / 'Desktop'
    return path if path.is_dir() else None


def linux_shortcut(python, args, workdir, home, env, desktop=True):
    data = Path(env.get('XDG_DATA_HOME') or home / '.local' / 'share')
    icon = data / 'icons' / 'hicolor' / '256x256' / 'apps' / f'{ID}.png'
    icon.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(ICONS / 'app-icon.png', icon)
    scalable = data / 'icons' / 'hicolor' / 'scalable' / 'apps' / f'{ID}.svg'
    scalable.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(ICONS / 'app-icon.svg', scalable)
    entry = desktop_entry(python, args, workdir, icon)
    menu = data / 'applications' / f'{ID}.desktop'
    menu.parent.mkdir(parents=True, exist_ok=True)
    menu.write_text(entry, encoding='utf-8')
    made = [menu]
    folder = desktop_folder(home, env) if desktop else None
    if folder:
        on_desktop = folder / f'{ID}.desktop'
        on_desktop.write_text(entry, encoding='utf-8')
        on_desktop.chmod(0o755)   # file managers start only executable desktop files, and GNOME also wants them trusted
        if shutil.which('gio'):
            subprocess.run(['gio', 'set', str(on_desktop), 'metadata::trusted', 'true'], capture_output=True, timeout=10,
                           env=env)
        made.append(on_desktop)
    if shutil.which('update-desktop-database'):
        subprocess.run(['update-desktop-database', str(menu.parent)], capture_output=True, timeout=30, env=env)
    return made


# ---------- Windows ----------

# The values come in environment variables, so no path is ever parsed as PowerShell code.
POWERSHELL = r'''
$shell = New-Object -ComObject WScript.Shell
$folders = @([Environment]::GetFolderPath('Programs'))
if ($env:OTE_DESKTOP -eq '1') { $folders += [Environment]::GetFolderPath('Desktop') }
foreach ($folder in $folders) {
  if (-not $folder) { continue }
  $link = $shell.CreateShortcut((Join-Path $folder ($env:OTE_NAME + '.lnk')))
  $link.TargetPath = $env:OTE_TARGET
  $link.Arguments = $env:OTE_ARGS
  $link.WorkingDirectory = $env:OTE_DIR
  $link.IconLocation = $env:OTE_ICON + ',0'
  $link.Description = 'Write and compile LaTeX documents on your computer'
  $link.Save()
  Write-Output $link.FullName
}
'''


def windows_shortcut(python, args, workdir, home, env, desktop=True):
    powershell = shutil.which('powershell.exe') or shutil.which('powershell') or shutil.which('pwsh')
    if not powershell:
        raise OSError('PowerShell is needed to make a Windows shortcut')
    run_env = dict(env, OTE_NAME=APP, OTE_TARGET=str(python), OTE_ARGS=subprocess.list2cmdline(args),
                   OTE_DIR=str(workdir or home), OTE_ICON=str(ICONS / 'app-icon.ico'), OTE_DESKTOP='1' if desktop else '0')
    p = subprocess.run([powershell, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
                        POWERSHELL], capture_output=True, text=True, timeout=60, env=run_env)
    if p.returncode != 0:
        raise OSError((p.stderr or p.stdout).strip() or 'PowerShell could not make the shortcut')
    return [Path(line) for line in p.stdout.splitlines() if line.strip()]


# ---------- macOS ----------

def macos_shortcut(python, args, workdir, home, env, desktop=True):
    app = home / 'Applications' / f'{APP}.app'
    contents = app / 'Contents'
    (contents / 'MacOS').mkdir(parents=True, exist_ok=True)
    (contents / 'Resources').mkdir(parents=True, exist_ok=True)
    with open(contents / 'Info.plist', 'wb') as f:
        plistlib.dump({'CFBundleName': APP, 'CFBundleDisplayName': APP, 'CFBundleIdentifier': 'io.github.offline-tex-editor',
                       'CFBundleExecutable': ID, 'CFBundleIconFile': 'app-icon', 'CFBundlePackageType': 'APPL',
                       'CFBundleShortVersionString': __version__, 'LSUIElement': True}, f)
    shutil.copyfile(ICONS / 'app-icon.icns', contents / 'Resources' / 'app-icon.icns')
    quote = lambda s: "'" + str(s).replace("'", "'\\''") + "'"
    script = contents / 'MacOS' / ID
    script.write_text('\n'.join([
        '#!/bin/sh',
        '# Apps get a short PATH: add the system one, with MacTeX (/Library/TeX/texbin, from /etc/paths.d).',
        '[ -x /usr/libexec/path_helper ] && eval "$(/usr/libexec/path_helper -s)"',
        f'cd {quote(workdir or home)} || exit 1',
        '# In the background, and this app ends: macOS only brings an app that still runs to the front, so a second',
        '# click would not start --reuse, which opens the running editor in the browser. Output goes to editor.log.',
        ' '.join(quote(a) for a in [python, *args]) + ' </dev/null >/dev/null 2>&1 &', '']), encoding='utf-8')
    script.chmod(0o755)
    return [app]


def create_shortcut(platform=None, python=None, home=None, env=None, desktop=True):
    """Make the shortcut for this computer; returns the files made."""
    home = Path.home() if home is None else Path(home)
    env = dict(os.environ if env is None else env)
    python, args, workdir = launch(python, platform)
    make = {'windows': windows_shortcut, 'macos': macos_shortcut, 'linux': linux_shortcut}[system(platform)]
    return make(python, args, workdir, home, env, desktop)


# ---------- an editor already running ----------

def in_use(port, host='127.0.0.1'):
    """Whether a program listens on host:port. Trying to bind it is instant, while connecting to a port where nothing
    listens takes about two seconds on Windows before it is refused."""
    with socket.socket(socket.AF_INET6 if ':' in host else socket.AF_INET) as s:
        if os.name != 'nt':   # as the server does: connections closed a moment ago do not count (on Windows, this
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)   # option would let it bind a port in use)
        try:
            s.bind((host, port))
        except OSError:
            return True
    return False


# ---------- one editor for each user ----------
# An editor that picked its own port (from 8765) writes it to running.json in the user data folder, with a random name
# for this run. A click on the shortcut opens the editor named there, and never one that another user of the computer
# runs on another of those ports: that one would show their files.

def running_file(home=None):
    return data_home(home=home) / 'running.json'


def record_running(port, instance, home=None):
    """Write down the editor that has just started listening on port. Without it, a click starts another editor."""
    path = running_file(home)
    tmp = path.with_name(f'.running-{os.getpid()}.tmp')
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps({'port': port, 'instance': instance}), encoding='utf-8')
        os.replace(tmp, path)
    except OSError:
        pass


def forget_running(instance, home=None):
    """Remove the record of this editor, which is stopping, unless another editor has written its own since."""
    r = recorded(home)
    if r is not None and r[1] == instance:
        with contextlib.suppress(OSError):
            running_file(home).unlink()


def recorded(home=None):
    """(port, name of the run) of this user's editor, as it wrote them when it started, or None."""
    try:
        r = json.loads(running_file(home).read_text(encoding='utf-8'))
        return int(r['port']), str(r['instance'])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def running_editor(home=None, host='127.0.0.1'):
    """The address of this user's editor if it is running, or None."""
    r = recorded(home)
    if r is None or not in_use(r[0], host):
        return None
    port, instance = r
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))   # never through a proxy
    try:
        with opener.open(f'http://{host}:{port}/api/app/instance?is={urllib.parse.quote(instance, safe="")}',
                         timeout=2) as res:
            if res.headers.get('Server', '').startswith('OfflineTeXEditor/') and json.load(res).get('same') is True:
                return f'http://{host}:{port}/'
    except (OSError, ValueError, AttributeError, http.client.HTTPException):   # also a program that is no web server
        pass
    return None


def _lock(f, on):
    """Lock the open file f (or unlock it); False when another process has it locked."""
    try:
        if os.name == 'nt':
            import msvcrt
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK if on else msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB if on else fcntl.LOCK_UN)
        return True
    except OSError:
        return False


@contextlib.contextmanager
def start_lock(home=None, wait=30):
    """Held from looking for a running editor until this one listens and is recorded, so that two clicks at once, or a
    second one while the first editor is starting, start one editor. After wait seconds, it goes on without."""
    try:
        path = data_home(home=home) / 'start.lock'
        path.parent.mkdir(parents=True, exist_ok=True)
        f = open(path, 'a+b')
    except OSError:
        yield
        return
    with f:
        deadline = time.monotonic() + wait
        locked = _lock(f, True)
        while not locked and time.monotonic() < deadline:
            time.sleep(0.05)
            locked = _lock(f, True)
        try:
            yield
        finally:
            if locked:
                _lock(f, False)


# ---------- finding TeX ----------

def exe(name, platform=None):
    return name + '.exe' if system(platform) == 'windows' else name


def tex_folders(platform=None, env=None, home=None):
    """Where TeX distributions put their programs, newest TeX Live first."""
    env, home = os.environ if env is None else env, Path.home() if home is None else home
    newest = lambda pattern: sorted(glob.glob(pattern), reverse=True)
    kind = system(platform)
    if kind == 'windows':
        local = env.get('LOCALAPPDATA') or str(home / 'AppData' / 'Local')
        programs = [env.get('ProgramFiles') or r'C:\Program Files', env.get('ProgramFiles(x86)') or '']
        return [*newest(r'C:\texlive\*\bin\windows'), *newest(r'C:\texlive\*\bin\win*'),
                os.path.join(local, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64'),
                *[os.path.join(p, 'MiKTeX', 'miktex', 'bin', 'x64') for p in programs if p],
                r'C:\Strawberry\perl\bin']
    if kind == 'macos':
        return ['/Library/TeX/texbin', '/opt/homebrew/bin', '/usr/local/bin', *newest('/usr/local/texlive/*/bin/*'),
                *newest(str(home / 'Library' / 'TinyTeX' / 'bin' / '*'))]
    return [*newest('/usr/local/texlive/*/bin/*'), *newest('/opt/texlive/*/bin/*'),
            *newest(str(home / 'texlive' / '*' / 'bin' / '*')), *newest(str(home / '.TinyTeX' / 'bin' / '*'))]


def registry_path():
    """The PATH that Windows installers saved (for the computer, then the user), which a program started earlier does
    not have yet."""
    import winreg
    out = []
    for root, key in ((winreg.HKEY_LOCAL_MACHINE, r'SYSTEM\CurrentControlSet\Control\Session Manager\Environment'),
                      (winreg.HKEY_CURRENT_USER, 'Environment')):
        try:
            with winreg.OpenKey(root, key) as k:
                value = winreg.QueryValueEx(k, 'Path')[0]
        except OSError:
            continue
        out += [os.path.expandvars(d) for d in value.split(';') if d.strip()]
    return out


def add_tex_to_path(platform=None, env=None, folders=None):
    """When latexmk is not on the PATH, add a folder that has it; the same for the TeX engines (and, on Windows, for
    Perl, which MiKTeX's latexmk needs). Changes env (os.environ by default); returns the folders added."""
    env = os.environ if env is None else env
    kind = system(platform)
    if folders is None:
        folders = tex_folders(platform, env)
        if kind == 'windows':
            try:
                folders = registry_path() + folders
            except (ImportError, OSError):
                pass
    sep = ';' if kind == 'windows' else ':'
    added = []

    def find(*names):
        return any(shutil.which(name, path=env.get('PATH', '')) for name in names)

    # latexmk can be there without TeX, as a package of its own. Any engine will do: some systems split them up too.
    for tool in ('latexmk', 'pdflatex', 'perl') if kind == 'windows' else ('latexmk', 'pdflatex'):
        if find(*(ENGINES if tool == 'pdflatex' else (tool,))):
            continue
        for folder in folders:
            if folder and shutil.which(exe(tool, platform), path=folder):
                env['PATH'] = folder + sep + env.get('PATH', '') if env.get('PATH') else folder
                added.append(folder)
                break
    return added


def tex_status(platform=None, env=None):
    """{'system', 'ready', 'missing': [...]}: whether documents can be compiled, and which programs are missing (also
    pdflatex beside another engine, and synctex, without which they still compile). Looks in the usual places first."""
    env = os.environ if env is None else env
    add_tex_to_path(platform, env)
    path = env.get('PATH', '')
    found = {t: shutil.which(t, path=path) for t in ('latexmk', *ENGINES, 'synctex', 'perl')}
    missing = [t for t in ('latexmk', 'pdflatex', 'synctex') if not found[t]]
    ready = bool(found['latexmk'] and any(found[t] for t in ENGINES))
    kind = system(platform)
    # MiKTeX's latexmk is a Perl script; TeX Live for Windows brings its own Perl.
    if kind == 'windows' and found['latexmk'] and 'miktex' in found['latexmk'].lower() and not found['perl']:
        missing.append('perl')
        ready = False
    return {'system': kind, 'ready': ready, 'missing': missing}


# ---------- without a console ----------

LOG_LIMIT = 1_000_000   # bytes; then the log starts again, and the previous one is kept as editor.log.1


def log_to_file(home=None, always=False):
    """Send output to <user data folder>/editor.log: always (--log, which the shortcut passes), or when there is no
    console to write to (pythonw). Returns its path, or None."""
    if not always and sys.stdout is not None and sys.stderr is not None:
        return None
    log = data_home(home=home) / 'editor.log'
    log.parent.mkdir(parents=True, exist_ok=True)
    r = recorded(home)
    try:   # not while this user's editor runs, which writes to it: its output would go to editor.log.1, then nowhere
        if log.stat().st_size > LOG_LIMIT and not (r and in_use(r[0])):
            log.replace(log.with_name('editor.log.1'))
    except OSError:   # no log yet, or another program has it open (Windows)
        pass
    f = open(log, 'a', encoding='utf-8', buffering=1)
    print(f'--- {time.strftime("%Y-%m-%d %H:%M:%S")} Offline TeX Editor {__version__}', file=f)
    sys.stdout = f if always else sys.stdout or f
    sys.stderr = f if always else sys.stderr or f
    return log


# ---------- preferences ----------

def preferences_file():
    return data_home() / 'preferences.json'


def load_preferences():
    try:
        prefs = json.loads(preferences_file().read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    return prefs if isinstance(prefs, dict) else {}


def save_preferences(**changes):
    """Merge changes into the preferences file. Raises OSError when it cannot be written."""
    with preferences_lock:
        prefs = {**load_preferences(), **changes}
        path = preferences_file()
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_name(f'.preferences-{os.getpid()}.tmp')
        temp.write_text(json.dumps(prefs, indent=2) + '\n', encoding='utf-8')
        temp.replace(path)
        return prefs


def shell_escape_projects():
    roots = load_preferences().get('shell_escape_projects')
    return [r for r in roots if isinstance(r, str)] if isinstance(roots, list) else []


def shell_escape_allowed(root):
    return str(Path(root).resolve()) in shell_escape_projects()


def allow_shell_escape(root, on):
    root = str(Path(root).resolve())
    with preferences_lock:   # from reading the list to writing it, or a change made meanwhile would be lost
        projects = shell_escape_projects()
        if not on and root not in projects:
            return   # a new project normally has no saved permission to remove
        roots = [r for r in projects if r != root]
        save_preferences(shell_escape_projects=roots + [root] if on else roots)
