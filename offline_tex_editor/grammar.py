"""Opt-in local integration with the separately maintained grammar checker.

It is turned on with --grammar, or with the switch in the settings menu, which is remembered for the next start.
The switch works without a restart: the checker extends the editor's Handler class and routes, and the running
server is pointed at the extended class (and back when it is turned off).
"""

import importlib.util
import sys
import threading
from contextlib import ExitStack, contextmanager
from pathlib import Path

MISSING = ('--grammar needs the offline-grammar-checker package. Install the companion checkout '
           'with pip install -e /path/to/offline-grammar-checker, or place it next to this editor checkout.')
live = {'stack': None, 'forced': False}
live_lock = threading.Lock()


def checkout():
    return Path(__file__).resolve().parents[2] / 'offline-grammar-checker'


def available():
    """Whether the checker is installed, or checked out next to this editor checkout."""
    return (importlib.util.find_spec('offline_grammar_checker') is not None
            or (checkout() / 'offline_grammar_checker' / '__init__.py').is_file())


@contextmanager
def integration():
    """Load the installed checker, or the sibling checkout for local testing."""
    from . import server

    with ExitStack() as stack:
        if importlib.util.find_spec('offline_grammar_checker') is None:
            if not (checkout() / 'offline_grammar_checker' / '__init__.py').is_file():
                raise SystemExit(MISSING)
            location = str(checkout())
            sys.path.insert(0, location)
            stack.callback(sys.path.remove, location)

        from offline_grammar_checker.editor import integration as extend_editor
        with extend_editor(server):
            yield


def status():
    return {'on': live['stack'] is not None, 'available': available(), 'forced': live['forced']}


def serve_current_handler():
    from . import server
    if server.SERVER is not None:
        server.SERVER.RequestHandlerClass = server.Handler


def turn_on(forced=False):
    """Extend the editor until turn_off or stop; requests that start afterwards see the Grammar panel."""
    with live_lock:
        if live['stack'] is None:
            stack = ExitStack()
            try:
                stack.enter_context(integration())
            except BaseException:
                stack.close()
                raise
            live['stack'] = stack
            serve_current_handler()
        live['forced'] = live['forced'] or forced


def turn_off():
    """Undo turn_on, unless --grammar asked for it. Raises ValueError then."""
    if live['forced']:
        raise ValueError('Grammar checking was turned on with --grammar when the editor was started')
    stop()


def stop():
    with live_lock:
        stack, live['stack'], live['forced'] = live['stack'], None, False
        if stack is not None:
            stack.close()
            serve_current_handler()
