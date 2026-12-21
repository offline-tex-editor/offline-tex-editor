"""Make the shortcut on this computer and open it the way a click does, for the shortcut job of the tests workflow:

- the editor starts (from the installed package, with no terminal) and answers on 127.0.0.1:8765, also when the
  shortcut is opened twice at once;
- opening the shortcut again opens the running editor instead of starting another one;
- what it prints goes to editor.log in the user data folder;
- Quit stops it.

It adds a real shortcut (Start menu and desktop, ~/Applications or the applications menu), so it runs only on CI or
with --here:

    python tests/shortcut_check.py --here
"""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from offline_tex_editor import launcher, server

PORTS = range(server.DEFAULT_PORT, server.DEFAULT_PORT + 20)
LOCAL = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def wait(what, check, seconds):
    start = time.monotonic()
    while time.monotonic() < start + seconds:
        result = check()
        if result:
            print(f'{what}: after {time.monotonic() - start:.1f} s')
            return result
        time.sleep(0.5)
    raise SystemExit(f'FAILED: {what} (after {seconds} s; editors on {editors()})\n--- editor.log:\n{log_text()}')


def log_text():
    try:
        return (launcher.data_home() / 'editor.log').read_text(encoding='utf-8')
    except OSError:
        return '(no editor.log)'


def editors():
    """The ports on which an Offline TeX Editor answers."""
    found = []
    for port in PORTS:
        if launcher.in_use(port):
            try:
                with LOCAL.open(f'http://127.0.0.1:{port}/api/project/status', timeout=2) as r:
                    if r.headers.get('Server', '').startswith('OfflineTeXEditor/'):
                        found.append(port)
            except (OSError, ValueError):
                pass
    return found


def powershell(script, **env):
    p = subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', script], capture_output=True,
                       text=True, timeout=60, env={**os.environ, **env})
    if p.returncode:
        raise SystemExit(f'FAILED: PowerShell: {p.stderr}')
    return p.stdout.strip()


def check_shortcut(made):
    """What the shortcut runs, read back from it; returns the file to open."""
    kind = launcher.system()
    if kind == 'windows':
        link = next(p for p in made if 'Start Menu' in str(p))
        target, args = powershell('$l = (New-Object -ComObject WScript.Shell).CreateShortcut($env:LINK); '
                                  'Write-Output $l.TargetPath; Write-Output $l.Arguments', LINK=str(link)).splitlines()
        print(f'{link}\n  runs {target} {args}')
        assert Path(target).name.lower() == 'pythonw.exe', target   # no console window
        assert args == '-m offline_tex_editor --open --reuse --log', args
        return link
    if kind == 'macos':
        app = made[0]
        subprocess.run(['plutil', '-lint', str(app / 'Contents' / 'Info.plist')], check=True)
        print(f'{app}\n  runs:\n' + (app / 'Contents' / 'MacOS' / launcher.ID).read_text())
        return app
    entry = made[0]
    if shutil.which('desktop-file-validate'):
        subprocess.run(['desktop-file-validate', str(entry)], check=True)
    print(f'{entry}:\n' + entry.read_text())
    return entry


def click(shortcut):
    kind = launcher.system()
    if kind == 'windows':
        os.startfile(shortcut)   # what Explorer does on a double-click
    elif kind == 'macos':
        subprocess.run(['open', str(shortcut)], check=True)
    else:
        subprocess.run(['gio', 'launch', str(shortcut)], check=True)


def main():
    if not os.environ.get('CI') and '--here' not in sys.argv:
        raise SystemExit('This adds a real shortcut to this computer; run it with --here to do so.')
    if editors():
        raise SystemExit('An editor is already running here; quit it first.')
    log = launcher.data_home() / 'editor.log'
    if log.exists():
        log.unlink()

    made = launcher.create_shortcut()
    assert made and all(p.exists() for p in made), made
    shortcut = check_shortcut(made)

    click(shortcut)   # twice at once, as an impatient double-click on a launcher does
    click(shortcut)
    port, = wait('the editor started from the shortcut', editors, 60)
    print(f'The editor answers on port {port}')
    assert launcher.recorded() and launcher.recorded()[0] == port, f'running.json: {launcher.recorded()}'
    with LOCAL.open(f'http://127.0.0.1:{port}/', timeout=10) as r:
        assert b'Welcome' in r.read(), 'the start page'
    wait('the start-up message in editor.log', lambda: 'No project selected' in log_text(), 30)

    time.sleep(3)
    assert editors() == [port], f'two clicks at once started two editors: {editors()}'
    reused = log_text().count('already running')   # 1 where the second click started Python too (not on macOS)
    click(shortcut)   # again, while it runs
    wait('the next start in editor.log', lambda: log_text().count('already running') > reused, 60)
    time.sleep(3)
    assert editors() == [port], f'a second editor started: {editors()}'
    print('Opening it again reused the running editor')

    request = urllib.request.Request(f'http://127.0.0.1:{port}/api/app/quit', data=b'{}', method='POST',
                                     headers={'Content-Type': 'application/json'})
    with LOCAL.open(request, timeout=10) as r:
        assert json.load(r) == {'stopping': True}
    wait('the editor to stop after Quit', lambda: not editors(), 30)
    wait('"The editor has stopped." in editor.log', lambda: 'The editor has stopped.' in log_text(), 30)
    assert launcher.recorded() is None, 'running.json is left behind'
    text = log_text()
    print(f'Quit stopped it\n--- editor.log:\n{text}')
    assert text.startswith('--- ') and 'Traceback' not in text, 'editor.log'
    print('shortcut check passed')


if __name__ == '__main__':
    main()
