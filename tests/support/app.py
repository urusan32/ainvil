"""The Ainvil page under test, driven by Playwright (Firefox)."""
import os

from playwright.sync_api import Error as PlaywrightError

HERE = os.path.dirname(os.path.abspath(__file__))
HELPERS = open(os.path.join(HERE, 'page_helpers.js')).read()

# Runs `code` as the body of an async function in the page's global scope, so the app's top-level
# let/const bindings (gen, config, input, …) are visible.
_RUNNER = "([code, args]) => (0, window.eval)('(async (...args) => {\\n' + code + '\\n})')(...args)"


class App:
    """One fresh browser context (empty localStorage and IndexedDB) per scenario.

    `server_url` is the ComfyUI address the scenarios use; with `fake` (a FakeComfy), that address is answered by
    the fake server inside the page."""

    def __init__(self, browser, page_url, server_url, *, fake=None, coverage=None, width=1600, height=1000):
        self.page_url = page_url
        self.server_url = server_url
        self.coverage = coverage
        self.size = (width, height)
        self.context = browser.new_context(viewport={'width': width, 'height': height}, accept_downloads=False)
        if fake:
            self.context.add_init_script(fake.init_script())
            # <img> loads of the fake address (the viewer and History thumbnails try those first) fail at once.
            self.context.route(server_url + '**', lambda route: route.abort())
        self.page = self.context.new_page()
        self.page.set_default_timeout(60_000)

    def close(self):
        self.harvest_coverage()
        self.context.close()

    # ---------- JavaScript ----------
    def js(self, code, *args):
        try:
            return self.page.evaluate(_RUNNER, [code, list(args)])
        except PlaywrightError as e:
            first = str(e.message if hasattr(e, 'message') else e).split('\n')[0]
            raise AssertionError('In the page: ' + first.replace('Error: ', '', 1)) from None

    def ev(self, expr, *args):
        """Evaluates a JavaScript expression in the page (args are available as args[0], …)."""
        return self.js('return (' + expr + ');', *args)

    def wait(self, expr, timeout=30, message=None, *args):
        """Waits until the expression is truthy and returns its value."""
        v = self.js(f'const v = await __t.until(async () => ({expr}), {int(timeout * 1000)}); return v instanceof Node || v instanceof Window ? true : v;', *args)
        if not v:
            if callable(message):
                message = message()
            raise AssertionError(message or f'Timed out after {timeout} s waiting for: {expr}')
        return v

    # ---------- page lifecycle ----------
    def harvest_coverage(self):
        if not self.coverage:
            return
        try:
            hits = self.page.evaluate('() => window.__cov || null')
        except PlaywrightError:
            return
        if hits:
            self.coverage.add(hits)

    def install_helpers(self):
        self.page.evaluate('(code) => (0, window.eval)(code)', HELPERS)

    def open(self, *, server=True):
        """Opens Ainvil; with `server`, its stored configuration points at the test server first."""
        self.page.goto(self.page_url)
        if server:
            self.js('''
              const c = defaultConfig();
              c.connection.apiUrl = args[0];
              localStorage.setItem('ainvil.config', JSON.stringify(c));
            ''', self.server_url)
            self.reload()
            self.wait('(0, window.eval)("connected")', 30, 'Ainvil did not connect to the test server')
        else:
            self.install_helpers()

    def reload(self):
        self.harvest_coverage()
        self.page.reload()
        self.install_helpers()

    def set_window(self, w, h):
        self.page.set_viewport_size({'width': w, 'height': h})
        self.wait(f'window.innerWidth === {w}', 10)

    def screenshot(self, path):
        self.page.screenshot(path=path, full_page=True)

    def mouse_drag(self, points, *, release=True):
        """A real mouse drag through viewport points [(x, y), …]."""
        m = self.page.mouse
        m.move(*points[0])
        m.down()
        for x, y in points[1:]:
            m.move(x, y, steps=8)
        if release:
            m.up()

    # ---------- user-level helpers ----------
    def click(self, text, scope=None):
        self.js('__t.click(args[0], args[1]);', text, scope)

    def set(self, label, value, scope=None):
        self.js('__t.set(args[0], args[1], args[2]);', label, value, scope)

    def value(self, label, scope=None):
        return self.js('return __t.value(args[0], args[1]);', label, scope)

    def downloads(self):
        self.js('await __t.settle();')
        return self.ev('__t.downloads.map(({href, ...d}) => d)')

    def toasts(self):
        return self.ev('__t.toasts')

    def errors(self):
        return self.ev('__t.errors')
