"""behave hooks: one Firefox for the run, a fresh browser context per scenario.

Options (behave -D name=value):
  comfy=fake|live   fake (default): a fake ComfyUI inside the page; live: the server in tests/settings.local.ini
  server=URL        the live server (also $AINVIL_TEST_SERVER)
  headed            show the Firefox window
  coverage          report which functions of index.html the run called
"""
import os
import re
import sys

TESTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, TESTS)

from playwright.sync_api import sync_playwright  # noqa: E402

from support.app import App  # noqa: E402
from support.comfy import FakeComfy, LiveComfy  # noqa: E402
from support.coverage import Coverage  # noqa: E402
from support.settings import live_server_url  # noqa: E402

ROOT = os.path.dirname(TESTS)
OUT = os.path.join(TESTS, '.out')


def before_all(context):
    opts = context.config.userdata
    os.makedirs(OUT, exist_ok=True)
    mode = opts.get('comfy', 'fake')
    if mode == 'live':
        context.comfy = LiveComfy(live_server_url(opts.get('server')))
    elif mode == 'fake':
        context.comfy = FakeComfy()
    else:
        raise SystemExit(f'-D comfy={mode}: expected fake or live')
    page = os.path.join(ROOT, 'index.html')
    context.coverage = Coverage(page, os.path.join(OUT, 'coverage')) if opts.getbool('coverage') else None
    context.page_url = 'file://' + (context.coverage.path if context.coverage else page)
    context.playwright = sync_playwright().start()
    context.browser = context.playwright.firefox.launch(headless=not opts.getbool('headed'))
    context.run = {}   # run-wide caches (e.g. images generated on a live server)


def after_all(context):
    context.browser.close()
    context.playwright.stop()
    if context.coverage:
        # Past behave's output capture.
        context.coverage.report(lambda text: print(text, file=sys.__stdout__))


def before_scenario(context, scenario):
    context.vars = {}
    fake = None if context.comfy.live else context.comfy
    context.app = App(context.browser, context.page_url, context.comfy.url, fake=fake, coverage=context.coverage)
    context.comfy.app = context.app


def after_scenario(context, scenario):
    app = getattr(context, 'app', None)
    if app is None:
        return
    try:
        if scenario.status == 'failed':
            name = re.sub(r'[^\w-]+', '_', f'{os.path.basename(scenario.filename)}-{scenario.line}')
            path = os.path.join(OUT, name + '.png')
            try:
                app.screenshot(path)
                print(f'Screenshot: {path}')
            except Exception:
                pass
        elif scenario.status == 'passed' and 'js-errors' not in scenario.effective_tags:
            # Unless the scenario is tagged @js-errors, an uncaught error in the page fails it.
            errs = app.errors()
            if errs:
                raise AssertionError('The page had uncaught errors:\n  ' + '\n  '.join(errs))
    finally:
        app.close()
