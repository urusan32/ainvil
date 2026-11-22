"""Where the live ComfyUI test server is: behave -D server=URL, else $AINVIL_TEST_SERVER, else
tests/settings.local.ini (git-ignored; see tests/settings.example.ini)."""
import configparser
import os

TESTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL = os.path.join(TESTS, 'settings.local.ini')


def live_server_url(override=None):
    url = override or os.environ.get('AINVIL_TEST_SERVER')
    if not url and os.path.exists(LOCAL):
        cp = configparser.ConfigParser()
        cp.read(LOCAL)
        url = cp.get('server', 'url', fallback=None)
    if not url:
        raise SystemExit('No live ComfyUI server configured: copy tests/settings.example.ini to '
                         'tests/settings.local.ini and set [server] url, or set AINVIL_TEST_SERVER.')
    url = url.strip()
    if not url.startswith(('http://', 'https://')):
        url = 'http://' + url
    return url if url.endswith('/') else url + '/'
